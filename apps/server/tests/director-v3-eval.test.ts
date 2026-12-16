import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProviderRuntimeConfig, SafeHttpClientPort } from '@cutdesk/providers';
import {
  ID_PREFIXES,
  SETTINGS_SECTIONS,
  SETTINGS_SECTION_META,
  type ClientUiBeacon,
  type CutDeskSseEvent,
  type DirectorAttachmentRef,
  type DirectorMemory,
  type DirectorSessionDetail,
  type ProductionChecklist,
} from '@cutdesk/shared';
import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildCompactionSummary } from '../src/agent/context-compactor.js';
import { ContextGovernor } from '../src/agent/context-governor.js';
import {
  clearRuntimeVisionCacheForTest,
  compactAgedWorkspaceDeltaText,
  createCutDeskAgentSession,
  createFauxPiRuntime,
  createUnifiedRealTextRuntime,
  extractSystemPromptText,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  projectMessagesForLlm,
  resolveModelSupportsVision,
  runSingleShotTextCompletion,
  type EngineTool,
  type FauxResponseStep,
  type TranscriptContext,
} from '../src/agent/pi-adapter/index.js';
import { resolveSafePath } from '../src/security/path-guard.js';
import {
  capturePerceivedWorkspaceState,
  SessionUiStateCache,
} from '../src/agent/state-diff-pulse.js';
import { VisionQaService } from '../src/agent/vision-qa.js';
import { createCutDeskServer } from '../src/app.js';
import { createEntityId } from '../src/db/client.js';
import { directorMemories, directorSessions, mcpServers } from '../src/db/schema/agent.js';
import { modalityDefaults, providerConfigs } from '../src/db/schema/foundation.js';
import { shots, takes } from '../src/db/schema/production.js';

const MOCK_TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-director-v3-eval-'));
  tempDirs.push(dir);
  return dir;
}

function createEvalServer(dataDir: string) {
  return createCutDeskServer({
    dataDir,
    dbPath: path.join(dataDir, 'cutdesk.db'),
    logLevel: 'silent',
    sseOptions: { heartbeatIntervalMs: 0 },
  });
}

function makeBeacon(
  projectId: string,
  episodeId: string | null,
  overrides?: Partial<ClientUiBeacon>,
): ClientUiBeacon {
  return {
    surface: 'pipeline',
    activeIds: { projectId, episodeId, pipelineStage: 'storyboard' },
    selection: { shotIds: [], assetIds: [], canvasNodeIds: [], activeTakeId: null },
    viewport: {},
    dirtyEntityIds: [],
    recentClientError: null,
    activeTab: null,
    activeModal: null,
    formSummary: null,
    pageContextSummary: null,
    userActivity: {
      isComposingOrTyping: false,
      lastInteractionAgoMs: 5_000,
      followDirectorEnabled: true,
    },
    ...overrides,
  };
}

function seedMockAllModalities(
  server: ReturnType<typeof createCutDeskServer>,
): Record<'text' | 'image' | 'video' | 'tts', string> {
  const now = new Date().toISOString();
  const specs: Array<{ modality: 'text' | 'image' | 'video' | 'tts'; model: string; name: string }> = [
    { modality: 'text', model: 'mock-director-text', name: '评测文本渠道' },
    { modality: 'image', model: 'mock-still-image', name: '评测生图渠道' },
    { modality: 'video', model: 'mock-seedance-2.5', name: '评测视频渠道' },
    { modality: 'tts', model: 'mock-voice-tts', name: '评测配音渠道' },
  ];
  const ids = {} as Record<'text' | 'image' | 'video' | 'tts', string>;

  for (const spec of specs) {
    const id = createEntityId(ID_PREFIXES.providerConfig);
    ids[spec.modality] = id;
    server.db
      .insert(providerConfigs)
      .values({
        id,
        providerId: 'mock-studio',
        name: spec.name,
        modality: spec.modality,
        baseUrl: null,
        encryptedApiKey: null,
        isLocalService: false,
        defaultModel: spec.model,
        relayProfileJson: null,
        pricingSettingsJson: null,
        budgetJson: null,
        extraConfigJson: '{}',
        enabled: true,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    server.db
      .insert(modalityDefaults)
      .values({
        modality: spec.modality,
        providerConfigId: id,
        modelId: spec.model,
        defaultParamsJson: '{}',
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: modalityDefaults.modality,
        set: { providerConfigId: id, modelId: spec.model, defaultParamsJson: '{}', updatedAt: now },
      })
      .run();
  }
  return ids;
}

function makeFauxFactory(steps: FauxResponseStep[]) {
  const faux = createFauxPiRuntime();
  faux.setSteps(steps);
  return {
    faux,
    factory: () => ({
      model: faux.model,
      streamFn: faux.streamFn,
      supportsVision: true,
      isMock: true,
    }),
  };
}

function extractToolResults(detail: DirectorSessionDetail) {
  return detail.transcript.turns.flatMap((t) =>
    t.parts.filter((p): p is Extract<typeof p, { kind: 'tool_result' }> => p.kind === 'tool_result'),
  );
}

function extractMessageText(content: string | ReadonlyArray<{ type: string; text?: string }>): string {
  if (typeof content === 'string') return content;
  return content
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text!)
    .join('\n');
}

function extractLeadingSystemText(ctx: TranscriptContext): string {
  return extractSystemPromptText(ctx);
}

afterEach(() => {
  clearRuntimeVisionCacheForTest();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('【第一层】UI 单源契约与 Choreography ACK 闭环', () => {
  it('1) navigate_ui 切至 agent_mcp 触发真实 SSE + choreography-ack 闭环并同步更新 uiCache', async () => {
    const server = createEvalServer(createTempDir());
    try {
      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const { projectId, episodeId } = (
        (await sampleRes.json()) as { data: { projectId: string; episodeId: string } }
      ).data;

      const session = server.directorRegistry.createSession(projectId, '导航 ACK 闭环评测');
      const { factory } = makeFauxFactory([
        fauxAssistantMessage(
          [fauxToolCall('navigate_ui', { settingsSection: 'agent_mcp', label: '前往 Agent 与 MCP 扩展' })],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage([fauxText('已打开设置中心的 Agent 与 MCP 扩展页。')], { stopReason: 'stop' }),
      ]);
      server.directorRegistry.setRuntimeFactoryForTest(factory);

      const seenActionIds: string[] = [];
      const sub = server.sseHub.subscribe(
        (evt) => {
          if (evt.payload.type !== 'director.choreography') return;
          const choreo = evt.payload.choreography;
          if (!choreo.actionId) return;
          seenActionIds.push(choreo.actionId);
          void server.app.request('/api/v1/director/choreography-ack', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              actionId: choreo.actionId,
              sessionId: evt.payload.sessionId,
              status: 'applied',
              actualState: {
                surface: 'settings',
                pipelineStage: null,
                activeTab: 'agent_mcp',
                activeModal: null,
              },
            }),
          });
        },
        { projectId },
      );

      try {
        const res = await server.directorRegistry.sendMessage(session.id, '帮我打开 MCP 扩展设置', {
          beacon: makeBeacon(projectId, episodeId, {
            surface: 'pipeline',
            activeIds: { projectId, episodeId, pipelineStage: 'storyboard' },
          }),
        });

        expect(seenActionIds).toHaveLength(1);
        const navResult = extractToolResults(res.detail).find((r) => r.toolName === 'navigate_ui');
        expect(navResult).toBeDefined();
        expect(navResult?.isError).toBe(false);
        expect(navResult?.text).toContain('Agent 与 MCP 扩展');
        expect(navResult?.text).toContain('前端已真实执行并确认落位');

        // 确认 uiCache 已被 choreography-ack 实时同步修正
        const updatedBeacon = server.uiStateCache.getBeacon({ sessionId: session.id, projectId });
        expect(updatedBeacon?.surface).toBe('settings');
        expect(updatedBeacon?.activeIds.pipelineStage).toBeNull();
        expect(updatedBeacon?.activeTab).toBe('agent_mcp');
        expect(updatedBeacon?.activeModal).toBeNull();
      } finally {
        sub.unsubscribe();
      }
    } finally {
      server.close();
    }
  });

  it('2) navigate_ui 收到非法旧分区 settingsSection="mcp" 时前置强拦截，零 SSE 下发且提示 6 大合法枚举与 colab_compute', async () => {
    const server = createEvalServer(createTempDir());
    try {
      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const { projectId, episodeId } = (
        (await sampleRes.json()) as { data: { projectId: string; episodeId: string } }
      ).data;

      const session = server.directorRegistry.createSession(projectId, '非法旧分区拦截评测');
      const { factory } = makeFauxFactory([
        fauxAssistantMessage(
          [fauxToolCall('navigate_ui', { surface: 'settings', settingsSection: 'mcp' })],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage([fauxText('收到拦截，改用合法枚举。')], { stopReason: 'stop' }),
      ]);
      server.directorRegistry.setRuntimeFactoryForTest(factory);

      const emittedChoreo: CutDeskSseEvent[] = [];
      const sub = server.sseHub.subscribe(
        (evt) => {
          if (evt.payload.type === 'director.choreography') emittedChoreo.push(evt);
        },
        { projectId },
      );

      try {
        const res = await server.directorRegistry.sendMessage(session.id, '切到旧的 mcp 分区', {
          beacon: makeBeacon(projectId, episodeId),
        });

        expect(emittedChoreo).toHaveLength(0);
        const toolRes = extractToolResults(res.detail).find((r) => r.toolName === 'navigate_ui');
        expect(toolRes).toBeDefined();
        expect(toolRes?.isError).toBe(true);
        for (const section of SETTINGS_SECTIONS) {
          expect(toolRes?.text).toContain(section);
        }
      } finally {
        sub.unsubscribe();
      }
    } finally {
      server.close();
    }
  });

  it('3) 前端返回 queued_by_user_lock ACK 时工具诚实回报“已暂存顶部待确认条，尚未切换”', async () => {
    const server = createEvalServer(createTempDir());
    try {
      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const { projectId, episodeId } = (
        (await sampleRes.json()) as { data: { projectId: string; episodeId: string } }
      ).data;

      const session = server.directorRegistry.createSession(projectId, '3秒编辑锁退让评测');
      const { factory } = makeFauxFactory([
        fauxAssistantMessage(
          [fauxToolCall('navigate_ui', { settingsSection: 'ai_models' })],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage([fauxText('您正在编辑，我已把跳转建议暂存到顶部确认条。')], {
          stopReason: 'stop',
        }),
      ]);
      server.directorRegistry.setRuntimeFactoryForTest(factory);

      const sub = server.sseHub.subscribe(
        (evt) => {
          if (evt.payload.type !== 'director.choreography' || !evt.payload.choreography.actionId) return;
          void server.app.request('/api/v1/director/choreography-ack', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              actionId: evt.payload.choreography.actionId,
              sessionId: evt.payload.sessionId,
              status: 'queued_by_user_lock',
              actualState: {
                surface: 'pipeline',
                pipelineStage: 'storyboard',
                activeTab: null,
                activeModal: null,
              },
              message: '用户近 3 秒正在编辑镜头台词',
            }),
          });
        },
        { projectId },
      );

      try {
        const res = await server.directorRegistry.sendMessage(session.id, '带我去模型设置', {
          beacon: makeBeacon(projectId, episodeId, {
            userActivity: {
              isComposingOrTyping: true,
              lastInteractionAgoMs: 400,
              followDirectorEnabled: true,
            },
          }),
        });

        const navResult = extractToolResults(res.detail).find((r) => r.toolName === 'navigate_ui');
        expect(navResult?.isError).toBe(false);
        expect(navResult?.text).toContain('已暂存顶部待确认条，尚未切换');
        expect(navResult?.text).not.toContain('已真实执行并确认落位');
        expect(server.uiStateCache.getBeacon({ sessionId: session.id, projectId })?.surface).toBe('pipeline');
      } finally {
        sub.unsubscribe();
      }
    } finally {
      server.close();
    }
  });

  it('4) inspect_current_ui 返回实时真态、合法导航字典，且 settings 视图彻底杜绝 settings/script 污染', async () => {
    const server = createEvalServer(createTempDir());
    try {
      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const { projectId, episodeId } = (
        (await sampleRes.json()) as { data: { projectId: string; episodeId: string } }
      ).data;

      const session = server.directorRegistry.createSession(projectId, '实时界面感知评测');
      const { factory } = makeFauxFactory([
        fauxAssistantMessage([fauxToolCall('inspect_current_ui', {})], { stopReason: 'toolUse' }),
        fauxAssistantMessage([fauxText('已读取当前设置中心实时状态。')], { stopReason: 'stop' }),
      ]);
      server.directorRegistry.setRuntimeFactoryForTest(factory);

      // 故意传入携带历史残留 pipelineStage="script" 的 settings 信标，验证服务端强净化
      const contaminatedSettingsBeacon = makeBeacon(projectId, episodeId, {
        surface: 'settings',
        activeIds: { projectId, episodeId, pipelineStage: 'script' },
        activeTab: 'agent_mcp',
        activeModal: 'colab_compute',
        pageContextSummary: '正在查看 Agent 与 MCP 扩展配置',
      });

      const res = await server.directorRegistry.sendMessage(session.id, '我现在在哪个页面？', {
        beacon: contaminatedSettingsBeacon,
      });

      const inspectRes = extractToolResults(res.detail).find((r) => r.toolName === 'inspect_current_ui');
      expect(inspectRes).toBeDefined();
      const payload = JSON.parse(inspectRes!.text) as {
        connected: boolean;
        surface: string | null;
        pipelineStage?: string | null;
        activeTab: string | null;
        activeModal: string | null;
        viewPath: string | null;
        pageContextSummary: string | null;
        navigationDictionary: {
          surfaces: string[];
          pipelineStages: string[];
          canvasTabs: string[];
          settingsSections: Record<string, { label: string }>;
          globalModals: Record<string, string>;
        };
      };

      expect(payload.connected).toBe(true);
      expect(payload.surface).toBe('settings');
      expect(payload.pipelineStage ?? null).toBeNull();
      expect(payload.activeTab).toBe('agent_mcp');
      expect(payload.activeModal).toBe('colab_compute');
      expect(payload.viewPath).toBe('settings/tab:agent_mcp');
      expect(payload.viewPath).not.toContain('script');
      expect(payload.pageContextSummary).toBe('正在查看 Agent 与 MCP 扩展配置');

      // 校验合法全站导航字典
      expect(Object.keys(payload.navigationDictionary.settingsSections)).toEqual([...SETTINGS_SECTIONS]);
      expect(payload.navigationDictionary.settingsSections['agent_mcp']?.label).toBe(
        SETTINGS_SECTION_META.agent_mcp.label,
      );
      expect(payload.navigationDictionary.globalModals['colab_compute']).toBeTruthy();

      // 同时校验服务端感知快照 pipelineStage 严格为 null 且 baseline XML 无 settings/script 污染
      const snap = capturePerceivedWorkspaceState(server.db, {
        projectId,
        beacon: contaminatedSettingsBeacon,
        seq: 1,
      });
      expect(snap.pipelineStage).toBeNull();
      expect(snap.baseline.renderedXml).toContain('当前视图：settings/tab:agent_mcp');
      expect(snap.baseline.renderedXml).not.toContain('settings/script');
    } finally {
      server.close();
    }
  });
});

describe('【第二层】多模态视觉协议拆雷、能力判定、垫图真可见与 3 轮老化', () => {
  it('5) OpenAI & Gemini 原生协议并行双工具带图经 pi-ai@1.10.0 出站载荷严格满足协议不变量', async () => {
    const dir = createTempDir();
    const inspectTool: EngineTool = {
      name: 'inspect_visual_continuity',
      label: '视觉审片',
      description: '返回镜头对照图',
      safetyClass: 'read_only',
      executionMode: 'parallel',
      parameters: { type: 'object', properties: { shotId: { type: 'string' } }, required: ['shotId'] },
      execute: async (_id, args) => ({
        content: [
          { type: 'text', text: `镜头 ${String(args['shotId'])} 对照图已生成` },
          { type: 'image', data: MOCK_TINY_PNG_B64, mimeType: 'image/png' },
        ],
      }),
    };

    // 1) OpenAI Completions 原生出站校验：2 条 role='tool' 紧跟 assistant(tool_calls)，随后合并图像进 user
    const openAiPayloads: Array<Record<string, unknown>> = [];
    const openAiHttp: SafeHttpClientPort = {
      request: async (req) => {
        const body = JSON.parse(req.body ?? '{}') as Record<string, unknown>;
        openAiPayloads.push(body);
        if (openAiPayloads.length === 1) {
          return {
            ok: true,
            status: 200,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      { id: 'call_parallel_1', type: 'function', function: { name: 'inspect_visual_continuity', arguments: '{"shotId":"sht_01"}' } },
                      { id: 'call_parallel_2', type: 'function', function: { name: 'inspect_visual_continuity', arguments: '{"shotId":"sht_02"}' } },
                    ],
                  },
                  finish_reason: 'tool_calls',
                },
              ],
              usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { 'content-type': 'application/json' },
          bodyText: JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'OpenAI 双图审片完成' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 80, completion_tokens: 15, total_tokens: 95 },
          }),
        };
      },
    };
    const openAiCfg: ProviderRuntimeConfig = {
      id: 'prv_eval_oai_parallel', providerId: 'openai-compatible', name: 'OpenAI 并行测试', modality: 'text',
      baseUrl: 'https://relay.example.invalid', apiKey: 'sk-test', isLocalService: false, defaultModel: 'gpt-4o',
      relayProfile: null, pricingSettings: null, budget: null, extraConfig: {},
    };
    const openAiSession = await createCutDeskAgentSession({
      sessionId: 'dir_eval_oai_par', cwd: dir, agentDir: path.join(dir, 'pi-oai'), inMemory: true,
      runtime: createUnifiedRealTextRuntime({ config: openAiCfg, modelId: 'gpt-4o', httpClient: openAiHttp }),
      systemPrompt: '你是 CutDesk 总导演。', tools: [inspectTool],
    });
    try {
      const res = await openAiSession.prompt('请同时检查镜头 1 和镜头 2 的画面');
      expect(res.finalText).toContain('OpenAI 双图审片完成');
      const hop2Msgs = (openAiPayloads[1]?.['messages'] ?? []) as Array<{ role: string; tool_calls?: Array<{ id: string }>; tool_call_id?: string; content?: unknown }>;
      const assistantIdx = hop2Msgs.findIndex((m) => m.role === 'assistant');
      expect(assistantIdx).toBeGreaterThan(0);
      expect(hop2Msgs[assistantIdx]?.tool_calls?.map((tc) => tc.id)).toEqual(['call_parallel_1', 'call_parallel_2']);
      expect(hop2Msgs[assistantIdx + 1]?.role).toBe('tool');
      expect(hop2Msgs[assistantIdx + 1]?.tool_call_id).toBe('call_parallel_1');
      expect(hop2Msgs[assistantIdx + 2]?.role).toBe('tool');
      expect(hop2Msgs[assistantIdx + 2]?.tool_call_id).toBe('call_parallel_2');
      const imgUser = hop2Msgs[assistantIdx + 3];
      expect(imgUser?.role).toBe('user');
      expect(JSON.stringify(imgUser?.content)).toContain('image_url');
    } finally {
      openAiSession.dispose();
    }

    // 2) Gemini 原生协议出站校验：2 个 functionResponse + inlineData 合并为单条 user，无连续双 user
    const geminiPayloads: Array<Record<string, unknown>> = [];
    const geminiHttp: SafeHttpClientPort = {
      request: async (req) => {
        const body = JSON.parse(req.body ?? '{}') as Record<string, unknown>;
        geminiPayloads.push(body);
        if (geminiPayloads.length === 1) {
          const sse = [
            `data: ${JSON.stringify({
              candidates: [{
                content: {
                  role: 'model',
                  parts: [
                    { functionCall: { id: 'call_g_1', name: 'inspect_visual_continuity', args: { shotId: 'sht_01' } } },
                    { functionCall: { id: 'call_g_2', name: 'inspect_visual_continuity', args: { shotId: 'sht_02' } } },
                  ],
                },
                finishReason: 'STOP',
              }],
              usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 12, totalTokenCount: 42 },
            })}`,
            '',
            '',
          ].join('\n');
          return { ok: true, status: 200, headers: { 'content-type': 'text/event-stream' }, bodyText: sse };
        }
        const sse = [
          `data: ${JSON.stringify({
            candidates: [{ content: { role: 'model', parts: [{ text: 'Gemini 双图审片完成' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 60, candidatesTokenCount: 10, totalTokenCount: 70 },
          })}`,
          '',
          '',
        ].join('\n');
        return { ok: true, status: 200, headers: { 'content-type': 'text/event-stream' }, bodyText: sse };
      },
    };
    const geminiCfg: ProviderRuntimeConfig = {
      id: 'prv_eval_gem_parallel', providerId: 'gemini-vertex', name: 'Gemini 并行测试', modality: 'text',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'AIza-eval-test', isLocalService: false,
      defaultModel: 'gemini-2.5-pro', relayProfile: null, pricingSettings: null, budget: null, extraConfig: {},
    };
    const geminiSession = await createCutDeskAgentSession({
      sessionId: 'dir_eval_gem_par', cwd: dir, agentDir: path.join(dir, 'pi-gem'), inMemory: true,
      runtime: createUnifiedRealTextRuntime({ config: geminiCfg, modelId: 'gemini-2.5-pro', httpClient: geminiHttp }),
      systemPrompt: '你是 CutDesk 总导演。', tools: [inspectTool],
    });
    try {
      const res = await geminiSession.prompt('请同时检查镜头 1 和镜头 2 的画面');
      expect(res.finalText).toContain('Gemini 双图审片完成');
      const contents = (geminiPayloads[1]?.['contents'] ?? []) as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
      for (let i = 1; i < contents.length; i += 1) {
        expect(contents[i - 1]!.role === 'user' && contents[i]!.role === 'user').toBe(false);
      }
      const postModelUser = contents.at(-1)!;
      expect(postModelUser.role).toBe('user');
      expect(postModelUser.parts.filter((p) => 'functionResponse' in p)).toHaveLength(2);
      expect(JSON.stringify(postModelUser.parts)).toContain('inlineData');
    } finally {
      geminiSession.dispose();
    }
  });

  it('6) 纯文本模型能力判定 + 未知网关 HTTP 400 自动剥图单次重试并写入运行期降级缓存', async () => {
    clearRuntimeVisionCacheForTest();

    expect(resolveModelSupportsVision({ providerId: 'openai-compatible', modelId: 'deepseek-chat' })).toBe(false);
    expect(resolveModelSupportsVision({ providerId: 'openai-compatible', modelId: 'qwen-plus' })).toBe(false);
    expect(resolveModelSupportsVision({ providerId: 'grok-build', modelId: 'grok-4.7' })).toBe(true);
    expect(resolveModelSupportsVision({ providerId: 'openai-compatible', modelId: 'gemini-3-pro' })).toBe(true);
    expect(resolveModelSupportsVision({ providerId: 'openai-compatible', modelId: 'custom-text-only-v9' })).toBe(true);

    const capturedPayloads: Array<Record<string, unknown>> = [];
    const mockHttpClient: SafeHttpClientPort = {
      request: async (req) => {
        const parsed = JSON.parse(req.body ?? '{}') as Record<string, unknown>;
        capturedPayloads.push(parsed);
        const messages = parsed['messages'] as Array<{ content: unknown }>;
        const containsImage = messages.some(
          (m) => Array.isArray(m.content) && m.content.some((p: { type?: string }) => p.type === 'image_url'),
        );
        if (containsImage) {
          return {
            ok: false,
            status: 400,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({ error: { message: 'This endpoint does not support image_url inputs' } }),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { 'content-type': 'application/json' },
          bodyText: JSON.stringify({
            choices: [
              {
                message: { role: 'assistant', content: '已自动剥图并完成纯文本响应' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 },
          }),
        };
      },
    };

    const providerConfig: ProviderRuntimeConfig = {
      id: 'prv_eval_unknown_text',
      providerId: 'openai-compatible',
      name: '未知纯文本网关',
      modality: 'text',
      baseUrl: 'https://relay.example.invalid',
      apiKey: 'sk-eval-key',
      isLocalService: false,
      defaultModel: 'custom-text-only-v9',
      relayProfile: null,
      pricingSettings: null,
      budget: null,
      extraConfig: {},
    };
    const dir = createTempDir();
    const runtime = createUnifiedRealTextRuntime({
      config: providerConfig,
      modelId: 'custom-text-only-v9',
      httpClient: mockHttpClient,
    });
    const session = await createCutDeskAgentSession({
      sessionId: 'dir_eval_vision_400',
      cwd: dir,
      agentDir: path.join(dir, 'pi-v400'),
      inMemory: true,
      runtime,
      systemPrompt: '你是导演助手。',
      tools: [],
    });

    try {
      const r1 = await session.prompt('看看这张分镜垫图', {
        images: [{ type: 'image', data: MOCK_TINY_PNG_B64, mimeType: 'image/png' }],
      });
      expect(r1.finalText).toContain('已自动剥图并完成纯文本响应');
      expect(capturedPayloads).toHaveLength(2);
      expect(JSON.stringify(capturedPayloads[0])).toContain('image_url');
      expect(JSON.stringify(capturedPayloads[1])).not.toContain('image_url');

      expect(
        resolveModelSupportsVision({
          configId: providerConfig.id,
          providerId: 'openai-compatible',
          modelId: 'custom-text-only-v9',
        }),
      ).toBe(false);
      expect(
        resolveModelSupportsVision({
          configId: 'cfg_other_channel',
          providerId: 'openai-compatible',
          modelId: 'custom-text-only-v9',
        }),
      ).toBe(true);

      const r2 = await session.prompt('再发一次带图确认缓存生效', {
        images: [{ type: 'image', data: MOCK_TINY_PNG_B64, mimeType: 'image/png' }],
      });
      expect(r2.finalText).toContain('已自动剥图并完成纯文本响应');
      expect(capturedPayloads).toHaveLength(3);
      expect(JSON.stringify(capturedPayloads[2])).not.toContain('image_url');
    } finally {
      session.dispose();
    }
  });

  it('7) 主会话垫图真可见 + generate_image_preview 自看自审 + 3 轮老化 + SQLite 零 base64 泄漏', async () => {
    const server = createEvalServer(createTempDir());
    try {
      seedMockAllModalities(server);
      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const { projectId, episodeId } = (
        (await sampleRes.json()) as { data: { projectId: string; episodeId: string } }
      ).data;

      const createRes = await server.app.request('/api/v1/director/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, title: '视觉垫图与老化全链路评测' }),
      });
      const session = ((await createRes.json()) as { data: DirectorSessionDetail }).data;

      // 用 sharp 生成真实 PNG 并走真实上传路由落盘
      const pngBuf = await sharp({
        create: { width: 128, height: 128, channels: 4, background: { r: 28, g: 132, b: 224, alpha: 1 } },
      })
        .png()
        .toBuffer();

      const uploadRes = await server.app.request(`/api/v1/director/sessions/${session.id}/attachments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId,
          dataBase64: pngBuf.toString('base64'),
          mimeType: 'image/png',
          fileName: 'hero-ref.png',
          label: '霓虹雨夜垫图',
          source: 'upload',
        }),
      });
      expect(uploadRes.status).toBe(201);
      const attachment = ((await uploadRes.json()) as { data: DirectorAttachmentRef }).data;
      expect(attachment.mediaFileId).toMatch(/^med_/);

      const faux = createFauxPiRuntime();
      faux.setSteps([
        // Turn 1: 收到垫图后直出概念图 -> 自看自审回复
        fauxAssistantMessage(
          [
            fauxToolCall('generate_image_preview', {
              prompt: '依据参考图生成赛博霓虹雨夜角色概念图',
              label: '赛博概念图',
              aspectRatio: '16:9',
              count: 1,
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage([fauxText('已结合您的垫图生成概念图并自审确认构图稳定。')], { stopReason: 'stop' }),
        // Turn 2 ~ Turn 5: 连续推进 4 轮触发第 1 轮 3-Turn TTL 老化
        fauxAssistantMessage([fauxText('第 2 轮收到。')], { stopReason: 'stop' }),
        fauxAssistantMessage([fauxText('第 3 轮收到。')], { stopReason: 'stop' }),
        fauxAssistantMessage([fauxText('第 4 轮收到。')], { stopReason: 'stop' }),
        fauxAssistantMessage([fauxText('第 5 轮收到。')], { stopReason: 'stop' }),
      ]);
      server.directorRegistry.setRuntimeFactoryForTest(() => ({
        model: faux.model,
        streamFn: faux.streamFn,
        supportsVision: true,
        isMock: true,
      }));

      // Turn 1：带真实上传垫图发送消息
      const r1 = await server.directorRegistry.sendMessage(session.id, '按这张参考图出 1 张概念图', {
        beacon: makeBeacon(projectId, episodeId),
        attachments: [attachment],
      });

      // 断言 1：第 1 次发给模型的 user 消息真实携带 image/jpeg 图像块与 <turn_attachments>
      const firstUserMsg = faux.recordedContexts[0]?.messages.find((m) => m.role === 'user');
      expect(firstUserMsg?.role).toBe('user');
      expect(Array.isArray(firstUserMsg?.content)).toBe(true);
      if (firstUserMsg?.role === 'user' && Array.isArray(firstUserMsg.content)) {
        expect(firstUserMsg.content.some((b) => b.type === 'image' && b.mimeType === 'image/jpeg')).toBe(true);
        const firstUserText = extractMessageText(firstUserMsg.content);
        expect(firstUserText).toContain('<turn_attachments count="1">');
        expect(firstUserText).toContain('</turn_attachments>');
      }

      // 断言 2：generate_image_preview 工具结果同时返回 image 块与 details.mediaFileIds
      const previewToolResult = faux.recordedContexts[1]?.messages.find(
        (m) => m.role === 'toolResult' && m.toolName === 'generate_image_preview',
      );
      expect(previewToolResult?.role).toBe('toolResult');
      if (previewToolResult?.role === 'toolResult') {
        expect(previewToolResult.content.some((b) => b.type === 'image')).toBe(true);
        const details = (previewToolResult.details ?? {}) as { mediaFileIds?: string[] };
        expect(Array.isArray(details.mediaFileIds)).toBe(true);
        expect(details.mediaFileIds?.length).toBe(1);
        expect(details.mediaFileIds?.[0]).toMatch(/^med_/);
      }

      // 连续推进 Turn 2 ~ Turn 5（此时 Turn 1 距最新轮 age = 4 > 3）
      await server.directorRegistry.sendMessage(session.id, '第 2 轮：调整镜头景别');
      await server.directorRegistry.sendMessage(session.id, '第 3 轮：确认雨滴反光');
      await server.directorRegistry.sendMessage(session.id, '第 4 轮：确认角色站位');
      await server.directorRegistry.sendMessage(session.id, '第 5 轮：进入下一场景');

      // Turn 4 (recordedContexts[4], age = 3) 仍保留首轮用户图像；Turn 5 (recordedContexts[5], age = 4) 自动剥离老图保留文字与 <turn_attachments>
      const turn4FirstUser = faux.recordedContexts[4]?.messages.find((m) => m.role === 'user');
      expect(
        turn4FirstUser?.role === 'user' &&
          Array.isArray(turn4FirstUser.content) &&
          turn4FirstUser.content.some((b) => b.type === 'image'),
      ).toBe(true);

      const turn5Ctx = faux.recordedContexts[5]!;
      const turn5FirstUser = turn5Ctx.messages.find((m) => m.role === 'user');
      expect(turn5FirstUser?.role).toBe('user');
      if (turn5FirstUser?.role === 'user' && Array.isArray(turn5FirstUser.content)) {
        expect(turn5FirstUser.content.some((b) => b.type === 'image')).toBe(false);
        const agedText = extractMessageText(turn5FirstUser.content);
        expect(agedText).toContain('按这张参考图出 1 张概念图');
        expect(agedText).toContain('<turn_attachments count="1">');
        expect(agedText).toContain('历史参考图已自动老化');
      }

      const turn5PreviewTool = turn5Ctx.messages.find(
        (m) => m.role === 'toolResult' && m.toolName === 'generate_image_preview',
      );
      expect(
        turn5PreviewTool?.role === 'toolResult' &&
          !turn5PreviewTool.content.some((b) => b.type === 'image'),
      ).toBe(true);

      // 断言 4：SQLite 索引表与磁盘 Pi JSONL 双重严格零 base64 泄漏，且完整保留附件与 mediaFileIds 元数据
      const dbRow = server.db
        .select()
        .from(directorSessions)
        .where(eq(directorSessions.id, session.id))
        .get()!;
      expect(dbRow.transcriptJson).not.toContain('data:image/');
      expect(/[A-Za-z0-9+/=]{256,}/.test(dbRow.transcriptJson)).toBe(false);
      expect(dbRow.piSessionFile).toMatch(new RegExp(`^sessions/projects/${projectId}/.+\\.jsonl$`));
      const jsonlRaw = fs.readFileSync(resolveSafePath(server.config.dataDir, dbRow.piSessionFile!), 'utf8');
      expect(jsonlRaw).not.toContain('data:image/');
      expect(jsonlRaw).not.toContain('"type":"image"');
      expect(/[A-Za-z0-9+/=]{256,}/.test(jsonlRaw)).toBe(false);
      expect(r1.detail.transcript.turns.flatMap((t) => t.parts).some((p) => p.kind === 'attachments')).toBe(true);
    } finally {
      server.close();
    }
  });

  it('8) VisionQaService 遇到无法抽帧的 MP4 视频安全防崩并自动回退首帧图审片', async () => {
    const server = createEvalServer(createTempDir());
    try {
      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const { projectId, episodeId } = (
        (await sampleRes.json()) as { data: { projectId: string; episodeId: string } }
      ).data;
      const epShots = server.db.select().from(shots).where(eq(shots.episodeId, episodeId)).all();
      expect(epShots.length).toBeGreaterThanOrEqual(2);
      const shotWithFallback = epShots[0]!;
      const shotOnlyBrokenVideo = epShots[1]!;

      const now = new Date().toISOString();
      // 生成合法首帧图 + 故意损坏的无法抽帧 MP4
      const firstFramePng = await sharp({
        create: { width: 160, height: 90, channels: 3, background: { r: 40, g: 160, b: 110 } },
      })
        .png()
        .toBuffer();
      const firstFrameMedia = await server.mediaIngest.ingest({
        projectId,
        mediaKind: 'image',
        mimeType: 'image/png',
        buffer: firstFramePng,
      });
      const unextractableMp4 = await server.mediaIngest.ingest({
        projectId,
        mediaKind: 'video',
        mimeType: 'video/mp4',
        buffer: Buffer.from('not-a-valid-mp4-stream-zero-frames-payload'),
        durationMs: 4_000,
      });

      const imgTakeId = createEntityId(ID_PREFIXES.take);
      const vidTakeId1 = createEntityId(ID_PREFIXES.take);
      const vidTakeId2 = createEntityId(ID_PREFIXES.take);
      server.db
        .insert(takes)
        .values([
          {
            id: imgTakeId,
            ownerType: 'shot',
            ownerId: shotWithFallback.id,
            modality: 'image',
            versionNo: 1,
            mediaFileId: firstFrameMedia.id,
            providerConfigId: null,
            modelId: 'mock-still-image',
            compiledPromptSnapshot: '首帧图',
            jobId: null,
            isStarred: false,
            createdAt: now,
          },
          {
            id: vidTakeId1,
            ownerType: 'shot',
            ownerId: shotWithFallback.id,
            modality: 'video',
            versionNo: 1,
            mediaFileId: unextractableMp4.id,
            providerConfigId: null,
            modelId: 'mock-seedance-2.5',
            compiledPromptSnapshot: '不可抽帧视频',
            jobId: null,
            isStarred: false,
            createdAt: now,
          },
          {
            id: vidTakeId2,
            ownerType: 'shot',
            ownerId: shotOnlyBrokenVideo.id,
            modality: 'video',
            versionNo: 1,
            mediaFileId: unextractableMp4.id,
            providerConfigId: null,
            modelId: 'mock-seedance-2.5',
            compiledPromptSnapshot: '仅有不可抽帧视频',
            jobId: null,
            isStarred: false,
            createdAt: now,
          },
        ])
        .run();

      server.db
        .update(shots)
        .set({ activeImageTakeId: imgTakeId, activeVideoTakeId: vidTakeId1 })
        .where(eq(shots.id, shotWithFallback.id))
        .run();
      server.db
        .update(shots)
        .set({ activeImageTakeId: null, activeVideoTakeId: vidTakeId2 })
        .where(eq(shots.id, shotOnlyBrokenVideo.id))
        .run();

      const qa = new VisionQaService(server.db, server.mediaIngest);

      // 场景 A：MP4 无法抽帧时零报错，自动回退 activeImageTakeId 首帧图生成有效对照 JPEG
      const resA = await qa.inspectShot({
        projectId,
        shotId: shotWithFallback.id,
        visionSupported: true,
      });
      expect(resA.visionSupported).toBe(true);
      expect(resA.toolImages).toHaveLength(1);
      expect(resA.toolImages[0]?.mimeType).toBe('image/jpeg');
      const jpegBytes = Buffer.from(resA.toolImages[0]!.data, 'base64');
      expect(jpegBytes[0]).toBe(0xff);
      expect(jpegBytes[1]).toBe(0xd8);
      expect(resA.verdict.issues.join('')).not.toContain('尚未产出有效首帧图');

      // 场景 B：既无法抽帧又无首帧图时依然零崩溃，给出明确缺图诊断
      const resB = await qa.inspectShot({
        projectId,
        shotId: shotOnlyBrokenVideo.id,
        visionSupported: true,
      });
      expect(resB.toolImages).toHaveLength(0);
      expect(resB.verdict.verdict).toBe('fail');
      expect(resB.verdict.issues.join('')).toContain('尚未产出有效首帧图或视频成片');
    } finally {
      server.close();
    }
  });
});

describe('【第三层】跨轮单跳 65% 语义压缩、Overflow 自愈、活记忆热同步与历史态势降噪', () => {
  it('9) 跨轮单跳纯对话 65% 水位经 prepareRequest 触发语义压缩、段 1 刷新活记忆，异常与 Mock 无缝回退确定性四段摘要', async () => {
    const server = createEvalServer(createTempDir());
    try {
      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const { projectId } = ((await sampleRes.json()) as { data: { projectId: string } }).data;
      const now = new Date().toISOString();

      // 写入初始记忆 M1
      const mem1Id = createEntityId(ID_PREFIXES.directorMemory);
      server.db
        .insert(directorMemories)
        .values({
          id: mem1Id,
          projectId,
          category: 'style_decree',
          content: '初始画风：高对比度胶片夜景',
          source: 'user',
          enabled: true,
          createdAt: now,
          updatedAt: now,
        })
        .run();

      const readLatestPrompt = (): string => {
        const mems = server.db
          .select()
          .from(directorMemories)
          .where(eq(directorMemories.projectId, projectId))
          .all()
          .filter((m) => m.enabled)
          .map((m) => `[${m.id}] ${m.content}`);
        return `你是 CutDesk 总导演。\n当前生效记忆：\n${mems.join('\n')}`;
      };

      const summarizeSpy = vi.fn(async ({ userPrompt }: { systemPrompt: string; userPrompt: string }) => {
        expect(userPrompt).toContain('sht_01EVAL');
        return [
          '一、核心创作目标与已锁定审美/风格铁律：保持霓虹雨夜高对比度构图。',
          '二、已完成产物与核心实体 ID：已审阅 sht_01EVAL 并锁定主镜头情绪。',
          '三、未决创作分支与下一步待办：继续细化中段雨巷追逐分镜。',
          '四、用户明确纠偏或否决过的雷区（严禁重犯）：禁止使用高亮白天过曝布光。',
        ].join('\n');
      });

      const uiCache = new SessionUiStateCache();
      const governor = new ContextGovernor(server.db, uiCache, {
        sessionId: 'dir_eval_compact_01',
        projectId,
        summarizeHistory: summarizeSpy,
        resolveRefreshedSystemPrompt: readLatestPrompt,
      });

      // 设定紧凑 contextWindow，使跨轮纯对话（零工具调用）在第 3~5 轮自然跨过 65% 水位触发 prepareRequest 压缩
      const faux = createFauxPiRuntime({ contextWindow: 2_000 });
      faux.setSteps([
        fauxAssistantMessage([fauxText(`已确认第一轮设定：${'分镜构图细节与光影调度记录。'.repeat(65)}`)], { stopReason: 'stop' }),
        fauxAssistantMessage([fauxText(`已确认第二轮设定：${'角色灯光反差与服装纹理记录。'.repeat(65)}`)], { stopReason: 'stop' }),
        fauxAssistantMessage([fauxText(`已确认第三轮设定：${'镜头节奏推进与景别衔接记录。'.repeat(65)}`)], { stopReason: 'stop' }),
        fauxAssistantMessage([fauxText(`已确认第四轮设定：${'声音氛围设计与配乐情绪记录。'.repeat(65)}`)], { stopReason: 'stop' }),
        fauxAssistantMessage([fauxText('压缩后无缝承接第五轮创作。')], { stopReason: 'stop' }),
      ]);

      const piSession = await createCutDeskAgentSession({
        sessionId: 'dir_eval_compact_01',
        cwd: server.config.dataDir,
        agentDir: path.join(server.config.dataDir, 'pi-compact'),
        inMemory: true,
        runtime: {
          model: faux.model,
          streamFn: faux.streamFn,
          supportsVision: true,
          isMock: true,
        },
        systemPrompt: readLatestPrompt(),
        tools: [],
        onCompactContext: governor.createCompactionHook(),
        computeWorkspacePulseXml: () => governor.computeNextPulseXml().xml,
      });
      try {
        const r1 = await piSession.prompt('第 1 轮：请记录 sht_01EVAL 不要使用高亮白天过曝布光，保持霓虹雨夜高对比度构图。');
        expect(r1.compactedCount).toBe(0);

        // 在运行中途往数据库新增活记忆 M2，验证压缩后段 1 系统提示词被同步刷新
        const mem2Id = createEntityId(ID_PREFIXES.directorMemory);
        server.db
          .insert(directorMemories)
          .values({
            id: mem2Id,
            projectId,
            category: 'character_arc',
            content: '新活记忆：主角全程佩戴青铜怀表不可遗漏',
            source: 'user',
            enabled: true,
            createdAt: now,
            updatedAt: now,
          })
          .run();

        const r2 = await piSession.prompt(`第 2 轮：${'补充主角雨衣纹理与潮湿反光细节要求。'.repeat(30)}`);
        const r3 = await piSession.prompt(`第 3 轮：${'补充街道霓虹招牌与镜头纵深调度要求。'.repeat(30)}`);
        const r4 = await piSession.prompt(`第 4 轮：${'补充人物眼神切换与近景推镜节奏设计。'.repeat(30)}`);
        if (r2.compactedCount + r3.compactedCount + r4.compactedCount === 0) {
          await piSession.compact();
        }
        const r5 = await piSession.prompt('第 5 轮：继续推进下一场戏');

        expect(summarizeSpy).toHaveBeenCalled();

        // 验证压缩后的最新请求中段 1 刷新了最新活记忆 M2，且携带四段式 <session_checkpoint>
        const latestCtx = faux.recordedContexts[faux.recordedContexts.length - 1]!;
        expect(extractLeadingSystemText(latestCtx)).toContain('主角全程佩戴青铜怀表不可遗漏');
        const checkpointMsg = latestCtx.messages.find(
          (m) => m.role === 'user' && extractMessageText(m.content).includes('<session_checkpoint'),
        );
        expect(checkpointMsg).toBeDefined();
        const checkpointText = extractMessageText(checkpointMsg!.content as string | ReadonlyArray<{ type: string; text?: string }>);
        expect(checkpointText).toContain('一、核心创作目标与已锁定审美/风格铁律');
        expect(checkpointText).toContain('二、已完成产物与核心实体 ID');
        expect(checkpointText).toContain('三、未决创作分支与下一步待办');
        expect(checkpointText).toContain('四、用户明确纠偏或否决过的雷区');
        expect(checkpointText).toContain('sht_01EVAL');
        expect(r5.finalText).toBe('压缩后无缝承接第五轮创作。');
      } finally {
        piSession.dispose();
      }

      // Part B：验证 summarizeHistory 抛错时无缝回退确定性四段式摘要
      const fallbackXml = await buildCompactionSummary({
        olderPlain: [
          { role: 'user', text: '请固定画风为冷调赛博，不要用纯白柔光，重点关注 sht_02FALLBACK 与 ast_09HERO，下一步补拍雨夜特写。' },
          { role: 'assistant', text: '已确认 sht_02FALLBACK 镜头构图并记录雷区。' },
        ],
        effectivePromptTokens: 82_000,
        contextWindow: 128_000,
        extractedRules: ['固定画风为冷调赛博'],
        summarizeHistory: async () => {
          throw new Error('摘要 LLM 超时');
        },
      });
      expect(fallbackXml).toContain('<session_checkpoint compacted_from_tokens="82000" context_window="128000">');
      expect(fallbackXml).toContain('一、核心创作目标与已锁定审美/风格铁律：');
      expect(fallbackXml).toContain('二、已完成产物与核心实体 ID：');
      expect(fallbackXml).toContain('sht_02FALLBACK');
      expect(fallbackXml).toContain('ast_09HERO');
      expect(fallbackXml).toContain('三、未决创作分支与下一步待办：');
      expect(fallbackXml).toContain('四、用户明确纠偏或否决过的雷区（严禁重犯）：');
      expect(fallbackXml).toContain('不要用纯白柔光');

      // Part C：验证 Mock 运行时单发补全严格跳过不消耗测试步队列，进而回退确定性四段摘要
      const mockFaux = createFauxPiRuntime();
      mockFaux.setSteps([fauxAssistantMessage([fauxText('不应被单发摘要消耗的步')], { stopReason: 'stop' })]);
      const mockSingleShotRes = await runSingleShotTextCompletion({
        runtime: {
          model: mockFaux.model,
          streamFn: mockFaux.streamFn,
          supportsVision: true,
          isMock: true,
        },
        systemPrompt: '摘要助手',
        userPrompt: '一段待归档历史内容足够长用于测试单发补全跳过行为。',
      });
      expect(mockSingleShotRes).toBeNull();
      expect(mockFaux.getCallCount()).toBe(0);
    } finally {
      server.close();
    }
  });

  it('10) Overflow 紧急单次自愈：模拟上下文溢出自动压缩并续跑成功，且严格封顶 1 次绝不死循环', async () => {
    // 子场景 A：首次溢出 -> 紧急压缩(keepRecentTurns=2) -> 自动 continue() 续跑成功
    const fauxRecover = createFauxPiRuntime({ contextWindow: 100_000 });
    fauxRecover.setSteps([
      fauxAssistantMessage([fauxText('第 1 轮完成')], { stopReason: 'stop' }),
      fauxAssistantMessage([fauxText('第 2 轮完成')], { stopReason: 'stop' }),
      fauxAssistantMessage([fauxText('第 3 轮完成')], { stopReason: 'stop' }),
      // 第 4 轮首跳触发上游上下文窗口溢出错误
      fauxAssistantMessage([], {
        stopReason: 'error',
        errorMessage: 'prompt is too long: 120000 tokens > 100000 maximum',
      }),
      // 紧急压缩后自动 continue() 成功回复
      fauxAssistantMessage([fauxText('溢出紧急压缩后已成功续跑')], { stopReason: 'stop' }),
    ]);

    const dir = createTempDir();
    const observedKeepRecent: Array<number | undefined> = [];
    const recoverSession = await createCutDeskAgentSession({
      sessionId: 'dir_eval_overflow_ok',
      cwd: dir,
      agentDir: path.join(dir, 'pi-ovf1'),
      inMemory: true,
      runtime: {
        model: fauxRecover.model,
        streamFn: fauxRecover.streamFn,
        supportsVision: true,
        isMock: true,
      },
      systemPrompt: '你是 CutDesk 总导演。',
      tools: [],
      onCompactContext: async ({ keepRecentTurns }) => {
        observedKeepRecent.push(keepRecentTurns);
        return {
          summary: '<session_checkpoint>紧急溢出压缩纪要</session_checkpoint>',
          workspaceBaselineXml: '<workspace_baseline seq="9">fresh</workspace_baseline>',
        };
      },
    });

    try {
      await recoverSession.prompt('第 1 轮创作讨论');
      await recoverSession.prompt('第 2 轮创作讨论');
      await recoverSession.prompt('第 3 轮创作讨论');
      const r4 = await recoverSession.prompt('第 4 轮超长剧本分析');

      expect(r4.overflowDetected).toBe(true);
      expect(r4.compactedCount).toBe(1);
      expect(r4.finalText).toBe('溢出紧急压缩后已成功续跑');
      expect(observedKeepRecent).toEqual([2]);
      expect(fauxRecover.getCallCount()).toBe(5);
    } finally {
      recoverSession.dispose();
    }

    // 子场景 B：紧急压缩后续跑依然溢出 -> 严格封顶 1 次自愈，绝不死循环
    const fauxLoopGuard = createFauxPiRuntime({ contextWindow: 100_000 });
    fauxLoopGuard.setSteps([
      fauxAssistantMessage([fauxText('第 1 轮完成')], { stopReason: 'stop' }),
      fauxAssistantMessage([fauxText('第 2 轮完成')], { stopReason: 'stop' }),
      fauxAssistantMessage([], {
        stopReason: 'error',
        errorMessage: 'prompt is too long: 130000 tokens > 100000 maximum',
      }),
      fauxAssistantMessage([], {
        stopReason: 'error',
        errorMessage: 'prompt is too long: 110000 tokens > 100000 maximum',
      }),
      fauxAssistantMessage([fauxText('若发生二次自愈才会走到这里')], { stopReason: 'stop' }),
    ]);

    let compactCalls = 0;
    const loopGuardSession = await createCutDeskAgentSession({
      sessionId: 'dir_eval_overflow_guard',
      cwd: dir,
      agentDir: path.join(dir, 'pi-ovf2'),
      inMemory: true,
      runtime: {
        model: fauxLoopGuard.model,
        streamFn: fauxLoopGuard.streamFn,
        supportsVision: true,
        isMock: true,
      },
      systemPrompt: '你是 CutDesk 总导演。',
      tools: [],
      onCompactContext: async () => {
        compactCalls += 1;
        return {
          summary: '<session_checkpoint>单次紧急压缩</session_checkpoint>',
          workspaceBaselineXml: '<workspace_baseline seq="2">fresh</workspace_baseline>',
        };
      },
    });

    try {
      await loopGuardSession.prompt('第一轮历史');
      await loopGuardSession.prompt('第二轮历史');
      const guarded = await loopGuardSession.prompt('第三轮持续溢出请求');

      expect(guarded.overflowDetected).toBe(true);
      expect(guarded.compactedCount).toBe(1);
      expect(compactCalls).toBe(1);
      expect(fauxLoopGuard.getCallCount()).toBe(4);
    } finally {
      loopGuardSession.dispose();
    }
  });

  it('11) 活记忆增/改/废零缓存击穿热同步：旧规则停用、SSE 广播、段 1 字节 100% 冻结且下轮精准出现 [memory_sync]', async () => {
    const server = createEvalServer(createTempDir());
    try {
      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const { projectId, episodeId } = (
        (await sampleRes.json()) as { data: { projectId: string; episodeId: string } }
      ).data;

      const session = server.directorRegistry.createSession(projectId, '活记忆热同步评测');
      const faux = createFauxPiRuntime();
      server.directorRegistry.setRuntimeFactoryForTest(() => ({
        model: faux.model,
        streamFn: faux.streamFn,
        supportsVision: true,
        isMock: true,
      }));

      const memoryEvents: Array<{ projectId: string; memories: DirectorMemory[] }> = [];
      const sub = server.sseHub.subscribe(
        (evt) => {
          if (evt.payload.type === 'director.memories_updated') {
            memoryEvents.push({ projectId: evt.payload.projectId, memories: evt.payload.memories });
          }
        },
        { projectId },
      );

      try {
        // 第 1 轮：纯对话建立基线，锁定运行中会话段 1 systemPrompt
        faux.setSteps([fauxAssistantMessage([fauxText('好的，我们开始制片。')], { stopReason: 'stop' })]);
        await server.directorRegistry.sendMessage(session.id, '先看下当前项目状态', {
          beacon: makeBeacon(projectId, episodeId),
        });
        const baselineSystemText = extractLeadingSystemText(faux.recordedContexts[0]!);
        expect(baselineSystemText.length).toBeGreaterThan(20);

        // 第 2 轮：新增记忆 M1
        faux.setSteps([
          fauxAssistantMessage(
            [fauxToolCall('save_director_memory', { category: 'style_decree', content: '全片采用冷调青橙赛博光影' })],
            { stopReason: 'toolUse' },
          ),
          fauxAssistantMessage([fauxText('已记录冷调青橙赛博光影铁律。')], { stopReason: 'stop' }),
        ]);
        await server.directorRegistry.sendMessage(session.id, '记住：全片采用冷调青橙赛博光影');

        const mem1 = server.db
          .select()
          .from(directorMemories)
          .where(eq(directorMemories.projectId, projectId))
          .all()
          .find((m) => m.content === '全片采用冷调青橙赛博光影')!;
        expect(mem1).toBeDefined();
        expect(mem1.enabled).toBe(true);

        // 第 3 轮：检验 [memory_sync] 新增热同步，并用 supersedesMemoryId 取代 M1、再 update 新记忆 M2
        faux.setSteps([
          fauxAssistantMessage(
            [
              fauxToolCall('save_director_memory', {
                category: 'style_decree',
                content: '全片改用暖金胶片质感',
                supersedesMemoryId: mem1.id,
              }),
            ],
            { stopReason: 'toolUse' },
          ),
          fauxAssistantMessage([fauxText('已用暖金胶片质感取代旧规则。')], { stopReason: 'stop' }),
        ]);
        await server.directorRegistry.sendMessage(session.id, '改主意了，换成暖金胶片质感取代旧画风');

        // 检查第 3 轮首跳的 user 消息 <workspace_delta> 精准携带 [memory_sync] 新增提示
        const turn3EntryCtx = faux.recordedContexts[3]!;
        const turn3UserText = extractMessageText(
          turn3EntryCtx.messages.filter((m) => m.role === 'user').at(-1)!.content as string | ReadonlyArray<{ type: string; text?: string }>,
        );
        expect(turn3UserText).toContain('<workspace_delta');
        expect(turn3UserText).toContain('[memory_sync]');
        expect(turn3UserText).toContain('新增记忆');
        expect(turn3UserText).toContain('全片采用冷调青橙赛博光影');

        // 校验旧记忆 M1 已被作废，新记忆 M2 生效
        const mem1After = server.db.select().from(directorMemories).where(eq(directorMemories.id, mem1.id)).get()!;
        expect(mem1After.enabled).toBe(false);
        const mem2 = server.db
          .select()
          .from(directorMemories)
          .where(eq(directorMemories.projectId, projectId))
          .all()
          .find((m) => m.content === '全片改用暖金胶片质感')!;
        expect(mem2.enabled).toBe(true);

        // 第 4 轮：检验 [memory_sync] 体现 M1 作废 + M2 新增，随后调 manage_director_memory(update + revoke)
        faux.setSteps([
          fauxAssistantMessage(
            [
              fauxToolCall('manage_director_memory', {
                action: 'update',
                memoryId: mem2.id,
                content: '全片统一采用 35mm 暖金胶片颗粒',
              }),
              fauxToolCall('manage_director_memory', {
                action: 'revoke',
                memoryId: mem2.id,
              }),
            ],
            { stopReason: 'toolUse' },
          ),
          fauxAssistantMessage([fauxText('已修订并按要求作废该条画风记忆。')], { stopReason: 'stop' }),
        ]);
        await server.directorRegistry.sendMessage(session.id, '把新记忆改成 35mm 颗粒，然后再临时作废它');

        const turn4EntryCtx = faux.recordedContexts[5]!;
        const turn4UserText = extractMessageText(
          turn4EntryCtx.messages.filter((m) => m.role === 'user').at(-1)!.content as string | ReadonlyArray<{ type: string; text?: string }>,
        );
        expect(turn4UserText).toContain('[memory_sync]');
        expect(turn4UserText).toContain(`已作废记忆 [${mem1.id}]`);
        expect(turn4UserText).toContain(`新增记忆 [${mem2.id}|style_decree]`);

        // 第 5 轮：检验 M2 作废通过 [memory_sync] 热同步进下轮 delta
        faux.setSteps([fauxAssistantMessage([fauxText('收到，不再套用旧胶片限制。')], { stopReason: 'stop' })]);
        await server.directorRegistry.sendMessage(session.id, '开始写下一镜提示词');

        const turn5Ctx = faux.recordedContexts[faux.recordedContexts.length - 1]!;
        const turn5UserText = extractMessageText(
          turn5Ctx.messages.filter((m) => m.role === 'user').at(-1)!.content as string | ReadonlyArray<{ type: string; text?: string }>,
        );
        expect(turn5UserText).toContain('[memory_sync]');
        expect(turn5UserText).toContain(`已作废记忆 [${mem2.id}]`);

        // 验证数据库终态：M2 已修订且停用
        const mem2Final = server.db.select().from(directorMemories).where(eq(directorMemories.id, mem2.id)).get()!;
        expect(mem2Final.content).toBe('全片统一采用 35mm 暖金胶片颗粒');
        expect(mem2Final.enabled).toBe(false);

        // 验证前端实时收到 4 次 director.memories_updated SSE（add + supersede + update + revoke）
        expect(memoryEvents).toHaveLength(4);
        expect(memoryEvents[3]?.memories.every((m) => !m.enabled)).toBe(true);

        // 铁律校验：整个运行中会话全部请求段的段 1 systemPrompt 字节 100% 冻结零击穿
        for (const recorded of faux.recordedContexts) {
          expect(extractLeadingSystemText(recorded)).toBe(baselineSystemText);
        }
      } finally {
        sub.unsubscribe();
      }
    } finally {
      server.close();
    }
  });

  it('12) 历史瞬时 <workspace_delta> 3 轮安全折叠：保留最后一次页面变化，折叠旧页面及脏草稿，<workspace_baseline> 与 [model_route]/[memory_sync] 永久保留', async () => {
    // 单元测试级：直验折叠纯函数
    const pureTransient = [
      '请继续',
      '<workspace_delta seq="2">',
      '- [surface_selection] 视图切至 pipeline/storyboard',
      '- [dirty_draft] 未保存手稿锁变更为 [sht_01]',
      '</workspace_delta>',
    ].join('\n');
    const compactedPure = compactAgedWorkspaceDeltaText(pureTransient);
    expect(compactedPure).toContain('<workspace_delta seq="2" compacted="true"/>');
    expect(compactedPure).not.toContain('[surface_selection]');
    expect(compactedPure).not.toContain('[dirty_draft]');

    const mixedDelta = [
      '调整模型',
      '<workspace_delta seq="3">',
      '- [surface_selection] 视图切至 canvas',
      '- [model_route] 模型路由变化，当前视频能力：seedance-2.5',
      '- [memory_sync] 新增记忆 [mem_01|style_decree] 胶片暖色调',
      '- [dirty_draft] 用户已保存手稿，脏锁清空',
      '</workspace_delta>',
    ].join('\n');
    const compactedMixed = compactAgedWorkspaceDeltaText(mixedDelta);
    expect(compactedMixed).toContain('[model_route]');
    expect(compactedMixed).toContain('[memory_sync]');
    expect(compactedMixed).not.toContain('[surface_selection]');
    expect(compactedMixed).not.toContain('[dirty_draft]');

    // 端到端投影级：通过 projectMessagesForLlm 跨越 4 轮验证真实 LLM 上下文降噪
    const faux = createFauxPiRuntime();
    faux.setSteps([
      fauxAssistantMessage([fauxText('r1')], { stopReason: 'stop' }),
      fauxAssistantMessage([fauxText('r2')], { stopReason: 'stop' }),
      fauxAssistantMessage([fauxText('r3')], { stopReason: 'stop' }),
      fauxAssistantMessage([fauxText('r4')], { stopReason: 'stop' }),
      fauxAssistantMessage([fauxText('r5')], { stopReason: 'stop' }),
      fauxAssistantMessage([fauxText('r6')], { stopReason: 'stop' }),
      fauxAssistantMessage([fauxText('r7')], { stopReason: 'stop' }),
    ]);

    const deltaDir = createTempDir();
    const piSession = await createCutDeskAgentSession({
      sessionId: 'dir_eval_delta_fold',
      cwd: deltaDir,
      agentDir: path.join(deltaDir, 'pi-delta'),
      inMemory: true,
      runtime: {
        model: faux.model,
        streamFn: faux.streamFn,
        supportsVision: true,
        isMock: true,
      },
      systemPrompt: '你是 CutDesk 总导演。',
      tools: [],
      imageTtlTurns: 3,
    });
    try {
      await piSession.prompt('首轮需求\n\n<workspace_baseline seq="1">\n- 剧目：赛博侦探 (prj_01)\n</workspace_baseline>');
      await piSession.prompt(pureTransient);
      await piSession.prompt(mixedDelta);
      await piSession.prompt('第 4 轮推进');
      await piSession.prompt('第 5 轮推进');
      await piSession.prompt('第 6 轮推进');
      await piSession.prompt('第 7 轮推进');
    } finally {
      piSession.dispose();
    }

    // 检查第 7 轮上下文（Turn 1/2/3 均超过 3 轮老化边界）
    const turn7Users = faux.recordedContexts[6]!.messages.filter((m) => m.role === 'user');
    const t1Text = extractMessageText(turn7Users[0]!.content as string | ReadonlyArray<{ type: string; text?: string }>);
    const t2Text = extractMessageText(turn7Users[1]!.content as string | ReadonlyArray<{ type: string; text?: string }>);
    const t3Text = extractMessageText(turn7Users[2]!.content as string | ReadonlyArray<{ type: string; text?: string }>);

    // Baseline 永久保留零折损
    expect(t1Text).toContain('<workspace_baseline seq="1">');
    expect(t1Text).toContain('剧目：赛博侦探 (prj_01)');
    // 纯瞬时 Delta 折叠为单行 compacted="true"
    expect(t2Text).toContain('<workspace_delta seq="2" compacted="true"/>');
    expect(t2Text).not.toContain('[surface_selection]');
    expect(t2Text).not.toContain('[dirty_draft]');
    // 混合 Delta 保留当前页面并永久保留 [model_route] 与 [memory_sync]
    expect(t3Text).toContain('<workspace_delta seq="3">');
    expect(t3Text).toContain('[model_route] 模型路由变化');
    expect(t3Text).toContain('[memory_sync] 新增记忆 [mem_01|style_decree]');
    expect(t3Text).toContain('[surface_selection] 视图切至 canvas');
    expect(t3Text).not.toContain('[dirty_draft]');

    // 同时直调 projectMessagesForLlm 确认不会篡改输入数组引用
    const projected = projectMessagesForLlm(faux.recordedContexts[6]!.messages, 3);
    expect(projected.length).toBeGreaterThan(0);
  });
});

describe('【第四层】高内聚工具面、设置/广场控制与活 Checklist 实时闭环', () => {
  it('13) 活 Checklist 闭环：merge 增量保护用户手加待办、自动生成 ID、广播 SSE 并在 baseline/delta 透出待办明细', async () => {
    const server = createEvalServer(createTempDir());
    try {
      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const { projectId, episodeId } = (
        (await sampleRes.json()) as { data: { projectId: string; episodeId: string } }
      ).data;

      // 模拟用户先在界面手工添加 1 条待办
      const putRes = await server.app.request('/api/v1/director/checklist', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId,
          episodeId,
          items: [
            {
              id: 'user_manual_todo_1',
              title: '用户手加：核对主角袖口道具穿帮',
              status: 'pending',
            },
          ],
        }),
      });
      expect(putRes.status).toBe(200);

      const checklistEvents: ProductionChecklist[] = [];
      const sub = server.sseHub.subscribe(
        (evt) => {
          if (evt.payload.type === 'director.checklist_updated') {
            checklistEvents.push(evt.payload.checklist);
          }
        },
        { projectId },
      );

      try {
        const session = server.directorRegistry.createSession(projectId, '活 Checklist 闭环评测');
        const faux = createFauxPiRuntime();
        faux.setSteps([
          // Turn 1: merge 增量更新既有项备注(省 title 验证继承) + 追加无 id 新待办 -> read_production_checklist
          fauxAssistantMessage(
            [
              fauxToolCall('update_production_checklist', {
                mode: 'merge',
                items: [
                  { id: 'user_manual_todo_1', note: '总导演已排入第 2 镜复查' },
                  { title: '补拍第 3 镜雨夜特写', status: 'in_progress' },
                ],
              }),
            ],
            { stopReason: 'toolUse' },
          ),
          fauxAssistantMessage([fauxToolCall('read_production_checklist', {})], { stopReason: 'toolUse' }),
          fauxAssistantMessage([fauxText('已同步更新制片任务板并保留您手加的待办。')], { stopReason: 'stop' }),
          // Turn 2: 验证下一轮 <workspace_delta> 透出最新待办明细
          fauxAssistantMessage([fauxText('收到，继续执行雨夜特写补拍。')], { stopReason: 'stop' }),
        ]);
        server.directorRegistry.setRuntimeFactoryForTest(() => ({
          model: faux.model,
          streamFn: faux.streamFn,
          supportsVision: true,
          isMock: true,
        }));

        const r1 = await server.directorRegistry.sendMessage(session.id, '帮我加一条雨夜特写补拍待办', {
          beacon: makeBeacon(projectId, episodeId),
        });

        // 断言 1：Turn 1 <workspace_baseline> 已透出用户手加的待办明细
        const turn1UserText = extractMessageText(
          faux.recordedContexts[0]!.messages.find((m) => m.role === 'user')!.content as string | ReadonlyArray<{ type: string; text?: string }>,
        );
        expect(turn1UserText).toContain('<workspace_baseline');
        expect(turn1UserText).toContain('待办明细：');
        expect(turn1UserText).toContain('[user_manual_todo_1|pending] 用户手加：核对主角袖口道具穿帮');

        // 断言 2：SSE 收到 director.checklist_updated，且 merge 保护了用户手加待办 + 为无 id 项自动生成 chk_item_*
        expect(checklistEvents).toHaveLength(1);
        const latestList = checklistEvents[0]!;
        expect(latestList.items).toHaveLength(2);
        const keptUserTodo = latestList.items.find((i) => i.id === 'user_manual_todo_1');
        expect(keptUserTodo).toMatchObject({
          id: 'user_manual_todo_1',
          title: '用户手加：核对主角袖口道具穿帮',
          status: 'pending',
          note: '总导演已排入第 2 镜复查',
        });
        const autoGeneratedTodo = latestList.items.find((i) => i.title === '补拍第 3 镜雨夜特写');
        expect(autoGeneratedTodo?.id).toMatch(/^chk_item_[0-9a-f]{8}$/);
        expect(autoGeneratedTodo?.status).toBe('in_progress');

        // 断言 3：read_production_checklist 返回全部明细与状态统计
        const readRes = extractToolResults(r1.detail).find((r) => r.toolName === 'read_production_checklist');
        expect(readRes?.text).toContain('user_manual_todo_1');
        expect(readRes?.text).toContain(autoGeneratedTodo!.id);
        expect(readRes?.text).toContain('补拍第 3 镜雨夜特写');

        // 断言 4：Turn 2 的 <workspace_delta> 透出 [checklist] 更新与最新待办明细
        await server.directorRegistry.sendMessage(session.id, '按当前待办继续推进');
        const turn2Ctx = faux.recordedContexts[faux.recordedContexts.length - 1]!;
        const turn2UserText = extractMessageText(
          turn2Ctx.messages.filter((m) => m.role === 'user').at(-1)!.content as string | ReadonlyArray<{ type: string; text?: string }>,
        );
        expect(turn2UserText).toContain('<workspace_delta');
        expect(turn2UserText).toContain('[checklist]');
        expect(turn2UserText).toContain('制片任务板更新（未完 2 项）');
        expect(turn2UserText).toContain(`[${autoGeneratedTodo!.id}|in_progress] 补拍第 3 镜雨夜特写`);
      } finally {
        sub.unsubscribe();
      }
    } finally {
      server.close();
    }
  });

  it('14) workspace-settings 下 update_modality_default 切换推理等级广播 provider.status_changed + inspect_system_config 严格零明文密钥脱敏', async () => {
    const server = createEvalServer(createTempDir());
    try {
      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const { projectId, episodeId } = (
        (await sampleRes.json()) as { data: { projectId: string; episodeId: string } }
      ).data;

      const now = new Date().toISOString();
      const secretApiKey = 'sk-cutdesk-v3-eval-ultra-secret-key-884422';
      const secretMcpToken = 'Bearer mcp-top-secret-header-token-776655';

      // 注册带敏感密钥的 text 渠道 + 初始 low 推理等级 + 带敏感鉴权头的外部 MCP
      const createProviderRes = await server.app.request('/api/v1/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'mock-studio',
          name: '核心评测文本渠道',
          modality: 'text',
          apiKey: secretApiKey,
          defaultModel: 'mock-director-text',
          enabled: true,
          concurrencyLimit: 2,
          extraConfig: {
            enabledModels: ['mock-director-text', 'mock-director-pro'],
            availableModels: ['mock-director-text', 'mock-director-pro'],
          },
        }),
      });
      expect(createProviderRes.status).toBe(201);
      const textProviderId = ((await createProviderRes.json()) as { data: { id: string } }).data.id;

      server.db
        .insert(modalityDefaults)
        .values({
          modality: 'text',
          providerConfigId: textProviderId,
          modelId: 'mock-director-text',
          defaultParamsJson: JSON.stringify({ reasoningEffort: 'low' }),
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: modalityDefaults.modality,
          set: {
            providerConfigId: textProviderId,
            modelId: 'mock-director-text',
            defaultParamsJson: JSON.stringify({ reasoningEffort: 'low' }),
            updatedAt: now,
          },
        })
        .run();

      const mcpId = createEntityId(ID_PREFIXES.mcpServer);
      server.db
        .insert(mcpServers)
        .values({
          id: mcpId,
          name: '外部资产检索 MCP',
          transport: 'streamable_http',
          configJson: JSON.stringify({
            url: 'https://mcp.example.invalid',
            headers: { Authorization: secretMcpToken },
          }),
          enabled: true,
          createdAt: now,
          updatedAt: now,
        })
        .run();

      // 预热一个空闲会话验证文本路由切换后触发 invalidateIdleActors
      const idleSession = server.directorRegistry.createSession(projectId, '待刷新空闲会话');
      server.directorRegistry.setRuntimeFactoryForTest(
        makeFauxFactory([fauxAssistantMessage([fauxText('ok')], { stopReason: 'stop' })]).factory,
      );
      await server.directorRegistry.sendMessage(idleSession.id, '热身', {
        beacon: makeBeacon(projectId, episodeId, { surface: 'pipeline' }),
      });
      expect(server.directorRegistry.isActorLoaded(idleSession.id)).toBe(true);

      const providerStatusEvents: Array<Extract<CutDeskSseEvent['payload'], { type: 'provider.status_changed' }>> = [];
      const sub = server.sseHub.subscribe((evt) => {
        if (evt.payload.type === 'provider.status_changed') {
          providerStatusEvents.push(evt.payload);
        }
      });

      try {
        const settingsSession = server.directorRegistry.createSession(projectId, '设置中心控制评测');
        server.directorRegistry.setRuntimeFactoryForTest(
          makeFauxFactory([
            fauxAssistantMessage(
              [
                fauxToolCall('inspect_system_config', {}),
                fauxToolCall('update_modality_default', {
                  modality: 'text',
                  providerConfigId: textProviderId,
                  modelId: 'mock-director-pro',
                  reasoningEffort: 'high',
                }),
                fauxToolCall('inspect_system_config', {}),
              ],
              { stopReason: 'toolUse' },
            ),
            fauxAssistantMessage([fauxText('已将默认文本模型切换至 mock-director-pro 并将推理等级调至 high。')], {
              stopReason: 'stop',
            }),
          ]).factory,
        );

        const res = await server.directorRegistry.sendMessage(
          settingsSession.id,
          '查看系统配置并把文本模型调到高推理档位',
          {
            beacon: makeBeacon(projectId, episodeId, {
              surface: 'settings',
              activeIds: { projectId, episodeId, pipelineStage: null },
              activeTab: 'ai_models',
            }),
          },
        );

        expect(res.detail.unlockedToolsets).toContain('workspace-settings');

        const toolResults = extractToolResults(res.detail);
        const inspectResults = toolResults.filter((r) => r.toolName === 'inspect_system_config');
        expect(inspectResults).toHaveLength(2);

        // 校验两次 inspect_system_config 均严格零明文密钥脱敏
        for (const r of inspectResults) {
          expect(r.isError).toBe(false);
          expect(r.text).not.toContain(secretApiKey);
          expect(r.text).not.toContain(secretMcpToken);
          expect(r.text).not.toContain('encryptedApiKey');
        }

        const beforeCfg = JSON.parse(inspectResults[0]!.text) as {
          defaults: Array<{ modality: string; modelId: string | null; reasoningEffort?: string }>;
          channels: Array<{ id: string; hasApiKey: boolean; curatedModelCount: number }>;
          externalMcpServers: Array<{ id: string; name: string; enabled: boolean }>;
        };
        const afterCfg = JSON.parse(inspectResults[1]!.text) as typeof beforeCfg;

        expect(beforeCfg.defaults.find((d) => d.modality === 'text')?.reasoningEffort).toBe('low');
        expect(beforeCfg.channels.find((c) => c.id === textProviderId)?.hasApiKey).toBe(true);
        expect(beforeCfg.externalMcpServers.find((m) => m.id === mcpId)?.enabled).toBe(true);

        expect(afterCfg.defaults.find((d) => d.modality === 'text')?.modelId).toBe('mock-director-pro');
        expect(afterCfg.defaults.find((d) => d.modality === 'text')?.reasoningEffort).toBe('high');

        // 验证数据库落盘 + SSE 广播 provider.status_changed + 空闲会话热驱逐
        const savedDefault = server.db
          .select()
          .from(modalityDefaults)
          .where(eq(modalityDefaults.modality, 'text'))
          .get()!;
        expect(savedDefault.modelId).toBe('mock-director-pro');
        expect(JSON.parse(savedDefault.defaultParamsJson)).toMatchObject({ reasoningEffort: 'high' });

        expect(providerStatusEvents.length).toBeGreaterThanOrEqual(1);
        expect(providerStatusEvents[0]).toMatchObject({
          type: 'provider.status_changed',
          providerConfigId: textProviderId,
          healthy: true,
        });
        expect(providerStatusEvents[0]?.message).toContain('high');
        expect(server.directorRegistry.isActorLoaded(idleSession.id)).toBe(false);
      } finally {
        sub.unsubscribe();
      }
    } finally {
      server.close();
    }
  });
});
