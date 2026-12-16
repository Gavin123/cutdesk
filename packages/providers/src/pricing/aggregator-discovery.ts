import type { Modality } from '@cutdesk/shared';
import { resolveVideoCapabilities } from '../capabilities/resolver.js';
import type { DiscoveredModelSpec, ProviderContext } from '../types.js';
import { joinBaseUrl, stripTrailingApiVersion } from '../wire-profiles/openai-videos-v1.js';

/** 根据模型 ID 与可选标签粗推断模态归属（仅用于聚合中转站自动发现展示） */
export function inferModelModality(modelId: string, fallback: Modality): Modality {
  const lower = modelId.toLowerCase();
  if (/(seedance|wanx?|sora|kling|veo|vidu|hailuo|luma|ray-?2|video-01|runway|pika)/.test(lower)) {
    return 'video';
  }
  if (/(tts|speech|fish-audio|eleven|kokoro|cosyvoice)/.test(lower)) {
    return 'tts';
  }
  if (/(flux|dall-e|gpt-image|imagen|midjourney|ideogram|seedream|kolors|sdxl|recraft)/.test(lower)) {
    return 'image';
  }
  return fallback;
}

interface AggregatorPricingItem {
  model_name?: string;
  quota_type?: number;
  model_price?: number;
  model_ratio?: number;
  description?: string;
}

/** 探测兼容 NewAPI / OneAPI / Veloera / VoAPI 的 /api/pricing 与 /v1/models 模型及参考单价 */
export async function discoverAggregatorModels(
  ctx: ProviderContext,
  baseUrl: string,
): Promise<DiscoveredModelSpec[]> {
  const headers: Record<string, string> = {};
  if (ctx.config.apiKey) {
    headers['Authorization'] = `Bearer ${ctx.config.apiKey}`;
  }

  // 1. 拉取标准 /v1/models
  const modelsMap = new Map<string, DiscoveredModelSpec>();
  const modelsRes = await ctx.httpClient.request({
    url: joinBaseUrl(baseUrl, '/v1/models'),
    method: 'GET',
    headers,
    allowLocalService: ctx.config.isLocalService,
    signal: ctx.signal,
  });

  if (modelsRes.ok) {
    let modelList: Array<{ id?: string; description?: string }>;
    try {
      const parsed = JSON.parse(modelsRes.bodyText) as {
        data?: Array<{ id?: string; description?: string }>;
      };
      modelList = Array.isArray(parsed.data) ? parsed.data : [];
    } catch (_err) {
      modelList = [];
    }
    for (const item of modelList) {
      if (!item.id) continue;
      const modality = inferModelModality(item.id, ctx.config.modality);
      const spec: DiscoveredModelSpec = {
        modelId: item.id,
        displayName: item.id,
        modality,
        description: item.description,
      };
      if (modality === 'video') {
        spec.resolvedVideoCapabilities = resolveVideoCapabilities({
          modelId: item.id,
          discoveredDescription: item.description,
          channelOverrides: ctx.config.relayProfile?.capabilityOverrides,
        });
      }
      modelsMap.set(item.id, spec);
    }
  }

  // 2. 探测 NewAPI / OneAPI / Veloera / VoAPI 常见 /api/pricing（默认剥离 /v1；先匿名探测，遇 401/403 再带 Key 重试）
  const pricingEndpoint =
    ctx.config.pricingSettings?.pricingUrl ??
    joinBaseUrl(stripTrailingApiVersion(baseUrl), '/api/pricing');
  let pricingRes = await ctx.httpClient.request({
    url: pricingEndpoint,
    method: 'GET',
    headers: {},
    allowLocalService: ctx.config.isLocalService,
    signal: ctx.signal,
  });
  if ((pricingRes.status === 401 || pricingRes.status === 403) && ctx.config.apiKey) {
    pricingRes = await ctx.httpClient.request({
      url: pricingEndpoint,
      method: 'GET',
      headers,
      allowLocalService: ctx.config.isLocalService,
      signal: ctx.signal,
    });
  }

  if (pricingRes.ok) {
    let pricingItems: AggregatorPricingItem[];
    try {
      const parsed = JSON.parse(pricingRes.bodyText) as { data?: AggregatorPricingItem[] };
      pricingItems = Array.isArray(parsed.data) ? parsed.data : [];
    } catch (_err) {
      pricingItems = [];
    }

    for (const item of pricingItems) {
      if (!item.model_name) continue;
      const existing = modelsMap.get(item.model_name);
      const modality = existing?.modality ?? inferModelModality(item.model_name, ctx.config.modality);
      // quota_type === 1 在 NewAPI/OneAPI 中代表按次固定定价（model_price 单位 USD）
      const unitPriceUsd =
        item.quota_type === 1 && typeof item.model_price === 'number' && item.model_price >= 0
          ? item.model_price
          : undefined;
      const mergedDescription = item.description ?? existing?.description;
      const spec: DiscoveredModelSpec = {
        modelId: item.model_name,
        displayName: existing?.displayName ?? item.model_name,
        modality,
        description: mergedDescription,
        unitPriceUsd,
      };
      if (modality === 'video') {
        spec.resolvedVideoCapabilities = resolveVideoCapabilities({
          modelId: item.model_name,
          discoveredDescription: mergedDescription,
          channelOverrides: ctx.config.relayProfile?.capabilityOverrides,
        });
      }
      modelsMap.set(item.model_name, spec);
    }
  }

  return Array.from(modelsMap.values());
}
