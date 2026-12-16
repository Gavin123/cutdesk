import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProviderRuntimeConfig, SafeHttpClientPort } from '@cutdesk/providers';
import { ID_PREFIXES, type CutDeskSsePayload } from '@cutdesk/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createFauxPiRuntime,
  createUnifiedRealTextRuntime,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  mapPiEventToDirectorEvents,
} from '../src/agent/pi-adapter/index.js';
import { createCutDeskServer } from '../src/app.js';
import { createEntityId } from '../src/db/client.js';
import { modalityDefaults, providerConfigs } from '../src/db/schema/foundation.js';
import { createSafeHttpClientPort } from '../src/security/ssrf.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-abort-hardening-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('总导演「停止生成」四环硬中断回归测试', () => {
  it('createUnifiedRealTextRuntime 严格区分用户中止（aborted）与真实上游异常（error），中止绝不发 director.error', async () => {
    const runtimeConfig: ProviderRuntimeConfig = {
      id: 'prv_01TEST',
      providerId: 'openai-compatible',
      name: '测试渠道',
      modality: 'text',
      baseUrl: 'https://example.invalid',
      apiKey: 'sk-test',
      isLocalService: false,
      defaultModel: 'test-llm',
      relayProfile: null,
      pricingSettings: null,
      budget: null,
      extraConfig: {},
    };

    // 1. 主动中止 AbortSignal -> stopReason === 'aborted' -> event-mapper 仅发 turn_end(idle)，绝不发 director.error
    const abortHttp: SafeHttpClientPort = {
      async request() {
        throw new Error('不应走非流式');
      },
      async requestStream(req) {
        if (req.signal instanceof AbortSignal && req.signal.aborted) {
          throw new DOMException('The operation was aborted', 'AbortError');
        }
        throw new Error('预期已中止');
      },
    };
    const ac = new AbortController();
    ac.abort();
    const abortRuntime = createUnifiedRealTextRuntime({
      config: runtimeConfig,
      modelId: 'test-llm',
      httpClient: abortHttp,
      reasoningEffort: 'off',
    });
    const sampleCtx = {
      messages: [{ role: 'user', content: '测试中止语义', timestamp: Date.now() }],
    } as unknown as Parameters<typeof abortRuntime.streamFn>[1];
    const abortedStream = await abortRuntime.streamFn(abortRuntime.model, sampleCtx, { signal: ac.signal });
    const abortedMsg = await abortedStream.result();
    expect(abortedMsg.stopReason).toBe('aborted');

    const mappedAbort = mapPiEventToDirectorEvents('dir_01TEST', 'trn_1', {
      type: 'turn_end',
      message: abortedMsg,
      toolResults: [],
    });
    expect(mappedAbort).toEqual([
      { type: 'director.turn_end', sessionId: 'dir_01TEST', turnId: 'trn_1', status: 'idle' },
    ]);
    expect(mappedAbort.some((e) => e.type === 'director.error')).toBe(false);

    // 2. 真实 502 错误 -> stopReason === 'error' -> event-mapper 仍正常推送 director.error
    const failHttp: SafeHttpClientPort = {
      async request() {
        throw new Error('不应走非流式');
      },
      async requestStream() {
        return {
          status: 502,
          ok: false,
          headers: {},
          errorBodyText: 'Bad Gateway',
          chunks: (async function* () {
            /* 空流 */
          })(),
        };
      },
    };
    const errRuntime = createUnifiedRealTextRuntime({
      config: runtimeConfig,
      modelId: 'test-llm',
      httpClient: failHttp,
      reasoningEffort: 'off',
    });
    const errStream = await errRuntime.streamFn(errRuntime.model, sampleCtx);
    const errMsg = await errStream.result();
    expect(errMsg.stopReason).toBe('error');
    const mappedErr = mapPiEventToDirectorEvents('dir_01TEST', 'trn_2', {
      type: 'turn_end',
      message: errMsg,
      toolResults: [],
    });
    expect(mappedErr.some((e) => e.type === 'director.error')).toBe(true);
  });

  it('requestStream 流式读取过程中 AbortSignal 触发时立即断开底层 reader', async () => {
    const httpClient = createSafeHttpClientPort(async () => [{ address: '93.184.216.34', family: 4 }]);
    const origFetch = globalThis.fetch;
    let cancelCalled = false;

    globalThis.fetch = (async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"chunk":1}\n\n'));
        },
        cancel() {
          cancelCalled = true;
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch;

    try {
      const ac = new AbortController();
      const res = await httpClient.requestStream!({
        url: 'https://example.com/v1/chat/completions',
        method: 'POST',
        signal: ac.signal,
      });
      const collected: string[] = [];
      let caughtAbort = false;
      try {
        for await (const chunk of res.chunks) {
          collected.push(chunk);
          ac.abort();
        }
      } catch (err) {
        caughtAbort = err instanceof Error && err.name === 'AbortError';
      }
      expect(collected).toEqual(['data: {"chunk":1}\n\n']);
      expect(caughtAbort).toBe(true);
      expect(cancelCalled).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('工具执行中调用 abortSession：不进第 2 跳、不发 director.error、驱逐脏 Actor 且后续新发言可干净恢复', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({ dataDir, logLevel: 'silent' });
    const mockPlugin = server.providerRegistry.getForModality('mock-studio', 'image');
    const origGenerate = mockPlugin.image!.generateImage.bind(mockPlugin.image!);

    try {
      // 注册 mock-studio 文本与图像默认渠道
      const now = new Date().toISOString();
      for (const spec of [
        { modality: 'text' as const, model: 'mock-director-text', name: '演练文本' },
        { modality: 'image' as const, model: 'mock-still-image', name: '演练图像' },
      ]) {
        const id = createEntityId(ID_PREFIXES.providerConfig);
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
            set: { providerConfigId: id, modelId: spec.model, updatedAt: now },
          })
          .run();
      }

      const projRes = await server.app.request('/api/v1/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '中止测试剧目' }),
      });
      const projJson = (await projRes.json()) as { data: { id: string } };
      const projectId = projJson.data.id;

      let streamCallCount = 0;
      let toolStartedResolve!: () => void;
      const toolStarted = new Promise<void>((resolve) => {
        toolStartedResolve = resolve;
      });
      let observedToolAbort = false;
      let shouldHangImage = true;

      server.directorRegistry.setRuntimeFactoryForTest(() => {
        const faux = createFauxPiRuntime({ id: 'mock-abort-llm', name: 'mock-abort-llm' });
        if (streamCallCount === 0) {
          // 刻意塞入第 2 跳回复；若中止硬闸门失效，Pi 会擅自消耗该第 2 跳导致 streamCallCount === 2
          faux.setSteps([
            fauxAssistantMessage(
              [
                fauxText('先为你生成 2 张雨夜氛围变体。'),
                fauxToolCall('generate_image_preview', {
                  prompt: '青云大殿冷月雨夜变体',
                  count: 2,
                  aspectRatio: '16:9',
                }),
              ],
              { stopReason: 'toolUse' },
            ),
            fauxAssistantMessage([fauxText('不应执行的第 2 跳')], { stopReason: 'stop' }),
          ]);
        } else {
          faux.setSteps([fauxAssistantMessage([fauxText('已重新开始，请告诉我新的要求。')], { stopReason: 'stop' })]);
        }
        return {
          model: faux.model,
          supportsVision: true,
          isMock: true,
          streamFn: (m, ctx, opts) => {
            streamCallCount += 1;
            return faux.streamFn(m, ctx, opts);
          },
        };
      });

      mockPlugin.image!.generateImage = async (req, ctx) => {
        if (!shouldHangImage) return origGenerate(req, ctx);
        toolStartedResolve();
        const sig = ctx.signal instanceof AbortSignal ? ctx.signal : undefined;
        await new Promise<void>((_, reject) => {
          if (sig?.aborted) {
            observedToolAbort = true;
            reject(new DOMException('aborted', 'AbortError'));
            return;
          }
          sig?.addEventListener(
            'abort',
            () => {
              observedToolAbort = true;
              reject(new DOMException('aborted', 'AbortError'));
            },
            { once: true },
          );
        });
        return origGenerate(req, ctx);
      };

      const session = server.directorRegistry.createSession(projectId, '中止测试会话');
      const sseEvents: CutDeskSsePayload[] = [];
      const { unsubscribe } = server.sseHub.subscribe((evt) => sseEvents.push(evt.payload), { projectId });

      try {
        await server.directorRegistry.sendMessage(session.id, '生成 2 张雨夜变体', { waitForTurn: false });
        await toolStarted;

        // 工具运行期间点击停止
        const eventCountBeforeAbort = sseEvents.length;
        const afterAbort = server.directorRegistry.abortSession(session.id);
        expect(afterAbort.status).toBe('idle');

        await new Promise((r) => setTimeout(r, 100));

        expect(observedToolAbort).toBe(true);
        // 关键断言 1：Pi 循环绝不擅自进入第 2 跳
        expect(streamCallCount).toBe(1);
        // 关键断言 2：中止后绝不广播 director.error、残余 director.turn_start 或 failed 富媒体卡
        const postAbortEvents = sseEvents.slice(eventCountBeforeAbort);
        expect(postAbortEvents.some((e) => e.type === 'director.error')).toBe(false);
        expect(postAbortEvents.some((e) => e.type === 'director.turn_start')).toBe(false);
        expect(
          postAbortEvents.some(
            (e) => e.type === 'director.rich_media' && e.items.some((item) => item.status === 'failed'),
          ),
        ).toBe(false);
        // 关键断言 3：脏 Actor 已自动驱逐，避免悬空 toolCall 污染下一轮
        expect(server.directorRegistry.isActorLoaded(session.id)).toBe(false);

        // 关键断言 4：中止后紧接着发新消息可从持久化记录干净水合并正常回复
        shouldHangImage = false;
        const resumed = await server.directorRegistry.sendMessage(session.id, '换个白天晴朗风格', { waitForTurn: true });
        expect(resumed.detail.status).toBe('idle');
        expect(streamCallCount).toBe(2);
        const lastTurn = resumed.detail.transcript.turns[resumed.detail.transcript.turns.length - 1];
        expect(lastTurn?.role).toBe('assistant');
        expect(lastTurn?.parts.some((p) => p.kind === 'text' && p.text.includes('已重新开始'))).toBe(true);
      } finally {
        unsubscribe();
      }
    } finally {
      mockPlugin.image!.generateImage = origGenerate;
      await server.close();
    }
  });
});
