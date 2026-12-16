/** 全站统一的 LLM 推理等级（思考强度）四档枚举 */
export type ReasoningEffortLevel = 'off' | 'low' | 'medium' | 'high';

export interface ReasoningEffortOption {
  value: ReasoningEffortLevel;
  label: string;
  shortLabel: string;
  hint: string;
}

export const REASONING_EFFORT_OPTIONS: readonly ReasoningEffortOption[] = [
  { value: 'off', label: '关闭', shortLabel: '关', hint: '不开启思考流，响应最快' },
  { value: 'low', label: '轻度', shortLabel: '轻', hint: '轻量思考，兼顾速度与准确度' },
  { value: 'medium', label: '标准', shortLabel: '中', hint: '均衡推理，适合日常导演协作' },
  { value: 'high', label: '深度', shortLabel: '深', hint: '深度推理，适合复杂拆镜与统筹' },
] as const;

/** 尝试将任意原始值解析为标准四档推理等级（兼容旧 auto/none/disabled/minimal/xhigh） */
export function parseReasoningEffort(raw: unknown): ReasoningEffortLevel | undefined {
  if (typeof raw !== 'string') return undefined;
  const val = raw.trim().toLowerCase();
  if (val === 'off' || val === 'none' || val === 'disabled') return 'off';
  if (val === 'low' || val === 'minimal') return 'low';
  if (val === 'medium' || val === 'auto' || val === 'balanced') return 'medium';
  if (val === 'high' || val === 'xhigh' || val === 'max') return 'high';
  return undefined;
}

/** 归一化推理等级并在未配置时回退默认档位（旧 auto 统一归为 medium） */
export function normalizeReasoningEffort(
  raw: unknown,
  fallback: ReasoningEffortLevel = 'medium',
): ReasoningEffortLevel {
  return parseReasoningEffort(raw) ?? fallback;
}

/** 按优先级解析展示/生效推理等级：路由 defaultParams > 渠道 extraConfig > 'medium' */
export function resolveEffectiveReasoningEffort(
  defaultParams?: Record<string, unknown>,
  extraConfig?: Record<string, unknown>,
): ReasoningEffortLevel {
  return (
    parseReasoningEffort(defaultParams?.['reasoningEffort'])
    ?? parseReasoningEffort(extraConfig?.['reasoningEffort'])
    ?? 'medium'
  );
}

/** 获取指定档位的完整展示元数据 */
export function getReasoningEffortMeta(raw: unknown): ReasoningEffortOption {
  const normalized = normalizeReasoningEffort(raw);
  return REASONING_EFFORT_OPTIONS.find((opt) => opt.value === normalized) ?? REASONING_EFFORT_OPTIONS[2]!;
}
