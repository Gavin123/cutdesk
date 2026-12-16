import type { DryRunPreview, VideoRelayChannelProfile } from '@cutdesk/shared';
import { resolveVideoCapabilities } from '../capabilities/resolver.js';
import { compileVideoPromptPlan, type CompiledVideoPlan } from '../dialects/prompt-compiler.js';
import type { LocalMediaDescriptor, ResolvedMediaTransport } from '../transports/ports.js';
import type { CanonicalVideoRequest } from '../types.js';
import { buildCustomTemplateVideoRequest } from './custom-template.js';
import { buildDashScopeVideoRequest } from './dashscope-video.js';
import { buildNewApiVideoGenerationsRequest } from './newapi-generations.js';
import {
  buildOpenAiVideosV1Request,
  type BuiltVideoWireRequest,
  type WireBuildInput,
} from './openai-videos-v1.js';
import { buildVolcengineArkRequest } from './volcengine-ark.js';

const SENSITIVE_HEADER_PATTERN = /(authorization|api[-_]?key|token|secret|cookie)/i;

/** 脱敏任意单值凭证（保留少量首尾特征便于排查，严禁回显明文） */
function maskSecretValue(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '****';
  if (/^bearer\s+/i.test(trimmed)) {
    return sanitizeAuthorizationHeader(trimmed.replace(/^bearer\s+/i, '').trim());
  }
  if (trimmed.length <= 8) return '****';
  return `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}`;
}

/** 脱敏 Bearer Token / API Key 供干跑预检面板安全展示 */
export function sanitizeAuthorizationHeader(apiKey?: string): string {
  if (!apiKey) return 'Bearer <未配置密钥>';
  if (apiKey.length <= 8) return 'Bearer ****';
  return `Bearer ${apiKey.slice(0, 4)}****${apiKey.slice(-4)}`;
}

/** 全面脱敏请求头（覆盖 extraHeaders 中的大小写变体与 x-api-key / cookie 等敏感头） */
export function sanitizeHeadersForPreview(
  headers: Record<string, string>,
  apiKey?: string,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() === 'authorization') {
      continue;
    }
    result[key] = SENSITIVE_HEADER_PATTERN.test(key) ? maskSecretValue(val) : val;
  }
  result['Authorization'] = sanitizeAuthorizationHeader(apiKey);
  return result;
}

/** 按 wireProfileId 分派至 L4 全部 5 套正交网关报文构造器 */
export function dispatchVideoWireProfile(
  profile: VideoRelayChannelProfile,
  input: WireBuildInput,
): BuiltVideoWireRequest {
  if (profile.wireProfileId === 'openai-videos-v1') {
    return buildOpenAiVideosV1Request(input);
  }
  if (profile.wireProfileId === 'newapi-video-generations') {
    return buildNewApiVideoGenerationsRequest(input);
  }
  if (profile.wireProfileId === 'volcengine-ark-tasks') {
    return buildVolcengineArkRequest(input);
  }
  if (profile.wireProfileId === 'dashscope-video-synthesis') {
    return buildDashScopeVideoRequest(input);
  }
  return buildCustomTemplateVideoRequest(input);
}

/** 收集编译后计划中全部需要投递的唯一媒体描述符 */
export function collectUniquePlanMedia(plan: CompiledVideoPlan): LocalMediaDescriptor[] {
  const unique = new Map<string, LocalMediaDescriptor>();
  const add = (media?: LocalMediaDescriptor) => {
    if (media) unique.set(media.mediaFileId, media);
  };
  add(plan.firstFrame);
  add(plan.lastFrame);
  for (const ref of plan.orderedImageRefs) add(ref.media);
  for (const ref of plan.orderedAudioRefs) add(ref.media);
  for (const ref of plan.orderedVideoRefs) add(ref.media);
  return Array.from(unique.values());
}

export interface VideoDryRunInput {
  baseUrl: string;
  apiKey?: string;
  profile: VideoRelayChannelProfile;
  request: CanonicalVideoRequest;
}

/** L5 不扣费 Dry-Run 协议报文干跑预检器：零出站请求，完整串联 L1 -> L2 -> L4 输出脱敏请求快照 */
export function buildVideoDryRunPreview(input: VideoDryRunInput): DryRunPreview {
  const capabilities = resolveVideoCapabilities({
    modelId: input.request.modelId,
    discoveredDescription: input.request.discoveredDescription,
    channelOverrides: input.profile.capabilityOverrides,
  });

  const plan = compileVideoPromptPlan(
    input.request,
    capabilities,
    input.profile.promptDialectOverride,
  );

  // 干跑模式使用轻量占位投递引用，不读盘、不触发真实上传、不扣费
  const placeholderMap = new Map<string, ResolvedMediaTransport>();
  for (const media of collectUniquePlanMedia(plan)) {
    const mode = input.profile.mediaTransport.mode;
    const value =
      mode === 'inline-data-uri'
        ? `data:${media.mimeType};base64,<dry-run:${media.mediaFileId}:${media.byteSize}B>`
        : `https://staging.dry-run.invalid/${mode}/${media.mediaFileId}`;
    placeholderMap.set(media.mediaFileId, {
      mediaFileId: media.mediaFileId,
      mediaKind: media.mediaKind,
      kind: mode === 'inline-data-uri' ? 'data_uri' : 'remote_url',
      value,
      mimeType: media.mimeType,
      byteSize: media.byteSize,
    });
  }

  const resolution = input.request.resolution ?? capabilities.resolutions[0] ?? '720p';
  const built = dispatchVideoWireProfile(input.profile, {
    baseUrl: input.baseUrl,
    modelId: input.request.modelId,
    aspectRatio: input.request.aspectRatio,
    resolution,
    seed: input.request.seed,
    plan,
    resolvedMediaMap: placeholderMap,
    endpointOverrides: input.profile.endpointOverrides,
  });

  const sanitizedHeaders = sanitizeHeadersForPreview(built.headers, input.apiKey);

  return {
    wireProfileId: input.profile.wireProfileId,
    dialect: plan.dialect,
    mediaTransportMode: input.profile.mediaTransport.mode,
    method: built.method,
    submitUrl: built.submitUrl,
    pollUrlTemplate: built.pollUrlTemplate,
    sanitizedHeaders,
    body: built.body,
    warnings: plan.warnings,
  };
}
