import type { ProviderRuntimeConfig, SafeHttpRequest, SafeHttpClientPort } from '@cutdesk/providers';
import {
  createDirectorLiveRuntime,
  createFauxPiRuntime,
  createTaskRunnerRuntime,
  fauxAssistantMessage,
  fauxToolCall,
  normalizeAnthropicBaseUrl,
  type TranscriptContext,
} from '../src/agent/pi-adapter/index.js';
import { wrapGeminiRelayStream, wrapOpenAiRelayStream } from '../src/agent/pi-adapter/relay-helpers.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearRuntimeVisionCacheForTest,
  invalidateRuntimeVisionCacheForConfig,
  markRuntimeVisionUnsupported,
  resolveModelSupportsVision,
} from '../src/agent/pi-adapter/vision-capability.js';
import { buildModelHttpError, createSdkFetchFromHttpClient } from '../src/security/sdk-fetch.js';
import { createSafeHttpClientPort } from '../src/security/ssrf.js';

function makeRuntimeConfig(overrides: { id?: string; name?: string; providerId?: string; baseUrl?: string | null; apiKey?: string; extraConfig?: Record<string, unknown> } = {}): ProviderRuntimeConfig {
  return {
    id: overrides.id ?? 'cfg_text_a',
    providerId: overrides.providerId ?? 'openai-compat',
    name: overrides.name ?? 'OpenAI 渠道 A',
    modality: 'text',
    baseUrl: overrides.baseUrl === undefined ? 'https://api.example.com' : overrides.baseUrl,
    apiKey: overrides.apiKey ?? 'sk-test-a',
    isLocalService: false,
    defaultModel: 'custom-vlm-1',
    relayProfile: null,
    pricingSettings: null,
    budget: null,
    extraConfig: overrides.extraConfig ?? {},
  };
}

function makeNoopHttpClient(): SafeHttpClientPort {
  return {
    request: async () => ({ status: 200, ok: true, headers: {}, bodyText: '{}' }),
    requestStream: async () => ({
      status: 200,
      ok: true,
      headers: { 'content-type': 'text/event-stream' },
      chunks: (async function* () {
        yield 'data: [DONE]\n\n';
      })(),
    }),
  };
}

describe('CD-001 阶段 A：单一运行时决策与受控 sdk-fetch 边界', () => {
  afterEach(() => {
    clearRuntimeVisionCacheForTest();
  });

  it('A2：主会话与子任务对同一渠道得到完全一致的模型规格，且同插件双渠道视觉降级严格按 configId 隔离', () => {
    const httpClient = makeNoopHttpClient();
    const cfgA = makeRuntimeConfig({ id: 'cfg_text_a', name: '渠道 A' });
    const cfgB = makeRuntimeConfig({ id: 'cfg_text_b', name: '渠道 B' });

    const directorA = createDirectorLiveRuntime({
      config: cfgA,
      modelId: 'custom-vlm-1',
      httpClient,
      reasoningEffort: 'high',
    });
    const taskA = createTaskRunnerRuntime({
      config: cfgA,
      modelId: 'custom-vlm-1',
      httpClient,
      reasoningEffort: 'high',
    });

    expect(directorA.model).toEqual(taskA.model);
    expect(directorA.apiKey).toBe(taskA.apiKey);
    expect(directorA.supportsVision).toBe(true);
    expect(taskA.supportsVision).toBe(true);

    // 渠道 A 在运行期被标记不支持视觉，渠道 B（同插件同模型）必须不受污染
    markRuntimeVisionUnsupported('openai-compat', 'custom-vlm-1', cfgA.id);
    expect(
      resolveModelSupportsVision({
        configId: cfgA.id,
        providerId: 'openai-compat',
        modelId: 'custom-vlm-1',
      }),
    ).toBe(false);
    expect(
      resolveModelSupportsVision({
        configId: cfgB.id,
        providerId: 'openai-compat',
        modelId: 'custom-vlm-1',
      }),
    ).toBe(true);

    // 显式 extraConfig.supportsVision=true 优先于运行期降级缓存
    expect(
      resolveModelSupportsVision({
        configId: cfgA.id,
        providerId: 'openai-compat',
        modelId: 'custom-vlm-1',
        extraConfig: { supportsVision: true },
      }),
    ).toBe(true);

    // 配置更新清理缓存后，渠道 A 恢复判定
    invalidateRuntimeVisionCacheForConfig(cfgA.id);
    expect(
      resolveModelSupportsVision({
        configId: cfgA.id,
        providerId: 'openai-compat',
        modelId: 'custom-vlm-1',
      }),
    ).toBe(true);
  });

  it('A3：sdk-fetch 覆盖请求前取消、首块后取消、慢消费者背压、UTF-8 跨块、204 空体、错误保留与不支持方法拒绝', async () => {
    // 1) 请求前已中止：零出站
    let calledCount = 0;
    const preAbortCtrl = new AbortController();
    preAbortCtrl.abort(new DOMException('pre-aborted', 'AbortError'));
    const sdkFetchPre = createSdkFetchFromHttpClient({
      httpClient: {
        request: async () => {
          calledCount += 1;
          return { status: 200, ok: true, headers: {}, bodyText: '' };
        },
        requestStream: async () => {
          calledCount += 1;
          return { status: 200, ok: true, headers: {}, chunks: (async function* () { /* empty */ })() };
        },
      },
      allowLocalService: false,
      outerSignal: preAbortCtrl.signal,
    });
    await expect(sdkFetchPre('https://api.example.com/v1/chat/completions', { method: 'POST', body: '{}' })).rejects.toThrow();
    expect(calledCount).toBe(0);

    // 2) 首块后取消 + 慢消费者背压 + 迭代器清理
    let iteratorClosed = false;
    let yieldedChunks = 0;
    const midAbortCtrl = new AbortController();
    const sdkFetchStream = createSdkFetchFromHttpClient({
      httpClient: {
        request: async () => ({ status: 500, ok: false, headers: {}, bodyText: 'should not fallback' }),
        requestStream: async () => ({
          status: 200,
          ok: true,
          headers: { 'content-type': 'text/event-stream' },
          chunks: (async function* () {
            try {
              yieldedChunks += 1;
              yield 'data: {"chunk":1,"text":"你好"}\n\n';
              yieldedChunks += 1;
              yield 'data: {"chunk":2,"text":"世界"}\n\n';
              yieldedChunks += 1;
              yield 'data: [DONE]\n\n';
            } finally {
              iteratorClosed = true;
            }
          })(),
        }),
      },
      allowLocalService: false,
      outerSignal: midAbortCtrl.signal,
      preferStream: true,
    });

    const streamRes = await sdkFetchStream('https://api.example.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer sk-secret' },
      body: '{"stream":true}',
    });
    const reader = streamRes.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain('你好');
    expect(yieldedChunks).toBeLessThanOrEqual(2);
    midAbortCtrl.abort(new DOMException('user-stop', 'AbortError'));
    await expect(reader.read()).rejects.toThrow();
    expect(iteratorClosed).toBe(true);

    // 3) UTF-8 多字节字符完整性 + 204 无正文 + 错误响应不降级重发
    let streamCalls = 0;
    let requestCalls = 0;
    const sdkFetchEdge = createSdkFetchFromHttpClient({
      httpClient: {
        request: async (req) => {
          requestCalls += 1;
          if (req.method === 'DELETE') {
            return { status: 204, ok: true, headers: {} as Record<string, string>, bodyText: '' };
          }
          return { status: 200, ok: true, headers: { 'content-type': 'application/json' } as Record<string, string>, bodyText: '{"ok":true}' };
        },
        requestStream: async (req) => {
          streamCalls += 1;
          if (req.url.endsWith('/err')) {
            return {
              status: 429,
              ok: false,
              headers: { 'retry-after': '3', 'content-type': 'application/json' } as Record<string, string>,
              errorBodyText: '{"error":{"message":"rate limit"}}',
              chunks: (async function* () { /* empty */ })(),
            };
          }
          return {
            status: 200,
            ok: true,
            headers: { 'content-type': 'text/event-stream' } as Record<string, string>,
            chunks: (async function* () {
              yield '🎬青云';
              yield '问剑🚀';
            })(),
          };
        },
      },
      allowLocalService: false,
    });

    const utf8Res = await sdkFetchEdge('https://api.example.com/utf8', { method: 'POST', body: '{}' });
    expect(await utf8Res.text()).toBe('🎬青云问剑🚀');

    const errRes = await sdkFetchEdge('https://api.example.com/err', { method: 'POST', body: '{}' });
    expect(errRes.status).toBe(429);
    expect(errRes.headers.get('retry-after')).toBe('3');
    expect(await errRes.text()).toContain('rate limit');
    expect(streamCalls).toBe(2);
    expect(requestCalls).toBe(0); // 错误响应绝不偷偷切换 request 通道重发

    const delRes = await sdkFetchEdge('https://api.example.com/session', { method: 'DELETE' });
    expect(delRes.status).toBe(204);
    expect(delRes.body).toBeNull();
    expect(requestCalls).toBe(1);

    // 4) 未支持 HTTP 方法显式拒绝
    await expect(sdkFetchEdge('https://api.example.com/x', { method: 'PATCH' })).rejects.toThrow(/不支持 HTTP 方法/);

    // 5) 真实 safeFetch SSRF 阻断（云元数据地址）
    const realPort = createSafeHttpClientPort();
    const guardedFetch = createSdkFetchFromHttpClient({
      httpClient: realPort,
      allowLocalService: false,
    });
    await expect(guardedFetch('http://169.254.169.254/latest/meta-data')).rejects.toThrow(/SSRF|阻断|元数据|私网/i);
  });
});

describe('Pi 标准流实际请求', () => {
  const text = { messages: [{ role: 'user', content: '继续', timestamp: 1 }] } as TranscriptContext;
  function fixture(google: boolean, frames: string[], status = 200) {
    const requests: SafeHttpRequest[] = [];
    const config = makeRuntimeConfig({
      providerId: google ? 'gemini-vertex' : 'openai-compat',
      baseUrl: google ? 'https://relay.invalid/proxy/v1beta/' : 'https://relay.invalid/proxy/v1/',
    });
    const runtime = createTaskRunnerRuntime({
      config, modelId: google ? 'gemini-3-pro' : 'gpt-4o',
      httpClient: {
        async request() { throw new Error('不允许切换请求通道'); },
        async requestStream(req) {
          requests.push(req);
          return {
            ok: status === 200, status, headers: { 'content-type': 'text/event-stream' },
            errorBodyText: status === 200 ? undefined : '不能泄漏的请求原文',
            chunks: (async function* () {
              for (const frame of frames) {
                yield 'dat';
                yield 'a: ' + frame + '\r\n\r\n';
              }
            })(),
          };
        },
      },
    });
    return {
      requests,
      run: (ctx = text, signal?: AbortSignal) => runtime.streamFn(runtime.model, ctx, { signal }),
    };
  }

  it.each([false, true])('保留网关前缀、并行工具结果、图片与插话，Google=%s', async (google) => {
    const response = google
      ? { candidates: [{ content: { parts: [{ text: '完成' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 13, cachedContentTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 15 } }
      : { choices: [{ delta: { content: '完成' }, finish_reason: 'stop' }], usage: { prompt_tokens: 13, prompt_tokens_details: { cached_tokens: 3 }, completion_tokens: 2, total_tokens: 15 } };
    const { requests, run } = fixture(google, [JSON.stringify(response)]);
    const ids = ['call_a', 'call_b'];
    const assistant = fauxAssistantMessage(ids.map((id) => ({
      ...fauxToolCall('inspect', { id }, { id }), thoughtSignature: 'c2ln',
    })), { stopReason: 'toolUse' });
    const ctx = { messages: [
      ...text.messages,
      { ...assistant, api: 'google-generative-ai', provider: 'gemini-vertex', model: 'gemini-3-pro' },
      ...ids.map((id, i) => ({
        role: 'toolResult', toolName: 'inspect', toolCallId: id, timestamp: 3 + i, isError: false,
        content: [{ type: 'text', text: id }, { type: 'image', data: i ? 'Yg==' : 'YQ==', mimeType: 'image/png' }],
      })),
      { role: 'user', content: '加暖光', timestamp: 6 },
    ] } as TranscriptContext;
    const source = await run(ctx);
    const result = await source.result();
    expect(result.stopReason, result.errorMessage).toBe('stop');
    expect(result.usage.input + result.usage.cacheRead).toBe(13);
    expect(result.usage.output).toBe(2);
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.method).toBe('POST');
    const body = JSON.parse(req.body!);
    if (google) {
      expect(req.url).toBe('https://relay.invalid/proxy/v1beta/models/gemini-3-pro:streamGenerateContent?alt=sse');
      expect(req.headers?.['x-goog-api-key']).toBeTruthy();
      expect(body.contents[1].parts.map((p: { thoughtSignature: string }) => p.thoughtSignature)).toEqual(['c2ln', 'c2ln']);
      expect(body.contents[2].parts.slice(0, 2)).toMatchObject([{ functionResponse: { name: 'inspect' } }, { functionResponse: { name: 'inspect' } }]);
      expect(body.contents).toHaveLength(3);
    } else {
      expect(req.url).toBe('https://relay.invalid/proxy/v1/chat/completions');
      expect(req.headers?.['Authorization']).toBeTruthy();
      expect(body.stream_options.include_usage).toBe(true);
      expect(body).not.toHaveProperty('store');
      expect(body.messages.slice(-3)).toMatchObject([{ role: 'tool', tool_call_id: 'call_a' }, { role: 'tool', tool_call_id: 'call_b' }, { role: 'user' }]);
    }
    const last = JSON.stringify((google ? body.contents : body.messages).at(-1));
    expect(last).toMatch(/YQ==.*Yg==.*加暖光/);
  });

  it.each([429, 503])('HTTP %i 不自动重发，不返回请求原文', async (status) => {
    for (const google of [true, false]) {
      const { run, requests } = fixture(google, [], status);
      const result = await (await run()).result();
      expect(result.stopReason).toBe('error');
      expect(result.errorMessage).toContain(String(status));
      expect(result.errorMessage).not.toContain('请求原文');
      expect(requests).toHaveLength(1);
    }
  });

  it('并行调用逐个标记非法输入，保留合法空对象且错误中不带原始参数', async () => {
    const tool_calls = ['{}', '{"私有字段":', '[]', ''].map((args, index) => ({
      index, id: 'id' + index, type: 'function', function: { name: 'inspect', arguments: args },
    }));
    const { run } = fixture(false, [JSON.stringify({ choices: [{ delta: { tool_calls }, finish_reason: 'tool_calls' }] })]);
    const result = await (await run()).result();
    expect(result.stopReason).toBe('toolUse');
    expect(result.content).toHaveLength(4);
    for (const [i, block] of result.content.entries()) {
      if (block.type !== 'toolCall') throw new Error('未识别工具');
      if (i === 0) expect(block.argumentsError).toBeUndefined();
      else {
        expect(block.argumentsError).toContain('JSON');
        expect(block.argumentsError).not.toContain('私有字段');
      }
    }
  });

  it('Anthropic 中转自动剥离尾部 /v1 与 /v1/messages，原生透传 cache_control 与 x-api-key', async () => {
    expect(normalizeAnthropicBaseUrl('https://relay.invalid/anthropic/v1')).toBe('https://relay.invalid/anthropic');
    expect(normalizeAnthropicBaseUrl('https://relay.invalid/anthropic/v1/messages/')).toBe('https://relay.invalid/anthropic');

    const seenReqs: SafeHttpRequest[] = [];
    const runtime = createDirectorLiveRuntime({
      config: makeRuntimeConfig({
        providerId: 'anthropic-compat',
        baseUrl: 'https://relay.invalid/claude/v1',
        apiKey: 'sk-ant-test',
        extraConfig: { apiProtocol: 'anthropic-messages' },
      }),
      modelId: 'claude-sonnet-4-5',
      httpClient: {
        async request() {
          throw new Error('不应切非流式');
        },
        async requestStream(req) {
          seenReqs.push(req);
          return {
            ok: true,
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
            chunks: (async function* () {
              yield 'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"claude-sonnet-4-5","usage":{"input_tokens":10,"output_tokens":0}}}\n\n';
              yield 'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n';
              yield 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Claude 原生就绪"}}\n\n';
              yield 'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n';
              yield 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":6}}\n\n';
              yield 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
            })(),
          };
        },
      },
      reasoningEffort: 'off',
    });

    const stream = (runtime.streamFn as unknown as (m: typeof runtime.model, c: TranscriptContext) => { result: () => Promise<{ stopReason: string; content: Array<{ type: string; text?: string }> }> })(
      runtime.model,
      { systemPrompt: '你是总导演', messages: [{ role: 'user', content: '你好', timestamp: 1 }] } as unknown as TranscriptContext,
    );
    const res = await stream.result();
    expect(res.stopReason).toBe('stop');
    expect(res.content[0]).toEqual({ type: 'text', text: 'Claude 原生就绪' });
    expect(seenReqs).toHaveLength(1);
    expect(seenReqs[0]!.url).toMatch(/^https:\/\/relay\.invalid\/claude\/v1\/messages(\?|$)/);
    expect(seenReqs[0]!.url).not.toContain('/v1/v1/');
    expect(seenReqs[0]!.body).toContain('cache_control');
  });

  it('Anthropic 与 Gemini 中转 400 不支持视觉自动剥图单次重试，allowVisionDowngrade=false 时禁止盲判', async () => {
    for (const kind of ['anthropic', 'gemini'] as const) {
      clearRuntimeVisionCacheForTest();
      const bodies: string[] = [];
      let call = 0;
      const config = kind === 'anthropic'
        ? makeRuntimeConfig({
            id: `cfg_vis_${kind}`,
            providerId: 'anthropic-compat',
            baseUrl: 'https://relay.invalid/claude/v1',
            apiKey: 'sk-ant-vis',
            extraConfig: { apiProtocol: 'anthropic-messages' },
          })
        : makeRuntimeConfig({
            id: `cfg_vis_${kind}`,
            providerId: 'gemini-vertex',
            baseUrl: 'https://relay.invalid/gemini',
            apiKey: 'AIza-vis-key',
          });
      const httpClient: SafeHttpClientPort = {
        async request() {
          throw new Error('不应切非流式');
        },
        async requestStream(req) {
          call += 1;
          bodies.push(req.body ?? '');
          if (call === 1) {
            return {
              ok: false,
              status: 400,
              headers: { 'content-type': 'application/json' },
              errorBodyText: '{"error":{"message":"image input is not supported by this model"}}',
              chunks: (async function* () {
                yield '{"error":{"message":"image input is not supported by this model"}}';
              })(),
            };
          }
          return {
            ok: true,
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
            chunks: (async function* () {
              if (kind === 'anthropic') {
                yield 'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_v","type":"message","role":"assistant","content":[],"model":"unknown-relay-v1","usage":{"input_tokens":8,"output_tokens":0}}}\n\n';
                yield 'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n';
                yield 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"剥图后成功"}}\n\n';
                yield 'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n';
                yield 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n';
                yield 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
              } else {
                yield 'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"剥图后成功"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":8,"candidatesTokenCount":4,"totalTokenCount":12}}\n\n';
              }
            })(),
          };
        },
      };

      const imgCtx = {
        systemPrompt: '你是总导演',
        messages: [{ role: 'user', content: [{ type: 'text', text: '看看这张图' }, { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }], timestamp: 1 }],
      } as unknown as TranscriptContext;

      // 1) allowVisionDowngrade=false（如视觉审片）必须直接失败，绝不剥图盲判
      const strictRuntime = createDirectorLiveRuntime({
        config,
        modelId: 'unknown-relay-v1',
        httpClient,
        reasoningEffort: 'off',
        allowVisionDowngrade: false,
      });
      const strictRes = await (strictRuntime.streamFn as unknown as (m: typeof strictRuntime.model, c: TranscriptContext) => { result: () => Promise<{ stopReason: string }> })(strictRuntime.model, imgCtx).result();
      expect(strictRes.stopReason).toBe('error');
      expect(bodies).toHaveLength(1);

      // 2) 默认 allowVisionDowngrade=true 时自动剥图单次重试成功并缓存不支持视觉标记
      call = 0;
      bodies.length = 0;
      const autoRuntime = createDirectorLiveRuntime({
        config,
        modelId: 'unknown-relay-v1',
        httpClient,
        reasoningEffort: 'off',
      });
      const okRes = await (autoRuntime.streamFn as unknown as (m: typeof autoRuntime.model, c: TranscriptContext) => { result: () => Promise<{ stopReason: string; errorMessage?: string; content: Array<{ type: string; text?: string }> }> })(autoRuntime.model, imgCtx).result();
      expect(okRes.stopReason, `[${kind}] calls=${call} err=${okRes.errorMessage} body0=${bodies[0]?.slice(0, 180)}`).toBe('stop');
      expect(okRes.content[0]).toEqual({ type: 'text', text: '剥图后成功' });
      expect(bodies).toHaveLength(2);
      expect(bodies[0]).toContain('iVBORw0KGgo=');
      expect(bodies[1]).not.toContain('iVBORw0KGgo=');
      expect(resolveModelSupportsVision({ configId: config.id, providerId: config.providerId, modelId: 'unknown-relay-v1', extraConfig: config.extraConfig })).toBe(false);
    }
  });

  it('wrapOpenAiRelayStream 与 wrapGeminiRelayStream 在内部迭代器抛错时转为 error 帧且绝不触发未处理拒绝', async () => {
    const model = createFauxPiRuntime().model;
    const rejected: unknown[] = [];
    const onRejection = (reason: unknown) => {
      rejected.push(reason);
    };
    process.on('unhandledRejection', onRejection);
    try {
      const makeThrowingInner = () => ({
        [Symbol.asyncIterator]() {
          return {
            next: () => Promise.reject(new Error('模拟底层网络断开')),
          };
        },
        result: () => Promise.reject(new Error('模拟底层网络断开')),
      });

      const oaOut = wrapOpenAiRelayStream(makeThrowingInner() as unknown as Parameters<typeof wrapOpenAiRelayStream>[0], model);
      const oaEvents: Array<{ type: string }> = [];
      for await (const ev of oaOut) oaEvents.push(ev);
      const oaRes = await oaOut.result();
      expect(oaEvents.some((e) => e.type === 'error')).toBe(true);
      expect(oaRes.stopReason).toBe('error');
      expect(oaRes.errorMessage).toContain('模拟底层网络断开');

      const gmOut = wrapGeminiRelayStream(makeThrowingInner() as unknown as Parameters<typeof wrapGeminiRelayStream>[0], model);
      const gmEvents: Array<{ type: string }> = [];
      for await (const ev of gmOut) gmEvents.push(ev);
      const gmRes = await gmOut.result();
      expect(gmEvents.some((e) => e.type === 'error')).toBe(true);
      expect(gmRes.stopReason).toBe('error');
      expect(gmRes.errorMessage).toContain('模拟底层网络断开');

      await new Promise((r) => setTimeout(r, 20));
      expect(rejected).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });

  it('buildModelHttpError 输出安全白名单排障分类且严禁泄漏原始响应体中的敏感文本', () => {
    const cases: Array<[number, string, string]> = [
      [401, '{"error":{"code":"invalid_api_key","message":"sk-secret-key-999"}}', 'auth_error'],
      [402, '{"error":{"type":"insufficient_quota","message":"tenant-secret-123"}}', 'insufficient_quota'],
      [429, '{"error":{"type":"rate_limit_error","message":"internal-host-10.0.0.1"}}', 'rate_limit'],
      [404, '{"error":{"code":"model_not_found","message":"secret-model-x"}}', 'model_not_found'],
      [400, '{"error":{"code":"content_filter","message":"sensitive-prompt-abc"}}', 'content_filtered'],
      [403, '{"error":{"message":"secret-region-xyz"}}', 'forbidden'],
      [502, '{"error":{"message":"upstream-secret-node"}}', 'upstream_error'],
    ];
    for (const [status, raw, expectedCode] of cases) {
      const err = buildModelHttpError(status, raw);
      expect(err.message).toContain(`HTTP ${status}`);
      expect(err.message).toContain(expectedCode);
      expect(err.message).not.toContain('secret');
      expect(err.message).not.toContain('10.0.0.1');
    }
  });

  it('[回归#7] OpenAI Responses 与 Chat Completions 拒图 400/422 自动单次剥图重试、防无限重试、无关 400/无图/禁用降级保护及渠道隔离', async () => {
    const responsesSse = () =>
      [
        'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1","status":"in_progress","output":[]}}\n\n',
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"type":"message","id":"msg_1","status":"in_progress","role":"assistant","content":[]}}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","output_index":0,"content_index":0,"delta":"Responses 剥图成功"}\n\n',
        'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":0,"item":{"type":"message","id":"msg_1","status":"completed","role":"assistant","content":[{"type":"output_text","text":"Responses 剥图成功","annotations":[]}]}}\n\n',
        'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[{"type":"message","id":"msg_1","status":"completed","role":"assistant","content":[{"type":"output_text","text":"Responses 剥图成功","annotations":[]}]}],"usage":{"input_tokens":12,"output_tokens":5,"total_tokens":17}}}\n\n',
      ];
    const completionsSse = () =>
      [
        'data: {"choices":[{"delta":{"content":"Completions 剥图成功"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n',
        'data: [DONE]\n\n',
      ];

    // 构造同时含用户图片、工具回图（function_call_output）与纯图片用户输入的复杂多模态上下文
    const richContext = (api: 'openai-responses' | 'openai-completions', modelId: string): TranscriptContext => ({
      systemPrompt: '你是导演台助手',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '请审看这张概念图' },
            { type: 'image', data: 'QUJDRA==', mimeType: 'image/png' },
          ],
          timestamp: 1,
        },
        {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'call_img_1', name: 'inspect_shot', arguments: { shotId: 'sht_1' } }],
          api,
          provider: 'openai-compat',
          model: modelId,
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: 'toolUse',
          timestamp: 2,
        },
        {
          role: 'toolResult',
          toolCallId: 'call_img_1',
          toolName: 'inspect_shot',
          content: [
            { type: 'text', text: '分镜 #1 审片信息' },
            { type: 'image', data: 'RUZGSA==', mimeType: 'image/jpeg' },
          ],
          isError: false,
          timestamp: 3,
        },
        {
          role: 'user',
          content: [{ type: 'image', data: 'SUJLTA==', mimeType: 'image/png' }],
          timestamp: 4,
        },
      ],
    } as unknown as TranscriptContext);

    // 1) Responses（400 input_image 拒图）与 Chat Completions（422 拒图）：首包带图、第二包无图成功且保留 call_id/文本/顺序/纯图合规占位
    for (const protocol of ['openai-responses', 'openai-completions'] as const) {
      clearRuntimeVisionCacheForTest();
      const capturedBodies: Array<Record<string, unknown>> = [];
      let call = 0;
      const cfg = makeRuntimeConfig({
        id: `cfg_proto_${protocol}`,
        providerId: 'openai-compat',
        baseUrl: 'https://relay.invalid/v1',
        apiKey: 'sk-test-proto',
        extraConfig: { apiProtocol: protocol },
      });
      const httpClient: SafeHttpClientPort = {
        async request() { throw new Error('不应切非流式'); },
        async requestStream(req) {
          call += 1;
          capturedBodies.push(JSON.parse(req.body ?? '{}') as Record<string, unknown>);
          if (call === 1) {
            const status = protocol === 'openai-responses' ? 400 : 422;
            const errJson = protocol === 'openai-responses'
              ? '{"error":{"message":"Invalid value: input_image is not supported"}}'
              : '{"error":{"message":"This model does not support image_url inputs"}}';
            return {
              ok: false,
              status,
              headers: { 'content-type': 'application/json' },
              errorBodyText: errJson,
              chunks: (async function* () { yield errJson; })(),
            };
          }
          const lines = protocol === 'openai-responses' ? responsesSse() : completionsSse();
          return {
            ok: true,
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
            chunks: (async function* () { for (const l of lines) yield l; })(),
          };
        },
      };

      const rt = createDirectorLiveRuntime({
        config: cfg,
        modelId: 'custom-relay-v2',
        httpClient,
        reasoningEffort: 'off',
      });
      const res = await (rt.streamFn as unknown as (m: typeof rt.model, c: TranscriptContext) => {
        result: () => Promise<{ stopReason: string; errorMessage?: string; content: Array<{ type: string; text?: string }> }>;
      })(rt.model, richContext(protocol, 'custom-relay-v2')).result();

      expect(res.stopReason, `[${protocol}] err=${res.errorMessage}`).toBe('stop');
      expect(capturedBodies).toHaveLength(2);
      expect(JSON.stringify(capturedBodies[0])).toContain('QUJDRA==');
      expect(JSON.stringify(capturedBodies[1])).not.toContain('QUJDRA==');
      expect(JSON.stringify(capturedBodies[1])).not.toContain('RUZGSA==');
      expect(JSON.stringify(capturedBodies[1])).not.toContain('SUJLTA==');

      if (protocol === 'openai-responses') {
        const secondInput = capturedBodies[1]!['input'] as Array<Record<string, unknown>>;
        expect(Array.isArray(secondInput)).toBe(true);
        // 工具调用与回执的 call_id、文本与相对顺序全部保留
        const fnCallIdx = secondInput.findIndex((i) => i['type'] === 'function_call' && i['call_id'] === 'call_img_1');
        const fnOutIdx = secondInput.findIndex((i) => i['type'] === 'function_call_output' && i['call_id'] === 'call_img_1');
        expect(fnCallIdx).toBeGreaterThan(-1);
        expect(fnOutIdx).toBeGreaterThan(fnCallIdx);
        expect(String(secondInput[fnOutIdx]!['output'])).toContain('分镜 #1 审片信息');
        // 末尾纯图片用户输入必须保留合规 input_text 占位
        const lastUser = secondInput[secondInput.length - 1]!;
        expect(lastUser['role']).toBe('user');
        expect(lastUser['content']).toEqual([{ type: 'input_text', text: '[图片已因通道不支持视觉自动跳过]' }]);
      } else {
        const secondMsgs = capturedBodies[1]!['messages'] as Array<Record<string, unknown>>;
        expect(secondMsgs.some((m) => m['tool_call_id'] === 'call_img_1')).toBe(true);
      }

      // 渠道配置隔离：当前 cfg 已缓存不支持视觉，但另一独立渠道配置仍保持支持视觉
      expect(resolveModelSupportsVision({ configId: cfg.id, providerId: 'openai-compat', modelId: 'custom-relay-v2' })).toBe(false);
      expect(resolveModelSupportsVision({ configId: 'cfg_other_channel_isolated', providerId: 'openai-compat', modelId: 'custom-relay-v2' })).toBe(true);
    }

    // 2) 持续拒绝时绝不无限重试（最多 2 次请求）
    clearRuntimeVisionCacheForTest();
    let alwaysRejectCount = 0;
    const alwaysRejectClient: SafeHttpClientPort = {
      async request() { throw new Error('不应切非流式'); },
      async requestStream() {
        alwaysRejectCount += 1;
        return {
          ok: false,
          status: 400,
          headers: { 'content-type': 'application/json' },
          errorBodyText: '{"error":{"message":"input_image not supported"}}',
          chunks: (async function* () { yield '{"error":{"message":"input_image not supported"}}'; })(),
        };
      },
    };
    const rtAlways = createDirectorLiveRuntime({
      config: makeRuntimeConfig({ id: 'cfg_resp_always', providerId: 'openai-compat', extraConfig: { apiProtocol: 'openai-responses' } }),
      modelId: 'custom-relay-v3',
      httpClient: alwaysRejectClient,
      reasoningEffort: 'off',
    });
    const alwaysRes = await (rtAlways.streamFn as unknown as (m: typeof rtAlways.model, c: TranscriptContext) => {
      result: () => Promise<{ stopReason: string }>;
    })(rtAlways.model, richContext('openai-responses', 'custom-relay-v3')).result();
    expect(alwaysRes.stopReason).toBe('error');
    expect(alwaysRejectCount).toBe(2);

    // 3) 无关 400、无图请求、以及禁用降级（allowVisionDowngrade: false，如视觉审片）均只发 1 次，绝不误重试
    clearRuntimeVisionCacheForTest();
    const runSingleShotCheck = async (opts: { errMsg: string; allowDowngrade: boolean; withImage: boolean; cfgId: string }) => {
      let calls = 0;
      const client: SafeHttpClientPort = {
        async request() { throw new Error('不应切非流式'); },
        async requestStream() {
          calls += 1;
          return {
            ok: false,
            status: 400,
            headers: { 'content-type': 'application/json' },
            errorBodyText: opts.errMsg,
            chunks: (async function* () { yield opts.errMsg; })(),
          };
        },
      };
      const rt = createDirectorLiveRuntime({
        config: makeRuntimeConfig({ id: opts.cfgId, providerId: 'openai-compat', extraConfig: { apiProtocol: 'openai-responses' } }),
        modelId: 'custom-relay-guard',
        httpClient: client,
        reasoningEffort: 'off',
        allowVisionDowngrade: opts.allowDowngrade,
      });
      const ctx: TranscriptContext = opts.withImage
        ? richContext('openai-responses', 'custom-relay-guard')
        : ({ systemPrompt: '助手', messages: [{ role: 'user', content: '纯文本问题', timestamp: 1 }] } as unknown as TranscriptContext);
      const r = await (rt.streamFn as unknown as (m: typeof rt.model, c: TranscriptContext) => {
        result: () => Promise<{ stopReason: string }>;
      })(rt.model, ctx).result();
      expect(r.stopReason).toBe('error');
      return calls;
    };

    expect(await runSingleShotCheck({ errMsg: '{"error":{"message":"temperature must be between 0 and 2"}}', allowDowngrade: true, withImage: true, cfgId: 'cfg_g1' })).toBe(1);
    expect(await runSingleShotCheck({ errMsg: '{"error":{"message":"input_image is not supported"}}', allowDowngrade: true, withImage: false, cfgId: 'cfg_g2' })).toBe(1);
    expect(await runSingleShotCheck({ errMsg: '{"error":{"message":"input_image is not supported"}}', allowDowngrade: false, withImage: true, cfgId: 'cfg_g3' })).toBe(1);
  });
});
