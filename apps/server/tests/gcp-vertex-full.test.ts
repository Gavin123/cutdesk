import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createColabBridgePlugin,
  createDefaultProviderRegistry,
  createGeminiVertexPlugin,
  type MediaProcessorPort,
  type ProviderRuntimeConfig,
  type SafeHttpClientPort,
  type SafeHttpRequest,
} from '@cutdesk/providers';
import { ID_PREFIXES } from '@cutdesk/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createUnifiedRealTextRuntime, type TranscriptContext } from '../src/agent/pi-adapter/index.js';
import { createCutDeskServer } from '../src/app.js';
import { createEntityId } from '../src/db/client.js';
import { providerConfigs, usageLedger } from '../src/db/schema/foundation.js';
import {
  clearGcpTokenCache,
  createGcpAuthProvider,
  parseGcpServiceAccount,
  resolveVertexEndpoint,
  summarizeGcpServiceAccountForPublic,
} from '../src/providers/gcp-vertex-auth.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-gcp-test-'));
  tempDirs.push(dir);
  return dir;
}

/** 运行时动态生成测试专用 RSA-2048 密钥对与 Service Account JSON（严禁硬编码真实私钥） */
function createEphemeralTestServiceAccount(projectId = 'cutdesk-studio-demo') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const clientEmail = `director-bot@${projectId}.iam.gserviceaccount.com`;
  const saObj = {
    type: 'service_account',
    project_id: projectId,
    private_key_id: 'test-kid-001',
    private_key: privateKey,
    client_email: clientEmail,
    token_uri: 'https://oauth2.googleapis.com/token',
  };
  return {
    projectId,
    clientEmail,
    publicKey,
    privateKey,
    saJson: JSON.stringify(saObj),
  };
}

const stubMediaProcessor: MediaProcessorPort = {
  async optimizeImage(input) {
    return { mimeType: 'image/jpeg', byteSize: 512, base64: `OPT_${input.mediaFileId}` };
  },
  async optimizeVideo(input) {
    return { mimeType: 'video/mp4', byteSize: 2048, base64: `VID_${input.mediaFileId}` };
  },
  async readBase64(input) {
    return { mimeType: input.mimeType, byteSize: input.byteSize, base64: 'UkVGSU1BR0U=' };
  },
};

afterEach(() => {
  clearGcpTokenCache();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('GCP Vertex AI 全模态适配、RS256 换票与 0 扣费额度追踪', () => {
  it('支持纯 node:crypto RS256 自签 JWT、本机 .json 路径安全读取、指纹缓存与目录穿越拦截', async () => {
    const sa = createEphemeralTestServiceAccount('proj-rs256-test');
    const dir = createTempDir();
    const saFilePath = path.join(dir, 'service-account.json');
    fs.writeFileSync(saFilePath, sa.saJson, 'utf8');

    const tokenRequests: SafeHttpRequest[] = [];
    let seq = 0;
    const httpClient: SafeHttpClientPort = {
      async request(req) {
        tokenRequests.push(req);
        seq += 1;
        return {
          status: 200,
          ok: true,
          headers: { 'content-type': 'application/json' },
          bodyText: JSON.stringify({ access_token: `ya29.mock-token-${seq}`, expires_in: 3600 }),
        };
      },
    };

    const gcpAuth = createGcpAuthProvider(httpClient);
    expect(gcpAuth.isServiceAccountCredential(sa.saJson)).toBe(true);
    expect(gcpAuth.isServiceAccountCredential(saFilePath)).toBe(true);
    expect(gcpAuth.isServiceAccountCredential('AIzaFakeStudioKey')).toBe(false);

    // 首次换票并校验 RS256 签名真实可验签
    const t1 = await gcpAuth.getAccessToken(sa.saJson);
    expect(t1.accessToken).toBe('ya29.mock-token-1');
    expect(t1.projectId).toBe(sa.projectId);
    expect(t1.clientEmail).toBe(sa.clientEmail);
    expect(tokenRequests).toHaveLength(1);
    expect(tokenRequests[0]?.url).toBe('https://oauth2.googleapis.com/token');

    const params = new URLSearchParams(tokenRequests[0]?.body ?? '');
    expect(params.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const assertion = params.get('assertion')!;
    const [hB64, pB64, sigB64] = assertion.split('.') as [string, string, string];
    const header = JSON.parse(Buffer.from(hB64, 'base64url').toString('utf8')) as {
      alg: string;
      typ: string;
      kid?: string;
    };
    const payload = JSON.parse(Buffer.from(pB64, 'base64url').toString('utf8')) as {
      iss: string;
      aud: string;
      scope: string;
      iat: number;
      exp: number;
    };
    expect(header).toEqual({ alg: 'RS256', typ: 'JWT', kid: 'test-kid-001' });
    expect(payload.iss).toBe(sa.clientEmail);
    expect(payload.aud).toBe('https://oauth2.googleapis.com/token');
    expect(payload.scope).toBe('https://www.googleapis.com/auth/cloud-platform');
    expect(payload.exp - payload.iat).toBe(3600);

    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(`${hB64}.${pB64}`);
    verifier.end();
    expect(verifier.verify(sa.publicKey, Buffer.from(sigB64, 'base64url'))).toBe(true);

    // 同指纹通过本机文件路径再次调用命中内存缓存，不重复发 OAuth 请求
    const t2 = await gcpAuth.getAccessToken(saFilePath);
    expect(t2.accessToken).toBe('ya29.mock-token-1');
    expect(tokenRequests).toHaveLength(1);

    // forceRefresh 强制重新签名换票
    const t3 = await gcpAuth.getAccessToken(sa.saJson, { forceRefresh: true });
    expect(t3.accessToken).toBe('ya29.mock-token-2');
    expect(tokenRequests).toHaveLength(2);

    // 目录穿越与非 .json 路径必须被安全阻断
    expect(() => parseGcpServiceAccount('/tmp/../etc/passwd.json')).toThrow(/上级目录跳转|PATH_TRAVERSAL/);
    expect(() => parseGcpServiceAccount('/tmp/not-a-json.txt')).toThrow();

    // 脱敏摘要绝对不泄露私钥
    const summary = summarizeGcpServiceAccountForPublic(sa.saJson)!;
    expect(summary.maskedApiKey).toBe(`SA: ${sa.clientEmail}`);
    expect(JSON.stringify(summary)).not.toContain('PRIVATE KEY');
  });

  it('正确推导 Vertex global / 区域 / {project} 占位符端点，并覆盖 Gemini 原生生图、Veo fetchPredictOperation 与 Gemini TTS WAV 封装', async () => {
    const sa = createEphemeralTestServiceAccount('proj-multimodal');
    const seenRequests: SafeHttpRequest[] = [];

    // 构造 0.1 秒 24kHz 16-bit mono 裸 PCM（2400 采样 = 4800 字节）
    const rawPcmBytes = Buffer.alloc(4800);
    for (let i = 0; i < 2400; i += 1) {
      rawPcmBytes.writeInt16LE(Math.round(Math.sin(i / 10) * 12000), i * 2);
    }
    const rawPcmBase64 = rawPcmBytes.toString('base64');

    const httpClient: SafeHttpClientPort = {
      async request(req) {
        seenRequests.push(req);
        if (req.url === 'https://oauth2.googleapis.com/token') {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({ access_token: 'ya29.vertex-access', expires_in: 3600 }),
          };
        }
        if (req.url.includes('gemini-2.5-flash-image:generateContent')) {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      { text: '已按参考定妆生成' },
                      { inlineData: { mimeType: 'image/png', data: 'R0VNSU5JSU1BR0U=' } },
                    ],
                  },
                },
              ],
            }),
          };
        }
        if (req.url.includes(':predictLongRunning')) {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              name: 'projects/proj-multimodal/locations/us-central1/publishers/google/models/veo-3.1-generate-001/operations/op-888',
            }),
          };
        }
        if (req.url.includes(':fetchPredictOperation')) {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              done: true,
              response: {
                videos: [{ bytesBase64Encoded: 'VkVPMzFWUklERU8=', mimeType: 'video/mp4' }],
              },
            }),
          };
        }
        if (req.url.includes('gemini-2.5-flash-preview-tts:generateContent')) {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        inlineData: {
                          mimeType: 'audio/L16;codec=pcm;rate=24000',
                          data: rawPcmBase64,
                        },
                      },
                    ],
                  },
                },
              ],
            }),
          };
        }
        return {
          status: 200,
          ok: true,
          headers: {},
          bodyText: JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'Vertex global 文本响应' }] } }],
            usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 8, totalTokenCount: 20 },
          }),
        };
      },
    };

    // 1) 端点推导覆盖 global / 区域 / {project} 模板
    expect(resolveVertexEndpoint({ projectId: 'my-p', location: 'global' }).baseUrl).toBe(
      'https://aiplatform.googleapis.com/v1/projects/my-p/locations/global/publishers/google',
    );
    expect(resolveVertexEndpoint({ projectId: 'my-p', location: 'us-central1' }).baseUrl).toBe(
      'https://us-central1-aiplatform.googleapis.com/v1/projects/my-p/locations/us-central1/publishers/google',
    );
    expect(
      resolveVertexEndpoint({
        baseUrl:
          'https://europe-west4-aiplatform.googleapis.com/v1/projects/{project}/locations/europe-west4/publishers/google',
        projectId: 'my-p',
      }).baseUrl,
    ).toBe(
      'https://europe-west4-aiplatform.googleapis.com/v1/projects/my-p/locations/europe-west4/publishers/google',
    );
    // 止于 /locations/{loc} 未写 /publishers/google 时自动规范补齐，防 404
    expect(
      resolveVertexEndpoint({
        baseUrl: 'https://aiplatform.googleapis.com/v1/projects/my-p/locations/global',
        projectId: 'my-p',
      }).baseUrl,
    ).toBe('https://aiplatform.googleapis.com/v1/projects/my-p/locations/global/publishers/google');

    const gcpAuthProvider = createGcpAuthProvider(httpClient);
    const plugin = createGeminiVertexPlugin();
    expect(plugin.supportedModalities).toEqual(['text', 'image', 'video', 'tts']);

    const discovered = await plugin.discoverModels!({
      config: {
        id: 'cfg_v1',
        providerId: 'gemini-vertex',
        name: 'Vertex',
        modality: 'text',
        baseUrl: null,
        apiKey: sa.saJson,
        isLocalService: false,
        defaultModel: 'gemini-2.5-pro',
        relayProfile: null,
        pricingSettings: null,
        budget: null,
        extraConfig: { gcpLocation: 'global' },
      },
      httpClient,
      mediaProcessor: stubMediaProcessor,
      gcpAuthProvider,
    });
    expect(discovered[0]?.modelId).toBe('gemini-4-argon');
    expect(discovered.every((m) => m.modality === 'text')).toBe(true);
    expect(discovered.map((m) => m.modelId)).toEqual(
      expect.arrayContaining([
        'gemini-4-argon',
        'gemini-3.8-flash',
        'gemini-2.5-pro',
        'gemini-2.5-flash',
      ]),
    );

    const vertexConfig: ProviderRuntimeConfig = {
      id: 'cfg_v_multi',
      providerId: 'gemini-vertex',
      name: 'Vertex SA 全模态',
      modality: 'video',
      baseUrl: null,
      apiKey: sa.saJson,
      isLocalService: false,
      defaultModel: 'veo-3.1-generate-001',
      relayProfile: null,
      pricingSettings: null,
      budget: null,
      extraConfig: { gcpLocation: 'us-central1' },
    };

    // 2) SA 零扣费探活仅走 OAuth2 换票
    const probe = await plugin.probeConnection({
      config: vertexConfig,
      httpClient,
      mediaProcessor: stubMediaProcessor,
      gcpAuthProvider,
    });
    expect(probe.ok).toBe(true);
    expect(probe.message).toContain(sa.clientEmail);

    // 3) Gemini 原生生图：:generateContent + responseModalities + imageConfig + referenceImages inlineData
    const nativeImg = await plugin.image!.generateImage(
      {
        modelId: 'gemini-2.5-flash-image',
        prompt: '青云剑客单人定妆',
        aspectRatio: '9:16',
        referenceImages: [
          {
            mediaFileId: 'med_ref_1',
            mediaKind: 'image',
            mimeType: 'image/png',
            byteSize: 128,
            storageKey: 'ref.png',
          },
        ],
      },
      { config: vertexConfig, httpClient, mediaProcessor: stubMediaProcessor, gcpAuthProvider },
    );
    expect(nativeImg.imageBase64).toBe('R0VNSU5JSU1BR0U=');
    const imgReq = seenRequests.find((r) => r.url.includes('gemini-2.5-flash-image:generateContent'))!;
    expect(imgReq.headers?.['Authorization']).toBe('Bearer ya29.vertex-access');
    const imgBody = JSON.parse(imgReq.body!) as {
      contents: Array<{ parts: Array<{ inlineData?: { data: string; mimeType: string }; text?: string }> }>;
      generationConfig: {
        responseModalities: string[];
        imageConfig: { aspectRatio: string; imageSize: string };
      };
    };
    expect(imgBody.generationConfig.responseModalities).toEqual(['IMAGE']);
    expect(imgBody.generationConfig.imageConfig).toEqual({
      aspectRatio: '9:16',
      imageSize: '1K',
    });
    expect(imgBody.contents[0]?.parts[0]?.inlineData).toEqual({
      mimeType: 'image/png',
      data: 'UkVGSU1BR0U=',
    });

    // 4) Veo 3.1 dryRun / submitTask / Vertex :fetchPredictOperation 轮询
    const dryRun = await plugin.video!.dryRunRequest(
      {
        modelId: 'veo-3.1-generate-001',
        semanticPrompt: '暴雨古寺长镜头',
        aspectRatio: '16:9',
        durationSec: 6,
        references: [],
      },
      { config: vertexConfig, httpClient, mediaProcessor: stubMediaProcessor, gcpAuthProvider },
    );
    expect(dryRun.submitUrl).toBe(
      'https://us-central1-aiplatform.googleapis.com/v1/projects/proj-multimodal/locations/us-central1/publishers/google/models/veo-3.1-generate-001:predictLongRunning',
    );
    expect(dryRun.pollUrlTemplate).toBe(
      'https://us-central1-aiplatform.googleapis.com/v1/projects/proj-multimodal/locations/us-central1/publishers/google/models/veo-3.1-generate-001:fetchPredictOperation',
    );
    expect(dryRun.sanitizedHeaders['Authorization']).toBe('Bearer ***');
    expect(JSON.stringify(dryRun)).not.toContain('PRIVATE KEY');

    const submitted = await plugin.video!.submitTask(
      {
        modelId: 'veo-3.1-generate-001',
        semanticPrompt: '暴雨古寺长镜头',
        aspectRatio: '16:9',
        durationSec: 6,
        references: [],
      },
      { config: vertexConfig, httpClient, mediaProcessor: stubMediaProcessor, gcpAuthProvider },
    );
    expect(submitted.externalTaskId).toContain('/models/veo-3.1-generate-001/operations/op-888');

    const polled = await plugin.video!.pollTask(submitted.externalTaskId!, {
      config: vertexConfig,
      httpClient,
      mediaProcessor: stubMediaProcessor,
      gcpAuthProvider,
    });
    expect(polled.status).toBe('succeeded');
    expect(polled.videoBase64).toBe('VkVPMzFWUklERU8=');
    const pollReq = seenRequests.find((r) => r.url.includes(':fetchPredictOperation'))!;
    expect(pollReq.method).toBe('POST');
    expect(JSON.parse(pollReq.body!)).toEqual({ operationName: submitted.externalTaskId });

    // 5) Gemini TTS 音色清单与 PCM 24kHz -> 44 字节 RIFF/WAVE 封装校验
    const voices = await plugin.tts!.listVoices({
      config: vertexConfig,
      httpClient,
      mediaProcessor: stubMediaProcessor,
      gcpAuthProvider,
    });
    expect(voices.map((v) => v.voiceId)).toEqual(
      expect.arrayContaining(['Kore', 'Puck', 'Zephyr', 'Aoede', 'Fenrir', 'Charon', 'Leda', 'Orus']),
    );
    const ttsRes = await plugin.tts!.synthesize(
      { modelId: 'gemini-2.5-flash-preview-tts', voiceId: 'Kore', text: '剑气如霜！' },
      { config: vertexConfig, httpClient, mediaProcessor: stubMediaProcessor, gcpAuthProvider },
    );
    expect(ttsRes.mimeType).toBe('audio/wav');
    expect(ttsRes.durationMs).toBe(100);
    const wavBuf = Buffer.from(ttsRes.audioBase64, 'base64');
    expect(wavBuf.length).toBe(44 + rawPcmBytes.length);
    expect(wavBuf.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(wavBuf.subarray(8, 12).toString('ascii')).toBe('WAVE');
    expect(wavBuf.subarray(12, 16).toString('ascii')).toBe('fmt ');
    expect(wavBuf.readUInt16LE(20)).toBe(1);
    expect(wavBuf.readUInt16LE(22)).toBe(1);
    expect(wavBuf.readUInt32LE(24)).toBe(24000);
    expect(wavBuf.readUInt16LE(34)).toBe(16);
    expect(wavBuf.subarray(36, 40).toString('ascii')).toBe('data');
    expect(wavBuf.readUInt32LE(40)).toBe(rawPcmBytes.length);
    expect(wavBuf.subarray(44).equals(rawPcmBytes)).toBe(true);

    // 6) Pi StreamFn 支持 SA JWT Bearer + Vertex global 端点
    const globalCfg: ProviderRuntimeConfig = {
      ...vertexConfig,
      modality: 'text',
      defaultModel: 'gemini-2.5-pro',
      extraConfig: { gcpLocation: 'global' },
    };
    const vertexRuntime = createUnifiedRealTextRuntime({
      config: globalCfg,
      modelId: 'gemini-2.5-pro',
      httpClient,
    });
    const stream = await vertexRuntime.streamFn(vertexRuntime.model, {
      messages: [{ role: 'user', content: '你好导演', timestamp: Date.now() }],
    } as Parameters<typeof vertexRuntime.streamFn>[1]);
    const finalMsg = await stream.result();
    expect(finalMsg.stopReason).toBe('stop');
    expect(finalMsg.content[0]).toEqual({ type: 'text', text: 'Vertex global 文本响应' });
    expect(
      seenRequests.some((r) =>
        r.url.includes(
          'https://aiplatform.googleapis.com/v1/projects/proj-multimodal/locations/global/publishers/google/models/gemini-2.5-pro:streamGenerateContent',
        ),
      ),
    ).toBe(true);

    // 7) colab-bridge 插件已注册并支持 /system_stats 探活
    const registry = createDefaultProviderRegistry();
    expect(registry.has('colab-bridge')).toBe(true);
    expect(registry.getForModality('colab-bridge', 'image').id).toBe('colab-bridge');
    expect(registry.getForModality('colab-bridge', 'video').id).toBe('colab-bridge');
    const colab = createColabBridgePlugin();
    const colabNoUrl = await colab.probeConnection({
      config: { ...vertexConfig, providerId: 'colab-bridge', baseUrl: null, apiKey: undefined },
      httpClient,
      mediaProcessor: stubMediaProcessor,
    });
    expect(colabNoUrl.ok).toBe(false);
    expect(colabNoUrl.message).toContain('Colab GPU');

    const colabOk = await colab.probeConnection({
      config: { ...vertexConfig, providerId: 'colab-bridge', baseUrl: 'https://colab.example.com' },
      httpClient: {
        async request(req) {
          expect(req.url).toBe('https://colab.example.com/system_stats');
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({ devices: [{ name: 'NVIDIA L4 24GB' }] }),
          };
        },
      },
      mediaProcessor: stubMediaProcessor,
    });
    expect(colabOk.ok).toBe(true);
    expect(colabOk.message).toContain('NVIDIA L4 24GB');
  });

  it('0 扣费查询 GCP Cloud Billing/Monitoring、聚合共享项目四模态消耗、同步校准且永不泄露 SA 私钥', async () => {
    const sa = createEphemeralTestServiceAccount('proj-shared-billing');
    const dataDir = createTempDir();
    let allowBillingApi = true;

    const mockHttp: SafeHttpClientPort = {
      async request(req) {
        if (req.url === 'https://oauth2.googleapis.com/token') {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({ access_token: 'ya29.quota-token', expires_in: 3600 }),
          };
        }
        if (req.url.includes('/billingInfo')) {
          if (!allowBillingApi) {
            return {
              status: 403,
              ok: false,
              headers: {},
              bodyText: JSON.stringify({ error: { message: 'Permission denied' } }),
            };
          }
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              billingAccountName: 'billingAccounts/01AB23-CD45EF-678901',
              billingEnabled: true,
            }),
          };
        }
        if (req.url.includes('/billingAccounts/01AB23-CD45EF-678901/budgets')) {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              budgets: [
                {
                  name: 'billingAccounts/01AB23-CD45EF-678901/budgets/b1',
                  displayName: 'CutDesk Vertex 赠金预算',
                  amount: { specifiedAmount: { currencyCode: 'USD', units: '300', nanos: 0 } },
                  budgetFilter: { projects: ['projects/proj-shared-billing'] },
                },
              ],
            }),
          };
        }
        if (req.url.includes('/billingAccounts/01AB23-CD45EF-678901')) {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              displayName: 'GCP GenAI Free Trial',
              open: true,
              currencyCode: 'USD',
            }),
          };
        }
        if (req.url.includes('monitoring.googleapis.com')) {
          const is24h = req.url.includes('alignmentPeriod=86400s');
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              timeSeries: [{ points: [{ value: { int64Value: is24h ? '42' : '518' } }] }],
            }),
          };
        }
        return { status: 404, ok: false, headers: {}, bodyText: '{}' };
      },
    };

    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
      httpClient: mockHttp,
    });

    try {
      // 在库内注册同一 GCP Project 下的四模态 gemini-vertex 渠道
      const createdIds: Record<string, string> = {};
      for (const spec of [
        { modality: 'text', name: 'Vertex 文本', model: 'gemini-2.5-pro', location: 'global' },
        { modality: 'image', name: 'Vertex 生图', model: 'gemini-2.5-flash-image', location: 'global' },
        { modality: 'video', name: 'Vertex Veo', model: 'veo-3.1-generate-001', location: 'us-central1' },
        { modality: 'tts', name: 'Vertex TTS', model: 'gemini-2.5-flash-preview-tts', location: 'us-central1' },
      ]) {
        const res = await server.app.request('/api/v1/providers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            providerId: 'gemini-vertex',
            name: spec.name,
            modality: spec.modality,
            apiKey: sa.saJson,
            defaultModel: spec.model,
            extraConfig: { gcpLocation: spec.location },
          }),
        });
        expect(res.status).toBe(201);
        const bodyText = await res.text();
        // 严禁在 API 响应中泄露任何 SA 私钥片段
        expect(bodyText).not.toContain('PRIVATE KEY');
        expect(bodyText).not.toContain(sa.privateKey.slice(40, 80));
        const parsed = JSON.parse(bodyText) as {
          data: { id: string; maskedApiKey: string; extraConfig: Record<string, unknown> };
        };
        expect(parsed.data.maskedApiKey).toBe(`SA: ${sa.clientEmail}`);
        expect(parsed.data.extraConfig['gcpAuthMode']).toBe('service_account');
        expect(parsed.data.extraConfig['gcpClientEmail']).toBe(sa.clientEmail);
        expect(parsed.data.extraConfig['gcpProjectId']).toBe(sa.projectId);
        createdIds[spec.modality] = parsed.data.id;
      }

      // 写入校准前的历史流水（不应重复计入校准后增量，但应计入四模态总流水）
      const beforeCalIso = new Date(Date.now() - 60_000).toISOString();
      server.db
        .insert(usageLedger)
        .values([
          {
            id: createEntityId(ID_PREFIXES.usage),
            jobId: null,
            providerConfigId: createdIds['text']!,
            modality: 'text',
            modelId: 'gemini-2.5-pro',
            unitType: 'token_1m',
            unitCount: 0.1,
            costUsd: 1.5,
            createdAt: beforeCalIso,
          },
          {
            id: createEntityId(ID_PREFIXES.usage),
            jobId: null,
            providerConfigId: createdIds['image']!,
            modality: 'image',
            modelId: 'gemini-2.5-flash-image',
            unitType: 'image',
            unitCount: 5,
            costUsd: 0.25,
            createdAt: beforeCalIso,
          },
        ])
        .run();

      // 保存赠金校准：总额 $300，剩余 $240（推导出已消耗 $60），同步写入同项目全部 4 个渠道
      const calRes = await server.app.request(`/api/v1/providers/${createdIds['video']}/gcp-calibration`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          budgetUsd: 300,
          remainingUsd: 240,
          billingAccountId: '01AB23-CD45EF-678901',
        }),
      });
      expect(calRes.status).toBe(200);
      const calJson = (await calRes.json()) as {
        data: { syncedProviderIds: string[]; calibration: { budgetUsd: number; calibratedSpentUsd: number } };
      };
      expect(calJson.data.syncedProviderIds).toHaveLength(4);
      expect(calJson.data.calibration.budgetUsd).toBe(300);
      expect(calJson.data.calibration.calibratedSpentUsd).toBe(60);

      // 确认数据库内全部 4 个同项目渠道均已同步 budgetJson
      const allRows = server.db
        .select()
        .from(providerConfigs)
        .where(eq(providerConfigs.providerId, 'gemini-vertex'))
        .all();
      expect(allRows.every((r) => Boolean(r.budgetJson))).toBe(true);

      // 追加校准后的跨模态增量流水（video $12 + tts $3 = $15）
      const afterCalIso = new Date(Date.now() + 5_000).toISOString();
      server.db
        .insert(usageLedger)
        .values([
          {
            id: createEntityId(ID_PREFIXES.usage),
            jobId: null,
            providerConfigId: createdIds['video']!,
            modality: 'video',
            modelId: 'veo-3.1-generate-001',
            unitType: 'video_second',
            unitCount: 16,
            costUsd: 12,
            createdAt: afterCalIso,
          },
          {
            id: createEntityId(ID_PREFIXES.usage),
            jobId: null,
            providerConfigId: createdIds['tts']!,
            modality: 'tts',
            modelId: 'gemini-2.5-flash-preview-tts',
            unitType: 'tts_1k_chars',
            unitCount: 3,
            costUsd: 3,
            createdAt: afterCalIso,
          },
        ])
        .run();

      // 查询 0 扣费 GCP 账单与聚合用量
      const quotaRes = await server.app.request(`/api/v1/providers/${createdIds['text']}/gcp-quota`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(quotaRes.status).toBe(200);
      const quotaJson = (await quotaRes.json()) as {
        data: {
          projectId: string;
          billing: { billingAccountId: string; billingEnabled: boolean; budgets: Array<{ amountUsd: number }> };
          monitoring: { requests24h: number; requests30d: number };
          ledger: {
            sharedProviderCount: number;
            totalLedgerUsd: number;
            incrementalLedgerUsd: number;
            modalities: Record<string, { calls: number; costUsd: number }>;
          };
          budget: {
            budgetUsd: number;
            totalSpentUsd: number;
            remainingUsd: number;
            usagePercent: number;
            source: string;
          };
          creditsPortalUrl: string;
        };
      };
      expect(quotaJson.data.projectId).toBe(sa.projectId);
      expect(quotaJson.data.billing.billingEnabled).toBe(true);
      expect(quotaJson.data.billing.billingAccountId).toBe('01AB23-CD45EF-678901');
      expect(quotaJson.data.billing.budgets[0]?.amountUsd).toBe(300);
      expect(quotaJson.data.monitoring.requests24h).toBe(42);
      expect(quotaJson.data.monitoring.requests30d).toBe(518);
      expect(quotaJson.data.ledger.sharedProviderCount).toBe(4);
      expect(quotaJson.data.ledger.totalLedgerUsd).toBe(16.75);
      expect(quotaJson.data.ledger.incrementalLedgerUsd).toBe(15);
      expect(quotaJson.data.ledger.modalities['text']).toEqual({ calls: 1, costUsd: 1.5 });
      expect(quotaJson.data.ledger.modalities['image']).toEqual({ calls: 1, costUsd: 0.25 });
      expect(quotaJson.data.ledger.modalities['video']).toEqual({ calls: 1, costUsd: 12 });
      expect(quotaJson.data.ledger.modalities['tts']).toEqual({ calls: 1, costUsd: 3 });
      // 校准基准已消耗 $60 + 校准后增量 $15 = $75，剩余 $225，占比 25%
      expect(quotaJson.data.budget.totalSpentUsd).toBe(75);
      expect(quotaJson.data.budget.remainingUsd).toBe(225);
      expect(quotaJson.data.budget.usagePercent).toBe(25);
      expect(quotaJson.data.budget.source).toBe('calibration');
      expect(quotaJson.data.creditsPortalUrl).toBe(
        'https://console.cloud.google.com/billing/01AB23-CD45EF-678901/credits',
      );

      // 清除校准并模拟 Billing API 无权限，验证控制台链接自动降级附带 ?project=
      const clearRes = await server.app.request(`/api/v1/providers/${createdIds['text']}/gcp-calibration`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clear: true }),
      });
      expect(clearRes.status).toBe(200);

      allowBillingApi = false;
      const degradedRes = await server.app.request(`/api/v1/providers/${createdIds['text']}/gcp-quota`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ forceRefreshToken: true }),
      });
      expect(degradedRes.status).toBe(200);
      const degradedJson = (await degradedRes.json()) as {
        data: { creditsPortalUrl: string; warnings: string[] };
      };
      expect(degradedJson.data.creditsPortalUrl).toBe(
        `https://console.cloud.google.com/billing/credits?project=${sa.projectId}`,
      );
      expect(degradedJson.data.warnings.length).toBeGreaterThan(0);
    } finally {
      server.close();
    }
  });

  it('双区 Vertex AI 实网拉模提取最新旗舰并彻底过滤脏模型，AI Studio 与 403 降级安全回退', async () => {
    const sa = createEphemeralTestServiceAccount('proj-live-discover');
    const seenUrls: string[] = [];

    const httpClient: SafeHttpClientPort = {
      async request(req) {
        seenUrls.push(req.url);
        if (req.url === 'https://oauth2.googleapis.com/token') {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({ access_token: 'ya29.catalog-token', expires_in: 3600 }),
          };
        }
        if (req.url === 'https://aiplatform.googleapis.com/v1beta1/publishers/google/models?pageSize=200') {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              publisherModels: [
                { name: 'publishers/google/models/gemini-nano-banana-3' },
                { name: 'publishers/google/models/gemini-nano-banana-2.1' },
                { name: 'publishers/google/models/gemini-3.1-flash-image' },
                { name: 'publishers/google/models/gemini-3-pro-image' },
                { name: 'publishers/google/models/gemini-nano-banana-3-preview' },
                { name: 'publishers/google/models/gemini-omni-1.2-flash' },
                { name: 'publishers/google/models/gemini-3.8-flash-tts' },
                { name: 'publishers/google/models/gemini-4-argon' },
                { name: 'publishers/google/models/gemini-3.8-flash' },
                // 非生成脏模型：必须全部剔除
                { name: 'publishers/google/models/imageclassification-proprietary-vit' },
                { name: 'publishers/google/models/imageobjectdetection-001' },
                { name: 'publishers/google/models/imagewatermarkdetector' },
                { name: 'publishers/google/models/video-text-detection' },
                { name: 'publishers/google/models/video-speech-transcription' },
                { name: 'publishers/google/models/earth-ai-sentinel' },
                { name: 'publishers/google/models/automl-tables' },
                { name: 'publishers/google/models/gemini-2.5-transcribe' },
                { name: 'publishers/google/models/gemini-live-translate' },
                { name: 'publishers/google/models/gemini-embedding-001' },
                { name: 'publishers/google/models/gemini-2.5-flash-live' },
              ],
            }),
          };
        }
        if (
          req.url ===
          'https://us-central1-aiplatform.googleapis.com/v1beta1/publishers/google/models?pageSize=200'
        ) {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              publisherModels: [
                { name: 'publishers/google/models/veo-3.1-generate-001' },
                { name: 'publishers/google/models/veo-3.1-fast-generate-001' },
                { name: 'publishers/google/models/veo-3.1-lite-generate-001' },
                { name: 'publishers/google/models/veo-3.2-preview' },
                { name: 'publishers/google/models/gemini-2.5-flash-image' },
              ],
            }),
          };
        }
        if (req.url === 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=200') {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              models: [
                { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro' },
                { name: 'models/gemini-2.5-flash-image', displayName: 'Gemini 2.5 Flash Image' },
                { name: 'models/gemini-embedding-001', displayName: 'Embedding' },
              ],
            }),
          };
        }
        return { status: 404, ok: false, headers: {}, bodyText: '{}' };
      },
    };

    const gcpAuthProvider = createGcpAuthProvider(httpClient);
    const plugin = createGeminiVertexPlugin();
    const makeCfg = (modality: 'text' | 'image' | 'video' | 'tts'): ProviderRuntimeConfig => ({
      id: `cfg_disc_${modality}`,
      providerId: 'gemini-vertex',
      name: `Vertex ${modality}`,
      modality,
      baseUrl: null,
      apiKey: sa.saJson,
      isLocalService: false,
      defaultModel: null,
      relayProfile: null,
      pricingSettings: null,
      budget: null,
      extraConfig: { gcpLocation: 'us-central1' },
    });

    const imageModels = await plugin.discoverModels!({
      config: makeCfg('image'),
      httpClient,
      mediaProcessor: stubMediaProcessor,
      gcpAuthProvider,
    });
    expect(seenUrls).toContain(
      'https://aiplatform.googleapis.com/v1beta1/publishers/google/models?pageSize=200',
    );
    expect(seenUrls).toContain(
      'https://us-central1-aiplatform.googleapis.com/v1beta1/publishers/google/models?pageSize=200',
    );
    expect(imageModels[0]?.modelId).toBe('gemini-nano-banana-3');
    expect(imageModels.map((m) => m.modelId)).toEqual(
      expect.arrayContaining([
        'gemini-nano-banana-3',
        'gemini-nano-banana-2.1',
        'gemini-3.1-flash-image',
        'gemini-2.5-flash-image',
        'gemini-nano-banana-3-preview',
      ]),
    );
    expect(imageModels.every((m) => m.modality === 'image')).toBe(true);
    expect(imageModels.map((m) => m.modelId)).not.toEqual(
      expect.arrayContaining([
        'imageclassification-proprietary-vit',
        'imageobjectdetection-001',
        'imagewatermarkdetector',
        'earth-ai-sentinel',
        'automl-tables',
      ]),
    );

    const videoModels = await plugin.discoverModels!({
      config: makeCfg('video'),
      httpClient,
      mediaProcessor: stubMediaProcessor,
      gcpAuthProvider,
    });
    expect(videoModels[0]?.modelId).toBe('gemini-omni-1.2-flash');
    expect(videoModels[0]?.resolvedVideoCapabilities?.family).toBe('gemini-omni');
    expect(videoModels.map((m) => m.modelId)).toEqual(
      expect.arrayContaining([
        'gemini-omni-1.2-flash',
        'veo-3.1-generate-001',
        'veo-3.1-lite-generate-001',
        'veo-3.2-preview',
      ]),
    );
    expect(videoModels.map((m) => m.modelId)).not.toContain('video-text-detection');
    expect(videoModels.map((m) => m.modelId)).not.toContain('video-speech-transcription');

    const ttsModels = await plugin.discoverModels!({
      config: makeCfg('tts'),
      httpClient,
      mediaProcessor: stubMediaProcessor,
      gcpAuthProvider,
    });
    expect(ttsModels[0]?.modelId).toBe('gemini-3.8-flash-tts');
    expect(ttsModels.every((m) => m.modality === 'tts')).toBe(true);

    const textModels = await plugin.discoverModels!({
      config: makeCfg('text'),
      httpClient,
      mediaProcessor: stubMediaProcessor,
      gcpAuthProvider,
    });
    expect(textModels[0]?.modelId).toBe('gemini-4-argon');
    expect(textModels.every((m) => m.modality === 'text')).toBe(true);
    expect(textModels.map((m) => m.modelId)).not.toEqual(
      expect.arrayContaining([
        'gemini-2.5-flash-live',
        'gemini-embedding-001',
        'gemini-2.5-transcribe',
        'gemini-live-translate',
      ]),
    );

    // AI Studio 模式调用 GET {base}/v1beta/models?pageSize=200
    const studioModels = await plugin.discoverModels!({
      config: {
        ...makeCfg('text'),
        baseUrl: 'https://generativelanguage.googleapis.com',
        apiKey: 'AIzaTestStudioKey',
        extraConfig: {},
      },
      httpClient,
      mediaProcessor: stubMediaProcessor,
    });
    expect(seenUrls).toContain(
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=200',
    );
    expect(studioModels.map((m) => m.modelId)).not.toContain('gemini-embedding-001');

    // 远程目录 403 或网络超时时，安全回退精选兜底清单且不抛错
    const deniedHttp: SafeHttpClientPort = {
      async request(req) {
        if (req.url === 'https://oauth2.googleapis.com/token') {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({ access_token: 'ya29.denied-token', expires_in: 3600 }),
          };
        }
        return { status: 403, ok: false, headers: {}, bodyText: '{"error":{"message":"Denied"}}' };
      },
    };
    const fallbackImages = await plugin.discoverModels!({
      config: makeCfg('image'),
      httpClient: deniedHttp,
      mediaProcessor: stubMediaProcessor,
      gcpAuthProvider: createGcpAuthProvider(deniedHttp),
    });
    expect(fallbackImages[0]?.modelId).toBe('gemini-nano-banana-3');
    expect(fallbackImages.every((m) => m.modality === 'image')).toBe(true);
  });

  it('Nano Banana 3 与 Gemini 3 Image 自动路由至 locations/global 并携带 2K imageConfig', async () => {
    const sa = createEphemeralTestServiceAccount('proj-nano-banana');
    const captured: SafeHttpRequest[] = [];

    const httpClient: SafeHttpClientPort = {
      async request(req) {
        captured.push(req);
        if (req.url === 'https://oauth2.googleapis.com/token') {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({ access_token: 'ya29.nano-token', expires_in: 3600 }),
          };
        }
        return {
          status: 200,
          ok: true,
          headers: {},
          bodyText: JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ inlineData: { mimeType: 'image/png', data: 'TkFOT0JBTkFOQTM=' } }],
                },
              },
            ],
          }),
        };
      },
    };

    const plugin = createGeminiVertexPlugin();
    const gcpAuthProvider = createGcpAuthProvider(httpClient);
    const regionalImgCfg: ProviderRuntimeConfig = {
      id: 'cfg_nano_regional',
      providerId: 'gemini-vertex',
      name: 'Vertex 区域生图',
      modality: 'image',
      baseUrl: null,
      apiKey: sa.saJson,
      isLocalService: false,
      defaultModel: 'gemini-nano-banana-3',
      relayProfile: null,
      pricingSettings: null,
      budget: null,
      extraConfig: { gcpLocation: 'us-central1' },
    };

    const nanoRes = await plugin.image!.generateImage(
      {
        modelId: 'gemini-nano-banana-3',
        prompt: '青云女侠单人白底正面定妆照',
        aspectRatio: '16:9',
        referenceImages: [
          {
            mediaFileId: 'med_char_ref',
            mediaKind: 'image',
            mimeType: 'image/png',
            byteSize: 256,
            storageKey: 'char.png',
          },
        ],
      },
      { config: regionalImgCfg, httpClient, mediaProcessor: stubMediaProcessor, gcpAuthProvider },
    );
    expect(nanoRes.imageBase64).toBe('TkFOT0JBTkFOQTM=');

    const nanoReq = captured.find((r) => r.url.includes('gemini-nano-banana-3:generateContent'))!;
    expect(nanoReq.url).toBe(
      'https://aiplatform.googleapis.com/v1/projects/proj-nano-banana/locations/global/publishers/google/models/gemini-nano-banana-3:generateContent',
    );
    const nanoBody = JSON.parse(nanoReq.body!) as {
      contents: Array<{ parts: Array<{ inlineData?: { data: string; mimeType: string }; text?: string }> }>;
      generationConfig: {
        responseModalities: string[];
        imageConfig: { aspectRatio: string; imageSize: string };
      };
    };
    expect(nanoBody.generationConfig).toEqual({
      responseModalities: ['IMAGE'],
      imageConfig: { aspectRatio: '16:9', imageSize: '2K' },
    });
    expect(nanoBody.contents[0]?.parts[0]?.inlineData).toEqual({
      mimeType: 'image/png',
      data: 'UkVGSU1BR0U=',
    });

    await plugin.image!.generateImage(
      {
        modelId: 'gemini-3.1-flash-image',
        prompt: '雪山古寺空镜',
        aspectRatio: '9:16',
      },
      { config: regionalImgCfg, httpClient, mediaProcessor: stubMediaProcessor, gcpAuthProvider },
    );
    const g3Req = captured.find((r) => r.url.includes('gemini-3.1-flash-image:generateContent'))!;
    expect(g3Req.url).toBe(
      'https://aiplatform.googleapis.com/v1/projects/proj-nano-banana/locations/global/publishers/google/models/gemini-3.1-flash-image:generateContent',
    );
    const g3Body = JSON.parse(g3Req.body!) as {
      generationConfig: { imageConfig: { imageSize: string } };
    };
    expect(g3Body.generationConfig.imageConfig.imageSize).toBe('2K');
  });

  it('Gemini Omni 1.2 Flash 走 global Interactions API，Veo 3.1 在 global 渠道下自动回切 us-central1', async () => {
    const sa = createEphemeralTestServiceAccount('proj-omni-veo');
    const captured: SafeHttpRequest[] = [];
    let pollStep = 0;

    const httpClient: SafeHttpClientPort = {
      async request(req) {
        captured.push(req);
        if (req.url === 'https://oauth2.googleapis.com/token') {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({ access_token: 'ya29.omni-token', expires_in: 3600 }),
          };
        }
        if (
          req.method === 'POST' &&
          req.url === 'https://aiplatform.googleapis.com/v1/projects/proj-omni-veo/locations/global/interactions'
        ) {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({ id: 'int-9527' }),
          };
        }
        if (
          req.method === 'GET' &&
          req.url ===
            'https://aiplatform.googleapis.com/v1/projects/proj-omni-veo/locations/global/interactions/int-9527'
        ) {
          pollStep += 1;
          if (pollStep === 1) {
            return {
              status: 200,
              ok: true,
              headers: {},
              bodyText: JSON.stringify({ state: 'IN_PROGRESS' }),
            };
          }
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              state: 'COMPLETED',
              outputs: [{ type: 'video', data: 'T01OSVZJREVPMTI=', mime_type: 'video/mp4' }],
            }),
          };
        }
        if (
          req.method === 'GET' &&
          req.url ===
            'https://aiplatform.googleapis.com/v1/projects/proj-omni-veo/locations/global/interactions/int-uri'
        ) {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              status: 'SUCCEEDED',
              result: { video: { uri: 'https://storage.googleapis.com/omni/out.mp4' } },
            }),
          };
        }
        if (req.url.includes(':predictLongRunning')) {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              name: 'projects/proj-omni-veo/locations/us-central1/publishers/google/models/veo-3.1-generate-001/operations/op-veo-9',
            }),
          };
        }
        if (req.url.includes(':fetchPredictOperation')) {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              done: true,
              response: {
                videos: [{ uri: 'https://storage.googleapis.com/veo/veo31.mp4' }],
              },
            }),
          };
        }
        return { status: 404, ok: false, headers: {}, bodyText: '{}' };
      },
    };

    const plugin = createGeminiVertexPlugin();
    const gcpAuthProvider = createGcpAuthProvider(httpClient);
    const globalVideoCfg: ProviderRuntimeConfig = {
      id: 'cfg_video_global',
      providerId: 'gemini-vertex',
      name: 'Vertex Global 视频',
      modality: 'video',
      baseUrl: null,
      apiKey: sa.saJson,
      isLocalService: false,
      defaultModel: 'gemini-omni-1.2-flash',
      relayProfile: null,
      pricingSettings: null,
      budget: null,
      extraConfig: { gcpLocation: 'global' },
    };
    const ctx = {
      config: globalVideoCfg,
      httpClient,
      mediaProcessor: stubMediaProcessor,
      gcpAuthProvider,
    };

    const refMedia = {
      mediaFileId: 'med_scene_01',
      mediaKind: 'image' as const,
      mimeType: 'image/png',
      byteSize: 512,
      storageKey: 'scene.png',
    };

    // 1) Omni dryRunRequest 准确回显 Interactions API 报文
    const omniDry = await plugin.video!.dryRunRequest(
      {
        modelId: 'gemini-omni-1.2-flash',
        semanticPrompt: '#古寺 暴雨雷鸣中剑客缓步前行',
        aspectRatio: '16:9',
        durationSec: 20,
        resolution: '1080p',
        references: [{ role: 'scene_env', label: '古寺', semanticTag: '古寺', media: refMedia }],
      },
      ctx,
    );
    expect(omniDry.method).toBe('POST');
    expect(omniDry.submitUrl).toBe(
      'https://aiplatform.googleapis.com/v1/projects/proj-omni-veo/locations/global/interactions',
    );
    expect(omniDry.pollUrlTemplate).toBe(
      'https://aiplatform.googleapis.com/v1/projects/proj-omni-veo/locations/global/interactions/{interactionId}',
    );
    expect(omniDry.body).toMatchObject({
      model: 'gemini-omni-1.2-flash',
      store: true,
      background: true,
      response_modalities: ['video'],
      response_format: [
        { type: 'video', resolution: '1080p', duration: '15s', aspect_ratio: '16:9' },
      ],
    });

    // 2) Omni submitTask 与 pollTask（含进行中 -> 完成 base64 与完整路径 uri 两种形态）
    const omniSub = await plugin.video!.submitTask(
      {
        modelId: 'gemini-omni-1.2-flash',
        semanticPrompt: '#古寺 暴雨雷鸣中剑客缓步前行',
        aspectRatio: '16:9',
        durationSec: 8,
        resolution: '720p',
        references: [{ role: 'scene_env', label: '古寺', semanticTag: '古寺', media: refMedia }],
      },
      ctx,
    );
    expect(omniSub.externalTaskId).toBe('interaction:int-9527');
    const omniPostReq = captured.find((r) => r.method === 'POST' && r.url.endsWith('/interactions'))!;
    const omniPostBody = JSON.parse(omniPostReq.body!) as {
      input: Array<{ type: string; text?: string; data?: string; mime_type?: string }>;
      response_format: Array<{ type: string; resolution: string; duration: string; aspect_ratio: string }>;
    };
    expect(omniPostBody.input[0]?.type).toBe('text');
    expect(omniPostBody.input[1]).toEqual({
      type: 'image',
      data: 'UkVGSU1BR0U=',
      mime_type: 'image/png',
    });
    expect(omniPostBody.response_format[0]).toEqual({
      type: 'video',
      resolution: '720p',
      duration: '8s',
      aspect_ratio: '16:9',
    });

    const poll1 = await plugin.video!.pollTask('interaction:int-9527', ctx);
    expect(poll1.status).toBe('polling');

    const poll2 = await plugin.video!.pollTask('interaction:int-9527', ctx);
    expect(poll2.status).toBe('succeeded');
    expect(poll2.videoBase64).toBe('T01OSVZJREVPMTI=');

    const pollUri = await plugin.video!.pollTask(
      'projects/proj-omni-veo/locations/global/interactions/int-uri',
      ctx,
    );
    expect(pollUri.status).toBe('succeeded');
    expect(pollUri.videoUrl).toBe('https://storage.googleapis.com/omni/out.mp4');

    // 3) Veo 3.1 在渠道配置为 global 时自动回切 us-central1 区域端点
    const veoDry = await plugin.video!.dryRunRequest(
      {
        modelId: 'veo-3.1-generate-001',
        semanticPrompt: '雪山剑客拔剑慢镜头',
        aspectRatio: '16:9',
        durationSec: 6,
        references: [],
      },
      ctx,
    );
    expect(veoDry.submitUrl).toBe(
      'https://us-central1-aiplatform.googleapis.com/v1/projects/proj-omni-veo/locations/us-central1/publishers/google/models/veo-3.1-generate-001:predictLongRunning',
    );
    expect(veoDry.pollUrlTemplate).toBe(
      'https://us-central1-aiplatform.googleapis.com/v1/projects/proj-omni-veo/locations/us-central1/publishers/google/models/veo-3.1-generate-001:fetchPredictOperation',
    );

    const veoSub = await plugin.video!.submitTask(
      {
        modelId: 'veo-3.1-generate-001',
        semanticPrompt: '雪山剑客拔剑慢镜头',
        aspectRatio: '16:9',
        durationSec: 6,
        references: [],
      },
      ctx,
    );
    const veoSubReq = captured.find((r) => r.url.includes(':predictLongRunning'))!;
    expect(veoSubReq.url).toBe(
      'https://us-central1-aiplatform.googleapis.com/v1/projects/proj-omni-veo/locations/us-central1/publishers/google/models/veo-3.1-generate-001:predictLongRunning',
    );

    const veoPolled = await plugin.video!.pollTask(veoSub.externalTaskId!, ctx);
    expect(veoPolled.status).toBe('succeeded');
    expect(veoPolled.videoUrl).toBe('https://storage.googleapis.com/veo/veo31.mp4');
    const veoPollReq = captured.find((r) => r.url.includes(':fetchPredictOperation'))!;
    expect(veoPollReq.url).toBe(
      'https://us-central1-aiplatform.googleapis.com/v1/projects/proj-omni-veo/locations/us-central1/publishers/google/models/veo-3.1-generate-001:fetchPredictOperation',
    );
  });

  it('多行格式化 GCP Service Account JSON 走 Vertex 文本流不爆 Headers TypeError，且 401 自动强制换票重试成功', async () => {
    clearGcpTokenCache();
    const { privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const multilineSaJson = JSON.stringify(
      {
        type: 'service_account',
        project_id: 'proj-multiline-sa',
        private_key_id: 'kid-multiline-01',
        private_key: privateKey,
        client_email: 'multiline@proj-multiline-sa.iam.gserviceaccount.com',
        token_uri: 'https://oauth2.googleapis.com/token',
      },
      null,
      2,
    );
    expect(multilineSaJson).toContain('\n');

    let tokenCalls = 0;
    let streamCalls = 0;
    const seenAuthHeaders: string[] = [];
    const httpClient: SafeHttpClientPort = {
      async request(req) {
        if (req.url === 'https://oauth2.googleapis.com/token') {
          tokenCalls += 1;
          return {
            ok: true,
            status: 200,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              access_token: tokenCalls === 1 ? 'ya29.expired-first-token' : 'ya29.fresh-second-token',
              expires_in: 3600,
            }),
          };
        }
        throw new Error(`未预期请求: ${req.url}`);
      },
      async requestStream(req) {
        streamCalls += 1;
        expect(req.headers?.['x-goog-api-key']).toBeUndefined();
        seenAuthHeaders.push(req.headers?.['Authorization'] ?? '');
        if (streamCalls === 1) {
          return {
            ok: false,
            status: 401,
            headers: { 'content-type': 'application/json' },
            chunks: (async function* () {
              yield '{"error":{"code":401,"message":"token expired"}}';
            })(),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
          chunks: (async function* () {
            yield 'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"多行 SA 换票成功"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":6,"candidatesTokenCount":5,"totalTokenCount":11}}\n\n';
          })(),
        };
      },
    };

    const runtime = createUnifiedRealTextRuntime({
      config: {
        id: 'cfg_vertex_multiline',
        providerId: 'gemini-vertex',
        name: 'Vertex 多行 SA',
        modality: 'text',
        baseUrl: null,
        apiKey: multilineSaJson,
        isLocalService: false,
        defaultModel: 'gemini-2.5-pro',
        relayProfile: null,
        pricingSettings: null,
        budget: null,
        extraConfig: { gcpLocation: 'global' },
      },
      modelId: 'gemini-2.5-pro',
      httpClient,
      reasoningEffort: 'off',
    });

    const stream = await runtime.streamFn(runtime.model, {
      messages: [{ role: 'user', content: '你好', timestamp: 1 }],
    } as unknown as TranscriptContext);
    const res = await stream.result();
    expect(res.stopReason).toBe('stop');
    expect(res.content[0]).toEqual({ type: 'text', text: '多行 SA 换票成功' });
    expect(tokenCalls).toBe(2);
    expect(streamCalls).toBe(2);
    expect(seenAuthHeaders).toEqual(['Bearer ya29.expired-first-token', 'Bearer ya29.fresh-second-token']);
  });
});
