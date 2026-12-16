import type {
  Asset,
  CanonicalTurnRecord,
  CutDeskSseEvent,
  DirectorAttachmentRef,
  DirectorNextAction,
  DirectorQuestionCard,
  DirectorRichMediaItem,
  DirectorSessionDetail,
} from '@cutdesk/shared';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SUBSCRIBED_EVENT_TYPES } from '../src/api/sse.js';
import {
  directorApi,
  adoptDirectorMedia,
  postDirectorMessage,
  uploadDirectorAttachment,
} from '../src/features/director/director-api.js';
import {
  buildDynamicEmptyPrompts,
  buildFeedBlocks,
} from '../src/features/director/director-feed-utils.js';
import { mergeDirectorRichMedia } from '../src/stores/director-sse-handler.js';
import { useTelemetryStore } from '../src/stores/telemetry.store.js';
import { useDirectorStore } from '../src/stores/director.store.js';

function makeSessionDetail(id = 'dir_01V2TEST', projectId = 'prj_01V2PROJ'): Extract<DirectorSessionDetail, { scope: 'project' }> {
  return {
    scope: 'project',
    id,
    projectId,
    projectTitle: '雨夜悬案',
    title: '导演 2.0 测试会话',
    status: 'idle',
    unlockedToolsets: [],
    activeSkillIds: [],
    activeBatchId: null,
    hasPendingApproval: false,
    turnCount: 0,
    checkpointSummary: null,
    pendingApproval: null,
    transcript: { schemaVersion: 1, turns: [] },
    createdAt: '2026-12-11T00:00:00.000Z',
    updatedAt: '2026-12-11T00:00:00.000Z',
  };
}

function makeCharacterAsset(overrides: Partial<Asset> = {}): Asset {
  return {
    id: 'ast_01HERO',
    projectId: 'prj_01V2PROJ',
    assetType: 'character',
    name: '沈砚',
    semanticTag: '沈砚',
    continuityBrief: '冷峻古风捕快',
    portraitGenPrompt: '',
    identityPortraitMediaId: null,
    portraitEpoch: 0,
    voiceBinding: null,
    meta: {},
    revision: 0,
    createdAt: '2026-12-11T00:00:00.000Z',
    updatedAt: '2026-12-11T00:00:00.000Z',
    ...overrides,
  };
}

function installMemoryLocalStorage(): void {
  const storage = new Map<string, string>();
  vi.stubGlobal('window', {
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, val: string) => {
        storage.set(key, val);
      },
      removeItem: (key: string) => {
        storage.delete(key);
      },
    },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  });
}

describe('AI 总导演 2.0：结果优先模式、等比骨架原位替换、决策卡与跟进建议', () => {
  beforeEach(() => {
    installMemoryLocalStorage();
    setActivePinia(createPinia());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('切换项目后发送至当前工坊，并丢弃迟到的旧会话响应', async () => {
    const store = useDirectorStore();
    const telemetry = useTelemetryStore();
    const old = makeSessionDetail();
    store.activeSession = old;
    const next = makeSessionDetail('dir_NEXT01', 'prj_NEXT01');
    let finishLoading!: (session: DirectorSessionDetail) => void;
    const pending = new Promise<DirectorSessionDetail>(resolve => { finishLoading = resolve; });
    vi.spyOn(directorApi, 'getSession').mockReturnValue(pending);
    const loading = store.selectSession(old.id);
    telemetry.setActiveProject(next.projectId);
    telemetry.surface = 'writer';
    telemetry.setFormSummary('灵感：雪夜');
    vi.spyOn(directorApi, 'createSession').mockResolvedValue(next);
    vi.spyOn(directorApi, 'listAllSessions').mockResolvedValue([]);
    vi.spyOn(directorApi, 'listProjectSessions').mockResolvedValue([]);
    const sent = vi.spyOn(directorApi, 'sendMessage').mockResolvedValue({ mode: 'prompt', detail: next });
    await store.sendMessage('看看当前灵感');
    finishLoading(old);
    await loading;
    expect(store.activeSession?.id).toBe(next.id);
    expect(sent).toHaveBeenCalledWith(next.id, expect.objectContaining({
      beacon: expect.objectContaining({ surface: 'writer', formSummary: '灵感：雪夜' }),
    }));
  });

  it('showProcessDetails 默认为 false，toggleProcessDetails 切换并持久化到 localStorage', () => {
    const store = useDirectorStore();
    expect(store.showProcessDetails).toBe(false);
    expect(window.localStorage.getItem('cutdesk:director-show-process')).toBeNull();

    store.toggleProcessDetails();
    expect(store.showProcessDetails).toBe(true);
    expect(window.localStorage.getItem('cutdesk:director-show-process')).toBe('true');

    // 重建 Pinia 实例验证重新加载后自动还原持久化状态
    setActivePinia(createPinia());
    const reloaded = useDirectorStore();
    expect(reloaded.showProcessDetails).toBe(true);

    reloaded.toggleProcessDetails();
    expect(reloaded.showProcessDetails).toBe(false);
    expect(window.localStorage.getItem('cutdesk:director-show-process')).toBe('false');
  });

  it('director.rich_media 同 id 从 processing 原位替换为 completed，不改数组下标且不误合并并发占位', () => {
    const slotA: DirectorRichMediaItem = {
      id: 'rm_slot_a',
      kind: 'image',
      url: 'pending://slot',
      label: '雨夜概念图 A',
      aspectRatio: '16:9',
      status: 'processing',
    };
    const slotB: DirectorRichMediaItem = {
      id: 'rm_slot_b',
      kind: 'image',
      url: 'pending://slot',
      label: '雨夜概念图 B',
      aspectRatio: '9:16',
      status: 'processing',
    };

    // 两张并发 processing 占位即使占位 url 相同也必须保留各自槽位
    const afterPlaceholders = mergeDirectorRichMedia([], [slotA, slotB]);
    expect(afterPlaceholders).toHaveLength(2);
    expect(afterPlaceholders.map((m) => m.id)).toEqual(['rm_slot_a', 'rm_slot_b']);

    // 第 1 张先完成，必须严格留在下标 0，不重复也不跑到末尾
    const completedA: DirectorRichMediaItem = {
      ...slotA,
      url: '/api/v1/media/med_01A/preview',
      thumbUrl: '/api/v1/media/med_01A/thumb',
      mediaFileId: 'med_01A',
      status: 'completed',
    };
    const afterCompleteA = mergeDirectorRichMedia(afterPlaceholders, [completedA]);
    expect(afterCompleteA).toHaveLength(2);
    expect(afterCompleteA[0]!.id).toBe('rm_slot_a');
    expect(afterCompleteA[0]!.status).toBe('completed');
    expect(afterCompleteA[0]!.mediaFileId).toBe('med_01A');
    expect(afterCompleteA[1]!.id).toBe('rm_slot_b');
    expect(afterCompleteA[1]!.status).toBe('processing');
  });

  it('SSE 正确写入 director.question 与 director.next_actions，并在 turn_start 时清空', () => {
    const store = useDirectorStore();
    store.activeSession = makeSessionDetail('dir_01INTERACTIVE');

    const questionCard: DirectorQuestionCard = {
      questionId: 'q_style_1',
      title: '确认美术风格方向',
      question: '本剧雨夜开场偏好哪种光影氛围？',
      options: [
        { id: 'opt_1', label: '冷青霓虹雨夜', value: 'cold_neon', description: '高对比冷暖反差' },
        { id: 'opt_2', label: '水墨暗调悬疑', value: 'ink_noir', description: '低饱和东方质感' },
      ],
      allowCustomInput: true,
    };
    const nextActions: DirectorNextAction[] = [
      { id: 'na_1', label: '生成主角主定妆', prompt: '请为主角生成主定妆图', kind: 'media' },
      { id: 'na_2', label: '检查分镜一致性', prompt: '检查当前集分镜一致性', kind: 'audit' },
    ];

    const events: CutDeskSseEvent[] = [
      {
        id: 'e_q',
        timestamp: '2026-12-11T02:00:00.000Z',
        payload: {
          type: 'director.question',
          sessionId: 'dir_01INTERACTIVE',
          turnId: 't_1',
          card: questionCard,
        },
      },
      {
        id: 'e_na',
        timestamp: '2026-12-11T02:00:01.000Z',
        payload: {
          type: 'director.next_actions',
          sessionId: 'dir_01INTERACTIVE',
          turnId: 't_1',
          actions: nextActions,
        },
      },
    ];

    store.applySseEventsBatch(events);
    expect(store.liveQuestionCard?.questionId).toBe('q_style_1');
    expect(store.liveNextActions).toHaveLength(2);
    expect(store.liveNextActions[0]!.label).toBe('生成主角主定妆');

    // 新一轮 turn_start 自动清空 liveQuestionCard、liveNextActions、liveRichMedia
    store.applySseEventsBatch([
      {
        id: 'e_start',
        timestamp: '2026-12-11T02:00:05.000Z',
        payload: { type: 'director.turn_start', sessionId: 'dir_01INTERACTIVE', turnId: 't_2' },
      },
    ]);
    expect(store.liveQuestionCard).toBeNull();
    expect(store.liveNextActions).toEqual([]);
    expect(store.liveRichMedia).toEqual([]);
  });

  it('buildFeedBlocks 正确水合用户 attachments、assistant question_card 与 next_actions', () => {
    const attachment: DirectorAttachmentRef = {
      id: 'att_01REF',
      mediaFileId: 'med_01REF',
      url: '/api/v1/media/med_01REF/preview',
      thumbUrl: '/api/v1/media/med_01REF/thumb',
      label: '参考雨夜街景',
      source: 'upload',
    };
    const qCard: DirectorQuestionCard = {
      questionId: 'q_cast_1',
      title: '确认主角年龄感',
      question: '主角更偏向青年还是熟男气质？',
      allowCustomInput: true,
    };
    const actions: DirectorNextAction[] = [
      { id: 'act_1', label: '继续拆第 1 集分镜', prompt: '请拆解第 1 集分镜', kind: 'create' },
    ];

    const turns: CanonicalTurnRecord[] = [
      {
        turnId: 'u_1',
        turnIndex: 0,
        role: 'user',
        parts: [
          { kind: 'text', text: '参考这张氛围图给主角定妆' },
          { kind: 'attachments', items: [attachment] },
        ],
        createdAt: '2026-12-11T03:00:00.000Z',
      },
      {
        turnId: 'a_1',
        turnIndex: 1,
        role: 'assistant',
        parts: [
          { kind: 'text', text: '已收到参考图，请先确认主角气质方向。' },
          { kind: 'question_card', card: qCard },
          { kind: 'next_actions', actions },
        ],
        createdAt: '2026-12-11T03:00:02.000Z',
      },
    ];

    const blocks = buildFeedBlocks(turns, () => null, () => null);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]!.role).toBe('user');
    expect(blocks[0]!.attachments).toHaveLength(1);
    expect(blocks[0]!.attachments[0]!.id).toBe('att_01REF');
    expect(blocks[1]!.questionCards).toHaveLength(1);
    expect(blocks[1]!.questionCards[0]!.questionId).toBe('q_cast_1');
    expect(blocks[1]!.nextActions).toHaveLength(1);
    expect(blocks[1]!.nextActions[0]!.prompt).toBe('请拆解第 1 集分镜');
  });

  it('director-api 精确透传 attachments 并按后端返回结构映射 adoptDirectorMedia', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);

    // 1. adoptDirectorMedia (canvas -> nodeId -> entityId + route)
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          data: {
            target: 'canvas',
            nodeId: 'cn_01NODE',
            takeId: 'tak_01',
            mediaFileId: 'med_01',
            route: '/canvas/prj_01V2PROJ',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const canvasRes = await adoptDirectorMedia({
      projectId: 'prj_01V2PROJ',
      mediaFileId: 'med_01',
      target: 'canvas',
      label: '概念图',
    });
    expect(canvasRes).toEqual({
      target: 'canvas',
      entityId: 'cn_01NODE',
      route: '/canvas/prj_01V2PROJ',
    });

    // 2. uploadDirectorAttachment
    const mockAttachment: DirectorAttachmentRef = {
      id: 'att_med_02',
      mediaFileId: 'med_02',
      url: '/api/v1/media/med_02/preview',
      thumbUrl: '/api/v1/media/med_02/thumb',
      label: 'ref.png',
      mimeType: 'image/png',
      source: 'paste',
    };
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, data: mockAttachment }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const uploaded = await uploadDirectorAttachment('dir_01V2TEST', {
      projectId: 'prj_01V2PROJ',
      dataBase64: 'aGVsbG8=',
      mimeType: 'image/png',
      source: 'paste',
    });
    expect(uploaded.id).toBe('att_med_02');

    // 3. postDirectorMessage 透传 attachments 与 store.sendMessage 乐观上屏携带 attachments
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ ok: true, data: { mode: 'prompt', detail: makeSessionDetail('dir_01V2TEST') } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    await postDirectorMessage('dir_01V2TEST', '按参考图出图', [mockAttachment]);
    const sentBody = JSON.parse(String(fetchMock.mock.calls[2]![1]!.body));
    expect(sentBody.text).toBe('按参考图出图');
    expect(sentBody.attachments).toHaveLength(1);
    expect(sentBody.attachments[0].id).toBe('att_med_02');

    // 4. store.sendMessage(content, attachments) 简洁重载乐观上屏携带 attachments
    const telemetry = useTelemetryStore();
    telemetry.setActiveProject('prj_01V2PROJ');
    const store = useDirectorStore();
    store.activeSession = makeSessionDetail('dir_01V2TEST');
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ ok: true, data: { mode: 'prompt', detail: { ...makeSessionDetail('dir_01V2TEST'), status: 'running' } } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
    await store.sendMessage('按这张垫图继续细化', [mockAttachment]);
    const optimisticParts = store.activeSession.transcript.turns[0]!.parts;
    expect(optimisticParts.some((p) => p.kind === 'attachments' && p.items[0]!.id === 'att_med_02')).toBe(true);
  });

  it('buildDynamicEmptyPrompts 根据真实项目缺口动态生成 3 条精准开场建议', () => {
    const emptyPrompts = buildDynamicEmptyPrompts({
      surface: 'pipeline',
      projectTitle: null,
      characterAssets: [],
      allAssetsCount: 0,
      shotsCount: 0,
      episodesCount: 0,
    });
    expect(emptyPrompts).toHaveLength(3);
    expect(emptyPrompts[0]!.title).toContain('古风悬疑短剧');

    const gapPrompts = buildDynamicEmptyPrompts({
      surface: 'pipeline',
      projectTitle: '雨夜悬案',
      characterAssets: [makeCharacterAsset({ name: '沈砚', identityPortraitMediaId: null, voiceBinding: null })],
      allAssetsCount: 1,
      shotsCount: 6,
      episodesCount: 1,
    });
    expect(gapPrompts).toHaveLength(3);
    expect(gapPrompts.some((p) => p.title.includes('定妆与配音缺口'))).toBe(true);
    expect(gapPrompts.some((p) => p.title.includes('沈砚'))).toBe(true);
    expect(gapPrompts.some((p) => p.desc.includes('6 个分镜'))).toBe(true);
  });

  it('SUBSCRIBED_EVENT_TYPES 必须订阅 director.rich_media / director.question / director.next_actions（防骨架预占事件丢失）', () => {
    expect(SUBSCRIBED_EVENT_TYPES).toContain('director.rich_media');
    expect(SUBSCRIBED_EVENT_TYPES).toContain('director.question');
    expect(SUBSCRIBED_EVENT_TYPES).toContain('director.next_actions');
  });

  it('abortCurrent 后立即静音残余 SSE（不重回 running、不弹红框错误），新发消息后恢复', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
    const store = useDirectorStore();
    store.activeSession = makeSessionDetail('dir_01ABORT');
    store.status = 'running';

    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, data: makeSessionDetail('dir_01ABORT') }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, data: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, data: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

    await store.abortCurrent();
    expect(store.status).toBe('idle');
    expect(store.lastError).toBeNull();

    // 模拟后端延迟到达的残余 turn_start / text_delta / error，必须全部静音忽略
    store.applySseEventsBatch([
      {
        id: 'late_1',
        timestamp: '2026-12-11T04:00:01.000Z',
        payload: { type: 'director.turn_start', sessionId: 'dir_01ABORT', turnId: 'trn_old' },
      },
      {
        id: 'late_2',
        timestamp: '2026-12-11T04:00:01.100Z',
        payload: { type: 'director.text_delta', sessionId: 'dir_01ABORT', turnId: 'trn_old', delta: '残余文本' },
      },
      {
        id: 'late_3',
        timestamp: '2026-12-11T04:00:01.200Z',
        payload: { type: 'director.error', sessionId: 'dir_01ABORT', code: 'INTERNAL_ERROR', message: 'aborted' },
      },
    ]);
    expect(store.status).toBe('idle');
    expect(store.streamingText).toBe('');
    expect(store.lastError).toBeNull();
  });
});
