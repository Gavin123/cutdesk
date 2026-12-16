import {
  joinBaseUrl,
  type BuiltVideoWireRequest,
  type WireBuildInput,
} from './openai-videos-v1.js';

/**
 * 规范 3：volcengine-ark-tasks（火山方舟 / Seedance 官方任务协议）
 * POST /api/v3/contents/generations/tasks，content[] 显式区分 text 与 role=first_frame/last_frame/reference_image
 */
export function buildVolcengineArkRequest(input: WireBuildInput): BuiltVideoWireRequest {
  const submitPath = input.endpointOverrides?.submitPath ?? '/api/v3/contents/generations/tasks';
  const pollPathTemplate =
    input.endpointOverrides?.pollPathTemplate ?? '/api/v3/contents/generations/tasks/{taskId}';
  const cancelPathTemplate =
    input.endpointOverrides?.cancelPathTemplate ?? '/api/v3/contents/generations/tasks/{taskId}';

  const content: Array<Record<string, unknown>> = [
    { type: 'text', text: input.plan.compiledPrompt },
  ];

  if (input.plan.firstFrame) {
    const delivered = input.resolvedMediaMap.get(input.plan.firstFrame.mediaFileId);
    if (delivered) {
      content.push({
        type: 'image_url',
        role: 'first_frame',
        image_url: { url: delivered.value },
      });
    }
  }

  if (input.plan.lastFrame) {
    const delivered = input.resolvedMediaMap.get(input.plan.lastFrame.mediaFileId);
    if (delivered) {
      content.push({
        type: 'image_url',
        role: 'last_frame',
        image_url: { url: delivered.value },
      });
    }
  }

  for (const ref of input.plan.orderedImageRefs) {
    const delivered = input.resolvedMediaMap.get(ref.media.mediaFileId);
    if (delivered) {
      content.push({
        type: 'image_url',
        role: 'reference_image',
        image_url: { url: delivered.value },
      });
    }
  }

  for (const ref of input.plan.orderedAudioRefs) {
    const delivered = input.resolvedMediaMap.get(ref.media.mediaFileId);
    if (delivered) {
      content.push({
        type: 'audio_url',
        role: 'reference_audio',
        audio_url: { url: delivered.value },
      });
    }
  }

  for (const ref of input.plan.orderedVideoRefs) {
    const delivered = input.resolvedMediaMap.get(ref.media.mediaFileId);
    if (delivered) {
      content.push({
        type: 'video_url',
        role: 'reference_video',
        video_url: { url: delivered.value },
      });
    }
  }

  const body: Record<string, unknown> = {
    model: input.modelId,
    content,
    duration: input.plan.resolvedDurationSec,
    ratio: input.aspectRatio,
    resolution: input.resolution,
  };
  if (input.plan.resolvedGenerateAudio !== undefined) {
    body['generate_audio'] = input.plan.resolvedGenerateAudio;
  }
  if (input.seed !== undefined) {
    body['seed'] = input.seed;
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
