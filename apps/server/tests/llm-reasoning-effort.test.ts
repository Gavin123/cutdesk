import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProviderRuntimeConfig, SafeHttpClientPort, SafeHttpRequest } from '@cutdesk/providers';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createUnifiedRealTextRuntime,
  sanitizeGeminiToolParameters,
} from '../src/agent/pi-adapter/index.js';
import {
  normalizeReasoningEffort,
  resolveEffectiveReasoningEffort,
  type ReasoningEffortLevel,
} from '../src/agent/pi-adapter/reasoning-effort.js';
import { createCutDeskServer } from '../src/app.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-reasoning-'));
  tempDirs.push(dir);
  return dir;
}

async function* yieldChunks(chunks: string[]): AsyncIterable<string> {
  for (const chunk of chunks) {
    yield chunk;
  }
}

function makeOpenAiConfig(overrides: Partial<ProviderRuntimeConfig> = {}): ProviderRuntimeConfig {
  return {
    id: 'prv_text_1',
    name: '测试文本渠道',
    providerId: 'openai-compat',
    modality: 'text',
    baseUrl: 'https://api.example.com',
    apiKey: 'sk-test-key',
    defaultModel: 'grok-4.7',
    isLocalService: false,
    relayProfile: null,
    pricingSettings: null,
    budget: null,
    extraConfig: {},
    ...overrides,
  };
}

function makeGeminiConfig(overrides: Partial<ProviderRuntimeConfig> = {}): ProviderRuntimeConfig {
  return {
    id: 'prv_gemini_1',
    name: 'Gemini AI Studio',
    providerId: 'gemini-vertex',
    modality: 'text',
    baseUrl: 'https://generativelanguage.googleapis.com',
    apiKey: 'AIzaTestKey',
    defaultModel: 'gemini-3.8-flash',
    isLocalService: false,
    relayProfile: null,
    pricingSettings: null,
    budget: null,
    extraConfig: {},
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('LLM 推理等级（Reasoning Effort）全链路协议、降级与热生效验证', () => {
  it('1. normalizeReasoningEffort 与优先级解析（defaultParams > extraConfig > medium）', () => {
    expect(normalizeReasoningEffort('auto')).toBe('medium');
    expect(normalizeReasoningEffort('balanced')).toBe('medium');
    expect(normalizeReasoningEffort('none')).toBe('off');
    expect(normalizeReasoningEffort('disabled')).toBe('off');
    expect(normalizeReasoningEffort('minimal')).toBe('low');
    expect(normalizeReasoningEffort('xhigh')).toBe('high');
    expect(normalizeReasoningEffort('unknown')).toBeUndefined();

    expect(resolveEffectiveReasoningEffort({ reasoningEffort: 'high' }, { reasoningEffort: 'off' })).toBe('high');
    expect(resolveEffectiveReasoningEffort({}, { reasoningEffort: 'low' })).toBe('low');
    expect(resolveEffectiveReasoningEffort(undefined, undefined)).toBe('medium');
  });

  it('2. 智谱 GLM（glm-* 与 bigmodel.cn）：off 发 thinking.disabled，low/medium/high 发 thinking.enabled', async () => {
    const capturedBodies: Record<string, unknown>[] = [];
    const httpClient: SafeHttpClientPort = {
      async request() {
        throw new Error('应走 requestStream');
      },
      async requestStream(req) {
        capturedBodies.push(JSON.parse(req.body ?? '{}') as Record<string, unknown>);
        return {
          status: 200,
          ok: true,
          headers: { 'content-type': 'text/event-stream' },
          chunks: yieldChunks([
            'data: {"choices":[{"delta":{"content":"GLM OK"}}]}\n\n',
            'data: [DONE]\n\n',
          ]),
        };
      },
    };

    const cfg = makeOpenAiConfig({
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      defaultModel: 'glm-5.3-flash',
    });

    const levels: ReasoningEffortLevel[] = ['off', 'low', 'medium', 'high'];
    for (const effort of levels) {
      const rt = createUnifiedRealTextRuntime({
        config: cfg,
        modelId: 'glm-5.3-flash',
        httpClient,
        reasoningEffort: effort,
      });
      const stream = await rt.streamFn(rt.model, {
        messages: [{ role: 'user', content: `测试 ${effort}`, timestamp: Date.now() }],
      } as Parameters<typeof rt.streamFn>[1]);
      await stream.result();
    }

    expect(capturedBodies).toHaveLength(4);
    expect(capturedBodies[0]!['thinking']).toEqual({ type: 'disabled' });
    expect(capturedBodies[0]!['reasoning_effort']).toBeUndefined();
    expect(capturedBodies[1]!['thinking']).toEqual({ type: 'enabled' });
    expect(capturedBodies[2]!['thinking']).toEqual({ type: 'enabled' });
    expect(capturedBodies[3]!['thinking']).toEqual({ type: 'enabled' });
  });

  it('3. Grok (grok-4.7) 与 DeepSeek：off 区分省略/关闭，low/medium/high 透传 reasoning_effort', async () => {
    const capturedBodies: Record<string, unknown>[] = [];
    const httpClient: SafeHttpClientPort = {
      async request(req) {
        capturedBodies.push(JSON.parse(req.body ?? '{}') as Record<string, unknown>);
        return {
          status: 200,
          ok: true,
          headers: { 'content-type': 'application/json' },
          bodyText: JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
          }),
        };
      },
    };

    const grokCfg = makeOpenAiConfig({ baseUrl: 'https://api.x.ai/v1', defaultModel: 'grok-4.7' });

    for (const effort of ['off', 'low', 'medium', 'high'] as const) {
      const rt = createUnifiedRealTextRuntime({
        config: grokCfg,
        modelId: 'grok-4.7',
        httpClient,
        reasoningEffort: effort,
      });
      const s = await rt.streamFn(rt.model, {
        messages: [{ role: 'user', content: 'ping', timestamp: Date.now() }],
      } as Parameters<typeof rt.streamFn>[1]);
      await s.result();
    }

    expect(capturedBodies[0]!['reasoning_effort']).toBeUndefined();
    expect(capturedBodies[0]!['thinking']).toBeUndefined();
    expect(capturedBodies[1]!['reasoning_effort']).toBe('low');
    expect(capturedBodies[2]!['reasoning_effort']).toBe('medium');
    expect(capturedBodies[3]!['reasoning_effort']).toBe('high');

    // DeepSeek chat 在 off 时显式下发 thinking.disabled
    const dsRt = createUnifiedRealTextRuntime({
      config: makeOpenAiConfig({ baseUrl: 'https://api.deepseek.com', defaultModel: 'deepseek-chat' }),
      modelId: 'deepseek-chat',
      httpClient,
      reasoningEffort: 'off',
    });
    const dsStream = await dsRt.streamFn(dsRt.model, {
      messages: [{ role: 'user', content: 'ping', timestamp: Date.now() }],
    } as Parameters<typeof dsRt.streamFn>[1]);
    await dsStream.result();
    expect(capturedBodies[4]!['thinking']).toEqual({ type: 'disabled' });
  });

  it('4. Gemini 2.5（thinkingBudget）与 Gemini 3/4（off 用 thinkingBudget:0 禁 MINIMAL，其余用 thinkingLevel）', async () => {
    const capturedBodies: Record<string, unknown>[] = [];
    const httpClient: SafeHttpClientPort = {
      async request(req) {
        capturedBodies.push(JSON.parse(req.body ?? '{}') as Record<string, unknown>);
        return {
          status: 200,
          ok: true,
          headers: { 'content-type': 'application/json' },
          bodyText: JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'Gemini OK' }] } }],
          }),
        };
      },
    };

    const cfg = makeGeminiConfig();

    for (const effort of ['off', 'low', 'medium', 'high'] as const) {
      const rt = createUnifiedRealTextRuntime({
        config: cfg,
        modelId: 'gemini-2.5-pro',
        httpClient,
        reasoningEffort: effort,
      });
      await (
        await rt.streamFn(rt.model, { messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }] } as Parameters<typeof rt.streamFn>[1])
      ).result();
    }
    for (const effort of ['off', 'low', 'medium', 'high'] as const) {
      const rt = createUnifiedRealTextRuntime({
        config: cfg,
        modelId: 'gemini-3.8-flash',
        httpClient,
        reasoningEffort: effort,
      });
      await (
        await rt.streamFn(rt.model, { messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }] } as Parameters<typeof rt.streamFn>[1])
      ).result();
    }

    const tc = (idx: number) =>
      (capturedBodies[idx]!['generationConfig'] as Record<string, unknown>)['thinkingConfig'];

    // Gemini 2.5 四档
    expect(tc(0)).toEqual({ thinkingBudget: 0, includeThoughts: false });
    expect(tc(1)).toEqual({ thinkingBudget: 1024, includeThoughts: true });
    expect(tc(2)).toEqual({ thinkingBudget: 4096, includeThoughts: true });
    expect(tc(3)).toEqual({ thinkingBudget: 16384, includeThoughts: true });

    // Gemini 3/4 四档（off 绝不发 MINIMAL）
    expect(tc(4)).toEqual({ thinkingBudget: 0, includeThoughts: false });
    expect(tc(5)).toEqual({ thinkingLevel: 'LOW', includeThoughts: true });
    expect(tc(6)).toEqual({ thinkingLevel: 'MEDIUM', includeThoughts: true });
    expect(tc(7)).toEqual({ thinkingLevel: 'HIGH', includeThoughts: true });

    // Zod v4 生成的 exclusiveMinimum / nullable 数组类型自动转为 Vertex 兼容 OpenAPI 3.0 子集
    expect(
      sanitizeGeminiToolParameters({
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        additionalProperties: false,
        properties: {
          durationSec: { type: 'number', exclusiveMinimum: 0 },
          note: { type: ['string', 'null'], default: null },
        },
      }),
    ).toEqual({
      type: 'object',
      properties: {
        durationSec: { type: 'number', minimum: 0 },
        note: { type: 'string', nullable: true },
      },
    });
  });

  it('5. HTTP 400 不支持推理参数时自动降级重试：OpenAI 剥离重发，Gemini 阶梯降级至 thinkingBudget 后再剥离', async () => {
    const openaiAttempts: Record<string, unknown>[] = [];
    const openaiHttp: SafeHttpClientPort = {
      async request() {
        throw new Error('应走 requestStream');
      },
      async requestStream(req) {
        const parsed = JSON.parse(req.body ?? '{}') as Record<string, unknown>;
        openaiAttempts.push(parsed);
        if (openaiAttempts.length === 1) {
          return {
            status: 400,
            ok: false,
            headers: {} as Record<string, string>,
            errorBodyText: '{"error":{"message":"unknown field: reasoning_effort"}}',
            chunks: yieldChunks([]),
          };
        }
        return {
          status: 200,
          ok: true,
          headers: { 'content-type': 'text/event-stream' },
          chunks: yieldChunks([
            'data: {"choices":[{"delta":{"content":"降级后成功"}}]}\n\n',
            'data: [DONE]\n\n',
          ]),
        };
      },
    };
    const openaiRt = createUnifiedRealTextRuntime({
      config: makeOpenAiConfig({ baseUrl: 'https://relay.example.com', defaultModel: 'custom-relay-model' }),
      modelId: 'custom-relay-model',
      httpClient: openaiHttp,
      reasoningEffort: 'high',
    });
    const openaiStream = await openaiRt.streamFn(openaiRt.model, {
      messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }],
    } as Parameters<typeof openaiRt.streamFn>[1]);
    const openaiMsg = await openaiStream.result();

    expect(openaiAttempts).toHaveLength(2);
    expect(openaiAttempts[0]!['reasoning_effort']).toBe('high');
    expect(openaiAttempts[1]!['reasoning_effort']).toBeUndefined();
    expect(openaiMsg.content).toEqual([{ type: 'text', text: '降级后成功' }]);

    // Gemini 3/4：第 1 次带 thinkingLevel 报 400 → 第 2 次退回 thinkingBudget 报 400 → 第 3 次剥离 thinkingConfig 成功
    const geminiAttempts: Record<string, unknown>[] = [];
    const geminiHttp: SafeHttpClientPort = {
      async request() {
        throw new Error('应走 requestStream');
      },
      async requestStream(req) {
        const parsed = JSON.parse(req.body ?? '{}') as Record<string, unknown>;
        geminiAttempts.push(parsed);
        if (geminiAttempts.length === 1) {
          return {
            status: 400,
            ok: false,
            headers: {} as Record<string, string>,
            errorBodyText: 'Invalid JSON payload: Unknown name "thinkingLevel" in thinkingConfig',
            chunks: yieldChunks([]),
          };
        }
        if (geminiAttempts.length === 2) {
          return {
            status: 400,
            ok: false,
            headers: {} as Record<string, string>,
            errorBodyText: 'thinkingConfig is unsupported on this gateway',
            chunks: yieldChunks([]),
          };
        }
        return {
          status: 200,
          ok: true,
          headers: { 'content-type': 'text/event-stream' },
          chunks: yieldChunks([
            'data: {"candidates":[{"content":{"parts":[{"text":"Gemini 降级成功"}]}}]}\n\n',
          ]),
        };
      },
    };
    const gemRt = createUnifiedRealTextRuntime({
      config: makeGeminiConfig(),
      modelId: 'gemini-3.8-flash',
      httpClient: geminiHttp,
      reasoningEffort: 'high',
    });
    const gemStream = await gemRt.streamFn(gemRt.model, {
      messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }],
    } as Parameters<typeof gemRt.streamFn>[1]);
    const gemMsg = await gemStream.result();

    expect(geminiAttempts).toHaveLength(3);
    expect((geminiAttempts[0]!['generationConfig'] as Record<string, unknown>)['thinkingConfig']).toEqual({
      thinkingLevel: 'HIGH',
      includeThoughts: true,
    });
    expect((geminiAttempts[1]!['generationConfig'] as Record<string, unknown>)['thinkingConfig']).toEqual({
      thinkingBudget: 16384,
      includeThoughts: true,
    });
    expect((geminiAttempts[2]!['generationConfig'] as Record<string, unknown>)['thinkingConfig']).toBeUndefined();
    expect(gemMsg.content).toEqual([{ type: 'text', text: 'Gemini 降级成功' }]);
  });

  it('6. PUT /api/v1/providers/defaults/text 修改 reasoningEffort 后，已有总导演会话 0 秒热生效', async () => {
    const dataDir = createTempDir();
    const dbPath = path.join(dataDir, 'cutdesk.db');
    const seenBodies: Record<string, unknown>[] = [];
    const mockHttpClient: SafeHttpClientPort = {
      async request(req: SafeHttpRequest) {
        seenBodies.push(JSON.parse(req.body ?? '{}') as Record<string, unknown>);
        return {
          status: 200,
          ok: true,
          headers: { 'content-type': 'application/json' },
          bodyText: JSON.stringify({
            choices: [{ message: { role: 'assistant', content: '已收到' }, finish_reason: 'stop' }],
          }),
        };
      },
      async requestStream(req: SafeHttpRequest) {
        seenBodies.push(JSON.parse(req.body ?? '{}') as Record<string, unknown>);
        return {
          status: 200,
          ok: true,
          headers: { 'content-type': 'text/event-stream' },
          chunks: yieldChunks([
            'data: {"choices":[{"delta":{"content":"总导演已响应"}}]}\n\n',
            'data: [DONE]\n\n',
          ]),
        };
      },
    };

    const server = createCutDeskServer({
      dataDir,
      dbPath,
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
      httpClient: mockHttpClient,
    });

    try {
      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const { projectId } = ((await sampleRes.json()) as { data: { projectId: string } }).data;

      // 1. 创建 OpenAI 兼容文本渠道并绑定默认路由（初始 reasoningEffort = 'low'）
      const createCfgRes = await server.app.request('/api/v1/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'openai-compat',
          name: '测试 Grok 兼容通道',
          modality: 'text',
          baseUrl: 'https://api.example.com',
          apiKey: 'sk-test',
          defaultModel: 'grok-4.7',
          enabled: true,
          extraConfig: { reasoningEffort: 'low' },
        }),
      });
      expect(createCfgRes.status).toBe(201);
      const providerConfigId = ((await createCfgRes.json()) as { data: { id: string } }).data.id;

      const bindRes1 = await server.app.request('/api/v1/providers/defaults/text', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerConfigId,
          modelId: 'grok-4.7',
          defaultParams: { reasoningEffort: 'low' },
        }),
      });
      expect(bindRes1.status).toBe(200);

      // 2. 创建总导演会话并发送第 1 条消息（应发 reasoning_effort: 'low'）
      const createSessRes = await server.app.request('/api/v1/director/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId }),
      });
      expect(createSessRes.status).toBe(201);
      const sessionId = ((await createSessRes.json()) as { data: { id: string } }).data.id;

      const msg1 = await server.app.request(`/api/v1/director/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '第一轮测试' }),
      });
      expect(msg1.status).toBe(200);
      expect(server.directorRegistry.isActorLoaded(sessionId)).toBe(true);
      expect(seenBodies).toHaveLength(1);
      expect(seenBodies[0]!['reasoning_effort']).toBe('low');

      // 3. 热修改默认文本路由 reasoningEffort → 'high'，内存空闲 Actor 应被立即驱逐
      const bindRes2 = await server.app.request('/api/v1/providers/defaults/text', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerConfigId,
          modelId: 'grok-4.7',
          defaultParams: { reasoningEffort: 'high' },
        }),
      });
      expect(bindRes2.status).toBe(200);
      expect(server.directorRegistry.isActorLoaded(sessionId)).toBe(false);

      // 4. 向同一总导演会话发第 2 条消息，无需重启立即采用 reasoning_effort: 'high'
      const msg2 = await server.app.request(`/api/v1/director/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '第二轮测试' }),
      });
      expect(msg2.status).toBe(200);
      expect(seenBodies).toHaveLength(2);
      expect(seenBodies[1]!['reasoning_effort']).toBe('high');

      // 5. 再切换到 off（Grok 省略 reasoning_effort），验证同样立即热生效
      const bindRes3 = await server.app.request('/api/v1/providers/defaults/text', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerConfigId,
          modelId: 'grok-4.7',
          defaultParams: { reasoningEffort: 'off' },
        }),
      });
      expect(bindRes3.status).toBe(200);
      const msg3 = await server.app.request(`/api/v1/director/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '第三轮关闭思考测试' }),
      });
      expect(msg3.status).toBe(200);
      expect(seenBodies).toHaveLength(3);
      expect(seenBodies[2]!['reasoning_effort']).toBeUndefined();
    } finally {
      server.close();
    }
  });
});
