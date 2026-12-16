import fs from 'node:fs';
import type {
  Modality,
  SubscriptionAuthState,
  SubscriptionLoginMethod,
  SubscriptionProviderId,
  SubscriptionStatus,
} from '@cutdesk/shared';
import type { GrokAuthStatus } from './grok-build-auth.js';
import { getLocalCliAuthPath, type StoredSubscriptionCredential } from './subscription-vault.js';

export interface SubscriptionMeta {
  providerId: SubscriptionProviderId;
  vendor: 'openai' | 'xai' | 'anthropic';
  label: string;
  subtitle: string;
  channelName: string;
  baseUrl: string;
  modalities: Modality[];
  supportedMethods: SubscriptionLoginMethod[];
  supportsJsonImport: boolean;
  experimentalWarning: string | null;
}

export const SUBSCRIPTION_CATALOG: Readonly<Record<SubscriptionProviderId, SubscriptionMeta>> = {
  'openai-codex': {
    providerId: 'openai-codex',
    vendor: 'openai',
    label: 'OpenAI（ChatGPT 订阅）',
    subtitle: '浏览器 OAuth、设备码或导入 ~/.codex/auth.json 一站接入 Plus/Pro 额度',
    channelName: 'OpenAI（ChatGPT 订阅）',
    baseUrl: 'https://chatgpt.com/backend-api',
    modalities: ['text'],
    supportedMethods: ['browser', 'device_code'],
    supportsJsonImport: false,
    experimentalWarning: null,
  },
  'openai-chatgpt': {
    providerId: 'openai-chatgpt',
    vendor: 'openai',
    label: 'OpenAI ChatGPT（直连 Responses）',
    subtitle: '通过 Sign in with ChatGPT 动态注册客户端，直连 api.openai.com/v1 Responses API',
    channelName: 'OpenAI ChatGPT（Responses 订阅）',
    baseUrl: 'https://api.openai.com/v1',
    modalities: ['text'],
    supportedMethods: ['browser'],
    supportsJsonImport: false,
    experimentalWarning: null,
  },
  'grok-build': {
    providerId: 'grok-build',
    vendor: 'xai',
    label: 'xAI SuperGrok（文 / 图 / 视三模态）',
    subtitle: 'SuperGrok 设备码登录或导入 ~/.grok/auth.json，一键打通文本、生图与视频三模态',
    channelName: 'Grok Build（SuperGrok 文本）',
    baseUrl: 'https://api.x.ai/v1',
    modalities: ['text', 'image', 'video'],
    supportedMethods: ['device_code'],
    supportsJsonImport: true,
    experimentalWarning: null,
  },
  'claude-oauth': {
    providerId: 'claude-oauth',
    vendor: 'anthropic',
    label: 'Anthropic Claude（Pro/Max 订阅）',
    subtitle: '复用 pi-ai 原厂 Anthropic OAuth 与原生 Messages 协议，支持浏览器回调、复制授权码或导入本机凭据',
    channelName: 'Anthropic Claude（Pro/Max 订阅）',
    baseUrl: 'https://api.anthropic.com',
    modalities: ['text'],
    supportedMethods: ['browser', 'copy_code'],
    supportsJsonImport: false,
    experimentalWarning:
      '受 Anthropic 第三方订阅使用政策限制，消费级 Pro/Max OAuth 令牌可能被服务端拦截或触发账号风控；生产建议优先使用 Anthropic 官方 API Key 或本地 CLIProxyAPI 代理接入。',
  },
};

const REFRESH_MARGIN_MS = 120_000;

function mapGrokSource(source: string | null): SubscriptionStatus['source'] {
  if (source === 'vault') return 'legacy_grok_vault';
  if (source === 'grok_cli') return 'local_cli';
  if (source === 'custom_file') return 'custom_file';
  if (source === 'inline_json') return 'inline_json';
  return null;
}

/** 将 Grok Build 现有状态投影为统一 SubscriptionStatus 契约 */
export function buildGrokSubscriptionStatus(g: GrokAuthStatus): SubscriptionStatus {
  const meta = SUBSCRIPTION_CATALOG['grok-build'];
  return {
    providerId: 'grok-build',
    vendor: meta.vendor,
    label: meta.label,
    subtitle: meta.subtitle,
    state: g.state,
    configured: g.configured,
    email: g.email,
    displayName: g.displayName,
    source: mapGrokSource(g.source),
    expiresAt: g.expiresAt,
    remainingSec: g.remainingSec,
    canAutoRefresh: g.canAutoRefresh,
    localCliExists: g.localCliExists,
    localCliPath: g.localCliPath,
    modalities: meta.modalities,
    supportedMethods: meta.supportedMethods,
    supportsJsonImport: meta.supportsJsonImport,
    experimentalWarning: meta.experimentalWarning,
    lastError: g.lastError,
    summary: g.summary,
  };
}

/** 将 SQLite 加密保险箱中的订阅凭据投影为脱敏 SubscriptionStatus 快照 */
export function buildVaultSubscriptionStatus(
  providerId: SubscriptionProviderId,
  cred: StoredSubscriptionCredential | undefined,
  lastError: string | null,
): SubscriptionStatus {
  const meta = SUBSCRIPTION_CATALOG[providerId];
  const cliPath = getLocalCliAuthPath(providerId);
  const localCliExists = Boolean(cliPath && fs.existsSync(cliPath));

  if (!cred) {
    return {
      providerId,
      vendor: meta.vendor,
      label: meta.label,
      subtitle: meta.subtitle,
      state: 'unconfigured',
      configured: false,
      email: null,
      displayName: null,
      source: null,
      expiresAt: null,
      remainingSec: null,
      canAutoRefresh: false,
      localCliExists,
      localCliPath: cliPath,
      modalities: meta.modalities,
      supportedMethods: meta.supportedMethods,
      supportsJsonImport: meta.supportsJsonImport,
      experimentalWarning: meta.experimentalWarning,
      lastError,
      summary: localCliExists
        ? `检测到本机 CLI 凭据（${cliPath}），可一键导入或直接发起 OAuth 登录。`
        : `尚未配置 ${meta.label} 订阅凭据，请点击登录授权。`,
    };
  }

  const now = Date.now();
  const remainingSec = Math.floor((cred.expires - now) / 1000);
  const canAutoRefresh = Boolean(cred.refresh);
  let state: SubscriptionAuthState = 'valid';
  if (cred.expires <= now) {
    state = canAutoRefresh ? 'needs_refresh' : 'expired';
  } else if (cred.expires - now <= REFRESH_MARGIN_MS) {
    state = canAutoRefresh ? 'needs_refresh' : 'valid';
  }

  const who = cred.email ?? cred.displayName ?? meta.label;
  const summary =
    state === 'valid'
      ? `已授权（${who}），运行就绪。`
      : state === 'needs_refresh'
        ? `已授权（${who}），令牌即将到期，将在调用时自动刷新。`
        : '凭据已过期且无 refresh_token，请重新授权登录。';

  return {
    providerId,
    vendor: meta.vendor,
    label: meta.label,
    subtitle: meta.subtitle,
    state,
    configured: true,
    email: cred.email ?? null,
    displayName: cred.displayName ?? null,
    source: cred.source,
    expiresAt: new Date(cred.expires).toISOString(),
    remainingSec,
    canAutoRefresh,
    localCliExists,
    localCliPath: cliPath,
    modalities: meta.modalities,
    supportedMethods: meta.supportedMethods,
    supportsJsonImport: meta.supportsJsonImport,
    experimentalWarning: meta.experimentalWarning,
    lastError,
    summary,
  };
}
