import type { Modality, VideoModelCapabilities } from '@cutdesk/shared';
import { resolveVideoCapabilities } from '../capabilities/resolver.js';
import type { DiscoveredModelSpec, ProviderContext } from '../types.js';
import { joinBaseUrl } from '../wire-profiles/openai-videos-v1.js';
import {
  DEFAULT_GCP_LOCATION,
  readNonEmptyString,
  resolveGeminiAuthAndEndpoint,
} from './gemini-vertex-helpers.js';

const VERTEX_GLOBAL_MODELS_URL =
  'https://aiplatform.googleapis.com/v1beta1/publishers/google/models?pageSize=200';

/** 排除非生成式视觉检测、AutoML、地球遥感、语音转写与向量模型 */
const EXCLUDED_MODEL_PATTERN =
  /^(?:imageclassification-|imageobjectdetection-|imagewatermarkdetector|video-text-detection|video-speech-transcription|earth-ai-|automl-)|(?:transcribe|live-translate|embedding)/i;

/** Gemini Omni 全模态视频模型能力覆写（支持多图参考与 3~15s 连续时长） */
const GEMINI_OMNI_VIDEO_OVERRIDES: Partial<VideoModelCapabilities> = {
  family: 'gemini-omni',
  mode: 'omni_reference',
  duration: { kind: 'range', minSec: 3, maxSec: 15, defaultSec: 6 },
  resolutions: ['720p', '1080p'],
  aspectRatios: ['16:9', '9:16', '1:1'],
  maxRefImages: 4,
  supportsFirstFrame: true,
  supportsLastFrame: false,
  disallowFirstFrameWithRefImages: false,
  supportsRefAudio: false,
  supportsRefVideo: false,
  supportsNativeAudio: true,
  defaultDialect: 'indexed-en',
  maxPromptChars: 1000,
};

/** 按模型 ID 解析 Gemini Omni / Veo 视频能力基线 */
export function resolveGeminiVertexVideoCapabilities(
  modelId: string,
  discoveredDescription?: string,
): VideoModelCapabilities {
  if (/omni/i.test(modelId)) {
    return resolveVideoCapabilities({
      modelId,
      discoveredDescription,
      channelOverrides: GEMINI_OMNI_VIDEO_OVERRIDES,
    });
  }
  return resolveVideoCapabilities({ modelId, discoveredDescription });
}

interface CuratedModelSeed {
  readonly modelId: string;
  readonly displayName: string;
  readonly modality: Modality;
}

/** 四模态旗舰精选兜底清单（同时定义各模态的旗舰置顶排序） */
const CURATED_SEEDS_BY_MODALITY: Readonly<Record<Modality, readonly CuratedModelSeed[]>> = {
  image: [
    { modelId: 'gemini-nano-banana-3', displayName: 'Nano Banana 3 · 旗舰生图', modality: 'image' },
    { modelId: 'gemini-nano-banana-2.1', displayName: 'Nano Banana 2.1 · 进阶生图', modality: 'image' },
    { modelId: 'gemini-3.1-flash-image', displayName: 'Gemini 3.1 Flash Image', modality: 'image' },
    { modelId: 'gemini-3-pro-image', displayName: 'Gemini 3 Pro Image', modality: 'image' },
    {
      modelId: 'gemini-3.1-flash-lite-image',
      displayName: 'Gemini 3.1 Flash Lite Image',
      modality: 'image',
    },
    { modelId: 'gemini-2.5-flash-image', displayName: 'Gemini 2.5 Flash 原生生图', modality: 'image' },
    {
      modelId: 'imagen-4.0-ultra-generate-001',
      displayName: 'Imagen 4.0 Ultra 高清出图',
      modality: 'image',
    },
    { modelId: 'imagen-4.0-generate-001', displayName: 'Imagen 4.0 高清出图', modality: 'image' },
    { modelId: 'imagen-3.0-generate-002', displayName: 'Imagen 3.0 定妆出图', modality: 'image' },
  ],
  video: [
    {
      modelId: 'gemini-omni-1.2-flash',
      displayName: 'Gemini Omni 1.2 Flash · 全模态视频',
      modality: 'video',
    },
    { modelId: 'veo-3.1-generate-001', displayName: 'Google Veo 3.1', modality: 'video' },
    { modelId: 'veo-3.1-fast-generate-001', displayName: 'Google Veo 3.1 Fast', modality: 'video' },
    { modelId: 'veo-3.1-lite-generate-001', displayName: 'Google Veo 3.1 Lite', modality: 'video' },
    { modelId: 'veo-3.0-generate-001', displayName: 'Google Veo 3.0', modality: 'video' },
    { modelId: 'veo-3.0-fast-generate-001', displayName: 'Google Veo 3.0 Fast', modality: 'video' },
  ],
  tts: [
    { modelId: 'gemini-3.8-flash-tts', displayName: 'Gemini 3.8 Flash TTS', modality: 'tts' },
    {
      modelId: 'gemini-3.8-flash-lite-tts',
      displayName: 'Gemini 3.8 Flash Lite TTS',
      modality: 'tts',
    },
    { modelId: 'gemini-2.5-flash-tts', displayName: 'Gemini 2.5 Flash TTS', modality: 'tts' },
    { modelId: 'gemini-2.5-pro-tts', displayName: 'Gemini 2.5 Pro TTS', modality: 'tts' },
    {
      modelId: 'gemini-2.5-flash-preview-tts',
      displayName: 'Gemini 2.5 Flash Preview TTS',
      modality: 'tts',
    },
    {
      modelId: 'gemini-2.5-pro-preview-tts',
      displayName: 'Gemini 2.5 Pro Preview TTS',
      modality: 'tts',
    },
  ],
  text: [
    { modelId: 'gemini-4-argon', displayName: 'Gemini 4 Argon · 旗舰文本', modality: 'text' },
    { modelId: 'gemini-3.8-flash', displayName: 'Gemini 3.8 Flash', modality: 'text' },
    { modelId: 'gemini-3.5-flash', displayName: 'Gemini 3.5 Flash', modality: 'text' },
    { modelId: 'gemini-3.1-pro-preview', displayName: 'Gemini 3.1 Pro Preview', modality: 'text' },
    { modelId: 'gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', modality: 'text' },
    { modelId: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', modality: 'text' },
  ],
};

/** 返回精选内置四模态模型总数（用于 SA 零扣费探活计数） */
export function getCuratedGeminiModelCount(modality?: Modality): number {
  if (modality) {
    return CURATED_SEEDS_BY_MODALITY[modality].length;
  }
  return (
    CURATED_SEEDS_BY_MODALITY.text.length +
    CURATED_SEEDS_BY_MODALITY.image.length +
    CURATED_SEEDS_BY_MODALITY.video.length +
    CURATED_SEEDS_BY_MODALITY.tts.length
  );
}

/** 将精选种子转为标准 DiscoveredModelSpec */
function materializeSeed(seed: CuratedModelSeed): DiscoveredModelSpec {
  if (seed.modality === 'video') {
    return {
      modelId: seed.modelId,
      displayName: seed.displayName,
      modality: 'video',
      resolvedVideoCapabilities: resolveGeminiVertexVideoCapabilities(seed.modelId),
    };
  }
  return {
    modelId: seed.modelId,
    displayName: seed.displayName,
    modality: seed.modality,
  };
}

/** 精准归类 Google 模型 ID 所属模态，并彻底剔除检测/转写/向量等非生成模型 */
export function classifyGoogleModelModality(modelId: string): Modality | null {
  const normalized = modelId.trim();
  if (!normalized || EXCLUDED_MODEL_PATTERN.test(normalized)) {
    return null;
  }
  if (/^(?:gemini-.*(?:image|banana)|imagen-)/i.test(normalized)) {
    return 'image';
  }
  if (/^(?:gemini-omni-|veo-)/i.test(normalized)) {
    return 'video';
  }
  if (/^gemini-.*-tts/i.test(normalized)) {
    return 'tts';
  }
  if (
    /^gemini-/i.test(normalized) &&
    !/(?:image|banana|omni|tts|transcribe|live-translate|embedding)/i.test(normalized) &&
    !/-live$/i.test(normalized)
  ) {
    return 'text';
  }
  return null;
}

interface RemoteRawModelItem {
  name?: unknown;
  id?: unknown;
  modelId?: unknown;
  displayName?: unknown;
  description?: unknown;
}

interface ParsedRemoteModel {
  modelId: string;
  displayName?: string;
  description?: string;
}

/** 从 Vertex publisherModels 或 AI Studio models 响应体中提取规范模型列表 */
function parseRemoteCatalogResponse(bodyText: string): ParsedRemoteModel[] {
  let parsed: { publisherModels?: unknown; models?: unknown };
  try {
    parsed = JSON.parse(bodyText) as { publisherModels?: unknown; models?: unknown };
  } catch (_err) {
    // 远端目录返回非 JSON 时降级为空列表，由外层安全回退兜底清单
    return [];
  }

  const rawItems: RemoteRawModelItem[] = [];
  if (Array.isArray(parsed.publisherModels)) {
    rawItems.push(...(parsed.publisherModels as RemoteRawModelItem[]));
  }
  if (Array.isArray(parsed.models)) {
    rawItems.push(...(parsed.models as RemoteRawModelItem[]));
  }

  const results: ParsedRemoteModel[] = [];
  for (const item of rawItems) {
    if (!item || typeof item !== 'object') continue;
    const rawName =
      readNonEmptyString(item.name) ??
      readNonEmptyString(item.modelId) ??
      readNonEmptyString(item.id);
    if (!rawName) continue;
    const modelId = rawName
      .replace(/^(?:.*\/)?models\//, '')
      .replace(/@default$/i, '')
      .trim();
    if (!modelId) continue;
    results.push({
      modelId,
      displayName: readNonEmptyString(item.displayName),
      description: readNonEmptyString(item.description),
    });
  }
  return results;
}

/** 安全请求单个远程模型目录 URL，403/网络超时等错误一律返回空列表不中断拉模 */
async function fetchSingleCatalog(
  url: string,
  headers: Record<string, string>,
  ctx: ProviderContext,
): Promise<ParsedRemoteModel[]> {
  try {
    const res = await ctx.httpClient.request({
      url,
      method: 'GET',
      headers,
      allowLocalService: ctx.config.isLocalService,
      signal: ctx.signal,
    });
    if (!res.ok) return [];
    return parseRemoteCatalogResponse(res.bodyText);
  } catch (_err) {
    // 最小权限 403、区域不可用或网络超时时安全回退精选兜底清单
    return [];
  }
}

/** 双区 Vertex AI / AI Studio 实网拉模：并发聚合 global + 区域目录、过滤脏模型并按旗舰置顶返回当前模态 */
export async function discoverGeminiVertexModels(
  ctx: ProviderContext,
): Promise<DiscoveredModelSpec[]> {
  const targetModality = ctx.config.modality;
  const curatedSeeds = CURATED_SEEDS_BY_MODALITY[targetModality];
  const fallbackSpecs = curatedSeeds.map(materializeSeed);

  let resolved: Awaited<ReturnType<typeof resolveGeminiAuthAndEndpoint>>;
  try {
    resolved = await resolveGeminiAuthAndEndpoint(ctx);
  } catch (_err) {
    // 尚未配置完整凭据或换票暂时失败时安全返回精选兜底清单
    return fallbackSpecs;
  }

  const catalogUrls: string[] = resolved.isVertex
    ? [
        VERTEX_GLOBAL_MODELS_URL,
        `https://${encodeURIComponent(
          resolved.location && resolved.location !== 'global'
            ? resolved.location
            : DEFAULT_GCP_LOCATION,
        )}-aiplatform.googleapis.com/v1beta1/publishers/google/models?pageSize=200`,
      ]
    : [joinBaseUrl(resolved.baseUrl, '/v1beta/models?pageSize=200')];

  const batches = await Promise.all(
    catalogUrls.map((url) => fetchSingleCatalog(url, resolved.headers, ctx)),
  );
  const remoteEntries = batches.flat();

  const merged = new Map<string, DiscoveredModelSpec>();
  const priorityRank = new Map<string, number>();

  curatedSeeds.forEach((seed, idx) => {
    const key = seed.modelId.toLowerCase();
    merged.set(key, materializeSeed(seed));
    priorityRank.set(key, idx);
  });

  for (const remote of remoteEntries) {
    const modality = classifyGoogleModelModality(remote.modelId);
    if (modality !== targetModality) continue;

    const key = remote.modelId.toLowerCase();
    const existing = merged.get(key);
    if (existing) {
      if (remote.description && !existing.description) {
        existing.description = remote.description;
        if (targetModality === 'video') {
          existing.resolvedVideoCapabilities = resolveGeminiVertexVideoCapabilities(
            existing.modelId,
            remote.description,
          );
        }
      }
      continue;
    }

    const spec: DiscoveredModelSpec = {
      modelId: remote.modelId,
      displayName: remote.displayName ?? remote.modelId,
      modality: targetModality,
      ...(remote.description ? { description: remote.description } : {}),
      ...(targetModality === 'video'
        ? {
            resolvedVideoCapabilities: resolveGeminiVertexVideoCapabilities(
              remote.modelId,
              remote.description,
            ),
          }
        : {}),
    };
    merged.set(key, spec);
  }

  return Array.from(merged.values()).sort((a, b) => {
    const rankA = priorityRank.get(a.modelId.toLowerCase());
    const rankB = priorityRank.get(b.modelId.toLowerCase());
    if (rankA !== undefined && rankB !== undefined) return rankA - rankB;
    if (rankA !== undefined) return -1;
    if (rankB !== undefined) return 1;
    return a.modelId.localeCompare(b.modelId);
  });
}
