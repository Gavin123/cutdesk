import { describe, expect, it, vi } from 'vitest';
import {
  createDefaultProviderRegistry,
  ProviderError,
  type CanonicalVideoRequest,
  type LocalMediaDescriptor,
  type MediaProcessorPort,
  type ProviderContext,
  type SafeHttpClientPort,
  type SafeHttpRequest,
} from '../src/index.js';

function createStubMediaProcessor(): MediaProcessorPort & {
  optimizeImageCalls: number;
  readBase64Calls: number;
} {
  return {
    optimizeImageCalls: 0,
    readBase64Calls: 0,
    async optimizeImage(input) {
      this.optimizeImageCalls += 1;
      return {
        mimeType: 'image/jpeg',
        byteSize: 120 * 1024,
        base64: `OPT_${input.mediaFileId}`,
        width: 1920,
        height: 1080,
      };
    },
    async optimizeVideo(input) {
      return {
        mimeType: 'video/mp4',
        byteSize: 2 * 1024 * 1024,
        base64: `VID_${input.mediaFileId}`,
      };
    },
    async readBase64(input) {
      this.readBase64Calls += 1;
      return {
        mimeType: input.mimeType,
        byteSize: input.byteSize,
        base64: `RAW_${input.mediaFileId}`,
      };
    },
  };
}

function makeMedia(id: string, byteSize = 100 * 1024): LocalMediaDescriptor {
  return {
    mediaFileId: id,
    mediaKind: 'image',
    mimeType: 'image/png',
    byteSize,
    storageKey: `media/${id}.png`,
  };
}

describe('L3/L4 5 层视频中转引擎、Dry-Run 预检与 DI 端口验证', () => {
  it('Dry-Run 预检零出站请求，支持切换 openai-videos-v1 与 newapi-video-generations 并脱敏密钥', async () => {
    const httpSpy = vi.fn<SafeHttpClientPort['request']>();
    const registry = createDefaultProviderRegistry();
    const plugin = registry.getForModality('openai-compat', 'video');

    const videoReq: CanonicalVideoRequest = {
      modelId: 'wan-2.1',
      semanticPrompt: '@林月如 在 #苏州城 巷口回头',
      aspectRatio: '9:16',
      durationSec: 6,
      references: [
        { role: 'scene_env', label: '苏州城', semanticTag: '苏州城', media: makeMedia('med_01SCENE') },
        {
          role: 'character_look',
          characterSlot: 'identity_portrait',
          label: '林月如',
          semanticTag: '林月如',
          media: makeMedia('med_01CHAR'),
        },
      ],
    };

    const ctxV1: ProviderContext = {
      config: {
        id: 'cfg_01TEST01',
        providerId: 'openai-compat',
        name: '通用网关',
        modality: 'video',
        baseUrl: 'https://gateway.example.com/',
        apiKey: 'sk-1234567890abcdef',
        isLocalService: false,
        defaultModel: 'wan-2.1',
        relayProfile: {
          wireProfileId: 'openai-videos-v1',
          mediaTransport: { mode: 'inline-data-uri' },
        },
        pricingSettings: null,
        budget: null,
        extraConfig: {},
      },
      httpClient: { request: httpSpy },
      mediaProcessor: createStubMediaProcessor(),
    };

    const previewV1 = await plugin.video!.dryRunRequest(videoReq, ctxV1);
    expect(httpSpy).not.toHaveBeenCalled();
    expect(previewV1.mediaTransportMode).toBe('inline-data-uri');
    expect(previewV1.submitUrl).toBe('https://gateway.example.com/v1/videos');
    expect(previewV1.sanitizedHeaders['Authorization']).toBe('Bearer sk-1****cdef');
    expect((previewV1.body['input'] as Record<string, unknown>)['media']).toHaveLength(2);

    // 切换为 newapi-video-generations：未显式传 firstFrame 时严禁将 scene_env 空镜填入 image_url
    const ctxNewApi: ProviderContext = {
      ...ctxV1,
      config: {
        ...ctxV1.config,
        relayProfile: {
          wireProfileId: 'newapi-video-generations',
          mediaTransport: { mode: 'inline-data-uri' },
        },
      },
    };
    const previewNewApi = await plugin.video!.dryRunRequest(videoReq, ctxNewApi);
    expect(previewNewApi.submitUrl).toBe('https://gateway.example.com/v1/videos/generations');
    expect(previewNewApi.body['image_url']).toBeUndefined();
    expect(previewNewApi.body['reference_images']).toHaveLength(2);
  });

  it('openai-compat 完整跑通 L1->L5：大图经 mediaProcessor 压缩、出站走 httpClient、支持轮询成片', async () => {
    const requests: SafeHttpRequest[] = [];
    const mediaProcessor = createStubMediaProcessor();
    const httpClient: SafeHttpClientPort = {
      async request(req) {
        requests.push(req);
        if (req.method === 'POST' && req.url.endsWith('/v1/videos')) {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({ id: 'task_9981', status: 'queued' }),
          };
        }
        if (req.method === 'GET' && req.url.endsWith('/v1/videos/task_9981')) {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              status: 'completed',
              progress: 100,
              output: { video_url: 'https://cdn.example.com/out/task_9981.mp4' },
            }),
          };
        }
        return { status: 404, ok: false, headers: {}, bodyText: 'not found' };
      },
    };

    const registry = createDefaultProviderRegistry();
    const plugin = registry.getForModality('openai-compat', 'video');
    const ctx: ProviderContext = {
      config: {
        id: 'cfg_01TEST02',
        providerId: 'openai-compat',
        name: '通用视频通道',
        modality: 'video',
        baseUrl: 'https://api.example.com',
        apiKey: 'sk-test-token',
        isLocalService: false,
        defaultModel: 'seedance-2.5',
        relayProfile: {
          wireProfileId: 'openai-videos-v1',
          mediaTransport: { mode: 'inline-data-uri' },
        },
        pricingSettings: null,
        budget: null,
        extraConfig: {},
      },
      httpClient,
      mediaProcessor,
    };

    const submitRes = await plugin.video!.submitTask(
      {
        modelId: 'seedance-2.5',
        semanticPrompt: '@主角 奔跑',
        aspectRatio: '16:9',
        durationSec: 5,
        references: [
          {
            role: 'character_look',
            characterSlot: 'identity_portrait',
            label: '主角',
            semanticTag: '主角',
            // 超过 512KB 应自动走 mediaProcessor.optimizeImage
            media: makeMedia('med_01BIG', 2 * 1024 * 1024),
          },
        ],
      },
      ctx,
    );

    expect(mediaProcessor.optimizeImageCalls).toBe(1);
    expect(submitRes.status).toBe('queued');
    expect(submitRes.externalTaskId).toBe('task_9981');
    expect(requests[0]?.body).toContain('data:image/jpeg;base64,OPT_med_01BIG');

    const pollRes = await plugin.video!.pollTask('task_9981', ctx);
    expect(pollRes.status).toBe('succeeded');
    expect(pollRes.videoUrl).toBe('https://cdn.example.com/out/task_9981.mp4');
  });

  it('mock-studio 支持零密钥分步推进进度与中途取消，注册表校验跨模态 Fail-Fast', async () => {
    const registry = createDefaultProviderRegistry();
    const mock = registry.getForModality('mock-studio', 'video');
    const ctx: ProviderContext = {
      config: {
        id: 'cfg_01MOCK01',
        providerId: 'mock-studio',
        name: '模拟通道',
        modality: 'video',
        baseUrl: null,
        isLocalService: false,
        defaultModel: 'mock-seedance-2.5',
        relayProfile: null,
        pricingSettings: null,
        budget: null,
        extraConfig: {},
      },
      httpClient: {
        async request() {
          throw new Error('mock-studio 不应发出任何网络请求');
        },
      },
      mediaProcessor: createStubMediaProcessor(),
    };

    const submitted = await mock.video!.submitTask(
      {
        modelId: 'mock-seedance-2.5',
        semanticPrompt: '测试镜头',
        aspectRatio: '16:9',
        durationSec: 5,
        references: [],
      },
      ctx,
    );
    expect(submitted.externalTaskId).toBeTruthy();

    const p1 = await mock.video!.pollTask(submitted.externalTaskId!, ctx);
    expect(p1).toEqual({ status: 'polling', progressPct: 35 });

    await mock.video!.cancelTask!(submitted.externalTaskId!, ctx);
    const p2 = await mock.video!.pollTask(submitted.externalTaskId!, ctx);
    expect(p2.status).toBe('failed');
    expect(p2.errorCode).toBe('CANCELLED');

    expect(() => registry.get('non-existent')).toThrow(ProviderError);
  });

  it('openai-compat.discoverModels 聚合探测 /v1/models 与 /api/pricing 并解析动态模型能力与价格', async () => {
    const registry = createDefaultProviderRegistry();
    const plugin = registry.get('openai-compat');
    const ctx: ProviderContext = {
      config: {
        id: 'cfg_01DISC01',
        providerId: 'openai-compat',
        name: '聚合中转',
        modality: 'video',
        baseUrl: 'https://relay.example.com',
        apiKey: 'sk-abc',
        isLocalService: false,
        defaultModel: null,
        relayProfile: null,
        pricingSettings: null,
        budget: null,
        extraConfig: {},
      },
      httpClient: {
        async request(req) {
          if (req.url.endsWith('/v1/models')) {
            return {
              status: 200,
              ok: true,
              headers: {},
              bodyText: JSON.stringify({
                data: [{ id: 'seedance-2.5-pro', description: '约240s出，支持 4-25s，1080p' }],
              }),
            };
          }
          if (req.url.endsWith('/api/pricing')) {
            return {
              status: 200,
              ok: true,
              headers: {},
              bodyText: JSON.stringify({
                data: [{ model_name: 'seedance-2.5-pro', quota_type: 1, model_price: 0.35 }],
              }),
            };
          }
          return { status: 404, ok: false, headers: {}, bodyText: '' };
        },
      },
      mediaProcessor: createStubMediaProcessor(),
    };

    const models = await plugin.discoverModels!(ctx);
    expect(models).toHaveLength(1);
    expect(models[0]?.unitPriceUsd).toBe(0.35);
    expect(models[0]?.resolvedVideoCapabilities?.duration).toEqual({
      kind: 'range',
      minSec: 4,
      maxSec: 25,
    });
  });

  it('兼容带 /v1 后缀的 baseUrl 防重拼接、全量脱敏 extraHeaders、匿名转鉴权探测 /api/pricing 与健壮性校验', async () => {
    const registry = createDefaultProviderRegistry();
    const plugin = registry.getForModality('openai-compat', 'video');

    // 1. baseUrl 含 /v1 + extraHeaders 含多种敏感头 + newapi 视频参考与原生音频
    const preview = await plugin.video!.dryRunRequest(
      {
        modelId: 'seedance-2.5',
        semanticPrompt: '@主角 疾驰',
        aspectRatio: '16:9',
        durationSec: 6,
        generateAudio: true,
        references: [
          {
            role: 'ref_video',
            label: '运镜参考',
            media: {
              mediaFileId: 'med_01REFV',
              mediaKind: 'video',
              mimeType: 'video/mp4',
              byteSize: 1024 * 1024,
              storageKey: 'media/refv.mp4',
            },
          },
        ],
      },
      {
        config: {
          id: 'cfg_01V1BASE',
          providerId: 'openai-compat',
          name: '带 v1 后缀中转',
          modality: 'video',
          baseUrl: 'https://relay.example.com/v1',
          apiKey: 'sk-secret99887766',
          isLocalService: false,
          defaultModel: 'seedance-2.5',
          relayProfile: {
            wireProfileId: 'newapi-video-generations',
            mediaTransport: { mode: 'inline-data-uri' },
            endpointOverrides: {
              extraHeaders: {
                authorization: 'Bearer leak-attempt-token',
                'x-api-key': 'xkey-1234567890',
                'X-Custom-Trace': 'trace-ok',
              },
            },
          },
          pricingSettings: null,
          budget: null,
          extraConfig: {},
        },
        httpClient: {
          async request() {
            throw new Error('dryRun 不应触发网络请求');
          },
        },
        mediaProcessor: createStubMediaProcessor(),
      },
    );
    expect(preview.submitUrl).toBe('https://relay.example.com/v1/videos/generations');
    expect(preview.sanitizedHeaders['authorization']).toBeUndefined();
    expect(preview.sanitizedHeaders['Authorization']).toBe('Bearer sk-s****7766');
    expect(preview.sanitizedHeaders['x-api-key']).toBe('xkey****7890');
    expect(preview.sanitizedHeaders['X-Custom-Trace']).toBe('trace-ok');
    expect(preview.body['generate_audio']).toBe(true);
    expect(preview.body['reference_videos']).toHaveLength(1);

    // 2. /api/pricing 剥离 /v1 且先匿名后 401 重试带 Key；probeConnection 遇 200 HTML 返回 ok:false；text 缺 content 抛错
    const seenPricingAuths: Array<string | undefined> = [];
    const seenUrls: string[] = [];
    const ctx: ProviderContext = {
      config: {
        id: 'cfg_01V1DISC',
        providerId: 'openai-compat',
        name: '带 v1 发现通道',
        modality: 'text',
        baseUrl: 'https://relay.example.com/v1',
        apiKey: 'sk-auth-only',
        isLocalService: false,
        defaultModel: 'gpt-4o',
        relayProfile: null,
        pricingSettings: null,
        budget: null,
        extraConfig: {},
      },
      httpClient: {
        async request(req) {
          seenUrls.push(req.url);
          if (req.url === 'https://relay.example.com/v1/models') {
            return { status: 200, ok: true, headers: {}, bodyText: '<!doctype html><html><title>Login</title></html>' };
          }
          if (req.url === 'https://relay.example.com/api/pricing') {
            seenPricingAuths.push(req.headers?.['Authorization']);
            if (!req.headers?.['Authorization']) {
              return { status: 401, ok: false, headers: {}, bodyText: 'unauthorized' };
            }
            return {
              status: 200,
              ok: true,
              headers: {},
              bodyText: JSON.stringify({ data: [{ model_name: 'seedance-2.5', quota_type: 1, model_price: 0.4 }] }),
            };
          }
          if (req.url === 'https://relay.example.com/v1/chat/completions') {
            return { status: 200, ok: true, headers: {}, bodyText: JSON.stringify({ choices: [] }) };
          }
          return { status: 404, ok: false, headers: {}, bodyText: '' };
        },
      },
      mediaProcessor: createStubMediaProcessor(),
    };

    const probe = await plugin.probeConnection(ctx);
    expect(probe.ok).toBe(false);
    expect(probe.message).toContain('HTML');

    const discovered = await plugin.discoverModels!(ctx);
    expect(seenUrls).toContain('https://relay.example.com/api/pricing');
    expect(seenPricingAuths).toEqual([undefined, 'Bearer sk-auth-only']);
    expect(discovered[0]?.unitPriceUsd).toBe(0.4);

    await expect(
      plugin.text!.generateText({ modelId: 'gpt-4o', userPrompt: 'hi' }, ctx),
    ).rejects.toThrow('choices[0].message.content');
  });
});
