import fs from 'node:fs';
import {
  ProviderError,
  type DiscoveredModelSpec,
  type ProbeResult,
  type SafeHttpClientPort,
  type SubscriptionAuthPort,
} from '@cutdesk/providers';
import {
  ID_PREFIXES,
  PUBLIC_SUBSCRIPTION_PROVIDER_IDS,
  type SubscriptionLoginMethod,
  type SubscriptionLoginSession,
  type SubscriptionProviderId,
  type SubscriptionStatus,
} from '@cutdesk/shared';
import { and, eq } from 'drizzle-orm';
import type { SubscriptionPiBridge } from '../agent/pi-adapter/index.js';
import { createEntityId, type CutDeskDb } from '../db/client.js';
import { providerConfigs } from '../db/schema/foundation.js';
import {
  cancelGrokDeviceAuth,
  clearGrokVault,
  getGrokAccessToken,
  getGrokAuthStatus,
  importGrokAuthToVault,
  pollGrokDeviceAuth,
  startGrokDeviceAuth,
} from './grok-build-auth.js';
import { provisionGrokBuildChannels } from './grok-build-provision.js';
import {
  buildGrokSubscriptionStatus,
  buildVaultSubscriptionStatus,
  SUBSCRIPTION_CATALOG,
} from './subscription-catalog.js';
import {
  getLocalCliAuthPath,
  parseLocalCliCredential,
  readLocalCliJsonSafe,
  redactSubscriptionSecrets,
  type SubscriptionVault,
} from './subscription-vault.js';

/** 统一管理 OpenAI / Grok / Claude 订阅状态、OAuth 登录会话、续期探测与自动建渠 */
export class SubscriptionService {
  private readonly lastErrors = new Map<SubscriptionProviderId, string>();
  private readonly grokDeviceSessions = new Map<string, SubscriptionLoginSession>();

  constructor(
    private readonly deps: {
      db: CutDeskDb;
      dataDir: string;
      httpClient: SafeHttpClientPort;
      vault: SubscriptionVault;
      bridge: SubscriptionPiBridge;
    },
  ) {}

  listStatuses(): SubscriptionStatus[] {
    return PUBLIC_SUBSCRIPTION_PROVIDER_IDS.map((id) => this.getStatus(id));
  }

  getStatus(providerId: SubscriptionProviderId): SubscriptionStatus {
    if (providerId === 'grok-build') {
      return buildGrokSubscriptionStatus(getGrokAuthStatus(this.deps.dataDir));
    }
    return buildVaultSubscriptionStatus(
      providerId,
      this.deps.vault.readSync(providerId),
      this.lastErrors.get(providerId) ?? null,
    );
  }

  /** 启动统一登录会话（OpenAI/Claude 走 pi-ai 原厂 OAuth，Grok 复用既有设备码流） */
  async startLogin(
    providerId: SubscriptionProviderId,
    method?: SubscriptionLoginMethod,
  ): Promise<SubscriptionLoginSession> {
    if (providerId === 'grok-build') {
      const started = await startGrokDeviceAuth(this.deps.httpClient);
      const session: SubscriptionLoginSession = {
        sessionId: started.sessionId,
        providerId: 'grok-build',
        method: 'device_code',
        status: 'awaiting_device_code',
        authUrl: started.verificationUriComplete,
        instructions: '请在浏览器打开授权链接并确认设备码。',
        userCode: started.userCode,
        verificationUri: started.verificationUri,
        expiresAt: started.expiresAt,
        prompt: null,
        progressMessage: '等待 SuperGrok 浏览器确认授权...',
        error: null,
        subscriptionStatus: null,
        provisionSummary: null,
      };
      this.grokDeviceSessions.set(session.sessionId, session);
      return { ...session };
    }

    return this.deps.bridge.startLoginSession({
      providerId,
      method,
      onAuthorized: async () => {
        this.lastErrors.delete(providerId);
        const prov = await this.provisionChannels(providerId);
        return { status: this.getStatus(providerId), provisionSummary: prov.summary };
      },
    });
  }

  async pollSession(sessionId: string): Promise<SubscriptionLoginSession | null> {
    const grokSession = this.grokDeviceSessions.get(sessionId);
    if (grokSession) {
      if (grokSession.status === 'authorized' || grokSession.status === 'failed' || grokSession.status === 'cancelled') {
        return { ...grokSession };
      }
      const res = await pollGrokDeviceAuth(this.deps.dataDir, this.deps.httpClient, sessionId);
      if (res.status === 'authorized') {
        const prov = await this.provisionChannels('grok-build');
        grokSession.status = 'authorized';
        grokSession.progressMessage = 'SuperGrok 授权成功并已同步三模态渠道。';
        grokSession.subscriptionStatus = this.getStatus('grok-build');
        grokSession.provisionSummary = prov.summary;
      } else if (res.status === 'pending') {
        grokSession.progressMessage = res.message;
      } else {
        grokSession.status = 'failed';
        grokSession.error = res.message;
      }
      return { ...grokSession };
    }

    return this.deps.bridge.getLoginSession(sessionId);
  }

  submitPrompt(sessionId: string, value: string): SubscriptionLoginSession | null {
    return this.deps.bridge.submitLoginPrompt(sessionId, value);
  }

  cancelSession(sessionId: string): boolean {
    const grokSession = this.grokDeviceSessions.get(sessionId);
    if (grokSession) {
      grokSession.status = 'cancelled';
      return cancelGrokDeviceAuth(sessionId);
    }
    return this.deps.bridge.cancelLoginSession(sessionId);
  }

  /** 导入本机官方 CLI 凭据文件（~/.codex/auth.json / ~/.claude/.credentials.json / ~/.grok/auth.json） */
  async importLocalCli(
    providerId: SubscriptionProviderId,
    opts?: { filePath?: string; verifyAndRefresh?: boolean },
  ): Promise<{ status: SubscriptionStatus; summary: string }> {
    if (providerId === 'grok-build') {
      await importGrokAuthToVault({
        dataDir: this.deps.dataDir,
        httpClient: this.deps.httpClient,
        filePath: opts?.filePath,
        verifyAndRefresh: opts?.verifyAndRefresh,
      });
      const prov = await this.provisionChannels('grok-build');
      return { status: this.getStatus('grok-build'), summary: prov.summary };
    }

    const targetPath = opts?.filePath?.trim() || getLocalCliAuthPath(providerId);
    if (!targetPath) {
      throw new ProviderError('VALIDATION_ERROR', `${SUBSCRIPTION_CATALOG[providerId].label} 不支持本机 CLI 文件导入，请直接点击浏览器 OAuth 登录。`);
    }
    if (!fs.existsSync(targetPath)) {
      throw new ProviderError('VALIDATION_ERROR', `未找到本机 CLI 凭据文件：${targetPath}`);
    }
    const cred = parseLocalCliCredential(
      providerId,
      readLocalCliJsonSafe(targetPath),
      opts?.filePath ? 'custom_file' : 'local_cli',
    );
    this.deps.vault.writeSync(providerId, cred);
    this.lastErrors.delete(providerId);
    if (opts?.verifyAndRefresh) {
      const check = await this.deps.bridge.ensureValidAuth(providerId);
      if (!check.ok) throw new ProviderError('PROVIDER_AUTH_FAILED', check.error ?? '导入凭据校验失败。');
    }
    const prov = await this.provisionChannels(providerId);
    return { status: this.getStatus(providerId), summary: prov.summary };
  }

  /** 支持 JSON 原文粘贴导入（Grok 与其它支持格式统一收口） */
  async importRawJson(
    providerId: SubscriptionProviderId,
    rawJson: string | Record<string, unknown>,
  ): Promise<{ status: SubscriptionStatus; summary: string }> {
    if (providerId === 'grok-build') {
      await importGrokAuthToVault({ dataDir: this.deps.dataDir, httpClient: this.deps.httpClient, rawJson });
      const prov = await this.provisionChannels('grok-build');
      return { status: this.getStatus('grok-build'), summary: prov.summary };
    }
    const parsed = typeof rawJson === 'string' ? (JSON.parse(rawJson) as unknown) : rawJson;
    this.deps.vault.writeSync(providerId, parseLocalCliCredential(providerId, parsed, 'inline_json'));
    this.lastErrors.delete(providerId);
    const prov = await this.provisionChannels(providerId);
    return { status: this.getStatus(providerId), summary: prov.summary };
  }

  /** 强制刷新订阅令牌并同步对应模型渠道 */
  async refreshAndProbe(providerId: SubscriptionProviderId): Promise<{
    status: SubscriptionStatus;
    probeOk: boolean;
    modelCount: number;
    summary: string;
  }> {
    if (providerId === 'grok-build') {
      await getGrokAccessToken(this.deps.dataDir, this.deps.httpClient, undefined, { forceRefresh: true });
      const prov = await this.provisionChannels('grok-build');
      return { status: this.getStatus('grok-build'), probeOk: true, modelCount: prov.modelCount, summary: prov.summary };
    }

    const authRes = await this.deps.bridge.ensureValidAuth(providerId, { forceRefresh: true });
    if (!authRes.ok) {
      this.lastErrors.set(providerId, authRes.error ?? '刷新失败');
      throw new ProviderError('PROVIDER_AUTH_FAILED', authRes.error ?? '订阅令牌刷新失败。');
    }
    this.lastErrors.delete(providerId);
    const prov = await this.provisionChannels(providerId);
    return { status: this.getStatus(providerId), probeOk: true, modelCount: prov.modelCount, summary: prov.summary };
  }

  /** 幂等建齐订阅对应的 provider_configs 渠道记录 */
  async provisionChannels(providerId: SubscriptionProviderId): Promise<{ modelCount: number; summary: string }> {
    if (providerId === 'grok-build') {
      const res = await provisionGrokBuildChannels({
        db: this.deps.db,
        dataDir: this.deps.dataDir,
        httpClient: this.deps.httpClient,
      });
      return { modelCount: res.discoveredCount || res.channels.text.availableModels.length, summary: res.summary };
    }

    const meta = SUBSCRIPTION_CATALOG[providerId];
    const modelIds = this.deps.bridge.getCatalogModels(providerId).map((m) => m.id);
    const preferredDefault = modelIds[0] ?? '';
    const now = new Date().toISOString();
    const existing = this.deps.db
      .select()
      .from(providerConfigs)
      .where(and(eq(providerConfigs.providerId, providerId), eq(providerConfigs.modality, 'text')))
      .get();

    if (existing) {
      const prevExtra = JSON.parse(existing.extraConfigJson) as Record<string, unknown>;
      const nextDefault = existing.defaultModel?.trim() || preferredDefault;
      const extraConfigJson = JSON.stringify({
        ...prevExtra,
        managedBy: `subscription:${providerId}`,
        availableModels: modelIds,
        syncedAt: now,
      });
      this.deps.db
        .update(providerConfigs)
        .set({ baseUrl: existing.baseUrl?.trim() || meta.baseUrl, defaultModel: nextDefault, enabled: true, extraConfigJson, updatedAt: now })
        .where(eq(providerConfigs.id, existing.id))
        .run();
      return {
        modelCount: modelIds.length,
        summary: `已更新「${existing.name}」订阅文本渠道（默认模型 ${nextDefault}，共 ${modelIds.length} 款原厂目录模型）。`,
      };
    }

    const id = createEntityId(ID_PREFIXES.providerConfig);
    this.deps.db
      .insert(providerConfigs)
      .values({
        id,
        providerId,
        name: meta.channelName,
        modality: 'text',
        baseUrl: meta.baseUrl,
        encryptedApiKey: null,
        isLocalService: false,
        defaultModel: preferredDefault,
        enabled: true,
        concurrencyLimit: 3,
        extraConfigJson: JSON.stringify({ managedBy: `subscription:${providerId}`, availableModels: modelIds, syncedAt: now }),
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return {
      modelCount: modelIds.length,
      summary: `已自动创建「${meta.channelName}」（默认模型 ${preferredDefault}，共 ${modelIds.length} 款原厂目录模型）。`,
    };
  }

  async clearCredential(providerId: SubscriptionProviderId): Promise<{ cleared: boolean; status: SubscriptionStatus }> {
    this.lastErrors.delete(providerId);
    if (providerId === 'grok-build') {
      const res = clearGrokVault(this.deps.dataDir);
      return { cleared: res.cleared, status: this.getStatus('grok-build') };
    }
    const cleared = await this.deps.vault.delete(providerId);
    return { cleared, status: this.getStatus(providerId) };
  }

  /** 生成注入 ProviderContext 的纯端口对象，供 /api/v1/providers/:id/probe 与 /models 复用 */
  createProviderAuthPort(): SubscriptionAuthPort {
    return {
      probe: async (rawId: string): Promise<ProbeResult> => {
        const start = Date.now();
        const providerId = rawId as SubscriptionProviderId;
        const authRes = await this.deps.bridge.ensureValidAuth(providerId);
        const models = this.deps.bridge.getCatalogModels(providerId);
        if (!authRes.ok) {
          return {
            ok: false,
            latencyMs: Date.now() - start,
            errorCode: 'PROVIDER_AUTH_FAILED',
            message: redactSubscriptionSecrets(authRes.error ?? '订阅凭据未就绪，请先前往「LLM 订阅中心」完成授权。'),
          };
        }
        return {
          ok: true,
          latencyMs: Date.now() - start,
          modelCount: models.length,
          message: `订阅凭据有效（${authRes.source ?? 'OAuth'}），已就绪 ${models.length} 款原厂模型。`,
        };
      },
      listModels: async (rawId: string): Promise<DiscoveredModelSpec[]> => {
        const providerId = rawId as SubscriptionProviderId;
        return this.deps.bridge.getCatalogModels(providerId).map((m) => ({
          modelId: m.id,
          displayName: m.name,
          modality: 'text',
          description: `${m.reasoning ? '支持推理 · ' : ''}${m.supportsVision ? '支持视觉 · ' : ''}上下文 ${Math.round(m.contextWindow / 1000)}K`,
        }));
      },
    };
  }
}
