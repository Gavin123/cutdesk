import type { CutDeskSseEvent, DirectorSessionDetail, DirectorSessionSummary } from '@cutdesk/shared';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveRouteWorkspace } from '../src/composables/useDirectorWorkspace.js';
import { directorApi } from '../src/features/director/director-api.js';
import {
  clearSavedSessionIdEverywhere,
  readSavedSessionIdForScope,
  writeSavedSessionIdForScope,
} from '../src/features/director/director-session-storage.js';
import { useDirectorStore } from '../src/stores/director.store.js';
import { useTelemetryStore } from '../src/stores/telemetry.store.js';
import { useWorkshopDraftStore } from '../src/stores/workshop-draft.store.js';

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

function makeGlobalSession(id = 'dir_GLOBAL01', title = '全局灵感会话'): Extract<DirectorSessionDetail, { scope: 'global' }> {
  return {
    scope: 'global',
    id,
    projectId: null,
    title,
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

function makeProjectSession(id: string, projectId: string, projectTitle: string): Extract<DirectorSessionDetail, { scope: 'project' }> {
  return {
    scope: 'project',
    id,
    projectId,
    projectTitle,
    title: `${projectTitle}会话`,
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

describe('Wave 1 前端全局工作区跟随、草稿隔离与窗口防串台（G02 / G03 / G04 / G05 / G07）', () => {
  beforeEach(() => {
    installMemoryStorage();
    setActivePinia(createPinia());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('G02：独立页面与无参工坊路由（/, /settings, /marketplace, /writer, /viral）一律归属全局作用域，零隐式项目继承', () => {
    expect(resolveRouteWorkspace('/', {}, {})).toEqual({ surface: 'projects', routeArea: 'projects', explicitProjectId: null });
    expect(resolveRouteWorkspace('/settings', {}, { section: 'skills' })).toEqual({ surface: 'settings', routeArea: 'settings', explicitProjectId: null });
    expect(resolveRouteWorkspace('/marketplace', {}, {})).toEqual({ surface: 'marketplace', routeArea: 'marketplace', explicitProjectId: null });
    expect(resolveRouteWorkspace('/writer', {}, {})).toEqual({ surface: 'writer', routeArea: 'writer', explicitProjectId: null });
    expect(resolveRouteWorkspace('/viral', {}, {})).toEqual({ surface: 'viral', routeArea: 'viral', explicitProjectId: null });
    expect(resolveRouteWorkspace('/writer/prj_A01', { projectId: 'prj_A01' }, {})).toEqual({
      surface: 'writer',
      routeArea: 'writer',
      explicitProjectId: 'prj_A01',
    });
    expect(resolveRouteWorkspace('/canvas/prj_A01', { projectId: 'prj_A01' }, { tab: 'split_dual' })).toEqual({
      surface: 'split_dual',
      routeArea: 'canvas',
      explicitProjectId: 'prj_A01',
    });
  });

  it('G03：从项目 A 切回全局页时彻底清空项目记忆/任务板、仅恢复全局会话且支持 0 项目全局连续发送', async () => {
    const telemetry = useTelemetryStore();
    const director = useDirectorStore();
    const sesA = makeProjectSession('dir_PA01', 'prj_A01', '项目A');
    const sesG = makeGlobalSession('dir_G01', '全局构思');

    vi.spyOn(directorApi, 'loadProjectBundle').mockResolvedValue([
      [toSummary(sesA)],
      [toSummary(sesA), toSummary(sesG)],
      [],
      [{ id: 'mem_A', projectId: 'prj_A01', category: 'world_rule', content: 'A专属规则', source: 'user', enabled: true, createdAt: '2026-12-13T00:00:00Z', updatedAt: '2026-12-13T00:00:00Z' }],
      { id: 'chk_A', projectId: 'prj_A01', episodeId: null, directorSessionId: sesA.id, items: [{ id: 't1', title: 'A待办', status: 'pending' }], updatedAt: '2026-12-13T00:00:00Z' },
      [],
    ]);
    vi.spyOn(directorApi, 'loadGlobalBundle').mockResolvedValue([[toSummary(sesG)], [toSummary(sesG), toSummary(sesA)], []]);
    vi.spyOn(directorApi, 'getSession').mockImplementation(async (id) => (id === sesA.id ? sesA : sesG));
    vi.spyOn(directorApi, 'sendBeacon').mockResolvedValue({ receivedAt: '2026-12-13T00:00:00Z', accepted: true });
    vi.spyOn(directorApi, 'listAllSessions').mockResolvedValue([toSummary(sesG), toSummary(sesA)]);
    vi.spyOn(directorApi, 'listGlobalSessions').mockResolvedValue([toSummary(sesG)]);

    // 先在项目 A
    telemetry.advanceWorkspace('pipeline', 'prj_A01');
    await director.loadScopeDirectorContext({ scope: 'project', projectId: 'prj_A01' });
    expect(director.activeSession?.id).toBe(sesA.id);
    expect(director.memories).toHaveLength(1);
    expect(director.checklist?.id).toBe('chk_A');

    // 切至全局无项目剧本工坊 -> 必须清零项目记忆/任务板并切到全局会话
    telemetry.advanceWorkspace('writer', null);
    telemetry.setPageContextSummary('剧本工坊 · 企划定调；编辑中');
    await director.loadScopeDirectorContext({ scope: 'global', projectId: null });
    expect(director.isGlobalScope).toBe(true);
    expect(director.activeSession?.id).toBe(sesG.id);
    expect(director.memories).toEqual([]);
    expect(director.checklist).toBeNull();

    // 全局发消息无需任何项目即可成功发出，且附带全局 workspace 元数据
    const sendSpy = vi.spyOn(directorApi, 'sendMessage').mockResolvedValue({ mode: 'prompt', detail: sesG });
    await director.sendMessage('帮我想个反转开场');
    expect(sendSpy).toHaveBeenCalledWith(
      sesG.id,
      expect.objectContaining({
        text: '帮我想个反转开场',
        beacon: expect.objectContaining({
          surface: 'writer',
          activeIds: expect.objectContaining({ projectId: null }),
          workspace: expect.objectContaining({
            scope: { scope: 'global', projectId: null },
            clientInstanceId: telemetry.clientInstanceId,
          }),
        }),
      }),
    );

    // 全局对话尝试传附件直接前端 Fail-Fast 拒绝
    await expect(
      director.sendMessage('带图', [{ id: 'att_1', url: '/x.png', label: 'x', source: 'upload' }]),
    ).rejects.toThrow('全局对话暂不支持附加项目图片');
  });

  it('G04：工坊内存草稿箱按 global / project:<id> 严格隔离，显式复制仅迁草稿且爆款跨项目清零 mediaFileId', () => {
    const draftStore = useWorkshopDraftStore();

    // 全局剧本工坊写入草稿
    draftStore.updateWriterDraft(null, { idea: '全局悬疑灵感', scriptText: '第一场 雨夜客栈', userEditedIdea: true });
    // 项目 A 写入独立草稿
    draftStore.updateWriterDraft('prj_A01', { idea: '项目A武侠灵感', scriptText: '第一场 青云山巅', userEditedIdea: true });

    expect(draftStore.ensureWriterDraft(null).idea).toBe('全局悬疑灵感');
    expect(draftStore.ensureWriterDraft('prj_A01').idea).toBe('项目A武侠灵感');
    expect(draftStore.hasUnsavedWriterDraft(null)).toBe(true);

    // 显式将全局草稿复制到新项目 B，全局草稿与项目 A 草稿均不受破坏
    draftStore.copyWriterDraftToScope(null, 'prj_B01');
    expect(draftStore.ensureWriterDraft('prj_B01').idea).toBe('全局悬疑灵感');
    expect(draftStore.ensureWriterDraft('prj_B01').scriptText).toBe('第一场 雨夜客栈');
    expect(draftStore.ensureWriterDraft('prj_A01').idea).toBe('项目A武侠灵感');

    // 爆款拉片跨项目复制时清空原项目 uploadedMediaId 防混源
    draftStore.updateViralDraft('prj_A01', { sourceLabel: '项目A爆款参考', uploadedMediaId: 'med_A01', userEditedSource: true });
    draftStore.copyViralDraftToScope('prj_A01', 'prj_B01');
    expect(draftStore.ensureViralDraft('prj_B01').sourceLabel).toBe('项目A爆款参考');
    expect(draftStore.ensureViralDraft('prj_B01').uploadedMediaId).toBeNull();
  });

  it('G05：后台项目 A SSE 仅更新 backgroundSessionStatuses 不污染前台全局输出，异窗口编排静默忽略，心跳不与待发编辑冲突', async () => {
    const telemetry = useTelemetryStore();
    const director = useDirectorStore();
    const sesG = makeGlobalSession('dir_G02');
    director.currentScope = { scope: 'global', projectId: null };
    director.activeSession = sesG;

    const handledChoreos: string[] = [];
    director.registerChoreographyHandler((evt) => { handledChoreos.push(evt.action); });

    const events: CutDeskSseEvent[] = [
      // 后台项目 A 正在运行与报错 -> 绝不能写入前台 streamingText / lastError
      { id: '1', timestamp: '2026-12-13T00:00:01Z', projectId: 'prj_A01', sessionScope: 'project', payload: { type: 'director.turn_start', sessionId: 'dir_BG_A', turnId: 't1' } },
      { id: '2', timestamp: '2026-12-13T00:00:02Z', projectId: 'prj_A01', sessionScope: 'project', payload: { type: 'director.text_delta', sessionId: 'dir_BG_A', turnId: 't1', delta: '后台项目A输出' } },
      // 发给另一个窗口的编排 -> 必须静默忽略
      {
        id: '3',
        timestamp: '2026-12-13T00:00:03Z',
        sessionScope: 'global',
        targetClientInstanceId: 'win_OTHER_WINDOW',
        payload: {
          type: 'director.choreography',
          sessionId: sesG.id,
          targetClientInstanceId: 'win_OTHER_WINDOW',
          choreography: { action: 'navigate', surface: 'settings', respectUserActivityLock: false },
        },
      },
      // 发给本窗口的编排 -> 必须执行
      {
        id: '4',
        timestamp: '2026-12-13T00:00:04Z',
        sessionScope: 'global',
        targetClientInstanceId: telemetry.clientInstanceId,
        payload: {
          type: 'director.choreography',
          sessionId: sesG.id,
          targetClientInstanceId: telemetry.clientInstanceId,
          choreography: { action: 'navigate', surface: 'writer', respectUserActivityLock: false },
        },
      },
    ];

    director.applySseEventsBatch(events);
    expect(director.streamingText).toBe('');
    expect(director.lastError).toBeNull();
    expect(director.backgroundSessionStatuses['dir_BG_A']).toBe('running');
    expect(director.backgroundRunningCount).toBe(1);
    expect(handledChoreos).toEqual(['navigate']);

    // 心跳防 seq_conflict：先正常发送一次，再改页面摘要触发防抖，此时立即触发 heartbeatOnly 必须递增 seq 发送新内容而非复用旧 seq
    const sentSeqs: number[] = [];
    vi.spyOn(directorApi, 'sendBeacon').mockImplementation(async (body) => {
      sentSeqs.push(body.beacon.workspace!.seq);
      return { receivedAt: '2026-12-13T00:00:05Z', accepted: true };
    });

    await director.sendImmediateBeaconSync();
    await director.sendImmediateBeaconSync({ heartbeatOnly: true });
    // 内容未变：同 seq 复用
    expect(sentSeqs[1]).toBe(sentSeqs[0]);

    // 修改摘要并挂起防抖后立刻心跳：必须递增 seq
    telemetry.setPageContextSummary('新草稿内容');
    director.scheduleBeaconSync();
    await director.sendImmediateBeaconSync({ heartbeatOnly: true });
    expect(sentSeqs[2]).toBeGreaterThan(sentSeqs[1]!);
  });

  it('G07：按作用域会话记忆互不覆盖，单飞建会话防重且即时快照 seq 单调递增', async () => {
    const telemetry = useTelemetryStore();
    const director = useDirectorStore();

    // 1) 按作用域持久化互不干扰
    writeSavedSessionIdForScope({ scope: 'global', projectId: null }, 'dir_G_SAVED');
    writeSavedSessionIdForScope({ scope: 'project', projectId: 'prj_A01' }, 'dir_A_SAVED');
    writeSavedSessionIdForScope({ scope: 'project', projectId: 'prj_B01' }, 'dir_B_SAVED');
    expect(readSavedSessionIdForScope({ scope: 'global', projectId: null })).toBe('dir_G_SAVED');
    expect(readSavedSessionIdForScope({ scope: 'project', projectId: 'prj_A01' })).toBe('dir_A_SAVED');
    expect(readSavedSessionIdForScope({ scope: 'project', projectId: 'prj_B01' })).toBe('dir_B_SAVED');
    clearSavedSessionIdEverywhere('dir_A_SAVED');
    expect(readSavedSessionIdForScope({ scope: 'project', projectId: 'prj_A01' })).toBeNull();
    expect(readSavedSessionIdForScope({ scope: 'global', projectId: null })).toBe('dir_G_SAVED');

    // 2) 单飞建会话防重：并发双击只发起一次 POST
    const sesG = makeGlobalSession('dir_G_SINGLE');
    let resolveCreate!: (val: DirectorSessionDetail) => void;
    const createSpy = vi.spyOn(directorApi, 'createGlobalSession').mockImplementation(
      () => new Promise<DirectorSessionDetail>((r) => { resolveCreate = r; }),
    );
    vi.spyOn(directorApi, 'listAllSessions').mockResolvedValue([toSummary(sesG)]);
    vi.spyOn(directorApi, 'listGlobalSessions').mockResolvedValue([toSummary(sesG)]);

    const p1 = director.createSession({ scope: 'global', projectId: null });
    const p2 = director.createSession({ scope: 'global', projectId: null });
    resolveCreate(sesG);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(r1.id).toBe(sesG.id);
    expect(r2.id).toBe(sesG.id);

    // 3) buildImmediateBeaconSnapshot 严格单调递增
    const s1 = telemetry.buildImmediateBeaconSnapshot().workspace!.seq;
    const s2 = telemetry.buildImmediateBeaconSnapshot().workspace!.seq;
    expect(s2).toBe(s1 + 1);
  });
});
