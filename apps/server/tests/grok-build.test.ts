import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createDefaultProviderRegistry,
  grokBuildPlugin,
  type LocalMediaDescriptor,
  type MediaProcessorPort,
  type ProviderRuntimeConfig,
  type SafeHttpClientPort,
  type SafeHttpRequest,
} from '@cutdesk/providers';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { createDirectorLiveRuntime, createTaskRunnerRuntime } from '../src/agent/pi-adapter/index.js';
import { openDatabase, type DatabaseHandle } from '../src/db/client.js';
import { runAutoMigrations } from '../src/db/migrate.js';
import { providerConfigs } from '../src/db/schema/foundation.js';
import {
  cancelGrokDeviceAuth,
  clearGrokVault,
  createGrokAuthProvider,
  DEFAULT_GROK_CLIENT_ID,
  getGrokAccessToken,
  getGrokAuthStatus,
  getGrokVaultPath,
  GROK_API_BASE,
  GROK_AUTH_ISSUER,
  GROK_DEVICE_CODE_URL,
  GROK_TOKEN_URL,
  GROK_USERINFO_URL,
  importGrokAuthToVault,
  parseGrokAuthDocument,
  parseGrokExpiresAtMs,
  pollGrokDeviceAuth,
  redactGrokSecrets,
  resolveGrokAuth,
  startGrokDeviceAuth,
} from '../src/providers/grok-build-auth.js';
import { classifyGrokModels, provisionGrokBuildChannels } from '../src/providers/grok-build-provision.js';
import { createGrokAuthRoutes } from '../src/routes/grok-auth.js';
import type { CutDeskAppDeps } from '../src/routes/types.js';

const tempDirs: string[] = [];
const openDbs: DatabaseHandle[] = [];
const prevCliPathEnv = process.env['CUTDESK_GROK_CLI_AUTH_PATH'];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-grok-test-'));
  tempDirs.push(dir);
  return dir;
}

function createTestDb(dir: string): DatabaseHandle {
  const dbPath = path.join(dir, 'test.db');
  const handle = openDatabase(dbPath);
  runAutoMigrations(handle, { dataDir: dir, dbPath });
  openDbs.push(handle);
  return handle;
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${h}.${p}.fake_signature_segment_12345678`;
}

function makeKeyedAuthJson(opts: {
  key: string;
  refreshToken?: string;
  expiresAt?: string;
  email?: string;
  clientId?: string;
}): string {
  const cid = opts.clientId ?? DEFAULT_GROK_CLIENT_ID;
  return JSON.stringify({
    [`${GROK_AUTH_ISSUER}::${cid}`]: {
      key: opts.key,
      ...(opts.refreshToken ? { refresh_token: opts.refreshToken } : {}),
      ...(opts.expiresAt ? { expires_at: opts.expiresAt } : {}),
      ...(opts.email ? { email: opts.email } : {}),
    },
  });
}

function makeMedia(id: string): LocalMediaDescriptor {
  return {
    mediaFileId: id,
    mediaKind: 'image',
    mimeType: 'image/png',
    byteSize: 1024,
    storageKey: `media/${id}.png`,
  };
}

const stubMediaProcessor: MediaProcessorPort = {
  async optimizeImage(input) {
    return { mimeType: 'image/jpeg', byteSize: 320, base64: `OPT_${input.mediaFileId}` };
  },
  async optimizeVideo(input) {
    return { mimeType: 'video/mp4', byteSize: 2048, base64: `VID_${input.mediaFileId}` };
  },
  async readBase64(input) {
    return { mimeType: input.mimeType, byteSize: input.byteSize, base64: `RAW_${input.mediaFileId}` };
  },
};

afterEach(() => {
  if (prevCliPathEnv === undefined) delete process.env['CUTDESK_GROK_CLI_AUTH_PATH'];
  else process.env['CUTDESK_GROK_CLI_AUTH_PATH'] = prevCliPathEnv;
  while (openDbs.length > 0) openDbs.pop()!.close();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('Grok Build (xAI SuperGrok OAuth) 解析、单飞续期与保险箱', () => {
  it('支持 keyed map 与扁平双格式解析，并精确解析纳秒精度 RFC3339 过期时间', () => {
    const nanoUtc = '2026-12-11T01:25:42.123456789Z';
    expect(parseGrokExpiresAtMs(nanoUtc)).toBe(Date.parse('2026-12-11T01:25:42.123Z'));

    const nanoOffset = '2026-12-11T09:25:42.987654321+08:00';
    expect(parseGrokExpiresAtMs(nanoOffset)).toBe(Date.parse('2026-12-11T09:25:42.987+08:00'));

    const jwt = makeFakeJwt({ email: 'director@supergrok.test', name: 'Grok Director' });
    const keyedDoc = makeKeyedAuthJson({
      key: jwt,
      refreshToken: 'rt_keyed_secret_001',
      expiresAt: nanoUtc,
      clientId: 'custom-client-id',
    });
    const parsedKeyed = parseGrokAuthDocument(keyedDoc);
    expect(parsedKeyed.key).toBe(jwt);
    expect(parsedKeyed.refreshToken).toBe('rt_keyed_secret_001');
    expect(parsedKeyed.clientId).toBe('custom-client-id');
    expect(parsedKeyed.email).toBe('director@supergrok.test');
    expect(parsedKeyed.displayName).toBe('Grok Director');
    expect(parsedKeyed.expiresAtMs).toBe(Date.parse('2026-12-11T01:25:42.123Z'));

    const parsedFlat = parseGrokAuthDocument({
      access_token: 'tok_flat_abc',
      refresh_token: 'rt_flat_xyz',
      expires_at: nanoOffset,
      email: 'flat@supergrok.test',
    });
    expect(parsedFlat.key).toBe('tok_flat_abc');
    expect(parsedFlat.refreshToken).toBe('rt_flat_xyz');
    expect(parsedFlat.clientId).toBe(DEFAULT_GROK_CLIENT_ID);
    expect(parsedFlat.email).toBe('flat@supergrok.test');

    expect(() => parseGrokAuthDocument('{}')).toThrow(/缺少有效/);
  });

  it('比较保险箱与本机 ~/.grok/auth.json 择新使用，并发续期仅触发一次单飞请求并 0o600 原子落盘（不改本机 CLI 文件）', async () => {
    const dir = createTempDir();
    const cliFile = path.join(dir, 'local-cli-auth.json');
    process.env['CUTDESK_GROK_CLI_AUTH_PATH'] = cliFile;

    // 写入即将过期的本机 CLI 凭据（距过期仅 30 秒，落在 120s 续期窗口内）
    const soonIso = new Date(Date.now() + 30_000).toISOString();
    const cliOriginalContent = makeKeyedAuthJson({
      key: 'tok_cli_expiring',
      refreshToken: 'rt_old_secret_999',
      expiresAt: soonIso,
      email: 'cli-user@x.ai',
    });
    fs.writeFileSync(cliFile, cliOriginalContent, 'utf8');

    const resolvedBefore = resolveGrokAuth(dir);
    expect(resolvedBefore?.source).toBe('local_cli');

    const statusBefore = getGrokAuthStatus(dir);
    expect(statusBefore.state).toBe('needs_refresh');
    expect(statusBefore.canAutoRefresh).toBe(true);
    expect(JSON.stringify(statusBefore)).not.toContain('tok_cli_expiring');
    expect(JSON.stringify(statusBefore)).not.toContain('rt_old_secret_999');

    let tokenCalls = 0;
    const httpClient: SafeHttpClientPort = {
      async request(req) {
        if (req.url === GROK_TOKEN_URL) {
          tokenCalls += 1;
          await new Promise((r) => setTimeout(r, 25));
          return {
            status: 200,
            ok: true,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              access_token: 'tok_refreshed_singleflight',
              refresh_token: 'rt_rotated_secret_777',
              expires_in: 3600,
              token_type: 'Bearer',
            }),
          };
        }
        throw new Error(`unexpected url ${req.url}`);
      },
    };

    // 5 路并发同时触发自动续期 -> 单飞锁确保仅发 1 次 /oauth2/token 请求
    const results = await Promise.all(
      Array.from({ length: 5 }, () => getGrokAccessToken(dir, httpClient)),
    );
    expect(tokenCalls).toBe(1);
    for (const res of results) {
      expect(res.accessToken).toBe('tok_refreshed_singleflight');
      expect(res.email).toBe('cli-user@x.ai');
    }

    // 验证原子 0o600 落盘保险箱且 refresh_token 已轮换
    const vaultPath = getGrokVaultPath(dir);
    expect(fs.existsSync(vaultPath)).toBe(true);
    if (process.platform !== 'win32') {
      expect(fs.statSync(vaultPath).mode & 0o777).toBe(0o600);
    }
    const vaultDoc = parseGrokAuthDocument(fs.readFileSync(vaultPath, 'utf8'));
    expect(vaultDoc.key).toBe('tok_refreshed_singleflight');
    expect(vaultDoc.refreshToken).toBe('rt_rotated_secret_777');

    // 验证用户本机 ~/.grok/auth.json 原封未动，且后续择新自动选中更新后的保险箱
    expect(fs.readFileSync(cliFile, 'utf8')).toBe(cliOriginalContent);
    expect(resolveGrokAuth(dir)?.source).toBe('vault');
    expect(getGrokAuthStatus(dir).state).toBe('valid');
  });

  it('RFC 8628 设备码完整流转（pending -> slow_down -> authorized）并严密脱敏敏感凭据', async () => {
    const dir = createTempDir();
    process.env['CUTDESK_GROK_CLI_AUTH_PATH'] = path.join(dir, 'nonexistent-cli.json');

    let pollStep = 0;
    const httpClient: SafeHttpClientPort = {
      async request(req) {
        if (req.url === GROK_DEVICE_CODE_URL) {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              device_code: 'dev_secret_code_123456',
              user_code: 'ABCD-EFGH',
              verification_uri: 'https://auth.x.ai/device',
              verification_uri_complete: 'https://auth.x.ai/device?user_code=ABCD-EFGH',
              expires_in: 600,
              interval: 5,
            }),
          };
        }
        if (req.url === GROK_TOKEN_URL) {
          pollStep += 1;
          if (pollStep === 1) {
            return { status: 400, ok: false, headers: {}, bodyText: JSON.stringify({ error: 'authorization_pending' }) };
          }
          if (pollStep === 2) {
            return { status: 400, ok: false, headers: {}, bodyText: JSON.stringify({ error: 'slow_down' }) };
          }
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              access_token: 'tok_device_final_secret',
              refresh_token: 'rt_device_final_secret',
              expires_in: 7200,
            }),
          };
        }
        if (req.url === GROK_USERINFO_URL) {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({ email: 'supergrok@cutdesk.dev', name: 'SuperGrok Creator' }),
          };
        }
        throw new Error(`unexpected url ${req.url}`);
      },
    };

    const started = await startGrokDeviceAuth(httpClient);
    expect(started.userCode).toBe('ABCD-EFGH');
    expect(started.verificationUriComplete).toContain('ABCD-EFGH');
    expect(JSON.stringify(started)).not.toContain('dev_secret_code_123456');

    const p1 = await pollGrokDeviceAuth(dir, httpClient, started.sessionId);
    expect(p1.status).toBe('pending');
    expect(p1.intervalSec).toBe(5);

    const p2 = await pollGrokDeviceAuth(dir, httpClient, started.sessionId);
    expect(p2.status).toBe('pending');
    expect(p2.intervalSec).toBe(10);

    const p3 = await pollGrokDeviceAuth(dir, httpClient, started.sessionId);
    expect(p3.status).toBe('authorized');
    expect(p3.email).toBe('supergrok@cutdesk.dev');
    expect(p3.authStatus?.state).toBe('valid');
    expect(JSON.stringify(p3)).not.toContain('tok_device_final_secret');
    expect(JSON.stringify(p3)).not.toContain('rt_device_final_secret');

    // 验证取消与脱敏过滤
    const started2 = await startGrokDeviceAuth(httpClient);
    expect(cancelGrokDeviceAuth(started2.sessionId)).toBe(true);
    expect((await pollGrokDeviceAuth(dir, httpClient, started2.sessionId)).status).toBe('not_found');

    const redacted = redactGrokSecrets(
      'Failed Bearer secretTok123 refresh_token="rt_999" device_code=dev_123 xai-supersecretkey1234',
    );
    expect(redacted).not.toContain('secretTok123');
    expect(redacted).not.toContain('rt_999');
    expect(redacted).not.toContain('dev_123');
    expect(redacted).not.toContain('xai-supersecretkey1234');
  });
});

describe('Grok Build 三模态渠道同步、声明式插件、路由与 Pi 运行时', () => {
  it('classifyGrokModels 精准过滤并分类，provisionGrokBuildChannels 幂等建齐 3 条渠道且保留合并已有模型', async () => {
    const dir = createTempDir();
    process.env['CUTDESK_GROK_CLI_AUTH_PATH'] = path.join(dir, 'none.json');
    const { db } = createTestDb(dir);

    const classified = classifyGrokModels([
      'grok-4.8-preview',
      'grok-embed-v1',
      'grok-audio-tts',
      'grok-whisper-1',
      'grok-moderation-v2',
      'grok-imagine-image-pro',
      'grok-imagine-video-2.0',
    ]);
    expect(classified.text).toContain('grok-4.7');
    expect(classified.text).toContain('grok-4.8-preview');
    expect(classified.text).not.toContain('grok-embed-v1');
    expect(classified.text).not.toContain('grok-audio-tts');
    expect(classified.text).not.toContain('grok-whisper-1');
    expect(classified.text).not.toContain('grok-moderation-v2');
    expect(classified.image).toEqual(['grok-imagine-image-2.0', 'grok-imagine-image', 'grok-imagine-image-pro']);
    expect(classified.video).toEqual([
      'grok-imagine-video-1.5',
      'grok-imagine-video-1.5-lite',
      'grok-imagine-video',
      'grok-imagine-video-2.0',
    ]);

    const httpClient: SafeHttpClientPort = {
      async request(req) {
        if (req.url === `${GROK_API_BASE}/models`) {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              data: [
                { id: 'grok-4.7' },
                { id: 'grok-4.8-beta' },
                { id: 'grok-imagine-image-2.0' },
                { id: 'grok-imagine-video-1.5' },
              ],
            }),
          };
        }
        throw new Error(`unexpected ${req.url}`);
      },
    };

    await importGrokAuthToVault({
      dataDir: dir,
      httpClient,
      rawJson: makeKeyedAuthJson({
        key: 'tok_valid_prov',
        refreshToken: 'rt_prov',
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        email: 'prov@x.ai',
      }),
      verifyAndRefresh: false,
    });

    const first = await provisionGrokBuildChannels({ db, dataDir: dir, httpClient });
    expect(first.createdCount).toBe(3);
    expect(first.updatedCount).toBe(0);
    expect(first.probedFromRemote).toBe(true);
    expect(first.channels.text.availableModels).toContain('grok-4.8-beta');

    // 模拟用户在已有渠道里保存了自定义模型，第二次同步应幂等更新并保留原有列表
    db.update(providerConfigs)
      .set({ extraConfigJson: JSON.stringify({ availableModels: ['grok-custom-user'] }) })
      .where(eq(providerConfigs.id, first.channels.text.id))
      .run();

    const second = await provisionGrokBuildChannels({
      db,
      dataDir: dir,
      httpClient,
      discoveredModels: ['grok-4.9-alpha'],
    });
    expect(second.createdCount).toBe(0);
    expect(second.updatedCount).toBe(3);
    expect(second.channels.text.availableModels).toContain('grok-custom-user');
    expect(second.channels.text.availableModels).toContain('grok-4.9-alpha');
    expect(second.channels.text.availableModels).toContain('grok-4.7');

    // 探测 /v1/models 失败时安全降级旗舰预设而不中断建齐
    const failingHttp: SafeHttpClientPort = {
      async request() {
        return { status: 503, ok: false, headers: {}, bodyText: 'service unavailable' };
      },
    };
    const degraded = await provisionGrokBuildChannels({ db, dataDir: dir, httpClient: failingHttp });
    expect(degraded.probedFromRemote).toBe(false);
    expect(degraded.probeWarning).toContain('安全降级');
    expect(degraded.channels.video.availableModels).toContain('grok-imagine-video-1.5');
  });

  it('grokBuildPlugin 覆盖 401 续期重试、文/图/图编辑(<=5图)/视频提交与轮询及脱敏预检', async () => {
    const registry = createDefaultProviderRegistry();
    expect(registry.has('grok-build')).toBe(true);
    expect(registry.get('grok-build').id).toBe('grok-build');
    expect(grokBuildPlugin.authSchema).toEqual([]);

    const requests: SafeHttpRequest[] = [];
    let tokenVersion = 1;
    let probeCalls = 0;

    const grokAuthProvider = {
      async getAccessToken(_apiKey?: string, opts?: { forceRefresh?: boolean }) {
        if (opts?.forceRefresh) tokenVersion += 1;
        return { accessToken: `oauth_tok_v${tokenVersion}`, email: 'vip@x.ai' };
      },
    };

    const httpClient: SafeHttpClientPort = {
      async request(req) {
        requests.push(req);
        if (req.url === `${GROK_API_BASE}/models`) {
          probeCalls += 1;
          if (probeCalls === 1) {
            return { status: 401, ok: false, headers: {}, bodyText: JSON.stringify({ error: 'token expired' }) };
          }
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              data: [
                { id: 'grok-4.7' },
                { id: 'grok-4.8-experimental' },
                { id: 'grok-embed-001' },
                { id: 'grok-imagine-image-2.0' },
                { id: 'grok-imagine-video-1.5' },
              ],
            }),
          };
        }
        if (req.url === `${GROK_API_BASE}/chat/completions`) {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              choices: [{ message: { content: '分镜脚本已生成' } }],
              usage: { prompt_tokens: 42, completion_tokens: 18 },
            }),
          };
        }
        if (req.url === `${GROK_API_BASE}/images/generations`) {
          return { status: 200, ok: true, headers: {}, bodyText: JSON.stringify({ data: [{ b64_json: 'SU1BR0U=' }] }) };
        }
        if (req.url === `${GROK_API_BASE}/images/edits`) {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({ data: [{ url: 'https://img.x.ai/edited.png' }] }),
          };
        }
        if (req.url === `${GROK_API_BASE}/videos/generations`) {
          return { status: 200, ok: true, headers: {}, bodyText: JSON.stringify({ request_id: 'vid_req_001' }) };
        }
        if (req.url === `${GROK_API_BASE}/videos/vid_req_001`) {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({ status: 'done', video: { url: 'https://vid.x.ai/final.mp4' } }),
          };
        }
        throw new Error(`unexpected ${req.url}`);
      },
    };

    const config: ProviderRuntimeConfig = {
      id: 'prv_grok',
      providerId: 'grok-build',
      name: 'Grok Build',
      modality: 'video',
      baseUrl: null,
      isLocalService: false,
      defaultModel: 'grok-imagine-video-1.5',
      relayProfile: null,
      pricingSettings: null,
      budget: null,
      extraConfig: {},
    };
    const ctx = { config, httpClient, mediaProcessor: stubMediaProcessor, grokAuthProvider };

    // 1. probeConnection 遇 401 自动 forceRefresh 重试一次成功
    const probe = await grokBuildPlugin.probeConnection(ctx);
    expect(probe.ok).toBe(true);
    expect(probe.modelCount).toBe(5);
    expect(tokenVersion).toBe(2);

    // 2. discoverModels 去重合并旗舰并排除 embed
    const models = await grokBuildPlugin.discoverModels!(ctx);
    expect(models.some((m) => m.modelId === 'grok-4.8-experimental' && m.modality === 'text')).toBe(true);
    expect(models.some((m) => m.modelId === 'grok-embed-001')).toBe(false);

    // 3. text
    const textRes = await grokBuildPlugin.text!.generateText({ modelId: 'grok-4.7', userPrompt: '你好' }, ctx);
    expect(textRes.text).toBe('分镜脚本已生成');
    expect(textRes.inputTokens).toBe(42);

    // 4. image（文生图 b64_json + 多参考图编辑截断至 5 张并兼容 url 返回）
    const genImg = await grokBuildPlugin.image!.generateImage(
      { modelId: 'grok-imagine-image-2.0', prompt: '古城雪夜', aspectRatio: '16:9' },
      ctx,
    );
    expect(genImg.imageBase64).toBe('SU1BR0U=');

    const editImg = await grokBuildPlugin.image!.generateImage(
      {
        modelId: 'grok-imagine-image-2.0',
        prompt: '保持主角脸部一致',
        aspectRatio: '16:9',
        referenceImages: [makeMedia('1'), makeMedia('2'), makeMedia('3'), makeMedia('4'), makeMedia('5'), makeMedia('6')],
      },
      ctx,
    );
    expect(editImg.imageUrl).toBe('https://img.x.ai/edited.png');
    const editReq = requests.find((r) => r.url.endsWith('/images/edits'))!;
    const editBody = JSON.parse(editReq.body!) as { images: Array<{ url: string }> };
    expect(editBody.images).toHaveLength(5);
    expect(editBody.images[0]!.url).toContain('data:image/jpeg;base64,OPT_1');

    // 5. video dryRun + submit + poll
    const dry = await grokBuildPlugin.video!.dryRunRequest(
      {
        modelId: 'grok-imagine-video-1.5',
        semanticPrompt: '@陆小凡 拔剑出鞘',
        aspectRatio: '16:9',
        durationSec: 20,
        resolution: '720p',
        references: [],
        firstFrame: makeMedia('ff1'),
        generateAudio: false,
      },
      ctx,
    );
    expect(dry.submitUrl).toBe(`${GROK_API_BASE}/videos/generations`);
    expect(dry.sanitizedHeaders['Authorization']).not.toContain('oauth_tok_v2');
    expect(dry.body['duration']).toBe(15);
    expect(dry.body['generate_audio']).toBe(false);

    const submitted = await grokBuildPlugin.video!.submitTask(
      {
        modelId: 'grok-imagine-video-1.5',
        semanticPrompt: '@陆小凡 拔剑出鞘',
        aspectRatio: '16:9',
        durationSec: 8,
        resolution: '720p',
        references: [],
        firstFrame: makeMedia('ff1'),
        generateAudio: false,
      },
      ctx,
    );
    expect(submitted.status).toBe('polling');
    expect(submitted.externalTaskId).toBe('vid_req_001');
    const vidSubmitReq = requests.find((r) => r.url.endsWith('/videos/generations'))!;
    const vidSubmitBody = JSON.parse(vidSubmitReq.body!) as { image?: { url: string }; generate_audio?: boolean };
    expect(vidSubmitBody.image?.url).toBe('data:image/jpeg;base64,OPT_ff1');
    expect(vidSubmitBody.generate_audio).toBe(false);

    const polled = await grokBuildPlugin.video!.pollTask('vid_req_001', ctx);
    expect(polled.status).toBe('succeeded');
    expect(polled.videoUrl).toBe('https://vid.x.ai/final.mp4');
  });

  it('REST 路由全端点闭环与 Pi 文本流（TaskRunner + Director）Grok 4.7 自动鉴权', async () => {
    const dir = createTempDir();
    process.env['CUTDESK_GROK_CLI_AUTH_PATH'] = path.join(dir, 'none.json');
    const { db } = createTestDb(dir);

    let chatCalls = 0;
    const httpClient: SafeHttpClientPort = {
      async request(req) {
        if (req.url === GROK_TOKEN_URL) {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({ access_token: 'tok_pi_refreshed', refresh_token: 'rt_pi_2', expires_in: 3600 }),
          };
        }
        if (req.url === `${GROK_API_BASE}/models`) {
          return { status: 200, ok: true, headers: {}, bodyText: JSON.stringify({ data: [{ id: 'grok-4.7' }] }) };
        }
        if (req.url === `${GROK_API_BASE}/chat/completions`) {
          chatCalls += 1;
          if (chatCalls === 1) {
            return { status: 401, ok: false, headers: {}, bodyText: JSON.stringify({ error: 'expired' }) };
          }
          expect(req.headers?.['Authorization']).toBe('Bearer tok_pi_refreshed');
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              choices: [{ message: { content: '总导演已就位（Grok 4.7）' } }],
              usage: { prompt_tokens: 10, completion_tokens: 12 },
            }),
          };
        }
        throw new Error(`unexpected ${req.url}`);
      },
    };

    const app = new Hono();
    app.route(
      '/api/v1/grok-auth',
      createGrokAuthRoutes({ config: { dataDir: dir }, db, httpClient } as unknown as CutDeskAppDeps),
    );

    const status0 = await app.request('/api/v1/grok-auth/status');
    expect(((await status0.json()) as { data: { state: string } }).data.state).toBe('unconfigured');

    const imported = await app.request('/api/v1/grok-auth/import-json', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rawJson: makeKeyedAuthJson({
          key: 'tok_initial_ok',
          refreshToken: 'rt_pi_1',
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          email: 'pi@x.ai',
        }),
        verifyAndRefresh: false,
      }),
    });
    expect(imported.status).toBe(200);
    const importPayload = (await imported.json()) as { ok: boolean; data: { provisioned: { createdCount: number } } };
    expect(importPayload.ok).toBe(true);
    expect(importPayload.data.provisioned.createdCount).toBe(3);

    // 验证 Pi Director 与 TaskRunner 在 baseUrl=null 时自动补全 https://api.x.ai/v1，并在 401 时续期重试
    const grokTextCfg: ProviderRuntimeConfig = {
      id: 'prv_grok_text',
      providerId: 'grok-build',
      name: 'Grok Build 文本',
      modality: 'text',
      baseUrl: null,
      isLocalService: false,
      defaultModel: 'grok-4.7',
      relayProfile: null,
      pricingSettings: null,
      budget: null,
      extraConfig: {},
    };
    const grokAuthProvider = createGrokAuthProvider(dir, httpClient);
    const director = createDirectorLiveRuntime({
      config: grokTextCfg,
      modelId: 'grok-4.7',
      httpClient,
      grokAuthProvider,
    });
    expect(director.model.baseUrl).toBe(GROK_API_BASE);

    const stream = await director.streamFn(
      director.model,
      {
        messages: [{ role: 'user', content: '检查全集分镜一致性', timestamp: Date.now() }],
      } as Parameters<typeof director.streamFn>[1],
    );
    const finalMsg = await stream.result();
    expect(finalMsg.stopReason).toBe('stop');
    expect(finalMsg.content[0]).toEqual({ type: 'text', text: '总导演已就位（Grok 4.7）' });

    const runner = createTaskRunnerRuntime({
      config: grokTextCfg,
      modelId: 'grok-4.7',
      httpClient,
      dataDir: dir,
    });
    expect(runner.model.baseUrl).toBe(GROK_API_BASE);
    const runnerStream = await runner.streamFn(
      runner.model,
      {
        messages: [{ role: 'user', content: '拆场拆镜', timestamp: Date.now() }],
      } as Parameters<typeof runner.streamFn>[1],
    );
    const runnerMsg = await runnerStream.result();
    expect(runnerMsg.stopReason).toBe('stop');

    // 验证 /import-local、/provision-channels、/refresh-and-probe 与 DELETE /vault
    const cliFile = path.join(dir, 'cli-import-local.json');
    process.env['CUTDESK_GROK_CLI_AUTH_PATH'] = cliFile;
    fs.writeFileSync(
      cliFile,
      makeKeyedAuthJson({
        key: 'tok_from_local_cli',
        refreshToken: 'rt_from_local',
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        email: 'local@x.ai',
      }),
      'utf8',
    );
    const importedLocal = await app.request('/api/v1/grok-auth/import-local', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ verifyAndRefresh: false }),
    });
    expect(importedLocal.status).toBe(200);
    const provManual = await app.request('/api/v1/grok-auth/provision-channels', { method: 'POST' });
    expect(provManual.status).toBe(200);
    const refreshed = await app.request('/api/v1/grok-auth/refresh-and-probe', { method: 'POST' });
    expect(refreshed.status).toBe(200);
    const cleared = await app.request('/api/v1/grok-auth/vault', { method: 'DELETE' });
    expect(((await cleared.json()) as { data: { cleared: boolean } }).data.cleared).toBe(true);
    expect(clearGrokVault(dir).cleared).toBe(false);
  });

  it('Grok 403 根治回归：设备码申请携带 api:access、缺 scope 明确告警并让位有效凭据、403 bad-credentials 自动续期重试', async () => {
    const dir = createTempDir();
    const cliPath = path.join(dir, 'cli-auth.json');
    process.env['CUTDESK_GROK_CLI_AUTH_PATH'] = cliPath;

    let requestedScope = '';
    const deviceHttp: SafeHttpClientPort = {
      async request(req) {
        if (req.url === GROK_DEVICE_CODE_URL) {
          requestedScope = new URLSearchParams(req.body ?? '').get('scope') ?? '';
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              device_code: 'dev_scope_check',
              user_code: 'SCOP-E403',
              verification_uri: 'https://auth.x.ai/device',
              interval: 5,
              expires_in: 600,
            }),
          };
        }
        throw new Error(`unexpected ${req.url}`);
      },
    };
    const started = await startGrokDeviceAuth(deviceHttp);
    expect(requestedScope.split(/\s+/)).toContain('api:access');
    cancelGrokDeviceAuth(started.sessionId);

    await importGrokAuthToVault({
      dataDir: dir,
      httpClient: deviceHttp,
      verifyAndRefresh: false,
      rawJson: JSON.stringify({
        'https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828': {
          key: 'tok_legacy_no_scope',
          refresh_token: 'rt_legacy',
          expires_at: new Date(Date.now() + 7200_000).toISOString(),
          scope: 'openid profile email offline_access',
        },
      }),
    });
    const badStatus = getGrokAuthStatus(dir);
    expect(badStatus.state).toBe('expired');
    expect(badStatus.summary).toContain('api:access');
    await expect(getGrokAccessToken(dir, deviceHttp)).rejects.toThrow(/api:access/);

    fs.writeFileSync(
      cliPath,
      JSON.stringify({
        'https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828': {
          key: 'tok_cli_with_scope',
          refresh_token: 'rt_cli_ok',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          scope: 'openid profile email offline_access api:access',
        },
      }),
      'utf8',
    );
    const preferred = await getGrokAccessToken(dir, deviceHttp);
    expect(preferred.accessToken).toBe('tok_cli_with_scope');

    let pluginRefreshCount = 0;
    let pluginCalls = 0;
    const retry403Http: SafeHttpClientPort = {
      async request(req) {
        pluginCalls += 1;
        if (pluginCalls === 1) {
          return {
            status: 403,
            ok: false,
            headers: {},
            bodyText: JSON.stringify({
              code: 'unauthenticated:bad-credentials',
              error: 'The OAuth2 access token could not be validated.',
            }),
          };
        }
        expect(req.headers?.['Authorization']).toBe('Bearer tok_after_403_refresh');
        return {
          status: 200,
          ok: true,
          headers: {},
          bodyText: JSON.stringify({ data: [{ id: 'grok-4.7' }] }),
        };
      },
    };
    const probe403 = await grokBuildPlugin.probeConnection({
      config: {
        id: 'prv_grok_403',
        providerId: 'grok-build',
        name: 'Grok 403',
        modality: 'text',
        baseUrl: null,
        isLocalService: false,
        defaultModel: 'grok-4.7',
        relayProfile: null,
        pricingSettings: null,
        budget: null,
        extraConfig: {},
      },
      httpClient: retry403Http,
      mediaProcessor: stubMediaProcessor,
      grokAuthProvider: {
        async getAccessToken(_k, opts) {
          if (opts?.forceRefresh) {
            pluginRefreshCount += 1;
            return { accessToken: 'tok_after_403_refresh' };
          }
          return { accessToken: 'tok_stale_403' };
        },
      },
    });
    expect(probe403.ok).toBe(true);
    expect(pluginRefreshCount).toBe(1);
    expect(pluginCalls).toBe(2);
  });

  it('REST 路由 /device/start 与 /device/poll/:sessionId 授权成功后自动建齐 3 条渠道并返回 summary', async () => {
    const dir = createTempDir();
    process.env['CUTDESK_GROK_CLI_AUTH_PATH'] = path.join(dir, 'none.json');
    const { db } = createTestDb(dir);

    const httpClient: SafeHttpClientPort = {
      async request(req) {
        if (req.url === GROK_DEVICE_CODE_URL) {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              device_code: 'route_dev_secret_xyz',
              user_code: 'WXYZ-1234',
              verification_uri: 'https://auth.x.ai/device',
              expires_in: 300,
              interval: 5,
            }),
          };
        }
        if (req.url === GROK_TOKEN_URL) {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              access_token: 'tok_route_device_ok',
              refresh_token: 'rt_route_device_ok',
              expires_in: 3600,
            }),
          };
        }
        if (req.url === GROK_USERINFO_URL) {
          return { status: 200, ok: true, headers: {}, bodyText: JSON.stringify({ email: 'devroute@x.ai' }) };
        }
        if (req.url === `${GROK_API_BASE}/models`) {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({ data: [{ id: 'grok-4.7' }, { id: 'grok-imagine-image-2.0' }] }),
          };
        }
        throw new Error(`unexpected ${req.url}`);
      },
    };

    const app = new Hono();
    app.route(
      '/api/v1/grok-auth',
      createGrokAuthRoutes({ config: { dataDir: dir }, db, httpClient } as unknown as CutDeskAppDeps),
    );

    const startRes = await app.request('/api/v1/grok-auth/device/start', { method: 'POST' });
    expect(startRes.status).toBe(201);
    const startJson = (await startRes.json()) as { ok: boolean; data: { sessionId: string; userCode: string } };
    expect(startJson.ok).toBe(true);
    expect(startJson.data.userCode).toBe('WXYZ-1234');

    const pollRes = await app.request(`/api/v1/grok-auth/device/poll/${startJson.data.sessionId}`, { method: 'POST' });
    expect(pollRes.status).toBe(200);
    const pollJson = (await pollRes.json()) as {
      ok: boolean;
      data: { status: string; summary: string; provisioned: { createdCount: number } };
    };
    expect(pollJson.ok).toBe(true);
    expect(pollJson.data.status).toBe('authorized');
    expect(pollJson.data.provisioned.createdCount).toBe(3);
    expect(pollJson.data.summary).toContain('Grok Build');
  });
});
