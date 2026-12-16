import type { AspectRatio } from '@cutdesk/shared';
import {
  joinBaseUrl,
  type BuiltVideoWireRequest,
  type WireBuildInput,
} from './openai-videos-v1.js';

/** 将画幅与分辨率映射为 DashScope / 通义万相标准 W*H 像素尺寸 */
function resolveDashScopeSize(aspectRatio: AspectRatio, resolution: string): string {
  const is1080 = resolution.toLowerCase() === '1080p';
  if (aspectRatio === '9:16') return is1080 ? '1080*1920' : '720*1280';
  if (aspectRatio === '1:1') return is1080 ? '1080*1080' : '960*960';
  if (aspectRatio === '4:3') return is1080 ? '1440*1080' : '960*720';
  if (aspectRatio === '3:4') return is1080 ? '1080*1440' : '720*960';
  return is1080 ? '1920*1080' : '1280*720';
}

/**
 * 规范 4：dashscope-video-synthesis（阿里百炼 / 通义万相透传协议）
 * POST /api/v1/services/aigc/video-generation/video-synthesis（自动附 X-DashScope-Async: enable）
 */
export function buildDashScopeVideoRequest(input: WireBuildInput): BuiltVideoWireRequest {
  const submitPath =
    input.endpointOverrides?.submitPath ??
    '/api/v1/services/aigc/video-generation/video-synthesis';
  const pollPathTemplate = input.endpointOverrides?.pollPathTemplate ?? '/api/v1/tasks/{taskId}';
  const cancelPathTemplate =
    input.endpointOverrides?.cancelPathTemplate ?? '/api/v1/tasks/{taskId}/cancel';

  const inputPayload: Record<string, unknown> = {
    prompt: input.plan.compiledPrompt,
  };

  if (input.plan.firstFrame) {
    const delivered = input.resolvedMediaMap.get(input.plan.firstFrame.mediaFileId);
    if (delivered) inputPayload['img_url'] = delivered.value;
  }
  if (input.plan.lastFrame) {
    const delivered = input.resolvedMediaMap.get(input.plan.lastFrame.mediaFileId);
    if (delivered) inputPayload['last_frame_url'] = delivered.value;
  }
  if (input.plan.orderedImageRefs.length > 0) {
    const refUrls: string[] = [];
    for (const ref of input.plan.orderedImageRefs) {
      const delivered = input.resolvedMediaMap.get(ref.media.mediaFileId);
      if (delivered) refUrls.push(delivered.value);
    }
    if (refUrls.length > 0) {
      inputPayload['ref_images_url'] = refUrls;
    }
  }

  const parameters: Record<string, unknown> = {
    size: resolveDashScopeSize(input.aspectRatio, input.resolution),
    duration: input.plan.resolvedDurationSec,
  };
  if (input.seed !== undefined) {
    parameters['seed'] = input.seed;
  }

  return {
    method: 'POST',
    submitUrl: joinBaseUrl(input.baseUrl, submitPath),
    pollUrlTemplate: joinBaseUrl(input.baseUrl, pollPathTemplate),
    cancelUrlTemplate: joinBaseUrl(input.baseUrl, cancelPathTemplate),
    headers: {
      'Content-Type': 'application/json',
      'X-DashScope-Async': 'enable',
      ...(input.endpointOverrides?.extraHeaders ?? {}),
    },
    body: {
      model: input.modelId,
      input: inputPayload,
      parameters,
    },
  };
}
