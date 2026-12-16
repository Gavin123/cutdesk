/** 全站统一的 LLM 推理等级（Reasoning Effort）四档枚举 */
export type ReasoningEffortLevel = 'off' | 'low' | 'medium' | 'high';

const GEMINI_BUDGET_BY_EFFORT: Readonly<Record<ReasoningEffortLevel, number>> = {
  off: 0,
  low: 1024,
  medium: 4096,
  high: 16384,
};

const GEMINI_LEVEL_BY_EFFORT: Readonly<Record<Exclude<ReasoningEffortLevel, 'off'>, 'LOW' | 'MEDIUM' | 'HIGH'>> = {
  low: 'LOW',
  medium: 'MEDIUM',
  high: 'HIGH',
};

/** 归一化历史或别名推理等级（兼容 auto/none/disabled/minimal/balanced/xhigh） */
export function normalizeReasoningEffort(raw: unknown): ReasoningEffortLevel | undefined {
  if (typeof raw !== 'string') return undefined;
  const val = raw.trim().toLowerCase();
  if (val === 'off' || val === 'none' || val === 'disabled') return 'off';
  if (val === 'low' || val === 'minimal') return 'low';
  if (val === 'medium' || val === 'auto' || val === 'balanced') return 'medium';
  if (val === 'high' || val === 'xhigh' || val === 'max') return 'high';
  return undefined;
}

/** 按优先级解析最终生效推理等级：defaultParams > 渠道 extraConfig > 'medium' */
export function resolveEffectiveReasoningEffort(
  defaultParams?: Record<string, unknown>,
  extraConfig?: Record<string, unknown>,
): ReasoningEffortLevel {
  return (
    normalizeReasoningEffort(defaultParams?.['reasoningEffort'])
    ?? normalizeReasoningEffort(extraConfig?.['reasoningEffort'])
    ?? 'medium'
  );
}

/** 按真实厂商协议向 OpenAI 兼容请求体注入推理参数，返回是否注入了扩展字段 */
export function applyOpenAiReasoningParams(
  body: Record<string, unknown>,
  opts: {
    modelId: string;
    baseUrl?: string | null;
    providerId?: string;
    effort: ReasoningEffortLevel;
  },
): boolean {
  const id = opts.modelId.trim().toLowerCase();
  const baseUrlLower = (opts.baseUrl ?? '').toLowerCase();
  const isGlm = /^glm([-_0-9]|$)/.test(id) || baseUrlLower.includes('bigmodel.cn');

  if (isGlm) {
    body['thinking'] = { type: opts.effort === 'off' ? 'disabled' : 'enabled' };
    return true;
  }

  if (opts.effort === 'off') {
    // 明确支持 thinking.type 开关的模型显式关闭；grok-* 等省略字段防止非推理模型报 400
    if (/^deepseek-(chat|v\d)/.test(id)) {
      body['thinking'] = { type: 'disabled' };
      return true;
    }
    return false;
  }

  body['reasoning_effort'] = opts.effort;
  return true;
}

/** 剥离 OpenAI 兼容请求体中的推理扩展字段（用于 400 不支持字段时自动降级重试） */
export function stripOpenAiReasoningParams(body: Record<string, unknown>): void {
  delete body['reasoning_effort'];
  delete body['thinking'];
}

/** 为 Google Gemini / Vertex AI 按模型代际构造 thinkingConfig（Gemini 3/4 禁用 MINIMAL） */
export function buildGeminiThinkingConfig(
  modelId: string,
  effort: ReasoningEffortLevel,
): Record<string, unknown> | undefined {
  if (/gemini-[34]/i.test(modelId)) {
    if (effort === 'off') {
      return { thinkingBudget: 0, includeThoughts: false };
    }
    return {
      thinkingLevel: GEMINI_LEVEL_BY_EFFORT[effort],
      includeThoughts: true,
    };
  }
  if (/gemini-2\.5/i.test(modelId)) {
    return {
      thinkingBudget: GEMINI_BUDGET_BY_EFFORT[effort],
      includeThoughts: effort !== 'off',
    };
  }
  return undefined;
}

/** Gemini 400 降级阶梯：优先从 thinkingLevel 退回 thinkingBudget，再剥离 thinkingConfig */
export function downgradeGeminiThinkingConfig(
  generationConfig: Record<string, unknown>,
  effort: ReasoningEffortLevel,
): boolean {
  const current = generationConfig['thinkingConfig'];
  if (!current || typeof current !== 'object') return false;
  if ('thinkingLevel' in current) {
    generationConfig['thinkingConfig'] = {
      thinkingBudget: GEMINI_BUDGET_BY_EFFORT[effort],
      includeThoughts: effort !== 'off',
    };
    return true;
  }
  delete generationConfig['thinkingConfig'];
  return true;
}

/** 判断上游 HTTP 400 是否由不支持的推理扩展参数引起，用于触发单次安全降级重试 */
export function isUnsupportedReasoningParamError(status: number, bodyText: string): boolean {
  if (status !== 400) return false;
  return /(reasoning_effort|thinkingConfig|thinkingLevel|thinkingBudget|\bthinking\b)/i.test(
    bodyText,
  );
}
