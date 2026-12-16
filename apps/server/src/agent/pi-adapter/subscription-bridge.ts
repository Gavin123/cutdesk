import crypto from 'node:crypto';
import type {
  SubscriptionLoginMethod,
  SubscriptionLoginSession,
  SubscriptionProviderId,
  SubscriptionStatus,
} from '@cutdesk/shared';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import {
  createModels,
  type Api,
  type Credential,
  type CredentialInfo,
  type CredentialStore,
  type Model,
  type MutableModels,
  type OAuthCredential,
  type SimpleStreamOptions,
} from '@earendil-works/pi-ai';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { xaiProvider } from '@earendil-works/pi-ai/providers/xai';
import {
  extractAccountInfoFromToken,
  redactSubscriptionSecrets,
  type StoredSubscriptionCredential,
  type SubscriptionVault,
} from '../../providers/subscription-vault.js';
import type { ReasoningEffortLevel } from './reasoning-effort.js';
import { SubscriptionLoginSessionManager } from './subscription-login-session.js';

export type PiManagedSubscriptionId = 'openai-codex' | 'openai-chatgpt' | 'claude-oauth';

export interface SubscriptionCatalogModel {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  supportsVision: boolean;
}

const PI_PROVIDER_ID_MAP: Readonly<Record<SubscriptionProviderId, string>> = {
  'openai-codex': 'openai-codex',
  'openai-chatgpt': 'openai',
  'claude-oauth': 'anthropic',
  'grok-build': 'xai',
};

const REVERSE_PROVIDER_ID_MAP: Readonly<Record<string, SubscriptionProviderId>> = {
  'openai-codex': 'openai-codex',
  openai: 'openai-chatgpt',
  anthropic: 'claude-oauth',
  xai: 'grok-build',
};

export function isPiNativeSubscriptionProvider(id: string): id is PiManagedSubscriptionId {
  return id === 'openai-codex' || id === 'openai-chatgpt' || id === 'claude-oauth';
}

function toPiOAuthCredential(stored: StoredSubscriptionCredential): OAuthCredential {
  return {
    ...(stored.extra ?? {}),
    type: 'oauth',
    access: stored.access,
    refresh: stored.refresh,
    expires: stored.expires,
  };
}

function fromPiOAuthCredential(
  cred: OAuthCredential,
  prev?: StoredSubscriptionCredential,
): StoredSubscriptionCredential {
  const { type: _t, access, refresh, expires, ...rest } = cred;
  const claims = extractAccountInfoFromToken(access);
  const extraKeys = Object.keys(rest);
  return {
    type: 'oauth',
    access,
    refresh,
    expires,
    source: prev?.source ?? 'sqlite_vault',
    ...(claims.email ?? prev?.email ? { email: claims.email ?? prev?.email } : {}),
    ...(claims.displayName ?? prev?.displayName ? { displayName: claims.displayName ?? prev?.displayName } : {}),
    ...(extraKeys.length > 0 ? { extra: rest } : prev?.extra ? { extra: prev.extra } : {}),
    updatedAt: new Date().toISOString(),
  };
}

function mapReasoningLevel(effort: ReasoningEffortLevel | undefined): SimpleStreamOptions['reasoning'] {
  if (!effort || effort === 'off') return undefined;
  return effort;
}

/** 唯一接触 @earendil-works/pi-ai 原厂 OAuth 与 Models 协议栈的防腐桥接器 */
export class SubscriptionPiBridge {
  private readonly models: MutableModels;
  private readonly credentialStore: CredentialStore;
  private readonly loginSessions = new SubscriptionLoginSessionManager();
  private readonly deviceId = crypto.randomUUID();

  constructor(private readonly vault: SubscriptionVault) {
    this.credentialStore = {
      read: async (piId) => {
        const subId = REVERSE_PROVIDER_ID_MAP[piId];
        if (!subId) return undefined;
        const stored = await this.vault.read(subId);
        return stored ? toPiOAuthCredential(stored) : undefined;
      },
      list: async (): Promise<readonly CredentialInfo[]> => {
        return this.vault.listProviderIdsSync().map((subId) => ({
          providerId: PI_PROVIDER_ID_MAP[subId],
          type: 'oauth' as const,
        }));
      },
      modify: async (piId, fn) => {
        const subId = REVERSE_PROVIDER_ID_MAP[piId];
        if (!subId) return undefined;
        const saved = await this.vault.modify(subId, async (current) => {
          const next = await fn(current ? toPiOAuthCredential(current) : undefined);
          if (!next) return undefined;
          if (next.type !== 'oauth') return current;
          return fromPiOAuthCredential(next, current);
        });
        return saved ? toPiOAuthCredential(saved) : undefined;
      },
      delete: async (piId) => {
        const subId = REVERSE_PROVIDER_ID_MAP[piId];
        if (subId) await this.vault.delete(subId);
      },
    };

    // 空环境 AuthContext 确保订阅运行时严格读取受控 SQLite 保险箱，不意外串读宿主机环境变量 Key
    this.models = createModels({
      credentials: this.credentialStore,
      authContext: {
        env: async () => undefined,
        fileExists: async () => false,
      },
    });
    this.models.setProvider(openaiCodexProvider());
    this.models.setProvider(openaiProvider());
    this.models.setProvider(anthropicProvider());
    this.models.setProvider(xaiProvider());
  }

  /** 暴露受控 SQLite 订阅保险箱凭据存储供 ModelRuntime 复用 */
  getCredentialStore(): CredentialStore {
    return this.credentialStore;
  }

  /** 将原厂 OAuth 订阅提供方挂载至目标 ModelRuntime（自动续期并隔离宿主机凭据） */
  attachToModelRuntime(runtime: ModelRuntime): void {
    runtime.registerNativeProvider(openaiCodexProvider());
    runtime.registerNativeProvider(openaiProvider());
    runtime.registerNativeProvider(anthropicProvider());
    runtime.registerNativeProvider(xaiProvider());
  }

  /** 读取 pi-ai 原厂实时模型目录（零硬编码模型清单漂移） */
  getCatalogModels(providerId: SubscriptionProviderId): SubscriptionCatalogModel[] {
    const piId = PI_PROVIDER_ID_MAP[providerId];
    return this.models.getModels(piId).map((m) => ({
      id: m.id,
      name: m.name || m.id,
      contextWindow: m.contextWindow,
      maxTokens: m.maxTokens,
      reasoning: m.reasoning,
      supportsVision: m.input.includes('image'),
    }));
  }

  /** 按 CutDesk providerId + modelId 解析原厂 pi-ai Model 对象（允许自定义覆盖模型 ID） */
  resolvePiModel(providerId: PiManagedSubscriptionId, modelId: string): Model<Api> {
    const piId = PI_PROVIDER_ID_MAP[providerId];
    const exact = this.models.getModel(piId, modelId);
    if (exact) return exact;
    const fallback = this.models.getModels(piId)[0];
    if (!fallback) {
      throw new Error(`订阅提供方 "${providerId}" 在 pi-ai 注册表中无可用模型。`);
    }
    return { ...fallback, id: modelId, name: modelId };
  }

  /** 构造直接委托 pi-ai Models.streamSimple 的原生订阅 StreamFn（自动锁刷新 + Responses/Messages 协议） */
  createNativeStreamFn(
    providerId: PiManagedSubscriptionId,
    modelId: string,
    opts?: { reasoningEffort?: ReasoningEffortLevel },
  ): { model: Model<Api>; streamFn: StreamFn } {
    const resolvedModel = this.resolvePiModel(providerId, modelId);
    const reasoning = mapReasoningLevel(opts?.reasoningEffort);
    const streamFn: StreamFn = (model, context, streamOpts) => {
      const target = model.provider === resolvedModel.provider ? model : resolvedModel;
      return this.models.streamSimple(target, context, {
        ...streamOpts,
        ...(reasoning ? { reasoning } : {}),
      });
    };
    return { model: resolvedModel, streamFn };
  }

  /** 校验并按需自动刷新订阅凭据（直接复用 pi-ai Models.getAuth 带锁续期） */
  async ensureValidAuth(
    providerId: SubscriptionProviderId,
    opts?: { forceRefresh?: boolean },
  ): Promise<{ ok: boolean; source?: string; error?: string }> {
    const piId = PI_PROVIDER_ID_MAP[providerId];
    try {
      if (opts?.forceRefresh) {
        await this.vault.modify(providerId, async (cur) =>
          cur && cur.refresh ? { ...cur, expires: 0 } : cur,
        );
      }
      const res = await this.models.getAuth(piId);
      if (!res) return { ok: false, error: '尚未完成该订阅提供方的 OAuth 登录。' };
      return { ok: true, source: res.source };
    } catch (err) {
      return {
        ok: false,
        error: redactSubscriptionSecrets(err instanceof Error ? err.message : '订阅令牌校验或刷新失败'),
      };
    }
  }

  /** 启动原厂 pi-ai OAuth 登录会话，授权完成后触发回调自动建渠 */
  startLoginSession(params: {
    providerId: SubscriptionProviderId;
    method?: SubscriptionLoginMethod;
    onAuthorized: () => Promise<{ status: SubscriptionStatus; provisionSummary: string }>;
  }): SubscriptionLoginSession {
    const piId = PI_PROVIDER_ID_MAP[params.providerId];
    return this.loginSessions.start({
      providerId: params.providerId,
      method: params.method,
      runLogin: async (interaction) => {
        await this.models.login(piId, 'oauth', interaction, {
          agentName: 'CutDesk',
          getDeviceId: () => this.deviceId,
        });
      },
      onAuthorized: params.onAuthorized,
    });
  }

  getLoginSession(sessionId: string): SubscriptionLoginSession | null {
    return this.loginSessions.get(sessionId);
  }

  submitLoginPrompt(sessionId: string, value: string): SubscriptionLoginSession | null {
    return this.loginSessions.submitPrompt(sessionId, value);
  }

  cancelLoginSession(sessionId: string): boolean {
    return this.loginSessions.cancel(sessionId);
  }

  close(): void {
    this.loginSessions.closeAll();
  }
}

export type { Credential };
