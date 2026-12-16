/** 进程内运行期 400 自动视觉降级缓存：按渠道配置 ID + 模型隔离（缺失 configId 时回退插件 + 模型） */
const runtimeUnsupportedVisionByConfig = new Set<string>();
const runtimeUnsupportedVisionByProvider = new Set<string>();

const EXPLICIT_MULTIMODAL_PATTERNS: readonly RegExp[] = [
  /^grok-4/i,
  /^grok-2-vision/i,
  /^gemini-/i,
  /^gpt-4o/i,
  /^gpt-4\.1/i,
  /^gpt-4\.5/i,
  /^gpt-5/i,
  /^chatgpt-4o/i,
  /^claude-3/i,
  /^claude-4/i,
  /^claude-(?:sonnet|opus|haiku)/i,
  /^glm-4\.?\d*v/i,
  /^qwen.*-(?:vl|omni)/i,
  /^qvq/i,
  /^llava/i,
  /^pixtral/i,
  /^llama-3\.2-.*vision/i,
  /^doubao-.*vision/i,
  /^step-1v/i,
  /^kimi-.*vision/i,
];

const EXPLICIT_TEXT_ONLY_PATTERNS: readonly RegExp[] = [
  /^deepseek-(?:chat|reasoner|r1|v2|v3|coder)/i,
  /^qwen-(?:turbo|plus|max|long)/i,
  /^qwen(?:2|2\.5|3)-/i,
  /^glm-4-flash/i,
  /^glm-4-air/i,
  /^glm-4-plus/i,
  /^glm-4-long/i,
  /^glm-4\.5(?:-air|-flash)?$/i,
  /^moonshot-v1-/i,
  /^o1-mini/i,
  /^o3-mini/i,
  /^gpt-3\.5-/i,
];

const UNSUPPORTED_VISION_ERROR_PATTERN =
  /image_url|input_image|does not support image|image.*not support|unsupported.*image|vision.*not support|multimodal.*not support|unknown variant.*image|content must be a string|invalid.*image.*input|cannot process image/i;

function makeProviderCacheKey(providerId: string, modelId: string): string {
  return `${providerId.trim().toLowerCase()}::${modelId.trim().toLowerCase()}`;
}

function makeConfigCacheKey(configId: string, modelId: string): string {
  return `${configId.trim()}::${modelId.trim().toLowerCase()}`;
}

/** 精准判定模型是否支持原生多模态图像输入（显式配置 > 渠道级降级缓存 > 已知多模态/纯文本规则 > 未知兜底 true） */
export function resolveModelSupportsVision(params: {
  configId?: string;
  providerId: string;
  modelId: string;
  extraConfig?: Record<string, unknown>;
}): boolean {
  const explicit = params.extraConfig?.['supportsVision'];
  if (typeof explicit === 'boolean') return explicit;

  const provider = params.providerId.trim().toLowerCase();
  if (provider === 'mock-studio') return true;

  const model = params.modelId.trim();
  if (!model) return false;

  if (params.configId?.trim()) {
    if (runtimeUnsupportedVisionByConfig.has(makeConfigCacheKey(params.configId, model))) {
      return false;
    }
  } else if (runtimeUnsupportedVisionByProvider.has(makeProviderCacheKey(provider, model))) {
    return false;
  }

  if (provider === 'gemini-vertex') return true;

  for (const re of EXPLICIT_MULTIMODAL_PATTERNS) {
    if (re.test(model)) return true;
  }
  if (/^llama-3\..*-instruct/i.test(model) && !/vision/i.test(model)) {
    return false;
  }
  for (const re of EXPLICIT_TEXT_ONLY_PATTERNS) {
    if (re.test(model)) return false;
  }
  // 未知自定义/新发布模型默认放行，依赖运行期 HTTP 400 自动剥图安全降级
  return true;
}

/** 判断上游错误响应是否明确拒绝了图像输入（仅 HTTP 400 / 422 触发单次剥图降级） */
export function isUnsupportedVisionError(status: number, bodyText: string): boolean {
  if (status !== 400 && status !== 422) return false;
  return UNSUPPORTED_VISION_ERROR_PATTERN.test(bodyText);
}

/** 运行期记录该渠道配置/模型不支持视觉，按 configId 严格隔离避免同插件多渠道串台污染 */
export function markRuntimeVisionUnsupported(
  providerId: string,
  modelId: string,
  configId?: string,
): void {
  if (!modelId.trim()) return;
  if (configId?.trim()) {
    runtimeUnsupportedVisionByConfig.add(makeConfigCacheKey(configId, modelId));
    return;
  }
  runtimeUnsupportedVisionByProvider.add(makeProviderCacheKey(providerId, modelId));
}

/** 配置更新或删除时精准清理指定渠道配置的视觉降级缓存 */
export function invalidateRuntimeVisionCacheForConfig(configId: string): void {
  const prefix = `${configId.trim()}::`;
  for (const key of Array.from(runtimeUnsupportedVisionByConfig)) {
    if (key.startsWith(prefix)) runtimeUnsupportedVisionByConfig.delete(key);
  }
}

/** 仅用于单测重置运行期视觉降级缓存 */
export function clearRuntimeVisionCacheForTest(): void {
  runtimeUnsupportedVisionByConfig.clear();
  runtimeUnsupportedVisionByProvider.clear();
}
