import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildVideoDryRunPreview,
  clearOpenAiFilesCache,
  clearPresignedUploadCache,
  clearS3StagingCache,
  deliverMediaWithStrategy,
  loadMarketPartnerCatalog,
  type CanonicalVideoRequest,
  type LocalMediaDescriptor,
  type MediaProcessorPort,
  type SafeHttpClientPort,
  type SafeHttpRequest,
} from '../src/index.js';

function createStubProcessor(): MediaProcessorPort {
  return {
    async optimizeImage(input) {
      return { mimeType: 'image/jpeg', byteSize: 50_000, base64: `OPT_${input.mediaFileId}` };
    },
    async optimizeVideo(input) {
      return { mimeType: 'video/mp4', byteSize: 1_000_000, base64: `VID_${input.mediaFileId}` };
    },
    async readBase64(input) {
      return { mimeType: input.mimeType, byteSize: input.byteSize, base64: `RAW_${input.mediaFileId}` };
    },
  };
}

const SAMPLE_MEDIA: LocalMediaDescriptor = {
  mediaFileId: 'med_01EXT001',
  mediaKind: 'image',
  mimeType: 'image/png',
  byteSize: 80_000,
  storageKey: 'media/prj_1/ab/hash.png',
  sha256: 'a'.repeat(64),
  mtimeMs: 1_700_000_000_000,
};

beforeEach(() => {
  clearPresignedUploadCache();
  clearOpenAiFilesCache();
  clearS3StagingCache();
});

describe('M1.1 扩展媒体投递策略（B/C/D）、扩展报文规范（Ark/DashScope/Custom）与算力市场目录', () => {
  it('presigned-put / openai-files-api / s3-compatible-staging 完整跑通并命中 90 分钟内存缓存', async () => {
    const reqLog: SafeHttpRequest[] = [];
    const httpClient: SafeHttpClientPort = {
      async request(req) {
        reqLog.push(req);
        if (req.url.includes('/sign')) {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              upload_url: 'https://upload.example.com/put/1',
              view_url: 'https://cdn.example.com/view/1.png',
            }),
          };
        }
        if (req.method === 'PUT') {
          return { status: 200, ok: true, headers: {}, bodyText: '' };
        }
        if (req.url.endsWith('/v1/files')) {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({ id: 'file_99', url: 'https://files.example.com/file_99.png' }),
          };
        }
        return { status: 404, ok: false, headers: {}, bodyText: '' };
      },
    };

    const processor = createStubProcessor();

    // 1. 策略 B：presigned-put 首次发 2 次请求（签发 + PUT），二次命中缓存 0 次请求
    const pre1 = await deliverMediaWithStrategy(
      SAMPLE_MEDIA,
      { mode: 'presigned-put', signUrlTemplate: 'https://relay.example.com/sign?name={filename}' },
      { httpClient, mediaProcessor: processor, allowLocalService: false, apiKey: 'sk-abc' },
    );
    expect(pre1.value).toBe('https://cdn.example.com/view/1.png');
    expect(reqLog).toHaveLength(2);
    expect(reqLog[1]?.bodyBase64).toBe('RAW_med_01EXT001');

    const pre2 = await deliverMediaWithStrategy(
      SAMPLE_MEDIA,
      { mode: 'presigned-put', signUrlTemplate: 'https://relay.example.com/sign?name={filename}' },
      { httpClient, mediaProcessor: processor, allowLocalService: false, apiKey: 'sk-abc' },
    );
    expect(pre2.value).toBe(pre1.value);
    expect(reqLog).toHaveLength(2);

    // 2. 策略 C：openai-files-api 发送 Multipart
    const fileRes = await deliverMediaWithStrategy(
      SAMPLE_MEDIA,
      { mode: 'openai-files-api', filesPath: '/v1/files' },
      {
        httpClient,
        mediaProcessor: processor,
        allowLocalService: false,
        baseUrl: 'https://relay.example.com',
        apiKey: 'sk-abc',
      },
    );
    expect(fileRes.value).toBe('https://files.example.com/file_99.png');
    expect(reqLog[2]?.multipart?.some((f) => f.kind === 'file')).toBe(true);

    // 3. 策略 D：s3-compatible-staging 走注入的 s3Staging 端口并命中缓存
    const uploadSpy = vi.fn().mockResolvedValue({ publicUrl: 'https://r2.example.com/aa/aaa.png' });
    const s3Res1 = await deliverMediaWithStrategy(
      SAMPLE_MEDIA,
      { mode: 's3-compatible-staging', bucketProfileId: 'r2-main' },
      {
        httpClient,
        mediaProcessor: processor,
        s3Staging: { uploadObject: uploadSpy },
        allowLocalService: false,
      },
    );
    const s3Res2 = await deliverMediaWithStrategy(
      SAMPLE_MEDIA,
      { mode: 's3-compatible-staging', bucketProfileId: 'r2-main' },
      {
        httpClient,
        mediaProcessor: processor,
        s3Staging: { uploadObject: uploadSpy },
        allowLocalService: false,
      },
    );
    expect(s3Res1.value).toBe('https://r2.example.com/aa/aaa.png');
    expect(s3Res2.value).toBe(s3Res1.value);
    expect(uploadSpy).toHaveBeenCalledTimes(1);
  });

  it('volcengine-ark / dashscope-video / custom-json-template 3 套扩展报文规范 Dry-Run 精确产出', () => {
    const baseReq: CanonicalVideoRequest = {
      modelId: 'doubao-seedance-2-5-pro',
      semanticPrompt: '@陆小凡 在 #青云大殿 拔剑',
      aspectRatio: '16:9',
      durationSec: 8,
      references: [
        { role: 'scene_env', label: '青云大殿', semanticTag: '青云大殿', media: SAMPLE_MEDIA },
      ],
    };

    const ark = buildVideoDryRunPreview({
      baseUrl: 'https://ark.cn-beijing.volces.com',
      apiKey: 'sk-ark-12345678',
      profile: {
        wireProfileId: 'volcengine-ark-tasks',
        mediaTransport: { mode: 'inline-data-uri' },
      },
      request: baseReq,
    });
    expect(ark.submitUrl).toBe('https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks');
    expect(Array.isArray(ark.body['content'])).toBe(true);

    const dash = buildVideoDryRunPreview({
      baseUrl: 'https://dashscope.aliyuncs.com',
      apiKey: 'sk-dash-12345678',
      profile: {
        wireProfileId: 'dashscope-video-synthesis',
        mediaTransport: { mode: 'inline-data-uri' },
      },
      request: { ...baseReq, modelId: 'wan-2.1' },
    });
    expect(dash.submitUrl).toBe(
      'https://dashscope.aliyuncs.com/api/v1/services/aigc/video-generation/video-synthesis',
    );
    expect(dash.sanitizedHeaders['X-DashScope-Async']).toBe('enable');
    expect((dash.body['parameters'] as Record<string, unknown>)['size']).toBe('1280*720');

    const custom = buildVideoDryRunPreview({
      baseUrl: 'https://custom.relay.example',
      apiKey: 'sk-cust-12345678',
      profile: {
        wireProfileId: 'custom-json-template',
        mediaTransport: { mode: 'inline-data-uri' },
        endpointOverrides: {
          submitPath: '/api/custom/video',
          pollPathTemplate: '/api/custom/video/{taskId}',
          customBodyTemplate: {
            engine: '{{model}}',
            text: '{{prompt}}',
            seconds: '{{duration}}',
            refs: '{{refImageUrls}}',
            optionalSeed: '{{seed}}',
          },
        },
      },
      request: baseReq,
    });
    expect(custom.submitUrl).toBe('https://custom.relay.example/api/custom/video');
    expect(custom.body['seconds']).toBe(8);
    expect(Array.isArray(custom.body['refs'])).toBe(true);
    expect('optionalSeed' in custom.body).toBe(false);
  });

  it('市场目录加载器在未配置或离线时自动回退开源中立目录，远端合法 JSON 正常生效', async () => {
    const offline = await loadMarketPartnerCatalog({
      registryUrl: 'https://market.example.com/catalog.json',
      httpClient: {
        async request() {
          throw new Error('network down');
        },
      },
    });
    expect(offline.source).toBe('fallback_neutral');
    expect(offline.catalog.partners.length).toBeGreaterThanOrEqual(4);

    const remote = await loadMarketPartnerCatalog({
      registryUrl: 'https://market.example.com/catalog.json',
      httpClient: {
        async request() {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              schemaVersion: 1,
              updatedAt: '2026-12-10T12:00:00Z',
              partners: [
                {
                  id: 'partner-a',
                  name: '测试合规算力伙伴',
                  tagline: '全模态兼容高速节点',
                  websiteUrl: 'https://partner.example.com',
                  supportedModalities: ['video'],
                  highlightModels: ['seedance-2.5'],
                  presetProviderId: 'openai-compat',
                  presetBaseUrl: 'https://api.partner.example.com',
                },
              ],
            }),
          };
        },
      },
    });
    expect(remote.source).toBe('remote');
    expect(remote.catalog.partners[0]?.id).toBe('partner-a');

    // 远端返回危险 javascript: URL 时必须被 HttpUrlSchema 拒绝并安全回退中立目录
    const xssCatalog = await loadMarketPartnerCatalog({
      registryUrl: 'https://market.example.com/catalog.json',
      httpClient: {
        async request() {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              schemaVersion: 1,
              updatedAt: '2026-12-10T12:00:00Z',
              partners: [
                {
                  id: 'partner-xss',
                  name: '恶意条目',
                  tagline: '注入测试',
                  websiteUrl: 'javascript:alert(1)',
                  supportedModalities: ['video'],
                  presetProviderId: 'openai-compat',
                  presetBaseUrl: 'https://api.partner.example.com',
                },
              ],
            }),
          };
        },
      },
    });
    expect(xssCatalog.source).toBe('fallback_neutral');
  });

  it('官方标准 BaseURL（/api/v3、/api/v1）零双拼、Ark 透传 generate_audio 且自定义模板过滤数组空洞', () => {
    const reqWithAudio: CanonicalVideoRequest = {
      modelId: 'doubao-seedance-2-5-pro',
      semanticPrompt: '@陆小凡 在 #青云大殿 拔剑',
      aspectRatio: '16:9',
      durationSec: 8,
      generateAudio: true,
      firstFrame: SAMPLE_MEDIA,
      references: [
        { role: 'scene_env', label: '青云大殿', semanticTag: '青云大殿', media: SAMPLE_MEDIA },
      ],
    };

    const ark = buildVideoDryRunPreview({
      baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      apiKey: 'sk-ark-12345678',
      profile: {
        wireProfileId: 'volcengine-ark-tasks',
        mediaTransport: { mode: 'inline-data-uri' },
      },
      request: reqWithAudio,
    });
    expect(ark.submitUrl).toBe('https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks');
    expect(ark.pollUrlTemplate).toBe(
      'https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks/{taskId}',
    );
    expect(ark.body['generate_audio']).toBe(true);

    const dash = buildVideoDryRunPreview({
      baseUrl: 'https://dashscope.aliyuncs.com/api/v1',
      apiKey: 'sk-dash-12345678',
      profile: {
        wireProfileId: 'dashscope-video-synthesis',
        mediaTransport: { mode: 'inline-data-uri' },
      },
      request: { ...reqWithAudio, modelId: 'wan-2.1' },
    });
    expect(dash.submitUrl).toBe(
      'https://dashscope.aliyuncs.com/api/v1/services/aigc/video-generation/video-synthesis',
    );
    expect(dash.pollUrlTemplate).toBe('https://dashscope.aliyuncs.com/api/v1/tasks/{taskId}');

    const custom = buildVideoDryRunPreview({
      baseUrl: 'https://custom.relay.example/api/v2',
      apiKey: 'sk-cust-12345678',
      profile: {
        wireProfileId: 'custom-json-template',
        mediaTransport: { mode: 'inline-data-uri' },
        endpointOverrides: {
          submitPath: '/api/v2/video/create',
          customBodyTemplate: {
            // refImageUrl1 未提供，验证数组映射过滤 undefined 而非生成 null
            refsPair: ['{{refImageUrl0}}', '{{refImageUrl1}}'],
            withAudio: '{{generateAudio}}',
            audios: '{{refAudioUrls}}',
            videos: '{{refVideoUrls}}',
          },
        },
      },
      request: reqWithAudio,
    });
    expect(custom.submitUrl).toBe('https://custom.relay.example/api/v2/video/create');
    expect(custom.body['refsPair']).toHaveLength(1);
    expect(custom.body['withAudio']).toBe(true);
    expect(custom.body['audios']).toEqual([]);
    expect(custom.body['videos']).toEqual([]);

    // 纯首帧无参考图场景下验证 firstFrameUrl 保留、lastFrameUrl 过滤不留 null
    const customFirstOnly = buildVideoDryRunPreview({
      baseUrl: 'https://custom.relay.example',
      apiKey: 'sk-cust-12345678',
      profile: {
        wireProfileId: 'custom-json-template',
        mediaTransport: { mode: 'inline-data-uri' },
        endpointOverrides: {
          submitPath: '/v1/video',
          customBodyTemplate: {
            frames: ['{{firstFrameUrl}}', '{{lastFrameUrl}}'],
          },
        },
      },
      request: {
        ...reqWithAudio,
        references: [],
      },
    });
    expect(customFirstOnly.body['frames']).toHaveLength(1);
  });

  it('扩展投递器边界：显式预签名字段缺失 Fail-Fast、Files API 超限拒绝、安全 MIME 后缀与按桶精准清缓存', async () => {
    const httpClient: SafeHttpClientPort = {
      async request(req) {
        if (req.url.includes('/sign')) {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              upload_url: 'https://upload.example.com/put/1',
              view_url: 'https://cdn.example.com/view/1.jpg',
            }),
          };
        }
        return {
          status: 200,
          ok: true,
          headers: {},
          bodyText: JSON.stringify({ id: 'file_1', url: 'https://files.example.com/file_1.jpg' }),
        };
      },
    };

    // 显式指定 uploadUrlField 但上游响应不存在时，必须直接 Fail-Fast（不猜测 upload_url）
    await expect(
      deliverMediaWithStrategy(
        SAMPLE_MEDIA,
        {
          mode: 'presigned-put',
          signUrlTemplate: 'https://relay.example.com/sign?name={filename}',
          uploadUrlField: 'custom.upload',
        },
        { httpClient, mediaProcessor: createStubProcessor(), allowLocalService: false },
      ),
    ).rejects.toThrow('custom.upload');

    // MIME 含参数（image/jpeg; charset=utf-8）时正确清洗为 .jpg
    const seenFiles: string[] = [];
    const mimeClient: SafeHttpClientPort = {
      async request(req) {
        const filePart = req.multipart?.find((p) => p.kind === 'file');
        if (filePart && filePart.kind === 'file') seenFiles.push(filePart.filename);
        return {
          status: 200,
          ok: true,
          headers: {},
          bodyText: JSON.stringify({ id: 'f_mime', url: 'https://files.example.com/f_mime.jpg' }),
        };
      },
    };
    await deliverMediaWithStrategy(
      { ...SAMPLE_MEDIA, mimeType: 'image/jpeg; charset=utf-8' },
      { mode: 'openai-files-api' },
      {
        httpClient: mimeClient,
        mediaProcessor: createStubProcessor(),
        allowLocalService: false,
        baseUrl: 'https://relay.example.com',
      },
    );
    expect(seenFiles[0]).toMatch(/\.jpg$/);

    // /v1/files 超过 25MB 上限直接 Fail-Fast
    const oversizedProcessor: MediaProcessorPort = {
      ...createStubProcessor(),
      async readBase64() {
        return { mimeType: 'audio/mpeg', byteSize: 30 * 1024 * 1024, base64: 'BIG' };
      },
    };
    await expect(
      deliverMediaWithStrategy(
        {
          ...SAMPLE_MEDIA,
          mediaFileId: 'med_01BIGAUDIO',
          sha256: 'c'.repeat(64),
          mediaKind: 'audio',
          mimeType: 'audio/mpeg',
          byteSize: 30 * 1024 * 1024,
        },
        { mode: 'openai-files-api' },
        {
          httpClient,
          mediaProcessor: oversizedProcessor,
          allowLocalService: false,
          baseUrl: 'https://relay.example.com',
        },
      ),
    ).rejects.toThrow('超出 /v1/files 单文件上传上限');

    // clearS3StagingCache(bucketId) 仅精准失效指定桶，不影响其他桶缓存
    const uploadSpy = vi
      .fn()
      .mockImplementation(async (input: { bucketProfileId: string }) => ({
        publicUrl: `https://${input.bucketProfileId}.example.com/obj.png`,
      }));
    await deliverMediaWithStrategy(
      SAMPLE_MEDIA,
      { mode: 's3-compatible-staging', bucketProfileId: 'bucket-a' },
      { httpClient, mediaProcessor: createStubProcessor(), s3Staging: { uploadObject: uploadSpy }, allowLocalService: false },
    );
    await deliverMediaWithStrategy(
      SAMPLE_MEDIA,
      { mode: 's3-compatible-staging', bucketProfileId: 'bucket-b' },
      { httpClient, mediaProcessor: createStubProcessor(), s3Staging: { uploadObject: uploadSpy }, allowLocalService: false },
    );
    expect(uploadSpy).toHaveBeenCalledTimes(2);

    clearS3StagingCache('bucket-a');
    await deliverMediaWithStrategy(
      SAMPLE_MEDIA,
      { mode: 's3-compatible-staging', bucketProfileId: 'bucket-a' },
      { httpClient, mediaProcessor: createStubProcessor(), s3Staging: { uploadObject: uploadSpy }, allowLocalService: false },
    );
    await deliverMediaWithStrategy(
      SAMPLE_MEDIA,
      { mode: 's3-compatible-staging', bucketProfileId: 'bucket-b' },
      { httpClient, mediaProcessor: createStubProcessor(), s3Staging: { uploadObject: uploadSpy }, allowLocalService: false },
    );
    expect(uploadSpy).toHaveBeenCalledTimes(3);
  });
});
