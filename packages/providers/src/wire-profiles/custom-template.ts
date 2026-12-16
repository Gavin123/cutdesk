import { ProviderError } from '../transports/ports.js';
import {
  joinBaseUrl,
  type BuiltVideoWireRequest,
  type WireBuildInput,
} from './openai-videos-v1.js';

/** 递归替换 JSON 模板中的变量占位符：整值占位符保留原始类型（number/array），内联占位符转为字符串 */
function renderTemplateNode(node: unknown, vars: Record<string, unknown>): unknown {
  if (typeof node === 'string') {
    const exactMatch = node.match(/^\{\{([A-Za-z0-9_]+)\}\}$/);
    if (exactMatch?.[1] && exactMatch[1] in vars) {
      return vars[exactMatch[1]];
    }
    return node.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (_full, key: string) => {
      const val = vars[key];
      if (val === undefined || val === null) return '';
      return typeof val === 'string' ? val : JSON.stringify(val);
    });
  }

  if (Array.isArray(node)) {
    // 过滤未解析出的可选占位符，避免向网关提交含 null 元素的数组
    return node
      .map((item) => renderTemplateNode(item, vars))
      .filter((item) => item !== undefined);
  }

  if (node !== null && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      const rendered = renderTemplateNode(v, vars);
      // 整值占位符解析为 undefined 时省略可选字段，避免向非标网关发 null 触发 400
      if (rendered !== undefined) {
        out[k] = rendered;
      }
    }
    return out;
  }

  return node;
}

/**
 * 规范 5：custom-json-template（万能声明式 JSON 模板映射器）
 * 允许用户通过 endpointOverrides.customBodyTemplate 零代码适配任意非标小众中转网关。
 */
export function buildCustomTemplateVideoRequest(input: WireBuildInput): BuiltVideoWireRequest {
  const overrides = input.endpointOverrides;
  if (!overrides?.customBodyTemplate) {
    throw new ProviderError(
      'VALIDATION_ERROR',
      'custom-json-template 报文规范必须在 endpointOverrides.customBodyTemplate 中提供 JSON 模板。',
    );
  }

  const submitPath = overrides.submitPath ?? '/v1/videos';
  const pollPathTemplate = overrides.pollPathTemplate ?? '/v1/videos/{taskId}';

  const refImageUrls: string[] = [];
  for (const ref of input.plan.orderedImageRefs) {
    const delivered = input.resolvedMediaMap.get(ref.media.mediaFileId);
    if (delivered) refImageUrls.push(delivered.value);
  }
  const refAudioUrls: string[] = [];
  for (const ref of input.plan.orderedAudioRefs) {
    const delivered = input.resolvedMediaMap.get(ref.media.mediaFileId);
    if (delivered) refAudioUrls.push(delivered.value);
  }
  const refVideoUrls: string[] = [];
  for (const ref of input.plan.orderedVideoRefs) {
    const delivered = input.resolvedMediaMap.get(ref.media.mediaFileId);
    if (delivered) refVideoUrls.push(delivered.value);
  }

  const firstFrameUrl = input.plan.firstFrame
    ? input.resolvedMediaMap.get(input.plan.firstFrame.mediaFileId)?.value
    : undefined;
  const lastFrameUrl = input.plan.lastFrame
    ? input.resolvedMediaMap.get(input.plan.lastFrame.mediaFileId)?.value
    : undefined;

  const vars: Record<string, unknown> = {
    model: input.modelId,
    prompt: input.plan.compiledPrompt,
    duration: input.plan.resolvedDurationSec,
    resolution: input.resolution,
    aspectRatio: input.aspectRatio,
    generateAudio: input.plan.resolvedGenerateAudio,
    seed: input.seed,
    firstFrameUrl,
    lastFrameUrl,
    refImageUrls,
    refAudioUrls,
    refVideoUrls,
    refImageUrl0: refImageUrls[0],
    refImageUrl1: refImageUrls[1],
  };

  const renderedBody = renderTemplateNode(overrides.customBodyTemplate, vars) as Record<
    string,
    unknown
  >;

  return {
    method: 'POST',
    submitUrl: joinBaseUrl(input.baseUrl, submitPath),
    pollUrlTemplate: joinBaseUrl(input.baseUrl, pollPathTemplate),
    ...(overrides.cancelPathTemplate
      ? { cancelUrlTemplate: joinBaseUrl(input.baseUrl, overrides.cancelPathTemplate) }
      : {}),
    headers: {
      'Content-Type': 'application/json',
      ...(overrides.extraHeaders ?? {}),
    },
    body: renderedBody,
  };
}
