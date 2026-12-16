import type { VideoRelayChannelProfile, VideoWireProfileId } from '@cutdesk/shared';
import { ProviderError, type SafeMultipartField } from '../transports/ports.js';
import type { ImageGenerateRequest, ProviderContext, TtsVoiceItem } from '../types.js';
import { extractHttpFailure } from '../wire-profiles/extractor.js';

export const DEFAULT_VIDEO_RELAY_PROFILE: VideoRelayChannelProfile = {
  wireProfileId: 'openai-videos-v1',
  mediaTransport: { mode: 'inline-data-uri' },
};

export const DEFAULT_VIDEO_POLL_PATHS: Record<VideoWireProfileId, string> = {
  'openai-videos-v1': '/v1/videos/{taskId}',
  'newapi-video-generations': '/v1/videos/generations/{taskId}',
  'volcengine-ark-tasks': '/api/v3/contents/generations/tasks/{taskId}',
  'dashscope-video-synthesis': '/api/v1/tasks/{taskId}',
  'custom-json-template': '/v1/videos/{taskId}',
};

export const DEFAULT_VIDEO_CANCEL_PATHS: Record<VideoWireProfileId, string> = {
  'openai-videos-v1': '/v1/videos/{taskId}/cancel',
  'newapi-video-generations': '/v1/videos/generations/{taskId}/cancel',
  'volcengine-ark-tasks': '/api/v3/contents/generations/tasks/{taskId}',
  'dashscope-video-synthesis': '/api/v1/tasks/{taskId}/cancel',
  'custom-json-template': '/v1/videos/{taskId}/cancel',
};

/** 校验并提取必填的渠道 baseUrl */
export function requireBaseUrl(ctx: ProviderContext): string {
  const baseUrl = ctx.config.baseUrl?.trim();
  if (!baseUrl) {
    throw new ProviderError('VALIDATION_ERROR', `渠道「${ctx.config.name}」未配置接口地址 baseUrl。`);
  }
  return baseUrl;
}

/** 构造统一鉴权请求头（清除异大小写重复 authorization 键） */
export function buildAuthHeaders(
  ctx: ProviderContext,
  extra?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  for (const [key, val] of Object.entries(extra ?? {})) {
    if (ctx.config.apiKey && key.toLowerCase() === 'authorization') {
      continue;
    }
    headers[key] = val;
  }
  if (ctx.config.apiKey) {
    headers['Authorization'] = `Bearer ${ctx.config.apiKey}`;
  }
  return headers;
}

/** 安全解析上游 JSON 响应体，遇到畸形或 HTML 响应时转交 L5 解包器 */
export function parseJsonOrThrow(bodyText: string, status: number): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    throw new ProviderError('PROVIDER_UPSTREAM_ERROR', `上游返回非预期 JSON 结构（HTTP ${status}）。`);
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    const failure = extractHttpFailure({ status, ok: false, headers: {}, bodyText });
    throw new ProviderError(failure.code, failure.message, { retryable: failure.retryable });
  }
}

/** 构造仅含认证信息的请求头（multipart 上传专用，严禁写入 Content-Type: application/json） */
export function buildMultipartAuthHeaders(ctx: ProviderContext): Record<string, string> {
  return ctx.config.apiKey ? { Authorization: `Bearer ${ctx.config.apiKey}` } : {};
}

function inferImageExt(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes('jpeg') || lower.includes('jpg')) return 'jpg';
  if (lower.includes('webp')) return 'webp';
  return 'png';
}

/** 构造 OpenAI 兼容 /v1/images/edits 标准 multipart/form-data 表单字段 */
export async function buildImageEditMultipartFields(
  req: ImageGenerateRequest,
  ctx: ProviderContext,
  prompt: string,
): Promise<SafeMultipartField[]> {
  const sourceRaw = await ctx.mediaProcessor.readBase64(req.sourceImage!);
  const fields: SafeMultipartField[] = [
    { kind: 'text', name: 'model', value: req.modelId },
    { kind: 'text', name: 'prompt', value: prompt },
    { kind: 'text', name: 'response_format', value: 'b64_json' },
  ];
  if (req.size?.trim()) {
    fields.push({ kind: 'text', name: 'size', value: req.size.trim() });
  }
  fields.push({
    kind: 'file',
    name: 'image',
    filename: `source.${inferImageExt(sourceRaw.mimeType)}`,
    mimeType: sourceRaw.mimeType,
    dataBase64: sourceRaw.base64,
  });
  if (req.maskImage) {
    const maskRaw = await ctx.mediaProcessor.readBase64(req.maskImage);
    fields.push({
      kind: 'file',
      name: 'mask',
      filename: 'mask.png',
      mimeType: maskRaw.mimeType || 'image/png',
      dataBase64: maskRaw.base64,
    });
  }
  return fields;
}

/** OpenAI 兼容预置 TTS 音色目录 */
export const OPENAI_COMPAT_TTS_VOICES: readonly TtsVoiceItem[] = [
  {
    voiceId: 'alloy',
    name: 'Alloy（通用平衡）',
    language: 'multilingual',
    gender: 'neutral',
    tags: ['中性', '通用', '平衡', '旁白'],
    description: '通用平衡音色，适合旁白与中性角色',
  },
  {
    voiceId: 'echo',
    name: 'Echo（沉稳男声）',
    language: 'multilingual',
    gender: 'male',
    tags: ['男声', '沉稳', '青年', '温润', '霸总'],
    description: '沉稳清朗的青年与成熟男声',
  },
  {
    voiceId: 'fable',
    name: 'Fable（叙事旁白）',
    language: 'multilingual',
    gender: 'male',
    tags: ['男声', '叙事', '旁白', '古风', '长者'],
    description: '富有叙事感染力的低沉旁白与古风男声',
  },
  {
    voiceId: 'nova',
    name: 'Nova（清亮女声）',
    language: 'multilingual',
    gender: 'female',
    tags: ['女声', '清亮', '少女', '御姐', '明快'],
    description: '清亮干练且富有活力的女声',
  },
  {
    voiceId: 'shimmer',
    name: 'Shimmer（柔和女声）',
    language: 'multilingual',
    gender: 'female',
    tags: ['女声', '柔和', '温柔', '温婉', '现代'],
    description: '柔和温暖的现代与古风温婉女声',
  },
];

/** 解析当前渠道生效的 5 层视频中转 Profile */
export function getVideoRelayProfile(ctx: ProviderContext): VideoRelayChannelProfile {
  return ctx.config.relayProfile ?? DEFAULT_VIDEO_RELAY_PROFILE;
}
