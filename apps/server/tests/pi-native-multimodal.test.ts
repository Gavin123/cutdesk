import os from 'node:os';
import path from 'node:path';
import type {
  GrokAuthProviderPort,
  ProviderRuntimeConfig,
  SafeHttpClientPort,
  SafeHttpRequest,
} from '@cutdesk/providers';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearRuntimeVisionCacheForTest,
  createCutDeskAgentSession,
  createDirectorLiveRuntime,
  createTaskRunnerRuntime,
  fauxAssistantMessage,
  fauxToolCall,
  type DirectorRuntimeHandle,
  type EngineTool,
  type TranscriptContext,
} from '../src/agent/pi-adapter/index.js';

const TEST_CWD = os.tmpdir();
const TEST_AGENT_DIR = path.join(os.tmpdir(), 'cutdesk-test-pi-agent-mm');

function callStreamFn(
  runtime: DirectorRuntimeHandle,
  ctx: TranscriptContext,
  opts?: { signal?: AbortSignal },
) {
  return (runtime.streamFn as unknown as (
    m: DirectorRuntimeHandle['model'],
    c: TranscriptContext,
    o?: { signal?: AbortSignal },
  ) => {
    [Symbol.asyncIterator]: () => AsyncIterator<{ type: string; delta?: string }>;
    result: () => Promise<{ stopReason: string; errorMessage?: string }>;
  })(runtime.model, ctx, opts);
}

function makeConfig(overrides: Partial<ProviderRuntimeConfig> = {}): ProviderRuntimeConfig {
  return {
    id: overrides.id ?? 'cfg_b_exec',
    providerId: overrides.providerId ?? 'openai-compat',
    name: overrides.name ?? '阶段 B 测试渠道',
    modality: 'text',
    baseUrl: overrides.baseUrl === undefined ? 'https://relay.invalid/v1' : overrides.baseUrl,
    apiKey: overrides.apiKey === undefined ? 'sk-test-key' : overrides.apiKey,
    isLocalService: overrides.isLocalService ?? false,
    defaultModel: overrides.defaultModel ?? 'gpt-4o',
    relayProfile: null,
    pricingSettings: null,
    budget: null,
    extraConfig: overrides.extraConfig ?? {},
  };
}

function makeSseChunks(frames: readonly string[]): AsyncIterable<string> {
  return (async function* () {
    for (const frame of frames) {
      yield `data: ${frame}\r\n\r\n`;
    }
  })();
}

afterEach(() => {
  clearRuntimeVisionCacheForTest();
});

describe('CD-001 阶段 B 执行侧端到端验证（T03～T06）', () => {
  it('T04：混合并行工具调用（合法空对象 + 合法带参 + 截断 JSON + 非对象 + 缺必填参）在 PiEngineSession 中零非法副作用、不消费审批令牌且不泄露原始入参', async () => {
    const executedCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const gatedCalls: Array<{ toolName: string; args: Record<string, unknown> }> = [];
    const seenRequests: Array<Record<string, unknown>> = [];
    let callTurn = 0;

    const httpClient: SafeHttpClientPort = {
      request: async () => {
        throw new Error('不应回退非流式通道');
      },
      requestStream: async (req) => {
        callTurn += 1;
        seenRequests.push(JSON.parse(req.body ?? '{}') as Record<string, unknown>);
        if (callTurn === 1) {
          const toolCalls = [
            { index: 0, id: 'tc_empty_ok', type: 'function', function: { name: 'ping_empty', arguments: '{}' } },
            { index: 1, id: 'tc_valid_args', type: 'function', function: { name: 'paid_action', arguments: '{"target":"shot_1"}' } },
            { index: 2, id: 'tc_trunc_json', type: 'function', function: { name: 'paid_action', arguments: '{"secret_token":"SENSITIVE_999"' } },
            { index: 3, id: 'tc_non_obj', type: 'function', function: { name: 'paid_action', arguments: '["bad_array"]' } },
            { index: 4, id: 'tc_missing_req', type: 'function', function: { name: 'paid_action', arguments: '{}' } },
          ];
          return {
            ok: true,
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
            chunks: makeSseChunks([
              JSON.stringify({ choices: [{ delta: { tool_calls: toolCalls }, finish_reason: 'tool_calls' }] }),
              '[DONE]',
            ]),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
          chunks: makeSseChunks([
            JSON.stringify({ choices: [{ delta: { content: '已完成合法调用并跳过异常参数。' }, finish_reason: 'stop' }] }),
            '[DONE]',
          ]),
        };
      },
    };

    const runtime = createDirectorLiveRuntime({
      config: makeConfig(),
      modelId: 'gpt-4o',
      httpClient,
    });

    const tools: EngineTool[] = [
      {
        name: 'ping_empty',
        label: '无参空对象探测',
        description: '接受空对象参数的合法工具',
        safetyClass: 'read_only',
        executionMode: 'parallel',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        execute: async (_id, args) => {
          executedCalls.push({ name: 'ping_empty', args });
          return { content: [{ type: 'text', text: 'ping_ok' }] };
        },
      },
      {
        name: 'paid_action',
        label: '需审批目标动作',
        description: '需要 target 必填字段的受控动作',
        safetyClass: 'billable_confirm',
        executionMode: 'parallel',
        parameters: {
          type: 'object',
          properties: { target: { type: 'string', minLength: 1 } },
          required: ['target'],
          additionalProperties: false,
        },
        execute: async (_id, args) => {
          executedCalls.push({ name: 'paid_action', args });
          return { content: [{ type: 'text', text: `done:${String(args['target'])}` }] };
        },
      },
    ];

    const session = await createCutDeskAgentSession({
      sessionId: 'ses_t04',
      cwd: TEST_CWD,
      agentDir: TEST_AGENT_DIR,
      inMemory: true,
      systemPrompt: '你是总导演测试内核。',
      runtime,
      tools,
      beforeToolGate: (ctx) => {
        gatedCalls.push({ toolName: ctx.toolName, args: ctx.args });
        return undefined;
      },
    });

    const result = await session.prompt('执行混合并行工具');
    expect(result.finalText).toContain('已完成合法调用');
    expect(callTurn).toBe(2);

    // 仅 2 个合法工具通过校验进入 beforeToolGate 与 execute；3 个非法/缺参工具 0 副作用、不消费审批令牌
    expect(gatedCalls).toEqual([
      { toolName: 'ping_empty', args: {} },
      { toolName: 'paid_action', args: { target: 'shot_1' } },
    ]);
    expect(executedCalls).toEqual([
      { name: 'ping_empty', args: {} },
      { name: 'paid_action', args: { target: 'shot_1' } },
    ]);

    // 核对第二跳发往模型的 tool 回执：非法 JSON 的错误回执绝不泄露原始敏感字段
    const secondReqMessages = seenRequests[1]!['messages'] as Array<{ role: string; tool_call_id?: string; content?: string }>;
    const toolMsgs = secondReqMessages.filter((m) => m.role === 'tool');
    expect(toolMsgs).toHaveLength(5);
    const truncMsg = toolMsgs.find((m) => m.tool_call_id === 'tc_trunc_json');
    expect(truncMsg?.content).toContain('JSON');
    expect(truncMsg?.content).not.toContain('SENSITIVE_999');
    const missingReqMsg = toolMsgs.find((m) => m.tool_call_id === 'tc_missing_req');
    expect(missingReqMsg?.content).toMatch(/target|required|Validation failed/i);
  });

  it('T03：Google 独立用户轮次不误合并，且跨模型历史剥离旧 thoughtSignature / thinkingSignature', async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const httpClient: SafeHttpClientPort = {
      request: async () => {
        throw new Error('不应走非流式');
      },
      requestStream: async (req) => {
        capturedBodies.push(JSON.parse(req.body ?? '{}') as Record<string, unknown>);
        return {
          ok: true,
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
          chunks: makeSseChunks([
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: '收到' }] }, finishReason: 'STOP' }],
              usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
            }),
          ]),
        };
      },
    };

    const runtime = createTaskRunnerRuntime({
      config: makeConfig({
        providerId: 'gemini-vertex',
        baseUrl: 'https://generativelanguage.googleapis.com',
        apiKey: 'AIza-test-key',
      }),
      modelId: 'gemini-3-pro',
      httpClient,
    });

    // 构造包含：1) 两轮独立连续 user；2) 跨模型 assistant（旧 gemini-2.5-pro 带思考签名与工具签名）；3) 同模型 assistant（gemini-3-pro 带签名）
    const crossModelAssistant = {
      ...fauxAssistantMessage(
        [
          { type: 'thinking', thinking: '旧模型思考', thinkingSignature: 'b2xkX3RoaW5r' },
          { ...fauxToolCall('inspect', { id: 'old' }, { id: 'tc_old' }), thoughtSignature: 'b2xkX2NhbGw=' },
        ],
        { stopReason: 'toolUse' },
      ),
      api: 'google-generative-ai',
      provider: 'gemini-vertex',
      model: 'gemini-2.5-pro',
    };
    const sameModelAssistant = {
      ...fauxAssistantMessage(
        [
          { type: 'thinking', thinking: '同模型思考', thinkingSignature: 'c2FtZV90aGluaw==' },
          { ...fauxToolCall('inspect', { id: 'new' }, { id: 'tc_new' }), thoughtSignature: 'c2FtZV9jYWxs' },
        ],
        { stopReason: 'toolUse' },
      ),
      api: 'google-generative-ai',
      provider: 'gemini-vertex',
      model: 'gemini-3-pro',
    };

    const ctx = {
      messages: [
        { role: 'user', content: '独立用户第一轮', timestamp: 1 },
        { role: 'user', content: '独立用户第二轮', timestamp: 2 },
        crossModelAssistant,
        { role: 'toolResult', toolCallId: 'tc_old', toolName: 'inspect', content: [{ type: 'text', text: 'ok1' }], isError: false, timestamp: 3 },
        sameModelAssistant,
        { role: 'toolResult', toolCallId: 'tc_new', toolName: 'inspect', content: [{ type: 'text', text: 'ok2' }], isError: false, timestamp: 4 },
        { role: 'user', content: '紧跟工具结果的插话', timestamp: 5 },
      ],
    } as unknown as TranscriptContext;

    const stream = callStreamFn(runtime, ctx, {});
    const res = await stream.result();
    expect(res.stopReason).toBe('stop');
    expect(capturedBodies).toHaveLength(1);

    const contents = capturedBodies[0]!['contents'] as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    // 前两条独立用户轮次必须保持分离，不被误合并
    expect(contents[0]).toEqual({ role: 'user', parts: [{ text: '独立用户第一轮' }] });
    expect(contents[1]).toEqual({ role: 'user', parts: [{ text: '独立用户第二轮' }] });

    // 跨模型 model 轮次（gemini-2.5-pro -> gemini-3-pro）必须剥离旧 thoughtSignature 与 thinkingSignature
    const crossModelContent = contents[2]!;
    expect(crossModelContent.role).toBe('model');
    expect(JSON.stringify(crossModelContent)).not.toContain('b2xkX3RoaW5r');
    expect(JSON.stringify(crossModelContent)).not.toContain('b2xkX2NhbGw=');
    expect(crossModelContent.parts.some((p) => 'functionCall' in p)).toBe(true);

    // 同模型 model 轮次（gemini-3-pro）完整保留思考与工具签名
    const sameModelContent = contents[4]!;
    expect(sameModelContent.role).toBe('model');
    expect(sameModelContent.parts.some((p) => p['thought'] === true && p['thoughtSignature'] === 'c2FtZV90aGluaw==')).toBe(true);
    expect(sameModelContent.parts.some((p) => 'functionCall' in p && p['thoughtSignature'] === 'c2FtZV9jYWxs')).toBe(true);

    // 紧跟工具结果的插话必须与本批 functionResponse 合并到同一 user
    const mergedToolAndSteer = contents[5]!;
    expect(mergedToolAndSteer.role).toBe('user');
    expect(mergedToolAndSteer.parts[0]).toHaveProperty('functionResponse');
    expect(mergedToolAndSteer.parts.some((p) => p['text'] === '紧跟工具结果的插话')).toBe(true);
  });

  it('T05：Grok 401 刷新 + OpenAI 三项降级组合严格有界（最多 5 次）；Google 推理降级 level→budget→remove 最多 3 次；视觉审片禁剥图与本地无密钥/Vertex Bearer 分支隔离', async () => {
    // 1) Grok 401 + stream_options + reasoning + vision 组合降级（含首发恰好 5 次，二次 401 不再刷新）
    const grokRequests: Array<{ auth: string; body: Record<string, unknown> }> = [];
    let refreshCount = 0;
    const grokAuth: GrokAuthProviderPort = {
      getAccessToken: async (_key, opts) => {
        if (opts?.forceRefresh) {
          refreshCount += 1;
          return { accessToken: `grok-refreshed-${refreshCount}`, expiresAt: Date.now() + 60_000 };
        }
        return { accessToken: 'grok-initial', expiresAt: Date.now() + 60_000 };
      },
    };
    const grokClient: SafeHttpClientPort = {
      request: async () => {
        throw new Error('不应切非流式');
      },
      requestStream: async (req) => {
        const body = JSON.parse(req.body ?? '{}') as Record<string, unknown>;
        const auth = req.headers?.['Authorization'] ?? '';
        grokRequests.push({ auth, body });
        if (grokRequests.length === 1) {
          return { ok: false, status: 401, headers: {} as Record<string, string>, errorBodyText: 'expired', chunks: makeSseChunks([]) };
        }
        if (grokRequests.length === 2) {
          return { ok: false, status: 400, headers: {} as Record<string, string>, errorBodyText: 'unsupported image_url input', chunks: makeSseChunks([]) };
        }
        if (grokRequests.length === 3) {
          return { ok: false, status: 422, headers: {} as Record<string, string>, errorBodyText: 'unknown field stream_options', chunks: makeSseChunks([]) };
        }
        if (grokRequests.length === 4) {
          return { ok: false, status: 400, headers: {} as Record<string, string>, errorBodyText: 'unknown parameter reasoning_effort', chunks: makeSseChunks([]) };
        }
        return {
          ok: true,
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
          chunks: makeSseChunks([
            JSON.stringify({ choices: [{ delta: { content: 'grok ok' }, finish_reason: 'stop' }] }),
            '[DONE]',
          ]),
        };
      },
    };
    const grokRuntime = createDirectorLiveRuntime({
      config: makeConfig({ id: 'cfg_grok_combo', providerId: 'grok-build', baseUrl: 'https://grok.invalid/v1', apiKey: 'sso-raw-secret' }),
      modelId: 'grok-4.7',
      httpClient: grokClient,
      grokAuthProvider: grokAuth,
      reasoningEffort: 'high',
    });
    const imgCtx = {
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '看图' },
            { type: 'image', data: 'YQ==', mimeType: 'image/png' },
          ],
          timestamp: 1,
        },
      ],
    } as unknown as TranscriptContext;
    const grokRes = await callStreamFn(grokRuntime, imgCtx, {}).result();
    expect(grokRes.stopReason).toBe('stop');
    expect(refreshCount).toBe(1);
    expect(grokRequests).toHaveLength(5);
    expect(grokRequests[0]!.auth).toBe('Bearer grok-initial');
    expect(grokRequests[1]!.auth).toBe('Bearer grok-refreshed-1');
    expect(JSON.stringify(grokRequests[2]!.body)).not.toContain('image_url');
    expect(grokRequests[3]!.body).not.toHaveProperty('stream_options');
    expect(grokRequests[4]!.body).not.toHaveProperty('reasoning_effort');

    // 2) 视觉审片 allowVisionDowngrade=false：400 视觉拒收绝不剥图重发
    let qaReqCount = 0;
    const qaClient: SafeHttpClientPort = {
      request: async () => {
        throw new Error('不应切非流式');
      },
      requestStream: async () => {
        qaReqCount += 1;
        return { ok: false, status: 400, headers: {}, errorBodyText: 'image_url is not supported', chunks: makeSseChunks([]) };
      },
    };
    const qaRuntime = createDirectorLiveRuntime({
      config: makeConfig({ id: 'cfg_qa_strict' }),
      modelId: 'gpt-4o',
      httpClient: qaClient,
      allowVisionDowngrade: false,
    });
    const qaRes = await callStreamFn(qaRuntime, imgCtx, {}).result();
    expect(qaRes.stopReason).toBe('error');
    expect(qaReqCount).toBe(1);

    // 3) Google AI Studio 推理参数三级降级（thinkingLevel -> thinkingBudget -> 移除 thinkingConfig，含首发最多 3 次）
    const googleBodies: Array<Record<string, unknown>> = [];
    const googleClient: SafeHttpClientPort = {
      request: async () => {
        throw new Error('不应切非流式');
      },
      requestStream: async (req) => {
        googleBodies.push(JSON.parse(req.body ?? '{}') as Record<string, unknown>);
        return {
          ok: false,
          status: 400,
          headers: {},
          errorBodyText: 'Unknown name "thinkingConfig": invalid reasoning parameter',
          chunks: makeSseChunks([]),
        };
      },
    };
    const googleRuntime = createDirectorLiveRuntime({
      config: makeConfig({
        id: 'cfg_google_downgrade',
        providerId: 'gemini-vertex',
        baseUrl: 'https://generativelanguage.googleapis.com',
        apiKey: 'AIza-google-downgrade',
      }),
      modelId: 'gemini-3-pro',
      httpClient: googleClient,
      reasoningEffort: 'high',
    });
    const textCtx = { messages: [{ role: 'user', content: '测试降级', timestamp: 1 }] } as unknown as TranscriptContext;
    const googleRes = await callStreamFn(googleRuntime, textCtx, {}).result();
    expect(googleRes.stopReason).toBe('error');
    expect(googleBodies).toHaveLength(3);
    expect((googleBodies[0]!['generationConfig'] as Record<string, unknown>)['thinkingConfig']).toHaveProperty('thinkingLevel');
    expect((googleBodies[1]!['generationConfig'] as Record<string, unknown>)['thinkingConfig']).toHaveProperty('thinkingBudget');
    expect((googleBodies[2]!['generationConfig'] as Record<string, unknown>)['thinkingConfig']).toBeUndefined();

    // 4) 本地无密钥 OpenAI 兼容服务（isLocalService=true, apiKey=''）走显式无密钥兼容分支，不伪造 Authorization
    const localReqs: SafeHttpRequest[] = [];
    const localClient: SafeHttpClientPort = {
      request: async () => {
        throw new Error('不应切非流式');
      },
      requestStream: async (req) => {
        localReqs.push(req);
        return {
          ok: true,
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
          chunks: makeSseChunks([
            JSON.stringify({ choices: [{ delta: { content: 'local ok' }, finish_reason: 'stop' }] }),
            '[DONE]',
          ]),
        };
      },
    };
    const localRuntime = createDirectorLiveRuntime({
      config: makeConfig({
        id: 'cfg_local_ollama',
        baseUrl: 'http://127.0.0.1:11434/v1',
        apiKey: '',
        isLocalService: true,
      }),
      modelId: 'qwen2.5:14b',
      httpClient: localClient,
    });
    const localRes = await callStreamFn(localRuntime, textCtx, {}).result();
    expect(localRes.stopReason).toBe('stop');
    expect(localReqs).toHaveLength(1);
    expect(localReqs[0]!.allowLocalService).toBe(true);
    expect(localReqs[0]!.headers?.['Authorization']).toBeUndefined();
  });

  it('T06：首块前/首块后取消彻底中止迭代器且无续发；HTTP 400 上下文超限在 PiEngineSession 仅触发一次紧急压缩续跑', async () => {
    // 1) 首块前取消：零出站
    let preAbortCalls = 0;
    const preCtrl = new AbortController();
    preCtrl.abort(new DOMException('stop', 'AbortError'));
    const preRuntime = createDirectorLiveRuntime({
      config: makeConfig({ id: 'cfg_abort_pre' }),
      modelId: 'gpt-4o',
      httpClient: {
        request: async () => {
          preAbortCalls += 1;
          return { ok: true, status: 200, headers: {}, bodyText: '{}' };
        },
        requestStream: async () => {
          preAbortCalls += 1;
          return { ok: true, status: 200, headers: { 'content-type': 'text/event-stream' }, chunks: makeSseChunks([]) };
        },
      },
    });
    const textCtx = { messages: [{ role: 'user', content: '开始', timestamp: 1 }] } as unknown as TranscriptContext;
    const preRes = await callStreamFn(preRuntime, textCtx, { signal: preCtrl.signal }).result();
    expect(preRes.stopReason).toBe('aborted');
    expect(preAbortCalls).toBe(0);

    // 2) 首块后取消：req.signal 被中止、迭代器被关闭且无续发
    const midCtrl = new AbortController();
    let midClosed = false;
    let midSignalAborted = false;
    let midCalls = 0;
    const midRuntime = createDirectorLiveRuntime({
      config: makeConfig({ id: 'cfg_abort_mid' }),
      modelId: 'gpt-4o',
      httpClient: {
        request: async () => {
          throw new Error('不应切非流式');
        },
        requestStream: async (req) => {
          midCalls += 1;
          const abortSig = req.signal as AbortSignal | undefined;
          abortSig?.addEventListener('abort', () => {
            midSignalAborted = true;
          }, { once: true });
          return {
            ok: true,
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
            chunks: (async function* () {
              try {
                yield `data: ${JSON.stringify({ choices: [{ delta: { content: '第一段' }, finish_reason: null }] })}\n\n`;
                await new Promise<void>((resolve, reject) => {
                  const timer = setTimeout(resolve, 500);
                  abortSig?.addEventListener(
                    'abort',
                    () => {
                      clearTimeout(timer);
                      reject(new DOMException('aborted', 'AbortError'));
                    },
                    { once: true },
                  );
                });
                yield `data: ${JSON.stringify({ choices: [{ delta: { content: '绝不该到达' }, finish_reason: 'stop' }] })}\n\n`;
              } finally {
                midClosed = true;
              }
            })(),
          };
        },
      },
    });
    const midStream = callStreamFn(midRuntime, textCtx, { signal: midCtrl.signal });
    const receivedTexts: string[] = [];
    for await (const evt of midStream) {
      if (evt.type === 'text_delta' && evt.delta) {
        receivedTexts.push(evt.delta);
        midCtrl.abort(new DOMException('user-stop', 'AbortError'));
      }
    }
    const midFinal = await midStream.result();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(receivedTexts).toEqual(['第一段']);
    expect(midFinal.stopReason).toBe('aborted');
    expect(midCalls).toBe(1);
    expect(midSignalAborted).toBe(true);
    expect(midClosed).toBe(true);

    // 3) 真实原生流返回 HTTP 400 context_length_exceeded -> PiEngineSession 紧急压缩仅续跑一次成功
    let overflowAttempt = 0;
    let compactCalls = 0;
    const overflowRuntime = createDirectorLiveRuntime({
      config: makeConfig({ id: 'cfg_overflow' }),
      modelId: 'gpt-4o',
      httpClient: {
        request: async () => {
          throw new Error('不应切非流式');
        },
        requestStream: async () => {
          overflowAttempt += 1;
          if (overflowAttempt === 1) {
            return {
              ok: false,
              status: 400,
              headers: { 'content-type': 'application/json' },
              errorBodyText: JSON.stringify({ error: { code: 'context_length_exceeded', message: 'maximum context length exceeded' } }),
              chunks: makeSseChunks([]),
            };
          }
          return {
            ok: true,
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
            chunks: makeSseChunks([
              JSON.stringify({ choices: [{ delta: { content: '压缩续跑成功' }, finish_reason: 'stop' }] }),
              '[DONE]',
            ]),
          };
        },
      },
    });

    const seedTurns = [1, 2, 3, 4].flatMap((idx) => [
      {
        turnId: `trn_u_${idx}`,
        turnIndex: (idx - 1) * 2,
        role: 'user' as const,
        parts: [{ kind: 'text' as const, text: `历史指令 #${idx}` }],
        createdAt: new Date(1_700_000_000_000 + idx * 2000).toISOString(),
      },
      {
        turnId: `trn_a_${idx}`,
        turnIndex: (idx - 1) * 2 + 1,
        role: 'assistant' as const,
        parts: [{ kind: 'text' as const, text: `历史回复 #${idx}` }],
        createdAt: new Date(1_700_000_000_000 + idx * 2000 + 500).toISOString(),
      },
    ]);

    const overflowSession = await createCutDeskAgentSession({
      sessionId: 'ses_overflow',
      cwd: TEST_CWD,
      agentDir: TEST_AGENT_DIR,
      inMemory: true,
      systemPrompt: '系统提示词',
      runtime: overflowRuntime,
      tools: [],
      initialTranscript: { schemaVersion: 1, turns: seedTurns },
      onCompactContext: async () => {
        compactCalls += 1;
        return {
          summary: '<session_checkpoint>已压缩历史摘要</session_checkpoint>',
          workspaceBaselineXml: '<workspace_baseline />',
        };
      },
    });

    const recovered = await overflowSession.prompt('第 5 轮触发超限');
    expect(overflowAttempt).toBe(2);
    expect(compactCalls).toBe(1);
    expect(recovered.overflowDetected).toBe(true);
    expect(recovered.compactedCount).toBe(1);
    expect(recovered.finalText).toBe('压缩续跑成功');

    // 4) 若续跑后依然返回上下文超限，严格封顶仅续跑一次，绝不死循环
    let alwaysOverflowAttempts = 0;
    let alwaysOverflowCompacts = 0;
    const cappedRuntime = createDirectorLiveRuntime({
      config: makeConfig({ id: 'cfg_overflow_cap' }),
      modelId: 'gpt-4o',
      httpClient: {
        request: async () => {
          throw new Error('不应切非流式');
        },
        requestStream: async () => {
          alwaysOverflowAttempts += 1;
          return {
            ok: false,
            status: 400,
            headers: { 'content-type': 'application/json' },
            errorBodyText: JSON.stringify({ error: { code: 'context_length_exceeded', message: 'maximum context length exceeded' } }),
            chunks: makeSseChunks([]),
          };
        },
      },
    });
    const cappedSession = await createCutDeskAgentSession({
      sessionId: 'ses_overflow_cap',
      cwd: TEST_CWD,
      agentDir: TEST_AGENT_DIR,
      inMemory: true,
      systemPrompt: '系统提示词',
      runtime: cappedRuntime,
      tools: [],
      initialTranscript: { schemaVersion: 1, turns: seedTurns },
      onCompactContext: async () => {
        alwaysOverflowCompacts += 1;
        return {
          summary: '<session_checkpoint>紧急压缩摘要</session_checkpoint>',
          workspaceBaselineXml: '<workspace_baseline />',
        };
      },
    });
    const cappedRes = await cappedSession.prompt('持续超限防死循环测试');
    expect(alwaysOverflowAttempts).toBe(2);
    expect(alwaysOverflowCompacts).toBe(1);
    expect(cappedRes.overflowDetected).toBe(true);
    expect(cappedRes.compactedCount).toBe(1);
  });
});
