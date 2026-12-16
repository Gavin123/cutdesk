import type { AspectRatio, VideoEndpointOverrides } from '@cutdesk/shared';
import type { CompiledVideoPlan } from '../dialects/prompt-compiler.js';
import type { ResolvedMediaTransport } from '../transports/ports.js';

export interface WireBuildInput {
  baseUrl: string;
  modelId: string;
  aspectRatio: AspectRatio;
  resolution: string;
  seed?: number;
  plan: CompiledVideoPlan;
  resolvedMediaMap: ReadonlyMap<string, ResolvedMediaTransport>;
  endpointOverrides?: VideoEndpointOverrides;
}

export interface BuiltVideoWireRequest {
  method: 'POST' | 'PUT';
  submitUrl: string;
  pollUrlTemplate: string;
  cancelUrlTemplate?: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/** 剥离 baseUrl 末尾的 /v1（供 /api/pricing 等非版本化站根端点使用） */
export function stripTrailingApiVersion(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '').replace(/\/v1$/i, '');
}

/** 提取绝对 URL 的非空路径段列表（纯字符串解析，零 DOM / Node 全局对象依赖） */
function extractBasePathSegments(baseUrl: string): string[] {
  const withoutOrigin = baseUrl.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/, '');
  const pathOnly = withoutOrigin.split(/[?#]/)[0] ?? '';
  return pathOnly.split('/').filter(Boolean);
}

/** 拼接基础 URL 与路径，支持绝对 URL 直返并自动去重末尾重叠版本前缀（如 /v1、/api/v1、/api/v3） */
export function joinBaseUrl(baseUrl: string, path: string): string {
  const trimmedPath = path.trim();
  if (/^https?:\/\//i.test(trimmedPath)) {
    return trimmedPath;
  }
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const cleanPath = trimmedPath.startsWith('/') ? trimmedPath : `/${trimmedPath}`;

  // 手动分离 query/hash，防止 new URL 对 {taskId} 模板占位符做百分号转义
  const suffixIdx = cleanPath.search(/[?#]/);
  const pathOnly = suffixIdx >= 0 ? cleanPath.slice(0, suffixIdx) : cleanPath;
  const suffix = suffixIdx >= 0 ? cleanPath.slice(suffixIdx) : '';

  const baseSegs = extractBasePathSegments(cleanBase);
  const pathSegs = pathOnly.split('/').filter(Boolean);
  const maxOverlap = Math.min(baseSegs.length, pathSegs.length);
  let overlap = 0;

  for (let k = maxOverlap; k >= 1; k -= 1) {
    let matched = true;
    for (let i = 0; i < k; i += 1) {
      if (baseSegs[baseSegs.length - k + i]!.toLowerCase() !== pathSegs[i]!.toLowerCase()) {
        matched = false;
        break;
      }
    }
    if (matched) {
      overlap = k;
      break;
    }
  }

  // 若 baseUrl 末尾已是显式版本段（如 /v4、/v3）且 path 以通用 /v1 开头，避免拼出 /v4/v1/...
  const lastBaseSeg = baseSegs[baseSegs.length - 1] ?? '';
  if (
    overlap === 0 &&
    /^v\d+(?:beta\d*|alpha\d*)?$/i.test(lastBaseSeg) &&
    pathSegs[0]?.toLowerCase() === 'v1'
  ) {
    overlap = 1;
  }

  const remaining = pathSegs.slice(overlap);
  const joinedPath = remaining.length > 0 ? `/${remaining.join('/')}` : '';
  return `${cleanBase}${joinedPath}${suffix}`;
}

/** 规范 1：openai-videos-v1（POST /v1/videos + input/parameters 分层结构） */
export function buildOpenAiVideosV1Request(input: WireBuildInput): BuiltVideoWireRequest {
  const submitPath = input.endpointOverrides?.submitPath ?? '/v1/videos';
  const pollPathTemplate = input.endpointOverrides?.pollPathTemplate ?? '/v1/videos/{taskId}';
  const cancelPathTemplate =
    input.endpointOverrides?.cancelPathTemplate ?? '/v1/videos/{taskId}/cancel';

  const mediaEntries: Array<Record<string, unknown>> = [];

  if (input.plan.firstFrame) {
    const delivered = input.resolvedMediaMap.get(input.plan.firstFrame.mediaFileId);
    if (delivered) {
      mediaEntries.push({ type: 'image', role: 'first_frame', url: delivered.value });
    }
  }
  if (input.plan.lastFrame) {
    const delivered = input.resolvedMediaMap.get(input.plan.lastFrame.mediaFileId);
    if (delivered) {
      mediaEntries.push({ type: 'image', role: 'last_frame', url: delivered.value });
    }
  }
  for (const ref of input.plan.orderedImageRefs) {
    const delivered = input.resolvedMediaMap.get(ref.media.mediaFileId);
    if (delivered) {
      mediaEntries.push({ type: 'image', role: ref.role, url: delivered.value });
    }
  }
  for (const ref of input.plan.orderedAudioRefs) {
    const delivered = input.resolvedMediaMap.get(ref.media.mediaFileId);
    if (delivered) {
      mediaEntries.push({ type: 'audio', role: 'reference_audio', url: delivered.value });
    }
  }
  for (const ref of input.plan.orderedVideoRefs) {
    const delivered = input.resolvedMediaMap.get(ref.media.mediaFileId);
    if (delivered) {
      mediaEntries.push({ type: 'video', role: 'reference_video', url: delivered.value });
    }
  }

  const parameters: Record<string, unknown> = {
    duration: input.plan.resolvedDurationSec,
    resolution: input.resolution,
    ratio: input.aspectRatio,
  };
  if (input.plan.resolvedGenerateAudio !== undefined) {
    parameters['generate_audio'] = input.plan.resolvedGenerateAudio;
  }
  if (input.seed !== undefined) {
    parameters['seed'] = input.seed;
  }

  const inputPayload: Record<string, unknown> = {
    prompt: input.plan.compiledPrompt,
  };
  if (mediaEntries.length > 0) {
    inputPayload['media'] = mediaEntries;
  }

  return {
    method: 'POST',
    submitUrl: joinBaseUrl(input.baseUrl, submitPath),
    pollUrlTemplate: joinBaseUrl(input.baseUrl, pollPathTemplate),
    cancelUrlTemplate: joinBaseUrl(input.baseUrl, cancelPathTemplate),
    headers: {
      'Content-Type': 'application/json',
      ...(input.endpointOverrides?.extraHeaders ?? {}),
    },
    body: {
      model: input.modelId,
      input: inputPayload,
      parameters,
    },
  };
}
