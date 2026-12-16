import type { SafeHttpClientPort } from '@cutdesk/providers';
import { ID_PREFIXES } from '@cutdesk/shared';
import { and, eq } from 'drizzle-orm';
import { createEntityId, type CutDeskDb } from '../db/client.js';
import { providerConfigs } from '../db/schema/foundation.js';
import { getGrokAccessToken, GROK_API_BASE, redactGrokSecrets } from './grok-build-auth.js';

export const GROK_PROVIDER_ID = 'grok-build';

const FLAGSHIP_MODELS = {
  text: ['grok-4.7', 'grok-4.6', 'grok-4.5'],
  image: ['grok-imagine-image-2.0', 'grok-imagine-image'],
  video: ['grok-imagine-video-1.5', 'grok-imagine-video-1.5-lite', 'grok-imagine-video'],
} as const;

export interface ClassifiedGrokModels { text: string[]; image: string[]; video: string[]; }
export interface ProvisionedChannelSummary { id: string; name: string; defaultModel: string; availableModels: string[]; action: 'created' | 'updated'; }
export interface ProvisionGrokBuildChannelsResult {
  createdCount: number;
  updatedCount: number;
  probedFromRemote: boolean;
  probeWarning?: string;
  discoveredCount: number;
  channels: { text: ProvisionedChannelSummary; image: ProvisionedChannelSummary; video: ProvisionedChannelSummary };
  summary: string;
}

function dedupeStrings(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const clean = item.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/** 按模态分类 /v1/models 列表并与旗舰推荐模型去重合并 */
export function classifyGrokModels(discovered: string[]): ClassifiedGrokModels {
  const text: string[] = [];
  const image: string[] = [];
  const video: string[] = [];
  for (const rawId of discovered) {
    const id = rawId.trim();
    const lower = id.toLowerCase();
    if (!lower) continue;
    if (lower.includes('video')) video.push(id);
    else if (lower.includes('image') || lower.includes('imagine')) image.push(id);
    else if (/^grok/.test(lower) && !/(embed|audio|tts|whisper|moderation)/.test(lower)) text.push(id);
  }
  return {
    text: dedupeStrings([...FLAGSHIP_MODELS.text, ...text]),
    image: dedupeStrings([...FLAGSHIP_MODELS.image, ...image]),
    video: dedupeStrings([...FLAGSHIP_MODELS.video, ...video]),
  };
}

function parseExtraConfig(rawJson: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch (_err) {
    return {};
  }
}

/** 探测 /v1/models（失败安全降级旗舰预设）并幂等建齐 text/image/video 3 条订阅渠道 */
export async function provisionGrokBuildChannels(params: {
  db: CutDeskDb;
  dataDir: string;
  httpClient: SafeHttpClientPort;
  discoveredModels?: string[];
}): Promise<ProvisionGrokBuildChannelsResult> {
  let rawDiscovered: string[] = params.discoveredModels ? [...params.discoveredModels] : [];
  let probedFromRemote = Boolean(params.discoveredModels);
  let probeWarning: string | undefined;

  if (!params.discoveredModels) {
    try {
      const { accessToken } = await getGrokAccessToken(params.dataDir, params.httpClient);
      const res = await params.httpClient.request({
        url: `${GROK_API_BASE}/models`,
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
        allowLocalService: false,
      });
      if (res.ok) {
        const parsed = JSON.parse(res.bodyText) as { data?: Array<{ id?: unknown }> };
        if (Array.isArray(parsed.data)) {
          rawDiscovered = parsed.data.map((i) => (typeof i.id === 'string' ? i.id.trim() : '')).filter(Boolean);
          probedFromRemote = true;
        }
      } else {
        probeWarning = `模型目录探测返回 HTTP ${res.status}，已安全降级使用旗舰模型预设。`;
      }
    } catch (err) {
      probeWarning = redactGrokSecrets(`模型目录探测失败（${err instanceof Error ? err.message : '网络异常'}），已安全降级使用旗舰模型预设。`);
    }
  }

  const classified = classifyGrokModels(rawDiscovered);
  const now = new Date().toISOString();
  let createdCount = 0;
  let updatedCount = 0;

  const upsert = (modality: 'text' | 'image' | 'video', name: string, models: string[], concurrencyLimit: number): ProvisionedChannelSummary => {
    const existing = params.db.select().from(providerConfigs).where(and(eq(providerConfigs.providerId, GROK_PROVIDER_ID), eq(providerConfigs.modality, modality))).get();
    const preferredDefault = models[0]!;
    if (existing) {
      const prevExtra = parseExtraConfig(existing.extraConfigJson);
      const prevModels = Array.isArray(prevExtra['availableModels'])
        ? prevExtra['availableModels'].filter((item): item is string => typeof item === 'string')
        : [];
      const mergedModels = dedupeStrings([...prevModels, ...models]);
      const nextDefault = existing.defaultModel?.trim() || preferredDefault;
      const extraConfigJson = JSON.stringify({ ...prevExtra, managedBy: GROK_PROVIDER_ID, availableModels: mergedModels, syncedAt: now });
      params.db.update(providerConfigs)
        .set({ baseUrl: existing.baseUrl?.trim() || GROK_API_BASE, defaultModel: nextDefault, enabled: true, extraConfigJson, updatedAt: now })
        .where(eq(providerConfigs.id, existing.id))
        .run();
      updatedCount += 1;
      return { id: existing.id, name: existing.name, defaultModel: nextDefault, availableModels: mergedModels, action: 'updated' };
    }
    const id = createEntityId(ID_PREFIXES.providerConfig);
    params.db.insert(providerConfigs).values({
      id, providerId: GROK_PROVIDER_ID, name, modality, baseUrl: GROK_API_BASE, encryptedApiKey: null,
      isLocalService: false, defaultModel: preferredDefault, enabled: true, concurrencyLimit,
      relayProfileJson: null, pricingSettingsJson: null, budgetJson: null,
      extraConfigJson: JSON.stringify({ managedBy: GROK_PROVIDER_ID, availableModels: models, syncedAt: now }),
      createdAt: now, updatedAt: now,
    }).run();
    createdCount += 1;
    return { id, name, defaultModel: preferredDefault, availableModels: models, action: 'created' };
  };

  const text = upsert('text', 'Grok Build · SuperGrok 文本', classified.text, 3);
  const image = upsert('image', 'Grok Build · SuperGrok 生图', classified.image, 2);
  const video = upsert('video', 'Grok Build · SuperGrok 视频', classified.video, 2);
  const summary = `已同步 Grok Build 三模态订阅渠道（新建 ${createdCount} 条，更新 ${updatedCount} 条；文本 ${text.availableModels.length} / 生图 ${image.availableModels.length} / 视频 ${video.availableModels.length} 个模型）。`;

  return {
    createdCount, updatedCount, probedFromRemote,
    ...(probeWarning ? { probeWarning } : {}),
    discoveredCount: rawDiscovered.length,
    channels: { text, image, video },
    summary,
  };
}
