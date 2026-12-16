import {
  joinBaseUrl,
  type BuiltVideoWireRequest,
  type WireBuildInput,
} from './openai-videos-v1.js';

/**
 * 规范 2：newapi-video-generations（POST /v1/videos/generations 扁平参数规范）
 * 硬红线：严禁将 scene_env 空镜或普通 reference_images[0] 误填进 image_url 首帧槽，
 * 仅当请求显式提供 firstFrame 时才输出 image_url。
 */
export function buildNewApiVideoGenerationsRequest(input: WireBuildInput): BuiltVideoWireRequest {
  const submitPath = input.endpointOverrides?.submitPath ?? '/v1/videos/generations';
  const pollPathTemplate =
    input.endpointOverrides?.pollPathTemplate ?? '/v1/videos/generations/{taskId}';
  const cancelPathTemplate =
    input.endpointOverrides?.cancelPathTemplate ?? '/v1/videos/generations/{taskId}/cancel';

  const body: Record<string, unknown> = {
    model: input.modelId,
    prompt: input.plan.compiledPrompt,
    duration: input.plan.resolvedDurationSec,
    aspect_ratio: input.aspectRatio,
    resolution: input.resolution,
  };

  if (input.plan.resolvedGenerateAudio !== undefined) {
    body['generate_audio'] = input.plan.resolvedGenerateAudio;
  }
  if (input.seed !== undefined) {
    body['seed'] = input.seed;
  }

  // 严格区分首尾帧槽与多图参考槽，绝不把场景空镜塞入 image_url
  if (input.plan.firstFrame) {
    const delivered = input.resolvedMediaMap.get(input.plan.firstFrame.mediaFileId);
    if (delivered) {
      body['image_url'] = delivered.value;
    }
  }
  if (input.plan.lastFrame) {
    const delivered = input.resolvedMediaMap.get(input.plan.lastFrame.mediaFileId);
    if (delivered) {
      body['last_frame_url'] = delivered.value;
    }
  }

  if (input.plan.orderedImageRefs.length > 0) {
    const refUrls: string[] = [];
    for (const ref of input.plan.orderedImageRefs) {
      const delivered = input.resolvedMediaMap.get(ref.media.mediaFileId);
      if (delivered) {
        refUrls.push(delivered.value);
      }
    }
    if (refUrls.length > 0) {
      body['reference_images'] = refUrls;
    }
  }

  if (input.plan.orderedAudioRefs.length > 0) {
    const audioUrls: string[] = [];
    for (const ref of input.plan.orderedAudioRefs) {
      const delivered = input.resolvedMediaMap.get(ref.media.mediaFileId);
      if (delivered) {
        audioUrls.push(delivered.value);
      }
    }
    if (audioUrls.length > 0) {
      body['reference_audios'] = audioUrls;
    }
  }

  if (input.plan.orderedVideoRefs.length > 0) {
    const videoUrls: string[] = [];
    for (const ref of input.plan.orderedVideoRefs) {
      const delivered = input.resolvedMediaMap.get(ref.media.mediaFileId);
      if (delivered) {
        videoUrls.push(delivered.value);
      }
    }
    if (videoUrls.length > 0) {
      body['reference_videos'] = videoUrls;
    }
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
    body,
  };
}
