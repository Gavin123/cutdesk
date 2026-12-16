import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProviderRuntimeConfig, SafeHttpClientPort, SafeHttpRequest } from '@cutdesk/providers';
import type { CutDeskSseEvent } from '@cutdesk/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createUnifiedRealTextRuntime,
  fauxAssistantMessage,
  mapPiEventToDirectorEvents,
} from '../src/agent/pi-adapter/index.js';
import { createCutDeskServer } from '../src/app.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-m2-stream-'));
  tempDirs.push(dir);
  return dir;
}

async function* yieldChunks(chunks: string[]): AsyncIterable<string> {
  for (const c of chunks) {
    await new Promise((r) => setTimeout(r, 2));
    yield c;
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('M2 总导演真 SSE 流式推理 + 0ms 立落库 + 跨会话历史回归', () => {
  it('1. 原生 Pi SSE 传输层正确处理跨 chunk 半行、CRLF 与 [DONE] 终止符', async () => {
    const httpClient: SafeHttpClientPort = {
      async request() {
        throw new Error('已提供 requestStream，不应走非流式 request');
      },
      async requestStream() {
        return {
          status: 200,
          ok: true,
          headers: { 'content-type': 'text/event-stream' },
          chunks: yieldChunks([
            ': heartbeat\r\ndata: {"choices":[{"delta":{"con',
            'tent":"分片A"}}]}\r\n\r\ndata:{"choices":[{"delta":{"content":"分片B"}}]}\n\n',
            'data: [DONE]\n\n',
            'data: {"choices":[{"delta":{"content":"不应出现"}}]}\n\n',
          ]),
        };
      },
    };
    const rt = createUnifiedRealTextRuntime({
      config: {
        id: 'prv_test_split',
        name: '半行切片通道',
        providerId: 'openai-compatible',
        modality: 'text',
        baseUrl: 'https://api.example.com',
        apiKey: 'sk-test',
        defaultModel: 'gpt-4o',
        isLocalService: false,
        relayProfile: null,
        pricingSettings: null,
        budget: null,
        extraConfig: {},
      },
      modelId: 'gpt-4o',
      httpClient,
      reasoningEffort: 'off',
    });
    const stream = await rt.streamFn(rt.model, {
      messages: [{ role: 'user', content: '测试半行', timestamp: Date.now() }],
    } as Parameters<typeof rt.streamFn>[1]);
    const finalMsg = await stream.result();
    expect(finalMsg.stopReason).toBe('stop');
    expect(finalMsg.content).toEqual([{ type: 'text', text: '分片A分片B' }]);
  });

  it('2. OpenAI 兼容真 SSE 流式推理：逐块实时推送 thinking_delta + text_delta，并支持 usage 汇总', async () => {
    const seenReqs: SafeHttpRequest[] = [];
    const httpClient: SafeHttpClientPort = {
      async request() {
        throw new Error('已提供 requestStream，不应走非流式 request');
      },
      async requestStream(req) {
        seenReqs.push(req);
        return {
          status: 200,
          ok: true,
          headers: { 'content-type': 'text/event-stream' },
          chunks: yieldChunks([
            'data: {"choices":[{"delta":{"reasoning_content":"先分析"}}]}\n\n',
            'data: {"choices":[{"delta":{"reasoning_content":"分镜节奏"}}]}\n\n',
            'data: {"choices":[{"delta":{"content":"你好，"}}]}\n\n',
            'data: {"choices":[{"delta":{"content":"我是总导演。"}}]}\n\n',
            'data: {"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":36,"total_tokens":156}}\n\n',
            'data: [DONE]\n\n',
          ]),
        };
      },
    };

    const cfg: ProviderRuntimeConfig = {
      id: 'prv_test_openai',
      name: 'DeepSeek 流式通道',
      providerId: 'openai-compatible',
      modality: 'text',
      baseUrl: 'https://api.example.com',
      apiKey: 'sk-test',
      defaultModel: 'deepseek-reasoner',
      isLocalService: false,
      relayProfile: null,
      pricingSettings: null,
      budget: null,
      extraConfig: {},
    };
    const rt = createUnifiedRealTextRuntime({
      config: cfg,
      modelId: 'deepseek-reasoner',
      httpClient,
      reasoningEffort: 'medium',
    });
    const stream = await rt.streamFn(rt.model, {
      messages: [{ role: 'user', content: '分析第一集节奏', timestamp: Date.now() }],
    } as Parameters<typeof rt.streamFn>[1]);

    const thinkingDeltas: string[] = [];
    const textDeltas: string[] = [];
    for await (const evt of stream) {
      if (evt.type === 'thinking_delta') thinkingDeltas.push(evt.delta);
      else if (evt.type === 'text_delta') textDeltas.push(evt.delta);
    }
    const finalMsg = await stream.result();

    expect(seenReqs).toHaveLength(1);
    expect(JSON.parse(seenReqs[0]!.body ?? '{}')).toMatchObject({ stream: true, model: 'deepseek-reasoner' });
    expect(thinkingDeltas).toEqual(['先分析', '分镜节奏']);
    expect(textDeltas).toEqual(['你好，', '我是总导演。']);
    expect(finalMsg.stopReason).toBe('stop');
    expect(finalMsg.usage.totalTokens).toBe(156);
    expect(finalMsg.content).toMatchObject([
      { type: 'thinking', thinking: '先分析分镜节奏' },
      { type: 'text', text: '你好，我是总导演。' },
    ]);
  });

  it('3. Gemini 真 SSE 流式推理：走 :streamGenerateContent?alt=sse 并逐块推送 thinking_delta + text_delta', async () => {
    const seenUrls: string[] = [];
    const httpClient: SafeHttpClientPort = {
      async request() {
        throw new Error('已提供 requestStream，不应走非流式 request');
      },
      async requestStream(req) {
        seenUrls.push(req.url);
        return {
          status: 200,
          ok: true,
          headers: { 'content-type': 'text/event-stream' },
          chunks: yieldChunks([
            'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"构思镜头衔接"}]}}]}\r\n\r\n',
            'data: {"candidates":[{"content":{"parts":[{"text":"第 1 镜建议"}]}}]}\r\n\r\n',
            'data: {"candidates":[{"content":{"parts":[{"text":"采用低机位推进。"}]}}],"usageMetadata":{"promptTokenCount":88,"candidatesTokenCount":22,"totalTokenCount":110}}\r\n\r\n',
          ]),
        };
      },
    };

    const cfg: ProviderRuntimeConfig = {
      id: 'prv_test_gemini',
      name: 'Gemini AI Studio',
      providerId: 'gemini-vertex',
      modality: 'text',
      baseUrl: 'https://generativelanguage.googleapis.com',
      apiKey: 'AIzaTestKey',
      defaultModel: 'gemini-2.5-pro',
      isLocalService: false,
      relayProfile: null,
      pricingSettings: null,
      budget: null,
      extraConfig: {},
    };
    const rt = createUnifiedRealTextRuntime({
      config: cfg,
      modelId: 'gemini-2.5-pro',
      httpClient,
      reasoningEffort: 'medium',
    });
    const stream = await rt.streamFn(rt.model, {
      messages: [{ role: 'user', content: '给第 1 镜运镜建议', timestamp: Date.now() }],
    } as Parameters<typeof rt.streamFn>[1]);

    const thinkingDeltas: string[] = [];
    const textDeltas: string[] = [];
    for await (const evt of stream) {
      if (evt.type === 'thinking_delta') thinkingDeltas.push(evt.delta);
      else if (evt.type === 'text_delta') textDeltas.push(evt.delta);
    }
    const finalMsg = await stream.result();

    expect(seenUrls[0]).toContain(':streamGenerateContent?alt=sse');
    expect(thinkingDeltas).toEqual(['构思镜头衔接']);
    expect(textDeltas).toEqual(['第 1 镜建议', '采用低机位推进。']);
    expect(finalMsg.usage.totalTokens).toBe(110);
  });

  it('4. event-mapper 多跳 toolUse 不早产 director.turn_end，终态 stop 正常下发', () => {
    const midHop = mapPiEventToDirectorEvents('dir_01TEST', 'trn_1', {
      type: 'turn_end',
      message: fauxAssistantMessage([], { stopReason: 'toolUse' }),
      toolResults: [],
    });
    expect(midHop).toEqual([]);

    const finalHop = mapPiEventToDirectorEvents('dir_01TEST', 'trn_2', {
      type: 'turn_end',
      message: fauxAssistantMessage([], { stopReason: 'stop' }),
      toolResults: [],
    });
    expect(finalHop).toEqual([
      { type: 'director.turn_end', sessionId: 'dir_01TEST', turnId: 'trn_2', status: 'idle' },
    ]);
  });

  it('5. waitForTurn:false 0ms 立落库用户消息与自动摘要标题，模拟重启 App 后全站历史（无 projectId）完整保留', async () => {
    const dataDir = createTempDir();
    const dbPath = path.join(dataDir, 'cutdesk.db');
    const server1 = createCutDeskServer({
      dataDir,
      dbPath,
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    let sessionId = '';
    let releaseLlm!: () => void;
    const llmGate = new Promise<void>((resolve) => {
      releaseLlm = resolve;
    });

    try {
      const sampleRes = await server1.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const { projectId } = ((await sampleRes.json()) as { data: { projectId: string } }).data;

      // 创建默认标题会话（以 "· 总导演" 结尾，触发首条自动摘要标题）
      const createRes = await server1.app.request('/api/v1/director/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId }),
      });
      expect(createRes.status).toBe(201);
      sessionId = ((await createRes.json()) as { data: { id: string } }).data.id;

      // 通过真实 OpenAI SSE StreamFn + 挂起 gate 模拟慢速首字模型
      const slowHttpClient: SafeHttpClientPort = {
        async request() {
          throw new Error('应走 requestStream');
        },
        async requestStream() {
          await llmGate;
          return {
            status: 200,
            ok: true,
            headers: { 'content-type': 'text/event-stream' },
            chunks: yieldChunks([
              'data: {"choices":[{"delta":{"content":"慢速流式回答已完成"}}]}\n\n',
              'data: [DONE]\n\n',
            ]),
          };
        },
      };
      const slowCfg: ProviderRuntimeConfig = {
        id: 'prv_slow_stream',
        name: '慢速流式测试通道',
        providerId: 'openai-compatible',
        modality: 'text',
        baseUrl: 'https://api.example.com',
        apiKey: 'sk-test',
        defaultModel: 'slow-stream',
        isLocalService: false,
        relayProfile: null,
        pricingSettings: null,
        budget: null,
        extraConfig: {},
      };
      const slowRt = createUnifiedRealTextRuntime({
        config: slowCfg,
        modelId: 'slow-stream',
        httpClient: slowHttpClient,
        reasoningEffort: 'off',
      });
      server1.directorRegistry.setRuntimeFactoryForTest(() => slowRt);

      const seenEvents: CutDeskSseEvent[] = [];
      const sub = server1.sseHub.subscribe((evt) => seenEvents.push(evt));

      const promptText = '请帮我把第一集开场三镜的雨夜霓虹质感强化一下';
      const sendRes = await server1.app.request(`/api/v1/director/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: promptText, waitForTurn: false }),
      });
      expect(sendRes.status).toBe(200);
      const sendJson = (await sendRes.json()) as {
        data: { detail: { status: string; title: string; transcript: { turns: Array<{ role: string }> } } };
      };

      // 此时 llmGate 尚未释放，但用户消息必须已 0ms 落库且标题已自动更新，且 SSE 已推 turn_start
      expect(sendJson.data.detail.status).toBe('running');
      expect(sendJson.data.detail.title).toBe(promptText.slice(0, 28));
      expect(sendJson.data.detail.transcript.turns).toHaveLength(1);
      expect(sendJson.data.detail.transcript.turns[0]!.role).toBe('user');
      expect(seenEvents.some((e) => e.payload.type === 'director.turn_start')).toBe(true);

      sub.unsubscribe();
      releaseLlm();
    } finally {
      server1.close();
    }

    // 模拟关闭 App 并重启全新服务端实例：不传 projectId 查询全站历史会话
    const server2 = createCutDeskServer({
      dataDir,
      dbPath,
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });
    try {
      const listRes = await server2.app.request('/api/v1/director/sessions');
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        data: Array<{ id: string; title: string; projectTitle?: string; turnCount: number }>;
      };
      const found = listJson.data.find((item) => item.id === sessionId);
      expect(found).toBeDefined();
      expect(found!.projectTitle).toBeTruthy();
      expect(found!.turnCount).toBeGreaterThanOrEqual(1);

      const detailRes = await server2.app.request(`/api/v1/director/sessions/${sessionId}`);
      expect(detailRes.status).toBe(200);
      const detailJson = (await detailRes.json()) as {
        data: { transcript: { turns: Array<{ role: string }> } };
      };
      expect(detailJson.data.transcript.turns.some((t) => t.role === 'user')).toBe(true);

      // 校验 PATCH 重命名接口
      const renameRes = await server2.app.request(`/api/v1/director/sessions/${sessionId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '雨夜霓虹开场精修讨论' }),
      });
      expect(renameRes.status).toBe(200);
      const renamed = (await renameRes.json()) as { data: { title: string } };
      expect(renamed.data.title).toBe('雨夜霓虹开场精修讨论');
    } finally {
      server2.close();
    }
  });
});
