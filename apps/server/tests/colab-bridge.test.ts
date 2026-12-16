import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SafeHttpClientPort, SafeHttpRequest, SafeHttpResponse } from '@cutdesk/providers';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { createCutDeskServer } from '../src/app.js';
import {
  COLAB_PROVIDER_ID,
  ensureColabChannelsProvisioned,
  getColabSuiteStatus,
  resetColabBridgeRuntime,
  setColabRuntimeExecutorForTest,
  startColabAutoAcquire,
  startColabGpuSessionAsync,
  stopColabGpuSession,
} from '../src/colab/colab-bridge.js';
import { ColabRuntimeGoneError } from '../src/colab/colab-kernel-connection.js';
import { normalizeOfficialRuntime } from '../src/colab/colab-official-api.js';
import type { ColabRuntimeExecutor } from '../src/colab/colab-runtime-exec.js';
import { getColabCatalogSnapshot, getColabModelCatalogItem } from '../src/colab/colab-catalog.js';
import {
  deleteCustomColabWorkflow,
  discoverCustomColabWorkflows,
  getCustomWorkflowSpecGuide,
  listMergedColabWorkflows,
  resolveCustomWorkflowsDir,
  saveCustomColabWorkflow,
} from '../src/colab/colab-workflows.js';
import {
  assignColabRuntime,
  clearColabAuthCache,
  getColabAccessToken,
  stripXssiPrefix,
} from '../src/colab/colab-client.js';
import {
  detectLocalColabCredentials,
  getColabOAuthSessionStatus,
  importLocalColabCredential,
  parseGoogleOAuthClientCredentials,
  shutdownColabOAuthSessions,
  startColabOAuthSession,
} from '../src/colab/colab-oauth.js';
import {
  COLAB_SUITE_SETTING_KEY,
  applyColabBundle,
  deleteColabAccount,
  getColabSuiteConfig,
  parseColabBundle,
  readAccountTokenFile,
  resolveAccountTokenPath,
  resolveRcloneConfPath,
  saveColabRcloneConf,
  switchColabAccount,
  upsertColabAccount,
} from '../src/colab/colab-vault.js';
import { providerConfigs, systemSettings } from '../src/db/schema/foundation.js';
import { createColabRoutes } from '../src/routes/colab.js';
import type { CutDeskAppDeps } from '../src/routes/types.js';
import { loadOrCreateSecretKey } from '../src/security/crypto.js';

const tempDirs: string[] = [];

function createTempDir(prefix = 'cutdesk-colab-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMockHttp(handler: (req: SafeHttpRequest) => SafeHttpResponse | Promise<SafeHttpResponse>): SafeHttpClientPort {
  return {
    async request(req) {
      return handler(req);
    },
  };
}

function jsonResp(data: unknown, status = 200, xssi = false): SafeHttpResponse {
  const body = `${xssi ? ")]}'\n" : ''}${JSON.stringify(data)}`;
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { 'content-type': 'application/json' },
    bodyText: body,
  };
}

function createTestHarness(httpClient?: SafeHttpClientPort) {
  const dataDir = createTempDir();
  const server = createCutDeskServer({
    dataDir,
    dbPath: path.join(dataDir, 'cutdesk.db'),
    logLevel: 'silent',
    sseOptions: { heartbeatIntervalMs: 0 },
    httpClient,
  });
  const masterKey = loadOrCreateSecretKey(dataDir, server.config.secretKey);
  const deps: CutDeskAppDeps = {
    config: server.config,
    sqlite: server.sqlite,
    db: server.db,
    logger: server.logger,
    masterKey,
    httpClient: httpClient ?? makeMockHttp(() => jsonResp({})),
    mediaProcessor: server.mediaIngest.createMediaProcessorPort(),
    s3Staging: {
      async uploadObject() {
        return { publicUrl: 'https://example.invalid/unused' };
      },
    },
    providerRegistry: server.providerRegistry,
    skillLoader: server.skillLoader,
    taskRunner: server.taskRunner,
    directorRegistry: server.directorRegistry,
    uiStateCache: server.uiStateCache,
    mediaIngest: server.mediaIngest,
    mediaGc: server.mediaGc,
    sseHub: server.sseHub,
    jobEngine: server.jobEngine,
    commandDispatcher: server.commandDispatcher,
    toolExporter: server.toolExporter,
  };
  const colabApp = new Hono();
  colabApp.route('/api/v1/colab', createColabRoutes(deps));
  return { dataDir, server, deps, masterKey, colabApp };
}

afterEach(() => {
  shutdownColabOAuthSessions();
  resetColabBridgeRuntime();
  clearColabAuthCache();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Google Colab 开源 OAuth、受控保险箱与直连 GPU 算力桥', () => {
  it('OAuth PKCE Loopback 完整回调模拟：校验 state、换票、0600 落盘、脱敏落库并自动预置渠道', async () => {
    let seenCodeVerifier = '';
    const httpClient = makeMockHttp((req) => {
      if (req.url === 'https://oauth2.googleapis.com/token') {
        const params = new URLSearchParams(req.body ?? '');
        seenCodeVerifier = params.get('code_verifier') ?? '';
        expect(params.get('grant_type')).toBe('authorization_code');
        expect(params.get('code')).toBe('mock_auth_code_999');
        return jsonResp({
          access_token: 'mock_access_tok_abc',
          refresh_token: 'mock_refresh_tok_secret_xyz',
          expires_in: 3600,
          scope: 'openid email https://www.googleapis.com/auth/colaboratory',
        });
      }
      if (req.url === 'https://www.googleapis.com/oauth2/v2/userinfo') {
        expect(req.headers?.Authorization).toBe('Bearer mock_access_tok_abc');
        return jsonResp({ email: 'director.demo@example.com' });
      }
      throw new Error(`未预期的请求: ${req.url}`);
    });

    const { dataDir, server, masterKey } = createTestHarness(httpClient);
    try {
      // 零硬编码：缺少凭据时必须直接抛错，且拒绝非 Google 域名 token_uri
      expect(() => parseGoogleOAuthClientCredentials({ env: {} })).toThrow(/缺少 Google OAuth/);
      expect(() =>
        parseGoogleOAuthClientCredentials({
          credentialsJson: {
            installed: {
              client_id: 'mock-client-id',
              client_secret: 'mock-client-secret',
              token_uri: 'https://evil.example.net/steal',
            },
          },
          env: {},
        }),
      ).toThrow(/仅允许 Google 官方域名/);

      let provisionedCount = 0;
      const session = await startColabOAuthSession({
        db: server.db,
        dataDir,
        httpClient,
        credentialsJson: JSON.stringify({
          installed: {
            client_id: 'mock-desktop-client.apps.googleusercontent.com',
            client_secret: 'mock-desktop-secret-placeholder',
          },
        }),
        onAuthorized: (cfg) => {
          ensureColabChannelsProvisioned(server.db, masterKey, cfg);
          provisionedCount += 1;
        },
      });

      expect(session.status).toBe('pending');
      const authUrl = new URL(session.authUrl);
      expect(authUrl.origin).toBe('https://accounts.google.com');
      expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
      expect(authUrl.searchParams.get('code_challenge')).toBeTruthy();
      const state = authUrl.searchParams.get('state')!;
      expect(state.length).toBeGreaterThan(16);

      // 模拟浏览器回调本地 127.0.0.1:<port>/oauth/callback
      const callbackUrl = new URL(session.redirectUri);
      callbackUrl.searchParams.set('code', 'mock_auth_code_999');
      callbackUrl.searchParams.set('state', state);
      const cbRes = await fetch(callbackUrl.toString());
      expect(cbRes.status).toBe(200);
      const html = await cbRes.text();
      expect(html).toContain('Google Colab 授权成功');
      expect(seenCodeVerifier.length).toBeGreaterThan(32);

      const finalStatus = getColabOAuthSessionStatus(session.sessionId);
      expect(finalStatus?.status).toBe('authorized');
      expect(finalStatus?.email).toBe('director.demo@example.com');
      expect(finalStatus?.alias).toBe('director.demo');
      expect(provisionedCount).toBe(1);

      // 校验 0o600 磁盘落盘 & SQLite system_settings 绝不含明文 secret/refresh_token
      const tokenPath = resolveAccountTokenPath(dataDir, 'director.demo');
      expect(fs.existsSync(tokenPath)).toBe(true);
      if (process.platform !== 'win32') {
        expect(fs.statSync(tokenPath).mode & 0o777).toBe(0o600);
      }
      const dbRow = server.db.select().from(systemSettings).where(eq(systemSettings.key, COLAB_SUITE_SETTING_KEY)).get()!;
      expect(dbRow.valueJson).not.toContain('mock_refresh_tok_secret_xyz');
      expect(dbRow.valueJson).not.toContain('mock-desktop-secret-placeholder');

      // 校验错误 state 被拦截
      const badSession = await startColabOAuthSession({
        db: server.db,
        dataDir,
        httpClient,
        clientId: 'mock-id-2',
        clientSecret: 'mock-secret-2',
      });
      const badCb = await fetch(`${badSession.redirectUri}?code=abc&state=tampered_state`);
      expect(badCb.status).toBe(400);
      expect(getColabOAuthSessionStatus(badSession.sessionId)?.status).toBe('error');
    } finally {
      server.close();
    }
  });

  it('本机 CLI 凭据扫描严格脱敏并支持一键导入受控保险箱', () => {
    const { dataDir, server } = createTestHarness();
    const fakeHome = createTempDir('cutdesk-fake-home-');
    try {
      const cliTokenPath = path.join(fakeHome, '.config', 'colab-cli', 'token.json');
      fs.mkdirSync(path.dirname(cliTokenPath), { recursive: true });
      fs.writeFileSync(
        cliTokenPath,
        JSON.stringify({
          refresh_token: 'mock_local_refresh_token',
          client_id: 'mock_local_client_id',
          client_secret: 'mock_local_client_secret',
          account: 'local.artist@example.com',
        }),
        'utf8',
      );

      const candidates = detectLocalColabCredentials(fakeHome);
      expect(candidates).toHaveLength(2);
      const cliCandidate = candidates.find((c) => c.id === 'colab_cli_default')!;
      expect(cliCandidate.exists).toBe(true);
      expect(cliCandidate.accountEmail).toBe('local.artist@example.com');
      expect(cliCandidate.hasRefreshToken).toBe(true);
      expect(cliCandidate.hasClientCreds).toBe(true);
      expect(JSON.stringify(candidates)).not.toContain('mock_local_refresh_token');
      expect(JSON.stringify(candidates)).not.toContain('mock_local_client_secret');

      const imported = importLocalColabCredential({
        db: server.db,
        dataDir,
        candidateId: 'colab_cli_default',
        homeDir: fakeHome,
      });
      expect(imported.alias).toBe('local.artist');
      expect(imported.config.activeAccountAlias).toBe('local.artist');
      expect(readAccountTokenFile(dataDir, 'local.artist').refresh_token).toBe('mock_local_refresh_token');
    } finally {
      server.close();
    }
  });

  it('Vault 0o600 权限、目录穿越拦截、账号池新增/切换/删除与配置包解析导入', () => {
    const { dataDir, server } = createTestHarness();
    try {
      // 目录穿越与非法别名必须直接拒绝
      expect(() => resolveAccountTokenPath(dataDir, '../escape')).toThrow();
      expect(() => resolveAccountTokenPath(dataDir, 'foo..bar')).toThrow();
      expect(() => resolveAccountTokenPath(dataDir, '/etc/passwd')).toThrow();

      // 账号池新增、切换、删除
      upsertColabAccount(server.db, dataDir, {
        alias: 'acc_primary',
        email: 'primary@example.com',
        priority: 1,
        tokenJson: { refresh_token: 'mock_rt_1', client_id: 'cid1', client_secret: 'csec1' },
      });
      upsertColabAccount(server.db, dataDir, {
        alias: 'acc_backup',
        email: 'backup@example.com',
        priority: 2,
        tokenJson: { refresh_token: 'mock_rt_2', client_id: 'cid2', client_secret: 'csec2' },
      });
      expect(getColabSuiteConfig(server.db, dataDir).activeAccountAlias).toBe('acc_primary');

      const switched = switchColabAccount(server.db, dataDir, 'acc_backup');
      expect(switched.activeAccountAlias).toBe('acc_backup');

      const afterDelete = deleteColabAccount(server.db, dataDir, 'acc_backup');
      expect(afterDelete.accounts.map((a) => a.alias)).toEqual(['acc_primary']);
      expect(afterDelete.activeAccountAlias).toBe('acc_primary');
      expect(fs.existsSync(resolveAccountTokenPath(dataDir, 'acc_backup'))).toBe(false);

      // rclone.conf 0o600 保存
      saveColabRcloneConf(dataDir, '[gdrive]\ntype = drive\nscope = drive.file\n');
      const rclonePath = resolveRcloneConfPath(dataDir);
      expect(fs.existsSync(rclonePath)).toBe(true);
      if (process.platform !== 'win32') {
        expect(fs.statSync(rclonePath).mode & 0o777).toBe(0o600);
      }

      // 兼容旧式嵌套 bundle 解析（预览不落盘）与应用
      const legacyBundle = {
        schema_version: 'compat-colab-bundle/v1',
        bridge: { default_gpu: 'H100', idle_stop_minutes: 30, api_mode: 'official_api', quota_project: 'demo-gcp-proj' },
        drive: { master_account: 'owner@example.com', rclone_remote: 'gdrive', engine_root: 'Studio/ComfyUI', rclone_conf: '[gdrive]\ntype = drive\n' },
        account_pool: {
          active_account: 'bundle_acc',
          accounts: [{ alias: 'bundle_acc', email: 'b@example.com', colab_cli_token: { refresh_token: 'mock_bundle_rt', client_id: 'bcid', client_secret: 'bcsec' } }],
        },
      };
      const preview = parseColabBundle(legacyBundle);
      expect(preview.hasRcloneConf).toBe(true);
      expect(preview.accountsWithToken).toBe(1);
      expect(preview.config.gpuPriority[0]).toBe('H100');
      expect(fs.existsSync(resolveAccountTokenPath(dataDir, 'bundle_acc'))).toBe(false);

      const applied = applyColabBundle(server.db, dataDir, legacyBundle, { idleShutdownMinutes: 45 });
      expect(applied.importedAccounts).toBe(1);
      expect(applied.rcloneSaved).toBe(true);
      expect(applied.config.idleShutdownMinutes).toBe(45);
      expect(readAccountTokenFile(dataDir, 'bundle_acc').refresh_token).toBe('mock_bundle_rt');

      const dbRow = server.db.select().from(systemSettings).where(eq(systemSettings.key, COLAB_SUITE_SETTING_KEY)).get()!;
      expect(dbRow.valueJson).not.toContain('mock_bundle_rt');
      expect(dbRow.valueJson).not.toContain('bcsec');
    } finally {
      server.close();
    }
  });

  it('CU 查询、XSSI 剥离、令牌缓存、渠道幂等预置、5 步开机与 CAPTCHA/429 安全熔断', async () => {
    let tokenRefreshCalls = 0;
    let assignMode: 'ok' | 'captcha' | 'rate_limit' = 'ok';
    let unassignPosted = false;

    const httpClient = makeMockHttp((req) => {
      if (req.url === 'https://oauth2.googleapis.com/token') {
        tokenRefreshCalls += 1;
        return jsonResp({ access_token: 'mock_live_access_token', expires_in: 3600 });
      }
      if (req.url.includes('/tun/m/ccu-info')) {
        return jsonResp({ currentBalance: 88.5, consumptionRateHourly: 8.8, assignmentsCount: 0, eligibleGpus: ['A100', 'L4', 'T4'], eligibleTpus: [] }, 200, true);
      }
      if (req.url.includes('/tun/m/assignments')) {
        return jsonResp({ assignments: [] }, 200, true);
      }
      if (req.url.includes('/tun/m/assign') && req.method === 'GET') {
        return jsonResp({ token: 'xsrf_tok_123' }, 200, true);
      }
      if (req.url.includes('/tun/m/assign') && req.method === 'POST') {
        if (assignMode === 'captcha') {
          return jsonResp({ error: 'verify you are human captcha required' }, 403);
        }
        if (assignMode === 'rate_limit') {
          return jsonResp({ error: 'too many requests' }, 429);
        }
        expect(req.headers?.['X-Goog-Colab-Token']).toBe('xsrf_tok_123');
        return jsonResp({
          endpoint: 'gpu-a100-mock-01',
          accelerator: 'A100',
          runtimeProxyInfo: { url: 'https://8080-gpu-a100-mock-01.prod.colab.dev', token: 'secret_proxy_tok', tokenExpiresInSeconds: 3600 },
        }, 200, true);
      }
      if (req.url.includes('/tun/m/unassign/') && req.method === 'GET') {
        return jsonResp({ token: 'xsrf_unassign_1' }, 200, true);
      }
      if (req.url.includes('/tun/m/unassign/') && req.method === 'POST') {
        unassignPosted = true;
        return jsonResp({}, 200, true);
      }
      if (req.url.includes('/keep-alive/')) {
        return jsonResp({}, 200, true);
      }
      throw new Error(`未 mock 的请求: ${req.method} ${req.url}`);
    });

    const { dataDir, server, masterKey, colabApp } = createTestHarness(httpClient);
    try {
      expect(stripXssiPrefix(")]}'\n{\"ok\":true}")).toBe('{"ok":true}');
      const builtinModels = getColabCatalogSnapshot().models;
      expect(builtinModels).toHaveLength(14);
      expect(builtinModels.map((m) => m.id)).toEqual(
        expect.arrayContaining([
          'h3_easy_selflift',
          'h3_easy_turbo_v12_8step',
          'h3_easy_larry_v4_ema',
          'h3_easy_ref2v_v11_8step',
          'h3_easy_ref2v_fusion_8step',
          'h3_easy_turbo_v13_4step',
          'h3_pika_flex_ref2va_lcm',
          'h3_easy_4step',
          'h3_easy_digital_human',
          'wan22_i2v',
          'wan22_t2v',
          'flux_dev_t2i',
          'flux_kontext_i2i',
          'qwen_image_t2i',
        ]),
      );
      expect(getColabModelCatalogItem('minimax-h3-i2v')?.id).toBe('h3_easy_selflift');
      expect(getColabModelCatalogItem('flux-dev')?.id).toBe('flux_dev_t2i');
      expect(getColabModelCatalogItem('qwen-image')?.id).toBe('qwen_image_t2i');

      // 通过 REST 接口录入账号并开启多模态预热目录
      const upsertRes = await colabApp.request('/api/v1/colab/accounts/upsert', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          alias: 'main_gpu',
          email: 'gpu@example.com',
          tokenJson: { refresh_token: 'mock_rt_live', client_id: 'mock_cid', client_secret: 'mock_csec' },
        }),
      });
      expect(upsertRes.status).toBe(200);

      // 校验令牌缓存：连续调用只触发 1 次 refresh
      const tokFile = readAccountTokenFile(dataDir, 'main_gpu');
      const t1 = await getColabAccessToken(tokFile, httpClient);
      const t2 = await getColabAccessToken(tokFile, httpClient);
      expect(t1.accessToken).toBe('mock_live_access_token');
      expect(t2.accessToken).toBe('mock_live_access_token');
      expect(tokenRefreshCalls).toBe(1);

      // 远程 CU 探测 + 渠道幂等预置（含 video + image）
      const putRes = await colabApp.request('/api/v1/colab/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ selectedModes: ['minimax-h3-i2v', 'flux-dev'] }),
      });
      expect(putRes.status).toBe(200);
      const prov1 = ensureColabChannelsProvisioned(server.db, masterKey, getColabSuiteConfig(server.db, dataDir));
      const prov2 = ensureColabChannelsProvisioned(server.db, masterKey, getColabSuiteConfig(server.db, dataDir));
      expect(prov1.videoProviderConfigId).toBe(prov2.videoProviderConfigId);
      expect(prov1.imageProviderConfigId).toBe(prov2.imageProviderConfigId);
      const colabProviders = server.db.select().from(providerConfigs).where(eq(providerConfigs.providerId, COLAB_PROVIDER_ID)).all();
      expect(colabProviders).toHaveLength(2);

      const statusRes = await colabApp.request('/api/v1/colab/status?probe=1');
      expect(statusRes.status).toBe(200);
      const statusJson = (await statusRes.json()) as { data: { ccu: { currentBalance: number; eligibleGpus: string[] } } };
      expect(statusJson.data.ccu.currentBalance).toBe(88.5);
      expect(statusJson.data.ccu.eligibleGpus).toContain('A100');

      // 5 步真实开机热身到 ready，验证推送 bootstrap_gpu.sh、执行热身脚本、proxyUrl 同步且不泄露 proxy token
      const uploadedFiles: string[] = [];
      let shellExecCalls = 0;
      const mockExec: ColabRuntimeExecutor = {
        async ensureFreshProxy(runtime) { return runtime; },
        async writeFile(_runtime, remotePath) { uploadedFiles.push(remotePath); },
        async runShell(_runtime, argv, opts) {
          shellExecCalls += 1;
          expect(argv).toEqual(['bash', '/tmp/bootstrap_gpu.sh']);
          opts?.onOutput?.('[STAGE:upload_scripts] Checking system tools...');
          opts?.onOutput?.('[MODEL_PROGRESS 1/2] 正在从 Google Drive 同步: h3_i2v_fp8.safetensors');
          opts?.onOutput?.('[STAGE:start_comfyui] 正在启动 ComfyUI 服务 (127.0.0.1:8188)...');
          opts?.onOutput?.('[STAGE:ready] ComfyUI ready on :8188');
          return { stdout: 'ok', exitCode: 0 };
        },
        async probeTelemetry(runtime) {
          return {
            gpu: 'NVIDIA A100-SXM4-40GB, 1200 MiB, 40960 MiB, 5 %',
            comfyuiReady: true,
            endpoint: runtime.endpoint,
            accelerator: runtime.accelerator,
            installedModels: [
              'diffusion_models/h3_i2v_fp8.safetensors',
              'loras/h3_easy_selflift_v1.safetensors',
              'vae/h3_video_vae.safetensors',
              'diffusion_models/flux1_dev_fp8.safetensors',
              'vae/ae.safetensors',
            ],
          };
        },
      };
      setColabRuntimeExecutorForTest(mockExec);
      startColabGpuSessionAsync({ db: server.db, dataDir, masterKey, httpClient, gpu: 'A100' });
      let liveStatus = await getColabSuiteStatus({ db: server.db, dataDir, httpClient, probeRemote: false });
      for (let i = 0; i < 40 && liveStatus.bootProgress.active; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
        liveStatus = await getColabSuiteStatus({ db: server.db, dataDir, httpClient, probeRemote: false });
      }
      expect(uploadedFiles).toContain('/tmp/bootstrap_gpu.sh');
      expect(shellExecCalls).toBe(1);
      expect(liveStatus.bootProgress.stage).toBe('ready');
      expect(liveStatus.activeRuntime?.endpoint).toBe('gpu-a100-mock-01');
      expect(JSON.stringify(liveStatus)).not.toContain('secret_proxy_tok');
      const videoRow = server.db.select().from(providerConfigs).where(eq(providerConfigs.id, prov1.videoProviderConfigId)).get()!;
      expect(videoRow.baseUrl).toBe('https://8080-gpu-a100-mock-01.prod.colab.dev');

      // 开启保活与清空日志接口
      const kaRes = await colabApp.request('/api/v1/colab/gpu/keep-alive', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      });
      expect(kaRes.status).toBe(200);
      const delLogRes = await colabApp.request('/api/v1/colab/logs', { method: 'DELETE' });
      expect(delLogRes.status).toBe(200);
      expect((await getColabSuiteStatus({ db: server.db, dataDir, httpClient, probeRemote: false })).logs).toEqual([]);

      // 停止释放实例
      const stopRes = await stopColabGpuSession({ db: server.db, dataDir, httpClient });
      expect(stopRes.stopped).toBe(true);
      expect(unassignPosted).toBe(true);

      // 自动排队遇到 CAPTCHA 立即安全熔断（绝不绕过）
      assignMode = 'captcha';
      startColabAutoAcquire({ db: server.db, dataDir, masterKey, httpClient, maxAttempts: 3, delayScaleMs: 1 });
      let acqStatus = await getColabSuiteStatus({ db: server.db, dataDir, httpClient, probeRemote: false });
      for (let i = 0; i < 30 && acqStatus.autoAcquire.active; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
        acqStatus = await getColabSuiteStatus({ db: server.db, dataDir, httpClient, probeRemote: false });
      }
      expect(acqStatus.autoAcquire.phase).toBe('stopped_safety');
      expect(acqStatus.autoAcquire.safetyAdvice).toContain('绝不绕过');

      // 连续 3 次 429 触发安全熔断
      assignMode = 'rate_limit';
      startColabAutoAcquire({ db: server.db, dataDir, masterKey, httpClient, maxAttempts: 5, intervalSec: 20, delayScaleMs: 0.1 });
      let rlStatus = await getColabSuiteStatus({ db: server.db, dataDir, httpClient, probeRemote: false });
      for (let i = 0; i < 40 && rlStatus.autoAcquire.active; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
        rlStatus = await getColabSuiteStatus({ db: server.db, dataDir, httpClient, probeRemote: false });
      }
      expect(rlStatus.autoAcquire.phase).toBe('stopped_safety');
      expect(rlStatus.autoAcquire.consecutiveRateLimits).toBe(3);

      // 验证 Official API SERVICE_DISABLED 时 auto 模式自动回退 Legacy Tunnel
      assignMode = 'ok';
      const fallbackHttp = makeMockHttp((req) => {
        if (req.url.startsWith('https://colaboratory.googleapis.com/')) {
          return jsonResp({ error: { status: 'PERMISSION_DENIED', details: [{ reason: 'SERVICE_DISABLED' }] } }, 403);
        }
        return httpClient.request(req);
      });
      const assigned = await assignColabRuntime({
        accessToken: 'mock_live_access_token',
        accelerator: 'A100',
        apiMode: 'auto',
        quotaProject: 'demo-proj',
        httpClient: fallbackHttp,
      });
      expect(assigned.apiSource).toBe('legacy_tunnel');
      expect(assigned.endpoint).toBe('gpu-a100-mock-01');
    } finally {
      server.close();
    }
  });

  it('自定义 .meta.json（蛇形+驼峰双格式）保存/扫描/覆写/删除、损坏隔离与路径穿越/非法 required_models 阻断', async () => {
    const { dataDir, server, colabApp } = createTestHarness();
    const validWorkflowJson = {
      '1': { class_type: 'LoadImage', inputs: { image: '{{FIRST_FRAME}}' } },
      '2': { class_type: 'CLIPTextEncode', inputs: { text: '{{PROMPT}}' } },
    };

    try {
      // 1) 规范指南与 GET /config + GET /workflows 契约校验
      const specGuide = getCustomWorkflowSpecGuide();
      expect(specGuide.placeholders.map((p) => p.token)).toEqual(
        expect.arrayContaining([
          '{{PROMPT}}',
          '{{NEGATIVE_PROMPT}}',
          '{{FIRST_FRAME}}',
          '{{REF_IMAGE_1}}',
          '{{WIDTH}}',
          '{{HEIGHT}}',
          '{{SECONDS}}',
          '{{SEED}}',
          '{{STEPS}}',
        ]),
      );

      // 2) 驼峰格式通过 REST POST /workflows/custom 保存并合并
      const camelRes = await colabApp.request('/api/v1/colab/workflows/custom', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          meta: {
            id: 'custom_drama_i2v',
            label: '自定义短剧稳脸 I2V',
            mediaType: 'video',
            family: 'MiniMax-H3',
            category: 'ref_lock',
            loraName: 'drama_lock_v2.safetensors',
            steps: 10,
            defaultSize: [1280, 720],
            supportsReferenceImages: true,
            modelSource: 'drive_ready',
            badge: '自定义锁脸',
            vramHint: '≥ 24GB（推荐 A100）',
            tags: ['短剧', '锁脸'],
            description: '支持角色参考锁脸的自定义视频工作流',
            requiredModels: ['diffusion_models/h3_ref2v_fp8.safetensors', 'loras/drama_lock_v2.safetensors'],
          },
          workflowJson: validWorkflowJson,
        }),
      });
      expect(camelRes.status).toBe(200);
      const camelBody = (await camelRes.json()) as {
        data: { workflow: { id: string; source: string; template: string }; workflows: Array<{ id: string }> };
      };
      expect(camelBody.data.workflow.id).toBe('custom_drama_i2v');
      expect(camelBody.data.workflow.source).toBe('custom_local');
      expect(camelBody.data.workflow.template).toBe('custom_drama_i2v.json');
      expect(camelBody.data.workflows).toHaveLength(15);

      // 3) 蛇形格式 .meta.json 直接落盘扫描 + 损坏单文件不阻塞整体
      const customDir = resolveCustomWorkflowsDir(dataDir);
      fs.writeFileSync(
        path.join(customDir, 'custom_snake_t2i.meta.json'),
        JSON.stringify({
          id: 'custom_snake_t2i',
          label: '蛇形自定义国风生图',
          media_type: 'image',
          family: 'Qwen-Image',
          category: 'recommended',
          template: 'snake_template_v1.json',
          lora_name: 'guofeng_v3.safetensors',
          steps: 18,
          default_size: [1024, 1536],
          supports_reference_images: true,
          model_source: 'hf_auto_cache',
          badge: 'HF 自动缓存',
          vram_hint: '≥ 32GB（推荐 A100/H100）',
          tags: ['国风', '蛇形规范'],
          description: '兼容蛇形字段的自定义文生图工作流',
          required_models: ['diffusion_models/qwen_image_fp8.safetensors', 'loras/guofeng_v3.safetensors'],
          hf_model_urls: { 'loras/guofeng_v3.safetensors': 'https://huggingface.co/example/guofeng/resolve/main/guofeng_v3.safetensors' },
        }),
        'utf8',
      );
      fs.writeFileSync(path.join(customDir, 'snake_template_v1.json'), JSON.stringify(validWorkflowJson), 'utf8');
      // 写入损坏 .meta.json 与缺模板 .meta.json，验证不阻塞其余健康文件
      fs.writeFileSync(path.join(customDir, 'broken_json.meta.json'), '{not-valid-json', 'utf8');
      fs.writeFileSync(
        path.join(customDir, 'missing_tpl.meta.json'),
        JSON.stringify({ id: 'missing_tpl', label: '缺模板', media_type: 'image', required_models: ['loras/x.safetensors'] }),
        'utf8',
      );

      const discovered = discoverCustomColabWorkflows(dataDir);
      expect(discovered.map((w) => w.id)).toEqual(['custom_drama_i2v', 'custom_snake_t2i']);
      const snakeItem = discovered.find((w) => w.id === 'custom_snake_t2i')!;
      expect(snakeItem.mediaType).toBe('image');
      expect(snakeItem.template).toBe('snake_template_v1.json');
      expect(snakeItem.loraName).toBe('guofeng_v3.safetensors');
      expect(snakeItem.defaultSize).toEqual([1024, 1536]);
      expect(snakeItem.supportsReferenceImages).toBe(true);
      expect(snakeItem.modelSource).toBe('hf_auto_cache');
      expect(snakeItem.minVramGb).toBe(32);
      expect(snakeItem.requiredModels).toEqual(['diffusion_models/qwen_image_fp8.safetensors', 'loras/guofeng_v3.safetensors']);
      expect(snakeItem.hfModelUrls?.['loras/guofeng_v3.safetensors']).toContain('https://huggingface.co/');

      // 4) 同 ID 覆写内置模式 + 删除后恢复内置原条目
      saveCustomColabWorkflow(dataDir, {
        meta: {
          id: 'h3_easy_selflift',
          label: '自调版 H3 SelfLift',
          media_type: 'video',
          required_models: ['diffusion_models/h3_custom_fp8.safetensors'],
        },
        workflowJson: validWorkflowJson,
      });
      const overridden = listMergedColabWorkflows(dataDir).find((w) => w.id === 'h3_easy_selflift')!;
      expect(overridden.source).toBe('custom_local');
      expect(overridden.name).toBe('自调版 H3 SelfLift');
      expect(overridden.overridesBuiltin).toBe(true);
      expect(overridden.aliases).toContain('minimax-h3-i2v');

      const delOverrideRes = await colabApp.request('/api/v1/colab/workflows/custom/h3_easy_selflift', { method: 'DELETE' });
      expect(delOverrideRes.status).toBe(200);
      const restored = listMergedColabWorkflows(dataDir).find((w) => w.id === 'h3_easy_selflift')!;
      expect(restored.source).toBe('builtin');

      // 5) GET /config 与 GET /workflows 同步返回合并目录 + customSpecGuide
      const cfgRes = await colabApp.request('/api/v1/colab/config');
      expect(cfgRes.status).toBe(200);
      const cfgJson = (await cfgRes.json()) as {
        data: { catalog: { models: Array<{ id: string }> }; customSpecGuide: { placeholders: Array<{ token: string }> } };
      };
      expect(cfgJson.data.catalog.models.map((m) => m.id)).toEqual(
        expect.arrayContaining(['h3_easy_selflift', 'custom_drama_i2v', 'custom_snake_t2i']),
      );
      expect(cfgJson.data.customSpecGuide.placeholders.length).toBeGreaterThanOrEqual(9);

      const wfListRes = await colabApp.request('/api/v1/colab/workflows');
      expect(wfListRes.status).toBe(200);
      const wfListJson = (await wfListRes.json()) as { data: { workflows: Array<{ id: string }> } };
      expect(wfListJson.data.workflows).toHaveLength(16);

      // 6) 删除自定义工作流并验证磁盘与列表清理
      const delRes = await colabApp.request('/api/v1/colab/workflows/custom/custom_snake_t2i', { method: 'DELETE' });
      expect(delRes.status).toBe(200);
      expect(fs.existsSync(path.join(customDir, 'custom_snake_t2i.meta.json'))).toBe(false);
      expect(fs.existsSync(path.join(customDir, 'snake_template_v1.json'))).toBe(false);
      expect(listMergedColabWorkflows(dataDir).some((w) => w.id === 'custom_snake_t2i')).toBe(false);

      // 删除不存在返回 404，非法 ID 返回 400
      expect((await colabApp.request('/api/v1/colab/workflows/custom/not_exist_wf', { method: 'DELETE' })).status).toBe(404);
      expect((await colabApp.request('/api/v1/colab/workflows/custom/Bad..ID', { method: 'DELETE' })).status).toBe(400);

      // 7) 路径穿越与非法 required_models 严格阻断
      expect(() =>
        saveCustomColabWorkflow(dataDir, {
          meta: { id: '../escape', label: '越权', mediaType: 'video', requiredModels: ['loras/a.safetensors'] },
          workflowJson: validWorkflowJson,
        }),
      ).toThrow();
      expect(() =>
        saveCustomColabWorkflow(dataDir, {
          meta: { id: 'bad_tpl', label: '越权模板', mediaType: 'video', template: '../evil.json', requiredModels: ['loras/a.safetensors'] },
          workflowJson: validWorkflowJson,
        }),
      ).toThrow();
      expect(() =>
        saveCustomColabWorkflow(dataDir, {
          meta: { id: 'bad_rel_1', label: '越权权重1', media_type: 'video', required_models: ['../secret.safetensors'] },
          workflowJson: validWorkflowJson,
        }),
      ).toThrow(/requiredModels/);
      expect(() =>
        saveCustomColabWorkflow(dataDir, {
          meta: { id: 'bad_rel_2', label: '越权权重2', media_type: 'video', required_models: ['/etc/passwd'] },
          workflowJson: validWorkflowJson,
        }),
      ).toThrow(/requiredModels/);
      expect(() =>
        saveCustomColabWorkflow(dataDir, {
          meta: { id: 'bad_rel_empty', label: '空权重', media_type: 'video', required_models: [] },
          workflowJson: validWorkflowJson,
        }),
      ).toThrow(/requiredModels/);
      expect(() => deleteCustomColabWorkflow(dataDir, '../escape')).toThrow();

      // REST POST 提交非法 required_models 返回 400
      const badPost = await colabApp.request('/api/v1/colab/workflows/custom', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          meta: { id: 'bad_http_req', label: '越权', media_type: 'video', required_models: ['../../etc/shadow'] },
          workflowJson: validWorkflowJson,
        }),
      });
      expect(badPost.status).toBe(400);
    } finally {
      server.close();
    }
  });

  it('「所热即所得」热模状态机闭环：未开机置空、就绪按视频/图像精确拆分并同步渠道、关机立刻清空', async () => {
    const httpClient = makeMockHttp((req) => {
      if (req.url === 'https://oauth2.googleapis.com/token') {
        return jsonResp({ access_token: 'mock_warm_tok', expires_in: 3600 });
      }
      if (req.url.includes('/tun/m/ccu-info')) {
        return jsonResp({ currentBalance: 50, consumptionRateHourly: 8.8, assignmentsCount: 0, eligibleGpus: ['A100'], eligibleTpus: [] }, 200, true);
      }
      if (req.url.includes('/tun/m/assignments')) {
        return jsonResp({ assignments: [] }, 200, true);
      }
      if (req.url.includes('/tun/m/assign') && req.method === 'GET') {
        return jsonResp({ token: 'xsrf_warm_1' }, 200, true);
      }
      if (req.url.includes('/tun/m/assign') && req.method === 'POST') {
        return jsonResp({
          endpoint: 'gpu-h100-warm-01',
          accelerator: 'H100',
          runtimeProxyInfo: { url: 'https://8080-gpu-h100-warm-01.prod.colab.dev', token: 'proxy_tok_hidden', tokenExpiresInSeconds: 3600 },
        }, 200, true);
      }
      if (req.url.includes('/tun/m/unassign/') && req.method === 'GET') {
        return jsonResp({ token: 'xsrf_warm_stop' }, 200, true);
      }
      if (req.url.includes('/tun/m/unassign/') && req.method === 'POST') {
        return jsonResp({}, 200, true);
      }
      throw new Error(`未 mock 的请求: ${req.method} ${req.url}`);
    });

    const { dataDir, server, masterKey } = createTestHarness(httpClient);
    try {
      // 1) 未配置账号（offline）：热模全空且 comfyReady === false
      const offlineStatus = await getColabSuiteStatus({ db: server.db, dataDir, httpClient, probeRemote: false });
      expect(offlineStatus.runtimeState).toBe('offline');
      expect(offlineStatus.comfyReady).toBe(false);
      expect(offlineStatus.runningGpu).toBeNull();
      expect(offlineStatus.warmedModes).toEqual([]);
      expect(offlineStatus.warmedVideoModes).toEqual([]);
      expect(offlineStatus.warmedImageModes).toEqual([]);
      expect(offlineStatus.activeWarmedMode).toBeNull();

      // 2) 录入账号 + 注册 1 个自定义视频工作流，但未开机（idle）：热模仍全空
      upsertColabAccount(server.db, dataDir, {
        alias: 'warm_acc',
        email: 'warm@example.com',
        tokenJson: { refresh_token: 'mock_rt_warm', client_id: 'cid_w', client_secret: 'csec_w' },
      });
      saveCustomColabWorkflow(dataDir, {
        meta: {
          id: 'custom_warm_i2v',
          label: '自定义热模视频',
          mediaType: 'video',
          requiredModels: ['diffusion_models/h3_i2v_fp8.safetensors'],
        },
        workflowJson: { '1': { class_type: 'KSampler', inputs: { steps: '{{STEPS}}' } } },
      });

      const idleStatus = await getColabSuiteStatus({ db: server.db, dataDir, httpClient, probeRemote: false });
      expect(idleStatus.runtimeState).toBe('idle');
      expect(idleStatus.comfyReady).toBe(false);
      expect(idleStatus.runningGpu).toBeNull();
      expect(idleStatus.warmedModes).toEqual([]);
      expect(idleStatus.warmedVideoModes).toEqual([]);
      expect(idleStatus.warmedImageModes).toEqual([]);
      expect(idleStatus.activeWarmedMode).toBeNull();

      // 3) 开机预热（内置视频 + 自定义视频 + 内置图像 + 旧别名 qwen-image），基于真实远端已落盘模型计算热模
      setColabRuntimeExecutorForTest({
        async ensureFreshProxy(runtime) { return runtime; },
        async writeFile() { /* noop */ },
        async runShell(_runtime, _argv, opts) {
          opts?.onOutput?.('[STAGE:ready] ComfyUI ready on :8188');
          return { stdout: 'ok', exitCode: 0 };
        },
        async probeTelemetry(runtime) {
          return {
            gpu: 'NVIDIA H100 80GB',
            comfyuiReady: true,
            endpoint: runtime.endpoint,
            accelerator: runtime.accelerator,
            installedModels: [
              'diffusion_models/h3_ref2v_fp8.safetensors',
              'loras/h3_easy_ref2v_v11_8step.safetensors',
              'vae/h3_video_vae.safetensors',
              'diffusion_models/h3_i2v_fp8.safetensors',
              'diffusion_models/flux1_kontext_dev_fp8.safetensors',
              'vae/ae.safetensors',
              'diffusion_models/qwen_image_fp8.safetensors',
              'vae/qwen_image_vae.safetensors',
            ],
          };
        },
      });
      startColabGpuSessionAsync({
        db: server.db,
        dataDir,
        masterKey,
        httpClient,
        gpu: 'H100',
        selectedModes: ['h3_easy_ref2v_v11_8step', 'custom_warm_i2v', 'flux_kontext_i2i', 'qwen-image'],
      });
      let readyStatus = await getColabSuiteStatus({ db: server.db, dataDir, httpClient, probeRemote: false });
      for (let i = 0; i < 40 && readyStatus.bootProgress.active; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
        readyStatus = await getColabSuiteStatus({ db: server.db, dataDir, httpClient, probeRemote: false });
      }
      expect(readyStatus.runtimeState).toBe('ready');
      expect(readyStatus.comfyReady).toBe(true);
      expect(readyStatus.runningGpu).toBe('H100');
      expect(readyStatus.warmedVideoModes).toEqual(['h3_easy_ref2v_v11_8step', 'custom_warm_i2v']);
      expect(readyStatus.warmedImageModes).toEqual(['flux_kontext_i2i', 'qwen_image_t2i']);
      expect(readyStatus.warmedModes).toEqual([
        'h3_easy_ref2v_v11_8step',
        'custom_warm_i2v',
        'flux_kontext_i2i',
        'qwen_image_t2i',
      ]);
      expect(readyStatus.activeWarmedMode).toBe('h3_easy_ref2v_v11_8step');

      // 校验 provider_configs 中的 colab-bridge 渠道同步写入合并后的 availableModels 与 warmedModes
      const rows = server.db.select().from(providerConfigs).where(eq(providerConfigs.providerId, COLAB_PROVIDER_ID)).all();
      const videoExtra = JSON.parse(rows.find((r) => r.modality === 'video')!.extraConfigJson!) as {
        availableModels: string[];
        warmedModes: string[];
      };
      const imageExtra = JSON.parse(rows.find((r) => r.modality === 'image')!.extraConfigJson!) as {
        availableModels: string[];
        warmedModes: string[];
      };
      expect(videoExtra.availableModels).toEqual(expect.arrayContaining(['h3_easy_selflift', 'custom_warm_i2v']));
      expect(videoExtra.warmedModes).toEqual(['h3_easy_ref2v_v11_8step', 'custom_warm_i2v']);
      expect(imageExtra.availableModels).toEqual(expect.arrayContaining(['flux_dev_t2i', 'flux_kontext_i2i', 'qwen_image_t2i']));
      expect(imageExtra.warmedModes).toEqual(['flux_kontext_i2i', 'qwen_image_t2i']);

      // 4) 关机释放实例后，热模数组与渠道 warmedModes 立刻清空
      const stopped = await stopColabGpuSession({ db: server.db, dataDir, httpClient });
      expect(stopped.stopped).toBe(true);
      const afterStop = await getColabSuiteStatus({ db: server.db, dataDir, httpClient, probeRemote: false });
      expect(afterStop.runtimeState).toBe('idle');
      expect(afterStop.comfyReady).toBe(false);
      expect(afterStop.runningGpu).toBeNull();
      expect(afterStop.warmedModes).toEqual([]);
      expect(afterStop.warmedVideoModes).toEqual([]);
      expect(afterStop.warmedImageModes).toEqual([]);
      expect(afterStop.activeWarmedMode).toBeNull();

      const rowsAfterStop = server.db.select().from(providerConfigs).where(eq(providerConfigs.providerId, COLAB_PROVIDER_ID)).all();
      for (const row of rowsAfterStop) {
        const extra = JSON.parse(row.extraConfigJson!) as { warmedModes: string[] };
        expect(extra.warmedModes).toEqual([]);
      }
    } finally {
      server.close();
    }
  });

  it('安全排队与二次排队均完整记录启动参数、轮次鉴权、卡型失败顺延与退避/终态日志', async () => {
    const { dataDir, masterKey, server, colabApp } = createTestHarness();
    let gatewayCalls = 0;
    let gatewayFailure = true;
    let assignCalls = 0;
    const httpClient: SafeHttpClientPort = {
      async request(req) {
        if (req.url.includes('oauth2.googleapis.com/token')) {
          return { ok: true, status: 200, headers: {}, bodyText: JSON.stringify({ access_token: 'mock_tok_q', expires_in: 3600 }) };
        }
        if (req.url.includes('/tun/m/ccu-info')) {
          return { ok: true, status: 200, headers: {}, bodyText: `)]}'\n${JSON.stringify({ currentBalance: 55.5, consumptionRateHourly: 1.2, assignmentsCount: 0 })}` };
        }
        if (req.url.includes('/tun/m/assignments')) {
          return { ok: true, status: 200, headers: {}, bodyText: `)]}'\n${JSON.stringify({ assignments: [] })}` };
        }
        if (req.url.includes('/tun/m/assign') && req.method === 'GET') {
          return { ok: true, status: 200, headers: {}, bodyText: `)]}'\n${JSON.stringify({ token: 'xsrf_q' })}` };
        }
        if (req.url.includes('/tun/m/assign') && req.method === 'POST') {
          if (gatewayFailure) {
            gatewayCalls += 1;
            return { ok: false, status: 503, headers: {}, bodyText: 'Service Unavailable' };
          }
          assignCalls += 1;
          // 第一次排队：所有卡型返回 503 无库存，触发退避后耗尽结束
          if (assignCalls <= 2) {
            return { ok: false, status: 503, headers: {}, bodyText: 'GPU capacity exhausted' };
          }
          // 二次排队：首卡直接分配成功
          return {
            ok: true,
            status: 200,
            headers: {},
            bodyText: `)]}'\n${JSON.stringify({ endpoint: 'm-s-second-queue', accelerator: 'A100', runtimeProxyInfo: { url: 'https://second.colab.example', token: 'ptok' } })}`,
          };
        }
        return { ok: true, status: 200, headers: {}, bodyText: '{}' };
      },
    };

    try {
      upsertColabAccount(server.db, dataDir, {
        alias: 'queue_acc',
        email: 'queue@example.com',
        tokenJson: { refresh_token: 'mock_rt_q', client_id: 'cid_q', client_secret: 'csec_q' },
      });

      let configStatus = 0;
      let warmupRanOnSecondQueue = false;
      setColabRuntimeExecutorForTest({
        async ensureFreshProxy(runtime) { return runtime; },
        async writeFile() { /* noop */ },
        async runShell(_runtime, _argv, opts) {
          warmupRanOnSecondQueue = true;
          const response = await colabApp.request('/api/v1/colab/config', {
            method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ selectedModes: ['flux-dev'] }),
          });
          configStatus = response.status;
          opts?.onOutput?.('[STAGE:sync_models] 全部模型校验就绪。');
          opts?.onOutput?.('[STAGE:ready] ComfyUI ready on :8188');
          return { stdout: 'ok', exitCode: 0 };
        },
        async probeTelemetry(runtime) {
          return {
            gpu: 'NVIDIA A100',
            comfyuiReady: true,
            endpoint: runtime.endpoint,
            accelerator: runtime.accelerator,
            installedModels: [
              'diffusion_models/h3_i2v_fp8.safetensors',
              'loras/h3_easy_selflift_v1.safetensors',
              'vae/h3_video_vae.safetensors',
            ],
          };
        },
      });

      // 分配结果不明时，本轮不得再向备用卡发起请求。
      startColabAutoAcquire({
        db: server.db, dataDir, masterKey, httpClient,
        gpuPriority: ['A100', 'L4'], maxAttempts: 1, delayScaleMs: 1,
      });
      for (let i = 0; i < 60; i += 1) {
        const status = await getColabSuiteStatus({ db: server.db, dataDir, httpClient, probeRemote: false });
        if (!status.autoAcquire.active) break;
        await new Promise(resolve => setTimeout(resolve, 15));
      }
      expect(gatewayCalls).toBe(1);
      gatewayFailure = false;

      // 第一次安全排队（1 轮，A100 → L4 均无库存）
      startColabAutoAcquire({
        db: server.db,
        dataDir,
        masterKey,
        httpClient,
        gpuPriority: ['A100', 'L4'],
        intervalSec: 20,
        maxAttempts: 1,
        maxDurationMin: 2,
        delayScaleMs: 1,
      });
      let st1 = await getColabSuiteStatus({ db: server.db, dataDir, httpClient, probeRemote: false });
      for (let i = 0; i < 60 && st1.autoAcquire.active; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
        st1 = await getColabSuiteStatus({ db: server.db, dataDir, httpClient, probeRemote: false });
      }
      expect(st1.autoAcquire.phase).toBe('exhausted');
      expect(st1.logs.some((l) => l.includes('启动：目标=A100→L4'))).toBe(true);
      expect(st1.logs.some((l) => l.includes('账号 queue_acc 鉴权通过'))).toBe(true);
      expect(st1.logs.some((l) => l.includes('安全停顿后尝试备用卡 L4'))).toBe(true);
      expect(st1.logs.some((l) => l.includes('已完成预设 1 轮安全检测'))).toBe(true);
      const firstCount = st1.logs.length;

      // 第二次安全排队（二次排队必须继续打印新一轮日志、拿到卡后自动衔接热身并就绪）
      startColabAutoAcquire({
        db: server.db,
        dataDir,
        masterKey,
        httpClient,
        gpuPriority: ['A100'],
        intervalSec: 20,
        maxAttempts: 1,
        maxDurationMin: 2,
        autoWarmup: true,
        delayScaleMs: 1,
      });
      let st2 = await getColabSuiteStatus({ db: server.db, dataDir, httpClient, probeRemote: false });
      for (let i = 0; i < 60 && st2.autoAcquire.active; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
        st2 = await getColabSuiteStatus({ db: server.db, dataDir, httpClient, probeRemote: false });
      }
      expect(st2.autoAcquire.phase).toBe('succeeded');
      expect(configStatus).toBe(409);
      expect(assignCalls).toBe(3);
      expect(warmupRanOnSecondQueue).toBe(true);
      expect(st2.comfyReady).toBe(true);
      expect(st2.logs.length).toBeGreaterThan(firstCount);
      const newLogs = st2.logs.slice(firstCount);
      expect(newLogs.some((l) => l.includes('启动：目标=A100'))).toBe(true);
      expect(newLogs.some((l) => l.includes('成功获取 A100'))).toBe(true);
      expect(newLogs.some((l) => l.includes('自动衔接 ComfyUI 预热'))).toBe(true);
    } finally {
      server.close();
    }
  });

  it('quotaProject 为空时自动发现已启用官方 Colab API 的 GCP 项目，按真实 runtimespecs 为 G4 选用 SHAPE_STANDARD 并异步轮询成功', async () => {
    clearColabAuthCache();
    let capturedBody: Record<string, unknown> | null = null;
    let pollCalls = 0;
    const httpClient = makeMockHttp((req) => {
      if (req.url.startsWith('https://cloudresourcemanager.googleapis.com/v1/projects')) {
        return jsonResp({
          projects: [
            { projectId: 'disabled-proj-1', name: 'Disabled' },
            { projectId: 'enabled-colab-proj-2', name: 'Enabled' },
          ],
        });
      }
      if (req.url.endsWith('/v1beta/runtimespecs')) {
        if (req.headers?.['X-Goog-User-Project'] === 'disabled-proj-1') {
          return jsonResp({ error: { status: 'PERMISSION_DENIED', details: [{ reason: 'SERVICE_DISABLED' }] } }, 403);
        }
        return jsonResp({
          runtimeSpecs: [
            { key: { variant: 'VARIANT_GPU', accelerator: 'G4', shape: 'SHAPE_STANDARD' }, eligible: true },
            { key: { variant: 'VARIANT_GPU', accelerator: 'A100', shape: 'SHAPE_HIGHMEM' }, eligible: true },
          ],
        });
      }
      if (req.url.includes('/v1beta/runtimes?requestId=') && req.method === 'POST') {
        expect(req.headers?.['X-Goog-User-Project']).toBe('enabled-colab-proj-2');
        capturedBody = JSON.parse(String(req.body ?? '{}')) as Record<string, unknown>;
        return jsonResp({ name: 'operations/op-g4-async-001', done: false });
      }
      if (req.url.endsWith('/v1/operations/op-g4-async-001')) {
        pollCalls += 1;
        if (pollCalls === 1) return jsonResp({ name: 'operations/op-g4-async-001', done: false });
        return jsonResp({
          name: 'operations/op-g4-async-001',
          done: true,
          response: {
            name: 'runtimes/gpu-g4-official-01',
            runtimeSpec: { variant: 'VARIANT_GPU', accelerator: 'G4', shape: 'SHAPE_STANDARD' },
            connectionInfo: { url: 'https://8080-gpu-g4-official-01.prod.r.colab.dev', token: 'official_tok_secret', tokenExpiresInSeconds: 3600 },
          },
        });
      }
      throw new Error(`未预期请求: ${req.method} ${req.url}`);
    });

    const rt = await assignColabRuntime({
      accessToken: 'tok_auto_discover',
      accelerator: 'G4',
      apiMode: 'auto',
      quotaProject: '',
      httpClient,
      pollDelayMs: 1,
    });
    expect(rt.apiSource).toBe('official_api');
    expect(rt.quotaProject).toBe('enabled-colab-proj-2');
    expect(rt.endpoint).toBe('gpu-g4-official-01');
    expect(pollCalls).toBe(2);
    expect(capturedBody).toEqual({ runtimeSpec: { variant: 'VARIANT_GPU', accelerator: 'G4', shape: 'SHAPE_STANDARD' } });
  });

  it('传统隧道 POST /tun/m/assign 遇 503 时仅执行同 nbh 只读 GET 复查接管已分实例（绝不二次 POST）', async () => {
    let getCalls = 0;
    let postCalls = 0;
    const httpClient = makeMockHttp((req) => {
      if (req.url.includes('/tun/m/assign') && req.method === 'GET') {
        getCalls += 1;
        if (getCalls === 1) return jsonResp({ token: 'xsrf_once' }, 200, true);
        return jsonResp({
          endpoint: 'gpu-a100-rechecked',
          accelerator: 'A100',
          runtimeProxyInfo: { url: 'https://8080-gpu-a100-rechecked.prod.r.colab.dev', token: 'ptok_recheck', tokenExpiresInSeconds: 3600 },
        }, 200, true);
      }
      if (req.url.includes('/tun/m/assign') && req.method === 'POST') {
        postCalls += 1;
        return jsonResp({ error: '503 gateway timeout' }, 503);
      }
      throw new Error(`未预期请求: ${req.method} ${req.url}`);
    });

    const rt = await assignColabRuntime({
      accessToken: 'tok_legacy_recheck',
      accelerator: 'A100',
      apiMode: 'legacy_tunnel',
      httpClient,
      retryDelayMs: 1,
    });
    expect(postCalls).toBe(1);
    expect(getCalls).toBe(2);
    expect(rt.endpoint).toBe('gpu-a100-rechecked');
  });

  it('热机途中遇整机代理 404 自动复查云端核销已回收句柄，且再次开机绝不死循环复用旧实例；同时过滤官方 API 终态实例', async () => {
    // 1) 官方 API 终态/失联实例必须被过滤
    expect(
      normalizeOfficialRuntime(
        {
          name: 'runtimes/gpu-dead-01',
          state: 'TERMINATED',
          runtimeSpec: { variant: 'VARIANT_GPU', accelerator: 'A100', shape: 'SHAPE_HIGHMEM' },
          connectionInfo: { url: 'https://8080-gpu-dead-01.prod.colab.dev', token: 'tok_dead', tokenExpiresInSeconds: 3600 },
        },
        'proj-1',
      ),
    ).toBeNull();

    // 2) 预热中途遇到整机代理 404，云端已无该实例时自动清理绑定，二次开机直接申请新实例
    const { dataDir, masterKey, server } = createTestHarness();
    try {
      upsertColabAccount(server.db, dataDir, {
        alias: 'recover_acc',
        email: 'recover@example.com',
        tokenJson: { refresh_token: 'mock_rt_404', client_id: 'cid_404', client_secret: 'csec_404' },
      });
      let cloudAssignments: Array<Record<string, unknown>> = [];
      let assignCount = 0;
      let shellCalls = 0;
      const httpClient = makeMockHttp((req) => {
        if (req.url.includes('oauth2.googleapis.com/token')) {
          return jsonResp({ access_token: 'tok_404_fix', expires_in: 3600 });
        }
        if (req.url.includes('/tun/m/ccu-info')) {
          return jsonResp({ currentBalance: 500, consumptionRateHourly: 10, assignmentsCount: cloudAssignments.length, eligibleGpus: ['A100'], eligibleTpus: [] }, 200, true);
        }
        if (req.url.includes('/tun/m/assignments')) {
          return jsonResp({ assignments: cloudAssignments }, 200, true);
        }
        if (req.url.includes('/tun/m/assign') && req.method === 'GET') {
          return jsonResp({ token: 'xsrf_404_fix' }, 200, true);
        }
        if (req.url.includes('/tun/m/assign') && req.method === 'POST') {
          assignCount += 1;
          const ep = `gpu-a100-boot-${assignCount}`;
          const rec = {
            endpoint: ep,
            accelerator: 'A100',
            variant: 1,
            machineShape: 1,
            runtimeProxyInfo: { url: `https://8080-${ep}.prod.colab.dev`, token: `ptok_${assignCount}`, tokenExpiresInSeconds: 3600 },
          };
          cloudAssignments = [rec];
          return jsonResp(rec, 200, true);
        }
        if (req.url.includes('/keep-alive/')) {
          return jsonResp({}, 200, true);
        }
        if (req.url.includes('cloudresourcemanager.googleapis.com')) {
          return jsonResp({ projects: [] });
        }
        throw new Error(`未预期请求: ${req.method} ${req.url}`);
      });

      const exec: ColabRuntimeExecutor = {
        async ensureFreshProxy(runtime) { return runtime; },
        async writeFile() {},
        async runShell() {
          shellCalls += 1;
          if (shellCalls === 1) {
            // 模拟预热中途 Colab 回收实例导致代理返回 404
            cloudAssignments = [];
            throw new ColabRuntimeGoneError('云端实例代理已失联或已被回收（HTTP 404）');
          }
          return { stdout: 'ok', exitCode: 0 };
        },
        async probeTelemetry(runtime) {
          return {
            gpu: 'NVIDIA A100-SXM4-40GB',
            comfyuiReady: true,
            endpoint: runtime.endpoint,
            accelerator: runtime.accelerator,
            installedModels: [
              'diffusion_models/h3_i2v_fp8.safetensors',
              'loras/h3_easy_selflift_v1.safetensors',
              'vae/h3_video_vae.safetensors',
              'diffusion_models/flux1_dev_fp8.safetensors',
              'vae/ae.safetensors',
            ],
          };
        },
      };
      setColabRuntimeExecutorForTest(exec);

      // 第 1 次开机：预热途中遇 404 -> 自动复查发现云端已回收 -> 清空本地绑定
      startColabGpuSessionAsync({ db: server.db, dataDir, masterKey, httpClient, gpu: 'A100', selectedModes: ['h3_easy_selflift'] });
      let s1 = await getColabSuiteStatus({ db: server.db, dataDir, httpClient, probeRemote: false });
      for (let i = 0; i < 40 && s1.bootProgress.active; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
        s1 = await getColabSuiteStatus({ db: server.db, dataDir, httpClient, probeRemote: false });
      }
      expect(s1.bootProgress.stage).toBe('failed');
      expect(s1.bootProgress.error).toContain('已被 Google Colab 回收释放');
      expect(s1.activeRuntime).toBeNull();

      // 第 2 次开机：绝不死循环复用旧 gpu-a100-boot-1，而是重新申请 gpu-a100-boot-2 并热机成功
      startColabGpuSessionAsync({ db: server.db, dataDir, masterKey, httpClient, gpu: 'A100', selectedModes: ['h3_easy_selflift'] });
      let s2 = await getColabSuiteStatus({ db: server.db, dataDir, httpClient, probeRemote: false });
      for (let i = 0; i < 40 && s2.bootProgress.active; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
        s2 = await getColabSuiteStatus({ db: server.db, dataDir, httpClient, probeRemote: false });
      }
      expect(s2.bootProgress.stage).toBe('ready');
      expect(s2.activeRuntime?.endpoint).toBe('gpu-a100-boot-2');
      expect(assignCount).toBe(2);
    } finally {
      server.close();
    }
  });

  it('bootstrap_gpu.sh 严禁在云端安装或运行 rclone 进程，且保留 torchsde 依赖与进度行解析兼容', async () => {
    const { resolveBootstrapScriptPath } = await import('../src/colab/colab-runtime-exec.js');
    const { parseBootstrapOutputLine } = await import('../src/colab/colab-policy.js');
    const script = fs.readFileSync(resolveBootstrapScriptPath(), 'utf8');
    expect(script).not.toContain('rclone.org/install.sh');
    expect(script).not.toMatch(/\brclone\s+--config\b/);
    expect(script).toContain('https://www.googleapis.com/drive/v3/files');
    expect(script).toContain('([[:space:]=<>!~;\\[]|$)');

    const parsed = parseBootstrapOutputLine(
      '  2.855 GiB / 6.462 GiB, 44%, 71.887 MiB/s, ETA 51s',
      {
        jobId: 'boot_test', active: true, stage: 'sync_models', stageIndex: 4, stageTotal: 5,
        stageLabel: '同步模型', detail: '', gpu: 'T4', selectedModes: ['sdxl_realvis_v5_t2i'],
        accountAlias: 'primary', endpoint: 'ep-1', accelerator: 'T4',
        startedAt: null, updatedAt: null, elapsedSec: 10,
        modelProgress: { current: 1, total: 1, currentFile: 'realvisxlV50_v50Bakedvae.safetensors' },
        error: null, suggestion: null,
      },
    );
    expect(parsed?.stage).toBe('sync_models');
    expect(parsed?.detail).toContain('2.855 GiB / 6.462 GiB, 44%');
  });
});
