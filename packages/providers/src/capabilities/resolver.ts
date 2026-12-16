import type { VideoDurationConstraint, VideoModelCapabilities } from '@cutdesk/shared';
import { lookupVideoFamilyCapabilities } from './family-catalog.js';

const MAX_PLAUSIBLE_SHOT_SEC = 60;

/** 耗时/排队噪声短语（例如 "300s出"、"预计120秒完成"、"超时600s"），绝不可误判为视频时长 */
const LATENCY_NOISE_PATTERNS: readonly RegExp[] = [
  /(?:约|预计|大约|耗时|等待|排队|超时|出图|出片|出视频|生成时间|响应)\s*\d+\s*(?:[-~至]\s*\d+\s*)?(?:s|sec|秒)/gi,
  /\d+\s*(?:s|sec|秒)\s*(?:出图|出片|出视频|出结果|出|完成|生成|返回|超时)/gi,
];

/** 从中转站模型描述文本中提取动态时长、分辨率与参考图上限（自动过滤耗时噪声） */
export function extractCapabilitiesFromDescription(
  description: string,
): Partial<VideoModelCapabilities> {
  if (!description.trim()) return {};

  let cleaned = description;
  for (const noise of LATENCY_NOISE_PATTERNS) {
    cleaned = cleaned.replace(noise, ' ');
  }

  const patch: Partial<VideoModelCapabilities> = {};

  // 1. 优先匹配连续时长区间（如 4-15s / 4~30秒 / 3至15s）
  const rangeMatch = cleaned.match(/(\d{1,2})\s*(?:-|~|至|到)\s*(\d{1,2})\s*(?:s|sec|秒)/i);
  if (rangeMatch?.[1] && rangeMatch[2]) {
    const minSec = Number(rangeMatch[1]);
    const maxSec = Number(rangeMatch[2]);
    if (minSec >= 1 && maxSec > minSec && maxSec <= MAX_PLAUSIBLE_SHOT_SEC) {
      patch.duration = { kind: 'range', minSec, maxSec };
    }
  } else {
    // 2. 其次匹配离散时长集合（如 5s/10s、4/6/8s、5,10秒）
    const discreteMatch = cleaned.match(
      /(\d{1,2}\s*(?:s|sec|秒)?(?:\s*[/,、]\s*\d{1,2}\s*(?:s|sec|秒)?)+)/i,
    );
    if (discreteMatch?.[1] && /(?:s|sec|秒)/i.test(discreteMatch[1])) {
      const nums = Array.from(discreteMatch[1].matchAll(/\d{1,2}/g))
        .map((m) => Number(m[0]))
        .filter((n) => n >= 1 && n <= MAX_PLAUSIBLE_SHOT_SEC);
      const uniqueSorted = Array.from(new Set(nums)).sort((a, b) => a - b);
      if (uniqueSorted.length >= 2) {
        patch.duration = { kind: 'discrete', valuesSec: uniqueSorted };
      }
    }
  }

  // 3. 提取分辨率（去重并归一化大小写）
  const resMatches = Array.from(cleaned.matchAll(/\b(480p|540p|720p|1080p|2k|4k)\b/gi)).map(
    (m) => {
      const raw = m[1] ?? '';
      return raw.endsWith('p') || raw.endsWith('P') ? raw.toLowerCase() : raw.toUpperCase();
    },
  );
  if (resMatches.length > 0) {
    patch.resolutions = Array.from(new Set(resMatches));
  }

  // 4. 提取参考图上限（如 "最多9张参考图" / "up to 7 reference images"）
  const refMatch = cleaned.match(
    /(?:最多|上限|支持)\s*(\d{1,2})\s*张?(?:参考图|多图|图)|up\s+to\s+(\d{1,2})\s+reference\s+images?/i,
  );
  const rawRefCount = refMatch?.[1] ?? refMatch?.[2];
  if (rawRefCount) {
    const parsed = Number(rawRefCount);
    if (parsed >= 0 && parsed <= 16) {
      patch.maxRefImages = parsed;
    }
  }

  return patch;
}

export interface ResolveVideoCapabilitiesInput {
  modelId: string;
  discoveredDescription?: string;
  channelOverrides?: Partial<VideoModelCapabilities>;
}

/** L1 三层优先级能力解析器：渠道手动覆写 > 中转站动态描述探测 > 内置官方家族规则库 */
export function resolveVideoCapabilities(
  input: ResolveVideoCapabilitiesInput,
): VideoModelCapabilities {
  const familyBaseline = lookupVideoFamilyCapabilities(input.modelId);
  const discoveredPatch = input.discoveredDescription
    ? extractCapabilitiesFromDescription(input.discoveredDescription)
    : {};
  const overridePatch = input.channelOverrides ?? {};

  return {
    ...familyBaseline,
    ...discoveredPatch,
    ...overridePatch,
  };
}

export interface DurationClampResult {
  resolvedSec: number;
  wasAdjusted: boolean;
  wasTruncated: boolean;
  warning?: string;
}

/** 将分镜设定时长收敛至目标视频模型合法区间/离散档位，并返回精准截断提示 */
export function clampDurationToCapability(
  requestedSec: number,
  duration: VideoDurationConstraint,
  modelLabel: string,
): DurationClampResult {
  const rounded = Math.max(1, Math.round(requestedSec));

  if (duration.kind === 'range') {
    if (rounded < duration.minSec) {
      return {
        resolvedSec: duration.minSec,
        wasAdjusted: true,
        wasTruncated: false,
        warning: `请求时长 ${rounded}s 低于 ${modelLabel} 最小支持时长，已自动调整为 ${duration.minSec}s。`,
      };
    }
    if (rounded > duration.maxSec) {
      return {
        resolvedSec: duration.maxSec,
        wasAdjusted: true,
        wasTruncated: true,
        warning: `请求时长 ${rounded}s 超出 ${modelLabel} 最大上限，已截断为 ${duration.maxSec}s。`,
      };
    }
    return { resolvedSec: rounded, wasAdjusted: false, wasTruncated: false };
  }

  const sorted = [...duration.valuesSec].sort((a, b) => a - b);
  if (sorted.includes(rounded)) {
    return { resolvedSec: rounded, wasAdjusted: false, wasTruncated: false };
  }

  const maxAllowed = sorted[sorted.length - 1] ?? rounded;
  if (rounded > maxAllowed) {
    return {
      resolvedSec: maxAllowed,
      wasAdjusted: true,
      wasTruncated: true,
      warning: `请求时长 ${rounded}s 超出 ${modelLabel} 离散档位 [${sorted.join('/')}s] 上限，已截断为 ${maxAllowed}s。`,
    };
  }

  // 选择最接近目标时长的合法离散档位
  let best = sorted[0] ?? rounded;
  let bestDiff = Math.abs(best - rounded);
  for (const candidate of sorted) {
    const diff = Math.abs(candidate - rounded);
    if (diff < bestDiff) {
      best = candidate;
      bestDiff = diff;
    }
  }

  return {
    resolvedSec: best,
    wasAdjusted: true,
    wasTruncated: best < rounded,
    warning: `请求时长 ${rounded}s 不在 ${modelLabel} 支持档位 [${sorted.join('/')}s] 中，已收敛为 ${best}s。`,
  };
}
