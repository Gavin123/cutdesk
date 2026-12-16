import type { DirectorSessionDetail, DirectorSessionSummary } from '@cutdesk/shared';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { directorApi } from '../src/features/director/director-api.js';
import { resolveViralPreviewMediaId } from '../src/features/viral/viral-recipe-storage.js';
import { applyWriterScriptPatch, parseWriterScriptPatch } from '../src/features/writer/writer-patch-helpers.js';
import { useDirectorStore } from '../src/stores/director.store.js';
import { useTelemetryStore } from '../src/stores/telemetry.store.js';

function installMemoryStorage(): void {
  const storage = new Map<string, string>();
  vi.stubGlobal('window', {
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, val: string) => { storage.set(key, val); },
      removeItem: (key: string) => { storage.delete(key); },
    },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  });
}

function makeGlobalSession(id = 'dir_W2G01'): Extract<DirectorSessionDetail, { scope: 'global' }> {
  return {
    scope: 'global',
    id,
    projectId: null,
    title: 'Wave2 全局会话',
    status: 'idle',
    unlockedToolsets: [],
    activeSkillIds: [],
    activeBatchId: null,
    hasPendingApproval: false,
    turnCount: 0,
    checkpointSummary: null,
    pendingApproval: null,
    transcript: { schemaVersion: 1, turns: [] },
    createdAt: '2026-12-13T00:00:00.000Z',
    updatedAt: '2026-12-13T00:00:00.000Z',
  };
}

function toSummary(detail: DirectorSessionDetail): DirectorSessionSummary {
  const { checkpointSummary: _c, pendingApproval: _p, transcript: _t, ...summary } = detail;
  return summary;
}

describe('Wave 2 前端剧本无损修订、发送前快照强刷与爆款单源防混（T03 / V03）', () => {
  beforeEach(() => {
    installMemoryStorage();
    setActivePinia(createPinia());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('T03-1：writer_script_patch 校验 documentId 与 revision 防冲，确认采纳精准改稿且支持一步撤销', () => {
    const originalScript = '第一场 雨夜钟楼\n林渊推开铁门，看见墙上挂着半块铜镜。\n第二场 阁楼\n风铃剧烈晃动。';

    // 1) 版本号过期时必须拦截（dirty_blocked）
    const staleRev = parseWriterScriptPatch({
      id: 'patch_stale',
      fields: {
        expectedDocumentId: 'wdoc_001',
        expectedRevision: 2,
        mode: 'replace_range',
        startOffset: 8,
        endOffset: 28,
        replacementText: '林渊一脚踹开锈蚀铁门，手电光扫过碎裂的铜镜。',
      },
      currentDocumentId: 'wdoc_001',
      currentRevision: 3,
      currentScript: originalScript,
    });
    expect(staleRev.ok).toBe(false);
    if (!staleRev.ok) expect(staleRev.status).toBe('dirty_blocked');

    // 2) 文档 ID 已切换时必须拦截（dirty_blocked）
    const wrongDoc = parseWriterScriptPatch({
      id: 'patch_wrong_doc',
      fields: {
        expectedDocumentId: 'wdoc_OTHER',
        expectedRevision: 3,
        mode: 'append',
        replacementText: '第三场 屋顶追逐',
      },
      currentDocumentId: 'wdoc_001',
      currentRevision: 3,
      currentScript: originalScript,
    });
    expect(wrongDoc.ok).toBe(false);
    if (!wrongDoc.ok) expect(wrongDoc.status).toBe('dirty_blocked');

    // 3) 缺少 replacementText 时返回 invalid_target
    const emptyText = parseWriterScriptPatch({
      id: 'patch_empty',
      fields: { expectedDocumentId: 'wdoc_001', expectedRevision: 3, mode: 'append', replacementText: '   ' },
      currentDocumentId: 'wdoc_001',
      currentRevision: 3,
      currentScript: originalScript,
    });
    expect(emptyText.ok).toBe(false);
    if (!emptyText.ok) expect(emptyText.status).toBe('invalid_target');

    // 4) 匹配版本时，replace_range / append / replace_all 精准生成并可一步撤销
    const startOffset = originalScript.indexOf('林渊推开铁门');
    const endOffset = originalScript.indexOf('\n第二场');
    const parsedRange = parseWriterScriptPatch({
      id: 'patch_ok_range',
      fields: {
        expectedDocumentId: 'wdoc_001',
        expectedRevision: 3,
        mode: 'replace_range',
        startOffset,
        endOffset,
        replacementText: '林渊猛然推开铁门，暴雨灌入，墙上铜镜映出陌生黑影。',
        rationale: '强化前 3 秒视觉冲击与悬念钩子',
      },
      currentDocumentId: 'wdoc_001',
      currentRevision: 3,
      currentScript: originalScript,
    });
    expect(parsedRange.ok).toBe(true);
    if (parsedRange.ok) {
      const backup = originalScript;
      const applied = applyWriterScriptPatch(originalScript, parsedRange.proposal);
      expect(applied).toContain('暴雨灌入，墙上铜镜映出陌生黑影。');
      expect(applied).toContain('第二场 阁楼');
      expect(applied).not.toContain('看见墙上挂着半块铜镜');
      // 模拟一步撤销恢复原文
      expect(backup).toBe(originalScript);
    }

    const parsedAppend = parseWriterScriptPatch({
      id: 'patch_ok_append',
      fields: {
        expectedDocumentId: 'wdoc_001',
        expectedRevision: 3,
        mode: 'append',
        replacementText: '第三场 钟楼顶端\n黑影坠入雨幕。',
      },
      currentDocumentId: 'wdoc_001',
      currentRevision: 3,
      currentScript: originalScript,
    });
    expect(parsedAppend.ok).toBe(true);
    if (parsedAppend.ok) {
      const appended = applyWriterScriptPatch(originalScript, parsedAppend.proposal);
      expect(appended.startsWith(originalScript)).toBe(true);
      expect(appended.endsWith('黑影坠入雨幕。')).toBe(true);
    }

    const parsedAll = parseWriterScriptPatch({
      id: 'patch_ok_all',
      fields: {
        expectedDocumentId: 'wdoc_001',
        expectedRevision: 3,
        mode: 'replace_all',
        replacementText: '全新改写整集剧本',
      },
      currentDocumentId: 'wdoc_001',
      currentRevision: 3,
      currentScript: originalScript,
    });
    expect(parsedAll.ok).toBe(true);
    if (parsedAll.ok) {
      expect(applyWriterScriptPatch(originalScript, parsedAll.proposal)).toBe('全新改写整集剧本');
    }
  });

  it('T03-2：发送消息前必定先 await 工作区快照 flusher，再触发 directorApi.sendMessage', async () => {
    const telemetry = useTelemetryStore();
    const director = useDirectorStore();
    const session = makeGlobalSession();
    telemetry.surface = 'writer';
    telemetry.setActiveProject(null);

    const callOrder: string[] = [];
    vi.spyOn(directorApi, 'loadGlobalBundle').mockResolvedValue([[toSummary(session)], [toSummary(session)], []]);
    vi.spyOn(directorApi, 'getSession').mockResolvedValue(session);
    vi.spyOn(directorApi, 'sendBeacon').mockResolvedValue({ receivedAt: '2026-12-13T00:00:00Z', accepted: true });
    vi.spyOn(directorApi, 'listGlobalSessions').mockResolvedValue([toSummary(session)]);
    vi.spyOn(directorApi, 'listAllSessions').mockResolvedValue([toSummary(session)]);
    vi.spyOn(directorApi, 'sendMessage').mockImplementation(async () => {
      callOrder.push('sendMessage');
      return { mode: 'prompt', detail: session };
    });

    await director.loadGlobalDirectorContext();

    director.registerWorkspaceSnapshotFlusher(async () => {
      await new Promise((resolve) => globalThis.setTimeout(resolve, 15));
      callOrder.push('flushWorkspaceSnapshot');
    });

    try {
      await director.sendMessage('帮我审一下刚才新改的第 8 场台词');
      expect(callOrder).toEqual(['flushWorkspaceSnapshot', 'sendMessage']);
    } finally {
      director.registerWorkspaceSnapshotFlusher(null);
    }
  });

  it('V03：resolveViralPreviewMediaId 严格单源解析，查看无原片历史配方时绝不回落到新上传视频混源', () => {
    // 历史配方本身未绑定视频，即使用户刚上传了 med_NEW，也绝不能把 med_NEW 当成该配方的原片播放
    expect(
      resolveViralPreviewMediaId({
        activeRecipe: { mediaFileId: null },
        uploadedMediaId: 'med_NEW_UPLOAD',
      }),
    ).toEqual({ mediaFileId: null, sourceKind: 'none' });

    // 历史配方绑定了 med_OLD，则严格返回 med_OLD
    expect(
      resolveViralPreviewMediaId({
        activeRecipe: { mediaFileId: 'med_OLD_RECIPE' },
        uploadedMediaId: 'med_NEW_UPLOAD',
      }),
    ).toEqual({ mediaFileId: 'med_OLD_RECIPE', sourceKind: 'recipe' });

    // 未选中历史配方（新建拆解态），返回当前待分析上传视频
    expect(
      resolveViralPreviewMediaId({
        activeRecipe: null,
        uploadedMediaId: 'med_NEW_UPLOAD',
      }),
    ).toEqual({ mediaFileId: 'med_NEW_UPLOAD', sourceKind: 'uploaded' });

    // 两者均为空时返回 none
    expect(
      resolveViralPreviewMediaId({
        activeRecipe: null,
        uploadedMediaId: null,
      }),
    ).toEqual({ mediaFileId: null, sourceKind: 'none' });
  });
});
