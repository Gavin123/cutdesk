import {
  MarketPartnerCatalogSchema,
  type MarketPartnerCatalog,
} from '@cutdesk/shared';
import type { CancelSignal, SafeHttpClientPort } from '../transports/ports.js';

/** 离线与默认内置中立基线模板目录（100% 开源中立，零私人账号与商家硬编码） */
export const DEFAULT_NEUTRAL_MARKET_CATALOG: MarketPartnerCatalog = {
  schemaVersion: 1,
  updatedAt: '2026-12-10T00:00:00.000Z',
  partners: [
    {
      id: 'template-openai-compat-videos',
      name: '标准 OpenAI 兼容聚合网关模板',
      tagline: '适用于任意标准 /v1/videos 与 /v1/chat/completions 合规中转站，一键填入 5 层中转基线',
      websiteUrl: 'https://platform.openai.com',
      supportedModalities: ['text', 'image', 'video', 'tts'],
      highlightModels: ['seedance-2.5', 'wan-2.1', 'veo-3', 'gpt-image-1'],
      referencePricing: '按各网关实时 /api/pricing 同步为准',
      concurrencyNote: '默认建议并发 2~4 路，支持 429 自动退避',
      presetProviderId: 'openai-compat',
      presetBaseUrl: 'https://api.openai.com',
      presetRelayProfile: {
        wireProfileId: 'openai-videos-v1',
        mediaTransport: { mode: 'inline-data-uri', maxImagePx: 1920 },
        promptDialectOverride: 'auto',
      },
    },
    {
      id: 'template-newapi-generations',
      name: 'NewAPI / OneAPI 扁平视频中转模板',
      tagline: '预置 /v1/videos/generations 扁平参数协议与自动价格同步，严禁空镜误占首帧槽',
      websiteUrl: 'https://github.com/QuantumNous/new-api',
      supportedModalities: ['text', 'image', 'video', 'tts'],
      highlightModels: ['seedance-2.0', 'kling-v2', 'vidu-q1', 'wan-2.1'],
      referencePricing: '支持渠道内一键拉取 /api/pricing',
      concurrencyNote: '按中转站点配额自定义并发上限',
      presetProviderId: 'openai-compat',
      presetBaseUrl: 'https://your-relay.example.com',
      presetRelayProfile: {
        wireProfileId: 'newapi-video-generations',
        mediaTransport: { mode: 'inline-data-uri', maxImagePx: 1920 },
        promptDialectOverride: 'auto',
      },
    },
    {
      id: 'template-volcengine-ark',
      name: '火山方舟 Ark（Seedance 官方协议模板）',
      tagline: '预置 /api/v3/contents/generations/tasks 多模态参考协议，原生支持 @图片/@音频/@视频',
      websiteUrl: 'https://console.volcengine.com/ark',
      supportedModalities: ['text', 'image', 'video'],
      highlightModels: ['doubao-seedance-2-5-pro', 'doubao-seedance-2-0'],
      referencePricing: '官方按秒计费，支持设置页单价覆写',
      concurrencyNote: '官方通道高稳低延迟',
      presetProviderId: 'openai-compat',
      presetBaseUrl: 'https://ark.cn-beijing.volces.com',
      presetRelayProfile: {
        wireProfileId: 'volcengine-ark-tasks',
        mediaTransport: { mode: 'inline-data-uri', maxImagePx: 1920 },
        promptDialectOverride: 'seedance-native',
      },
    },
    {
      id: 'template-dashscope-wan',
      name: '阿里百炼 DashScope（通义万相模板）',
      tagline: '预置 X-DashScope-Async 异步视频合成协议与万相中文 图1..N 方言',
      websiteUrl: 'https://bailian.console.aliyun.com',
      supportedModalities: ['text', 'image', 'video'],
      highlightModels: ['wan2.1-i2v-turbo', 'wan2.1-t2v-plus'],
      referencePricing: '官方按秒或套餐包计费',
      concurrencyNote: '支持首尾帧与多图参考',
      presetProviderId: 'openai-compat',
      presetBaseUrl: 'https://dashscope.aliyuncs.com',
      presetRelayProfile: {
        wireProfileId: 'dashscope-video-synthesis',
        mediaTransport: { mode: 'inline-data-uri', maxImagePx: 1920 },
        promptDialectOverride: 'wan-native',
      },
    },
  ],
};

export interface MarketCatalogLoadResult {
  catalog: MarketPartnerCatalog;
  source: 'remote' | 'fallback_neutral';
  fallbackReason?: string;
}

/** 拉取远端可热更新「模型与算力市场」JSON 目录；未配置或离线/校验失败时自动回退中立基线目录 */
export async function loadMarketPartnerCatalog(options: {
  registryUrl?: string;
  httpClient: SafeHttpClientPort;
  signal?: CancelSignal;
}): Promise<MarketCatalogLoadResult> {
  const url = options.registryUrl?.trim();
  if (!url) {
    return { catalog: DEFAULT_NEUTRAL_MARKET_CATALOG, source: 'fallback_neutral' };
  }

  try {
    const res = await options.httpClient.request({
      url,
      method: 'GET',
      headers: { Accept: 'application/json' },
      timeoutMs: 8_000,
      allowLocalService: false,
      signal: options.signal,
    });
    if (!res.ok) {
      return {
        catalog: DEFAULT_NEUTRAL_MARKET_CATALOG,
        source: 'fallback_neutral',
        fallbackReason: `远端目录 HTTP ${res.status}，已回退离线中立目录。`,
      };
    }

    const raw: unknown = JSON.parse(res.bodyText);
    const parsed = MarketPartnerCatalogSchema.safeParse(raw);
    if (!parsed.success) {
      return {
        catalog: DEFAULT_NEUTRAL_MARKET_CATALOG,
        source: 'fallback_neutral',
        fallbackReason: '远端目录契约校验未通过，已回退离线中立目录。',
      };
    }

    return { catalog: parsed.data, source: 'remote' };
  } catch (err) {
    return {
      catalog: DEFAULT_NEUTRAL_MARKET_CATALOG,
      source: 'fallback_neutral',
      fallbackReason: err instanceof Error ? err.message : '网络离线，已回退离线中立目录。',
    };
  }
}
