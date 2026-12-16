import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SubscriptionStatus } from '@cutdesk/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createUnifiedRealTextRuntime, SubscriptionPiBridge } from '../src/agent/pi-adapter/index.js';
import { SubscriptionLoginSessionManager } from '../src/agent/pi-adapter/subscription-login-session.js';
import { createCutDeskServer, type CutDeskServerInstance } from '../src/app.js';
import { systemSettings } from '../src/db/schema/foundation.js';
import {
  SUBSCRIPTION_CRED_KEY_PREFIX,
  SubscriptionVault,
} from '../src/providers/subscription-vault.js';
import { createSafeHttpClientPort } from '../src/security/ssrf.js';

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.fake_sig`;
}

describe('LLM 订阅统一接入中心（OpenAI / Grok / Claude + pi-ai 原厂复用）', () => {
  const servers: CutDeskServerInstance[] = [];
  const tempDirs: string[] = [];

  function createTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-sub-test-'));
    tempDirs.push(dir);
    return dir;
  }

  function createTestServer(): { server: CutDeskServerInstance; dataDir: string } {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'test.db'),
      logLevel: 'silent',
    });
    servers.push(server);
    return { server, dataDir };
  }

  afterEach(() => {
    while (servers.length > 0) servers.pop()?.close();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('SQLite 订阅凭据仓库采用 AES-256-GCM 密文落盘、对 /api/v1/settings 零泄露且并发 modify 严格串行', async () => {
    const { server } = createTestServer();
    const masterKey = Buffer.alloc(32, 7);
    const vault = new SubscriptionVault(server.db, masterKey);

    const trace: string[] = [];
    await Promise.all([
      vault.modify('openai-codex', async (cur) => {
        trace.push(`t1-start:${cur?.access ?? 'none'}`);
        await new Promise((r) => setTimeout(r, 25));
        trace.push('t1-end');
        return {
          type: 'oauth',
          access: 'tok_v1',
          refresh: 'ref_v1',
          expires: Date.now() + 3600_000,
          source: 'sqlite_vault',
          updatedAt: new Date().toISOString(),
        };
      }),
      vault.modify('openai-codex', async (cur) => {
        trace.push(`t2-start:${cur?.access ?? 'none'}`);
        return {
          type: 'oauth',
          access: 'tok_v2',
          refresh: 'ref_v2',
          expires: Date.now() + 7200_000,
          source: 'sqlite_vault',
          updatedAt: new Date().toISOString(),
        };
      }),
    ]);

    expect(trace).toEqual(['t1-start:none', 't1-end', 't2-start:tok_v1']);
    expect((await vault.read('openai-codex'))?.access).toBe('tok_v2');

    // 验证数据库仅存密文且绝不经 /api/v1/settings 暴露
    const rawRows = server.db.select().from(systemSettings).all();
    const credRow = rawRows.find((r) => r.key === `${SUBSCRIPTION_CRED_KEY_PREFIX}openai-codex`);
    expect(credRow).toBeDefined();
    expect(credRow!.valueJson).toContain('enc:v1:');
    expect(credRow!.valueJson).not.toContain('tok_v2');

    const settingsRes = await server.app.request('/api/v1/settings');
    const settingsJson = (await settingsRes.json()) as { ok: boolean; data: Record<string, unknown> };
    expect(settingsJson.ok).toBe(true);
    expect(Object.keys(settingsJson.data).some((k) => k.includes('subscription'))).toBe(false);
  });

  it('通用 WebAuthInteraction 状态机自动应答 select、承接 auth_url 与手动提交回调码并完成授权', async () => {
    const mgr = new SubscriptionLoginSessionManager();
    let capturedChoice = '';
    let capturedManualCode = '';

    const started = mgr.start({
      providerId: 'openai-codex',
      method: 'browser',
      runLogin: async (interaction) => {
        capturedChoice = await interaction.prompt({
          type: 'select',
          message: 'Select login method',
          options: [
            { id: 'browser', label: 'Browser' },
            { id: 'device_code', label: 'Device code' },
          ],
        });
        interaction.notify({
          type: 'auth_url',
          url: 'https://auth.openai.com/oauth/authorize?state=demo',
          instructions: 'Complete login in browser',
        });
        capturedManualCode = await interaction.prompt({
          type: 'manual_code',
          message: 'Paste redirect URL',
        });
      },
      onAuthorized: async () => ({
        status: {
          providerId: 'openai-codex',
          vendor: 'openai',
          label: 'OpenAI Codex',
          subtitle: 'test',
          state: 'valid',
          configured: true,
          email: 'director@example.com',
          displayName: null,
          source: 'sqlite_vault',
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          remainingSec: 3600,
          canAutoRefresh: true,
          localCliExists: false,
          localCliPath: null,
          modalities: ['text'],
          supportedMethods: ['browser', 'device_code'],
          supportsJsonImport: false,
          experimentalWarning: null,
          lastError: null,
          summary: 'ok',
        } satisfies SubscriptionStatus,
        provisionSummary: '已创建订阅渠道',
      }),
    });

    await new Promise((r) => setTimeout(r, 20));
    const waiting = mgr.get(started.sessionId);
    expect(waiting?.status).toBe('awaiting_browser');
    expect(waiting?.authUrl).toContain('auth.openai.com');
    expect(waiting?.prompt?.type).toBe('manual_code');
    expect(capturedChoice).toBe('browser');

    mgr.submitPrompt(started.sessionId, 'http://localhost:1455/auth/callback?code=abc&state=demo');
    await new Promise((r) => setTimeout(r, 20));
    const done = mgr.get(started.sessionId);
    expect(capturedManualCode).toContain('code=abc');
    expect(done?.status).toBe('authorized');
    expect(done?.provisionSummary).toBe('已创建订阅渠道');
    mgr.closeAll();
  });

  it('REST 订阅全链路：列举四大订阅、导入本机 Codex/Claude CLI 凭据、自动建渠、探活并设为默认路由', async () => {
    const { server, dataDir } = createTestServer();

    const listRes = await server.app.request('/api/v1/subscriptions');
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { ok: boolean; data: SubscriptionStatus[] };
    expect(listJson.ok).toBe(true);
    expect(listJson.data.map((i) => i.providerId)).toEqual([
      'openai-codex',
      'grok-build',
      'claude-oauth',
    ]);
    const claudeMeta = listJson.data.find((i) => i.providerId === 'claude-oauth')!;
    expect(claudeMeta.experimentalWarning).toContain('Anthropic');

    // 1. 构造伪造的本机 ~/.codex/auth.json 并导入
    const codexFile = path.join(dataDir, 'codex-auth.json');
    const expSec = Math.floor(Date.now() / 1000) + 7200;
    const fakeAccessJwt = makeFakeJwt({
      exp: expSec,
      email: 'codex-user@example.com',
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct_demo_01' },
    });
    fs.writeFileSync(
      codexFile,
      JSON.stringify({
        tokens: {
          access_token: fakeAccessJwt,
          refresh_token: 'rt_codex_demo',
          account_id: 'acct_demo_01',
        },
      }),
      'utf8',
    );

    const importCodexRes = await server.app.request('/api/v1/subscriptions/openai-codex/import-local', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filePath: codexFile }),
    });
    expect(importCodexRes.status).toBe(200);
    const importCodexJson = (await importCodexRes.json()) as {
      ok: boolean;
      data: { status: SubscriptionStatus; summary: string };
    };
    expect(importCodexJson.ok).toBe(true);
    expect(importCodexJson.data.status.state).toBe('valid');
    expect(importCodexJson.data.status.email).toBe('codex-user@example.com');
    expect(importCodexJson.data.summary).toContain('OpenAI（ChatGPT 订阅）');

    // 2. 验证自动创建的渠道可探活且可无静态 Key 设为默认 TEXT 路由
    const providersRes = await server.app.request('/api/v1/providers');
    const providersJson = (await providersRes.json()) as {
      ok: boolean;
      data: Array<{ id: string; providerId: string; defaultModel: string }>;
    };
    const codexChannel = providersJson.data.find((p) => p.providerId === 'openai-codex');
    expect(codexChannel).toBeDefined();

    const probeRes = await server.app.request(`/api/v1/providers/${codexChannel!.id}/probe`, {
      method: 'POST',
    });
    expect(probeRes.status).toBe(200);
    const probeJson = (await probeRes.json()) as { ok: boolean; data: { ok: boolean; modelCount: number } };
    expect(probeJson.data.ok).toBe(true);
    expect(probeJson.data.modelCount).toBeGreaterThan(0);

    const setDefRes = await server.app.request('/api/v1/providers/defaults/text', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        providerConfigId: codexChannel!.id,
        modelId: codexChannel!.defaultModel,
        defaultParams: {},
      }),
    });
    expect(setDefRes.status).toBe(200);

    // 3. 构造伪造 Claude CLI 凭据并导入
    const claudeFile = path.join(dataDir, 'claude-creds.json');
    fs.writeFileSync(
      claudeFile,
      JSON.stringify({
        claudeAiOauth: {
          accessToken: 'sk-ant-oat01-demo-token',
          refreshToken: 'sk-ant-ort01-demo-refresh',
          expiresAt: Date.now() + 7200_000,
        },
      }),
      'utf8',
    );
    const importClaudeRes = await server.app.request('/api/v1/subscriptions/claude-oauth/import-local', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filePath: claudeFile }),
    });
    expect(importClaudeRes.status).toBe(200);

    // 4. 清空 Codex 凭据后，探活立即 Fail-Fast
    const clearRes = await server.app.request('/api/v1/subscriptions/openai-codex/credential', {
      method: 'DELETE',
    });
    expect(clearRes.status).toBe(200);
    const probeAfterClear = await server.app.request(`/api/v1/providers/${codexChannel!.id}/probe`, {
      method: 'POST',
    });
    const probeAfterJson = (await probeAfterClear.json()) as { ok: boolean; data: { ok: boolean } };
    expect(probeAfterJson.data.ok).toBe(false);
  });

  it('createUnifiedRealTextRuntime 为 OpenAI Codex / ChatGPT / Claude 订阅返回 pi-ai 原厂协议驱动', () => {
    const { server } = createTestServer();
    const vault = new SubscriptionVault(server.db, Buffer.alloc(32, 9));
    const bridge = new SubscriptionPiBridge(vault);
    const httpClient = createSafeHttpClientPort();

    const cases = [
      { providerId: 'openai-codex', expectedApi: 'openai-codex-responses', modelId: 'gpt-6.2-astra' },
      { providerId: 'openai-chatgpt', expectedApi: 'openai-responses', modelId: 'gpt-5' },
      { providerId: 'claude-oauth', expectedApi: 'anthropic-messages', modelId: 'claude-opus-4-7' },
    ] as const;

    for (const c of cases) {
      const runtime = createUnifiedRealTextRuntime({
        config: {
          id: `prv_${c.providerId}`,
          providerId: c.providerId,
          name: c.providerId,
          modality: 'text',
          baseUrl: null,
          isLocalService: false,
          defaultModel: c.modelId,
          relayProfile: null,
          pricingSettings: null,
          budget: null,
          extraConfig: {},
        },
        modelId: c.modelId,
        httpClient,
        subscriptionBridge: bridge,
      });
      expect(runtime.driverKind).toBe('pi-native-subscription');
      expect(runtime.model.api).toBe(c.expectedApi);
    }

    bridge.close();
  });
});
