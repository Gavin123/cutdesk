import type { DryRunPreview } from '@cutdesk/shared';
import type { CompiledVideoPlan } from '../dialects/prompt-compiler.js';
import { ProviderError, type LocalMediaDescriptor } from '../transports/ports.js';
import type {
  CanonicalVideoRequest,
  ProviderContext,
  VideoPollResult,
  VideoSubmitResult,
} from '../types.js';
import { extractHttpFailure } from '../wire-profiles/extractor.js';
import {
  buildVertexInteractionsBaseUrl,
  readNonEmptyString,
  type ResolvedGeminiCallContext,
  safeParseJson,
} from './gemini-vertex-helpers.js';

const OMNI_MIN_DURATION_SEC = 3;
const OMNI_MAX_DURATION_SEC = 15;
const DEFAULT_OMNI_RESOLUTION = '720p';

/** 判断是否为 Gemini Omni 视频模型 */
export function isGeminiOmniVideoModel(modelId: string): boolean {
  return /omni/i.test(modelId);
}

/** 判断轮询 ID 是否属于 Vertex AI Interactions API */
export function isOmniInteractionTaskId(externalTaskId: string): boolean {
  return externalTaskId.startsWith('interaction:') || externalTaskId.includes('/interactions/');
}

/** 将视频时长安全收敛至 Omni Interactions API 支持的 3~15 秒区间 */
function clampOmniDurationSec(sec: number): number {
  return Math.min(OMNI_MAX_DURATION_SEC, Math.max(OMNI_MIN_DURATION_SEC, Math.round(sec)));
}

/** 按确定性顺序去重收集 Omni 参考图片（多图参考槽 + 首尾帧） */
function collectOmniImageDescriptors(plan: CompiledVideoPlan): LocalMediaDescriptor[] {
  const seenIds = new Set<string>();
  const images: LocalMediaDescriptor[] = [];
  const append = (media?: LocalMediaDescriptor) => {
    if (!media || seenIds.has(media.mediaFileId)) return;
    seenIds.add(media.mediaFileId);
    images.push(media);
  };
  for (const ref of plan.orderedImageRefs) {
    append(ref.media);
  }
  append(plan.firstFrame);
  append(plan.lastFrame);
  return images;
}

/** 构造 Omni Interactions API 请求载荷 */
function buildOmniRequestBody(
  req: CanonicalVideoRequest,
  plan: CompiledVideoPlan,
  imageInputs: Array<{ type: 'image'; data: string; mime_type: string }>,
): Record<string, unknown> {
  const resolution = readNonEmptyString(req.resolution) ?? DEFAULT_OMNI_RESOLUTION;
  return {
    model: req.modelId,
    store: true,
    background: true,
    input: [{ type: 'text', text: plan.compiledPrompt }, ...imageInputs],
    response_modalities: ['video'],
    response_format: [
      {
        type: 'video',
        resolution,
        duration: `${clampOmniDurationSec(plan.resolvedDurationSec)}s`,
        aspect_ratio: req.aspectRatio,
      },
    ],
  };
}

/** 构建 Omni Interactions API 预演报文 */
export function buildOmniDryRunPreview(
  req: CanonicalVideoRequest,
  plan: CompiledVideoPlan,
  resolved: ResolvedGeminiCallContext,
  ctx: ProviderContext,
): DryRunPreview {
  const projectId = resolved.projectId ?? 'your-project-id';
  const submitUrl = buildVertexInteractionsBaseUrl(projectId);
  const previewImages = collectOmniImageDescriptors(plan).map((media) => ({
    type: 'image' as const,
    data: `<base64:${media.mediaFileId}>`,
    mime_type: media.mimeType,
  }));

  return {
    wireProfileId: ctx.config.relayProfile?.wireProfileId ?? 'custom-json-template',
    dialect: plan.dialect,
    mediaTransportMode: ctx.config.relayProfile?.mediaTransport.mode ?? 'inline-data-uri',
    method: 'POST',
    submitUrl,
    pollUrlTemplate: `${submitUrl}/{interactionId}`,
    sanitizedHeaders: resolved.headers,
    body: buildOmniRequestBody(req, plan, previewImages),
    warnings: plan.warnings,
  };
}

/** 通过 Vertex AI global Interactions API 提交 Gemini Omni 异步视频任务 */
export async function submitOmniVideoTask(
  req: CanonicalVideoRequest,
  plan: CompiledVideoPlan,
  resolved: ResolvedGeminiCallContext,
  ctx: ProviderContext,
): Promise<VideoSubmitResult> {
  if (!resolved.projectId) {
    throw new ProviderError(
      'VALIDATION_ERROR',
      'Gemini Omni 视频生成需要 Vertex AI 项目 ID，请配置 GCP Service Account 或 extraConfig.gcpProject。',
    );
  }
  const descriptors = collectOmniImageDescriptors(plan);
  const imageInputs: Array<{ type: 'image'; data: string; mime_type: string }> = [];
  for (const media of descriptors) {
    const raw = await ctx.mediaProcessor.readBase64(media);
    imageInputs.push({ type: 'image', data: raw.base64, mime_type: raw.mimeType });
  }

  const res = await ctx.httpClient.request({
    url: buildVertexInteractionsBaseUrl(resolved.projectId),
    method: 'POST',
    headers: resolved.headers,
    body: JSON.stringify(buildOmniRequestBody(req, plan, imageInputs)),
    allowLocalService: ctx.config.isLocalService,
    signal: ctx.signal,
  });
  if (!res.ok) {
    const failure = extractHttpFailure(res);
    throw new ProviderError(failure.code, failure.message, { retryable: failure.retryable });
  }
  const json = safeParseJson<{ id?: string; name?: string }>(res.bodyText, 'Gemini Omni 视频提交');
  const taskName = readNonEmptyString(json.name);
  const taskId = readNonEmptyString(json.id);
  if (!taskName && !taskId) {
    throw new ProviderError(
      'PROVIDER_UPSTREAM_ERROR',
      'Gemini Omni 视频提交响应缺少 interaction id 或 name。',
    );
  }

  return {
    status: 'polling',
    externalTaskId: taskName ?? `interaction:${taskId}`,
    compiledPrompt: plan.compiledPrompt,
    warnings: plan.warnings,
  };
}

interface OmniArtifactCandidate {
  type?: string;
  data?: string;
  bytesBase64Encoded?: string;
  uri?: string;
  gcs_uri?: string;
  gcsUri?: string;
  inlineData?: { data?: string; mimeType?: string };
  video?: { data?: string; bytesBase64Encoded?: string; uri?: string; gcs_uri?: string; gcsUri?: string };
}

/** 从单个产物节点提取视频 Base64 或 URI */
function extractFromCandidate(
  item: OmniArtifactCandidate | undefined,
): { videoUrl?: string; videoBase64?: string } | null {
  if (!item || typeof item !== 'object') return null;
  const videoBase64 =
    readNonEmptyString(item.data) ??
    readNonEmptyString(item.bytesBase64Encoded) ??
    readNonEmptyString(item.inlineData?.data) ??
    readNonEmptyString(item.video?.data) ??
    readNonEmptyString(item.video?.bytesBase64Encoded);
  const videoUrl =
    readNonEmptyString(item.uri) ??
    readNonEmptyString(item.gcsUri) ??
    readNonEmptyString(item.gcs_uri) ??
    readNonEmptyString(item.video?.uri) ??
    readNonEmptyString(item.video?.gcsUri) ??
    readNonEmptyString(item.video?.gcs_uri);
  if (!videoBase64 && !videoUrl) return null;
  return {
    ...(videoUrl ? { videoUrl } : {}),
    ...(videoBase64 ? { videoBase64 } : {}),
  };
}

/** 从 Interactions API outputs / result 中提取视频产物 */
function extractOmniVideoArtifact(payload: {
  outputs?: OmniArtifactCandidate[];
  result?: OmniArtifactCandidate & {
    outputs?: OmniArtifactCandidate[];
    videos?: OmniArtifactCandidate[];
  };
}): { videoUrl?: string; videoBase64?: string } | null {
  const candidateLists: Array<OmniArtifactCandidate[] | undefined> = [
    payload.outputs,
    payload.result?.outputs,
    payload.result?.videos,
  ];
  for (const list of candidateLists) {
    if (!Array.isArray(list)) continue;
    const videoTyped = list.find((item) => item?.type?.toLowerCase() === 'video');
    const fromTyped = extractFromCandidate(videoTyped);
    if (fromTyped) return fromTyped;
    for (const item of list) {
      const extracted = extractFromCandidate(item);
      if (extracted) return extracted;
    }
  }
  return extractFromCandidate(payload.result);
}

/** 解析 Interactions API 轮询完整 GET URL */
function resolveOmniPollUrl(externalTaskId: string, resolved: ResolvedGeminiCallContext): string {
  if (externalTaskId.startsWith('http://') || externalTaskId.startsWith('https://')) {
    return externalTaskId;
  }
  if (externalTaskId.startsWith('interaction:')) {
    if (!resolved.projectId) {
      throw new ProviderError(
        'VALIDATION_ERROR',
        '轮询 Gemini Omni 任务缺少 Vertex AI 项目 ID，请检查渠道配置。',
      );
    }
    const id = externalTaskId.slice('interaction:'.length).trim();
    return `${buildVertexInteractionsBaseUrl(resolved.projectId)}/${encodeURIComponent(id)}`;
  }
  if (externalTaskId.startsWith('/v1/')) {
    return `https://aiplatform.googleapis.com${externalTaskId}`;
  }
  if (externalTaskId.startsWith('projects/')) {
    return `https://aiplatform.googleapis.com/v1/${externalTaskId}`;
  }
  const trailingId = externalTaskId.split('/interactions/').pop()?.trim() ?? externalTaskId;
  if (!resolved.projectId) {
    throw new ProviderError(
      'VALIDATION_ERROR',
      '轮询 Gemini Omni 任务缺少 Vertex AI 项目 ID，请检查渠道配置。',
    );
  }
  return `${buildVertexInteractionsBaseUrl(resolved.projectId)}/${encodeURIComponent(trailingId)}`;
}

/** 轮询 Vertex AI global Interactions API 获取 Gemini Omni 视频生成状态与产物 */
export async function pollOmniVideoTask(
  externalTaskId: string,
  resolved: ResolvedGeminiCallContext,
  ctx: ProviderContext,
): Promise<VideoPollResult> {
  const res = await ctx.httpClient.request({
    url: resolveOmniPollUrl(externalTaskId, resolved),
    method: 'GET',
    headers: resolved.headers,
    allowLocalService: ctx.config.isLocalService,
    signal: ctx.signal,
  });
  if (!res.ok) {
    const failure = extractHttpFailure(res);
    throw new ProviderError(failure.code, failure.message, { retryable: failure.retryable });
  }

  const json = safeParseJson<{
    state?: string;
    status?: string;
    done?: boolean;
    error?: { message?: string };
    outputs?: OmniArtifactCandidate[];
    result?: OmniArtifactCandidate & {
      outputs?: OmniArtifactCandidate[];
      videos?: OmniArtifactCandidate[];
    };
  }>(res.bodyText, 'Gemini Omni 视频轮询');

  const rawState = (readNonEmptyString(json.state) ?? readNonEmptyString(json.status) ?? '').toUpperCase();
  if (json.error || rawState === 'FAILED' || rawState === 'CANCELLED' || rawState === 'CANCELED') {
    return {
      status: 'failed',
      errorCode: 'PROVIDER_UPSTREAM_ERROR',
      errorMessage: json.error?.message ?? `Gemini Omni 视频任务失败（状态：${rawState || 'FAILED'}）。`,
    };
  }
  if (rawState === 'COMPLETED' || rawState === 'SUCCEEDED' || json.done === true) {
    const artifact = extractOmniVideoArtifact(json);
    if (!artifact) {
      return {
        status: 'failed',
        errorCode: 'PROVIDER_UPSTREAM_ERROR',
        errorMessage: 'Gemini Omni 任务已完成但响应缺少视频产物。',
      };
    }
    return { status: 'succeeded', progressPct: 100, ...artifact };
  }
  return { status: 'polling', progressPct: 50 };
}
