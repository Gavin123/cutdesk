import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiRequest } from '../src/api/http.js';
import { useCanvasStore } from '../src/stores/canvas.store.js';
import { useDirectorStore } from '../src/stores/director.store.js';
import { useTelemetryStore } from '../src/stores/telemetry.store.js';

interface CapturedFetchCall {
  url: string;
  method: string;
  rawBody: string | undefined;
}

describe('P0-1 / P1-5 前端 HTTP 序列化契约与 Store SSE 隔离回归', () => {
  const capturedCalls: CapturedFetchCall[] = [];
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    setActivePinia(createPinia());
    capturedCalls.length = 0;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const rawBody = typeof init?.body === 'string' ? init.body : undefined;
      capturedCalls.push({ url, method, rawBody });

      // 返回各接口最小合法 ApiResponse<T> 信封
      let data: unknown = {};
      if (url.includes('/api/v1/director/sessions') && method === 'POST' && !url.includes('/messages') && !url.includes('/approve')) {
        data = {
          id: 'dir_01TEST',
          projectId: 'prj_01A',
          title: '测试会话',
          status: 'idle',
          unlockedToolsets: [],
          activeSkillIds: [],
          activeBatchId: null,
          hasPendingApproval: false,
          turnCount: 0,
          checkpointSummary: null,
          pendingApproval: null,
          transcript: { schemaVersion: 1, turns: [] },
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        };
      } else if (url.includes('/api/v1/director/sessions?')) {
        data = [];
      } else if (url.includes('/messages')) {
        data = {
          mode: 'prompt',
          detail: {
            id: 'dir_01TEST',
            projectId: 'prj_01A',
            title: '测试会话',
            status: 'idle',
            unlockedToolsets: [],
            activeSkillIds: [],
            activeBatchId: null,
            hasPendingApproval: false,
            turnCount: 2,
            checkpointSummary: null,
            pendingApproval: null,
            transcript: { schemaVersion: 1, turns: [] },
            createdAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:00:00Z',
          },
        };
      } else if (url.includes('/approve')) {
        data = {
          id: 'dir_01TEST',
          projectId: 'prj_01A',
          title: '测试会话',
          status: 'watching_batch',
          unlockedToolsets: [],
          activeSkillIds: [],
          activeBatchId: 'bat_01',
          hasPendingApproval: false,
          turnCount: 3,
          checkpointSummary: null,
          pendingApproval: null,
          transcript: { schemaVersion: 1, turns: [] },
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        };
      } else if (url.includes('/api/v1/director/memories')) {
        data = {
          id: 'mem_01',
          projectId: 'prj_01A',
          category: 'style_decree',
          content: '青橙色调',
          source: 'user',
          enabled: true,
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        };
      } else if (url.includes('/api/v1/director/checklist')) {
        data = { id: 'chk_01', projectId: 'prj_01A', episodeId: null, directorSessionId: null, items: [], updatedAt: '2026-01-01T00:00:00Z' };
      } else if (url.includes('/canvas/sync-projections')) {
        data = { createdCount: 3 };
      } else if (url.includes('/canvas/nodes') && method === 'POST' && !url.includes('/generate')) {
        data = {
          output: {
            id: 'cnv_01',
            projectId: 'prj_01A',
            episodeId: 'ep_01',
            nodeKind: 'freeform',
            refEntityType: null,
            refEntityId: null,
            x: 100,
            y: 100,
            width: 300,
            collapsed: false,
            freeformPayload: { title: '测试', prompt: '测试', modality: 'image', takeIds: [], notes: '' },
            createdAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:00:00Z',
          },
        };
      } else if (url.includes('/canvas') && method === 'GET') {
        data = { nodes: [], edges: [], freeformTakesByNodeId: {} };
      }

      return new Response(JSON.stringify({ ok: true, data }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('apiRequest 遇到误传的 JSON.stringify 字符串 body 必须 Fail-Fast 抛错', async () => {
    await expect(
      apiRequest('/api/v1/test', {
        method: 'POST',
        body: JSON.stringify({ projectId: 'prj_01' }) as unknown as object,
      }),
    ).rejects.toThrow(/禁止传入已序列化的字符串/);
  });

  it('director.store 与 canvas.store 全部写请求发出的 body 均为单层 JSON 对象（零双重 stringify）', async () => {
    const director = useDirectorStore();
    const canvas = useCanvasStore();

    await director.createSession('prj_01A', '单层编码测试');
    await director.sendMessage('prj_01A', '请审阅第 1 集分镜');
    await director.resolveApproval({ approved: true, selectedItemIds: ['sht_01'] });
    await director.addMemory('prj_01A', 'style_decree', '青橙色调');
    await director.toggleMemory('mem_01', false);
    await director.saveChecklist('prj_01A', [{ id: 't1', title: '审片', status: 'pending' }]);

    await canvas.syncProjections('prj_01A', 'ep_01');
    await canvas.createFreeformNode({ projectId: 'prj_01A', episodeId: 'ep_01', title: '实验', prompt: '雨夜特写' });
    await canvas.moveNode('cnv_01', 120, 240);
    await canvas.updateFreeformNode('cnv_01', { prompt: '更新提示词' });
    await canvas.createEdge('cnv_01', 'cnv_02', '参考');
    await canvas.generateFreeform('cnv_01', '雨夜特写', ['prv_01', 'prv_02']);
    await canvas.promoteTakeToShot('tak_01', 'sht_01');

    const writeCalls = capturedCalls.filter((c) => c.method !== 'GET' && c.rawBody !== undefined);
    expect(writeCalls.length).toBeGreaterThanOrEqual(12);

    for (const call of writeCalls) {
      const parsed: unknown = JSON.parse(call.rawBody!);
      expect(typeof parsed).toBe('object');
      expect(parsed).not.toBeNull();
      expect(Array.isArray(parsed)).toBe(false);
    }
  });

  it('director.store SSE 严格隔离空会话与跨项目 proposed_diff，防止串态', () => {
    const telemetry = useTelemetryStore();
    const director = useDirectorStore();
    telemetry.setActiveProject('prj_CURRENT');
    telemetry.activeEpisodeId = 'ep_01';

    // activeSession === null 时，会话事件不得误改 status / streamingText
    director.applySseEventsBatch([
      {
        id: '1',
        timestamp: '2026-01-01T00:00:00Z',
        payload: { type: 'director.turn_start', sessionId: 'dir_OTHER', turnId: 'trn_1' },
      },
      {
        id: '2',
        timestamp: '2026-01-01T00:00:00Z',
        payload: { type: 'director.text_delta', sessionId: 'dir_OTHER', turnId: 'trn_1', delta: '串台文本' },
      },
      // 跨项目 proposed_diff 必须被过滤
      {
        id: '3',
        timestamp: '2026-01-01T00:00:00Z',
        payload: {
          type: 'director.proposed_diff',
          sessionId: 'dir_OTHER',
          diff: {
            id: 'dif_OTHER',
            projectId: 'prj_OTHER',
            directorSessionId: 'dir_OTHER',
            entityType: 'shot',
            entityId: 'sht_99',
            baseRevision: 0,
            beforePayload: {},
            proposedPayload: {},
            rationale: '不应串入',
            status: 'pending',
            createdAt: '2026-01-01T00:00:00Z',
          },
        },
      },
      // 当前项目 proposed_diff 正常接收
      {
        id: '4',
        timestamp: '2026-01-01T00:00:00Z',
        payload: {
          type: 'director.proposed_diff',
          sessionId: 'dir_CURR',
          diff: {
            id: 'dif_CURR',
            projectId: 'prj_CURRENT',
            directorSessionId: 'dir_CURR',
            entityType: 'shot',
            entityId: 'sht_01',
            baseRevision: 0,
            beforePayload: {},
            proposedPayload: {},
            rationale: '当前项目建议卡',
            status: 'pending',
            createdAt: '2026-01-01T00:00:00Z',
          },
        },
      },
    ]);

    expect(director.status).toBe('idle');
    expect(director.streamingText).toBe('');
    expect(director.pendingDiffs.map((d) => d.id)).toEqual(['dif_CURR']);

    // 停留在首页/设置页（无活跃剧目）时，后台剧目的 proposed_diff 不得误推入
    telemetry.setActiveProject(null);
    director.applySseEventsBatch([
      {
        id: '5',
        timestamp: '2026-01-01T00:00:00Z',
        payload: {
          type: 'director.proposed_diff',
          sessionId: 'dir_BG',
          diff: {
            id: 'dif_BG',
            projectId: 'prj_BG',
            directorSessionId: 'dir_BG',
            entityType: 'shot',
            entityId: 'sht_88',
            baseRevision: 0,
            beforePayload: {},
            proposedPayload: {},
            rationale: '首页时不应串入',
            status: 'pending',
            createdAt: '2026-01-01T00:00:00Z',
          },
        },
      },
    ]);
    expect(director.pendingDiffs.map((d) => d.id)).toEqual(['dif_CURR']);
  });
});
