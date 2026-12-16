import { describe, expect, it } from 'vitest';
import {
  createDefaultProviderRegistry,
  createFishAudioPlugin,
  createGeminiVertexPlugin,
  type MediaProcessorPort,
  type ProviderRuntimeConfig,
  type SafeHttpClientPort,
} from '../src/index.js';

const stubProcessor: MediaProcessorPort = {
  async optimizeImage(input) {
    return { mimeType: 'image/jpeg', byteSize: 1024, base64: `OPT_${input.mediaFileId}` };
  },
  async optimizeVideo(input) {
    return { mimeType: 'video/mp4', byteSize: 4096, base64: `VID_${input.mediaFileId}` };
  },
  async readBase64(input) {
    return { mimeType: input.mimeType, byteSize: input.byteSize, base64: 'QUJD' };
  },
};

describe('M1.3 官方一等插件：fish-audio（TTS）与 gemini-vertex（Text/Imagen/Veo）', () => {
  it('默认注册表包含 4 大内置官方插件且 fish-audio 支持音色拉取与配音合成', async () => {
    const registry = createDefaultProviderRegistry();
    expect(registry.list().map((m) => m.id)).toEqual(
      expect.arrayContaining(['mock-studio', 'openai-compat', 'fish-audio', 'gemini-vertex']),
    );

    const plugin = createFishAudioPlugin();
    const httpClient: SafeHttpClientPort = {
      async request(req) {
        if (req.url.includes('/model')) {
          return {
            status: 200,
            ok: true,
            headers: {} as Record<string, string>,
            bodyText: JSON.stringify({
              total: 2,
              items: [
                { _id: 'voice_xiaofan', title: '青年剑客 · 陆小凡', languages: ['zh'] },
                { _id: 'voice_linger', title: '清冷师妹 · 苏灵儿', languages: ['zh'] },
              ],
            }),
          };
        }
        return {
          status: 200,
          ok: true,
          headers: { 'content-type': 'audio/mpeg' } as Record<string, string>,
          bodyText: '',
          bodyBase64: 'SUQzMOCKAUDIO==',
        };
      },
    };
    const config: ProviderRuntimeConfig = {
      id: 'cfg_fish_1',
      providerId: 'fish-audio',
      name: 'Fish Audio 主力配音',
      modality: 'tts',
      baseUrl: 'https://api.fish.audio',
      apiKey: 'fa_test_1234',
      isLocalService: false,
      defaultModel: 'speech-1.6',
      relayProfile: null,
      pricingSettings: null,
      budget: null,
      extraConfig: {},
    };

    const voices = await plugin.tts!.listVoices({ config, httpClient, mediaProcessor: stubProcessor });
    expect(voices).toHaveLength(2);
    expect(voices[0]?.voiceId).toBe('voice_xiaofan');

    const synth = await plugin.tts!.synthesize(
      { modelId: 'speech-1.6', voiceId: 'voice_xiaofan', text: '那就并肩破阵！', speed: 1.05 },
      { config, httpClient, mediaProcessor: stubProcessor },
    );
    expect(synth.audioBase64).toBe('SUQzMOCKAUDIO==');
    expect(synth.mimeType).toBe('audio/mpeg');
  });

  it('gemini-vertex 支持 Imagen 生图与 Veo predictLongRunning 异步提交及轮询', async () => {
    const plugin = createGeminiVertexPlugin();
    const seenHeaders: Array<Record<string, string>> = [];
    const httpClient: SafeHttpClientPort = {
      async request(req) {
        seenHeaders.push(req.headers ?? {});
        if (req.url.includes(':predictLongRunning')) {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({ name: 'operations/veo_op_99' }),
          };
        }
        if (req.url.includes(':predict')) {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              predictions: [{ bytesBase64Encoded: 'UE5HTU9DSw==', mimeType: 'image/png' }],
            }),
          };
        }
        return {
          status: 200,
          ok: true,
          headers: {},
          bodyText: JSON.stringify({
            done: true,
            response: {
              generateVideoResponse: {
                generatedSamples: [{ video: { uri: 'https://storage.googleapis.com/veo/out.mp4' } }],
              },
            },
          }),
        };
      },
    };

    const config: ProviderRuntimeConfig = {
      id: 'cfg_gem_1',
      providerId: 'gemini-vertex',
      name: 'Gemini Vertex 官方',
      modality: 'video',
      baseUrl: 'https://generativelanguage.googleapis.com',
      apiKey: 'AIzaTestKey',
      isLocalService: false,
      defaultModel: 'veo-3.0-generate-preview',
      relayProfile: null,
      pricingSettings: null,
      budget: null,
      extraConfig: {},
    };

    const img = await plugin.image!.generateImage(
      { modelId: 'imagen-3.0-generate-002', prompt: '古风青年剑客白底全身照', aspectRatio: '16:9' },
      { config, httpClient, mediaProcessor: stubProcessor },
    );
    expect(img.imageBase64).toBe('UE5HTU9DSw==');
    expect(seenHeaders[0]?.['x-goog-api-key']).toBe('AIzaTestKey');

    const submitted = await plugin.video!.submitTask(
      {
        modelId: 'veo-3.0-generate-preview',
        semanticPrompt: '暴雨夜色青云大殿',
        aspectRatio: '16:9',
        durationSec: 8,
        references: [],
        generateAudio: true,
      },
      { config, httpClient, mediaProcessor: stubProcessor },
    );
    expect(submitted.externalTaskId).toBe('operations/veo_op_99');

    const polled = await plugin.video!.pollTask('operations/veo_op_99', {
      config,
      httpClient,
      mediaProcessor: stubProcessor,
    });
    expect(polled.status).toBe('succeeded');
    expect(polled.videoUrl).toBe('https://storage.googleapis.com/veo/out.mp4');
  });

  it('gemini-vertex 支持 Vertex 区域端点、Imagen negativePrompt、真实 Veo dryRun，且两插件遇到非 JSON 网关页不抛出未包装 SyntaxError', async () => {
    const gemini = createGeminiVertexPlugin();
    const capturedBodies: Array<{ url: string; body: Record<string, unknown>; headers: Record<string, string> }> = [];
    const vertexCfg: ProviderRuntimeConfig = {
      id: 'cfg_vertex_1',
      providerId: 'gemini-vertex',
      name: 'Vertex US',
      modality: 'video',
      baseUrl:
        'https://us-central1-aiplatform.googleapis.com/v1/projects/my-proj/locations/us-central1/publishers/google',
      apiKey: 'ya29.fake-oauth-token',
      isLocalService: false,
      defaultModel: 'veo-3.0-generate-preview',
      relayProfile: null,
      pricingSettings: null,
      budget: null,
      extraConfig: {},
    };

    const vertexHttp: SafeHttpClientPort = {
      async request(req) {
        capturedBodies.push({
          url: req.url,
          body: req.body ? (JSON.parse(req.body) as Record<string, unknown>) : {},
          headers: req.headers ?? {},
        });
        return {
          status: 200,
          ok: true,
          headers: {},
          bodyText: JSON.stringify({
            predictions: [{ bytesBase64Encoded: 'QUJD', mimeType: 'image/png' }],
          }),
        };
      },
    };

    await gemini.image!.generateImage(
      {
        modelId: 'imagen-3.0-generate-002',
        prompt: '雪山古寺空镜',
        negativePrompt: '人物，水印',
        aspectRatio: '9:16',
      },
      { config: vertexCfg, httpClient: vertexHttp, mediaProcessor: stubProcessor },
    );

    expect(capturedBodies[0]?.url).toContain('/publishers/google/models/imagen-3.0-generate-002:predict');
    expect(capturedBodies[0]?.url).not.toContain('/v1beta/');
    expect(capturedBodies[0]?.headers['Authorization']).toBe('Bearer ya29.fake-oauth-token');
    expect((capturedBodies[0]?.body['parameters'] as Record<string, unknown>)['negativePrompt']).toContain(
      '人物，水印',
    );

    const dryRun = await gemini.video!.dryRunRequest(
      {
        modelId: 'veo-3.0-generate-preview',
        semanticPrompt: '暴雨夜色青云大殿',
        aspectRatio: '9:16',
        durationSec: 6,
        references: [],
      },
      { config: vertexCfg, httpClient: vertexHttp, mediaProcessor: stubProcessor },
    );
    expect(dryRun.submitUrl).toContain(':predictLongRunning');
    expect(dryRun.sanitizedHeaders['Authorization']).toBe('Bearer ***');

    // 上游返回 HTML 网关错页时必须包装为 PROVIDER_UPSTREAM_ERROR，绝不静默返回 ok: true
    const htmlHttp: SafeHttpClientPort = {
      async request() {
        return { status: 200, ok: true, headers: {}, bodyText: '<html>502 Bad Gateway</html>' };
      },
    };
    const fish = createFishAudioPlugin();
    const fishProbe = await fish.probeConnection({
      config: { ...vertexCfg, providerId: 'fish-audio', baseUrl: 'https://api.fish.audio' },
      httpClient: htmlHttp,
      mediaProcessor: stubProcessor,
    });
    expect(fishProbe.ok).toBe(false);
    expect(fishProbe.errorCode).toBe('PROVIDER_UPSTREAM_ERROR');

    await expect(
      gemini.text!.generateText(
        { modelId: 'gemini-2.5-pro', userPrompt: 'hi' },
        { config: vertexCfg, httpClient: htmlHttp, mediaProcessor: stubProcessor },
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_UPSTREAM_ERROR' });
  });
});
