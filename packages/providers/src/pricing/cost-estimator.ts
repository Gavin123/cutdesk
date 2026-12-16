import type { BudgetCalibration, ModelPricingEntry, PricingSettings } from '@cutdesk/shared';
import type { CostEstimateInput, CostEstimateResult } from '../types.js';

const DEFAULT_USD_TO_CNY_RATE = 7.2;

/** 四舍五入至小数点后 6 位，避免二进制浮点展示噪声 */
function roundCost(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/** 根据配置汇率换算 USD 与 CNY 双币种费用 */
function convertDualCurrency(
  amount: number,
  currency: 'USD' | 'CNY',
  usdToCnyRate: number,
): { estimatedCostUsd: number; estimatedCostCny: number } {
  if (currency === 'CNY') {
    return {
      estimatedCostUsd: roundCost(amount / usdToCnyRate),
      estimatedCostCny: roundCost(amount),
    };
  }
  return {
    estimatedCostUsd: roundCost(amount),
    estimatedCostCny: roundCost(amount * usdToCnyRate),
  };
}

/** 同步计算单次或批量请求的费用预估（用于生成前 CostGuard 拦截展示） */
export function estimateProviderCost(
  req: CostEstimateInput,
  pricing: PricingSettings | null,
): CostEstimateResult {
  const currency = pricing?.currency ?? 'USD';
  const usdToCnyRate = pricing?.usdToCnyRate ?? DEFAULT_USD_TO_CNY_RATE;
  const rule: ModelPricingEntry | undefined =
    pricing?.modelOverrides[req.modelId] ?? pricing?.defaultRule;

  if (!rule) {
    return {
      estimatedCost: 0,
      currency,
      estimatedCostUsd: 0,
      estimatedCostCny: 0,
      unitPrice: 0,
      unitCount: req.count ?? 1,
      isConfigured: false,
      note: '该渠道尚未配置单价规则，可在设置中心补充计价或点击同步中转站价格。',
    };
  }

  const count = req.count ?? 1;
  const multiplier = pricing?.priceMultiplier ?? 1;

  if (rule.unitType === 'token_1m') {
    const inM = (req.inputTokens ?? 0) / 1_000_000;
    const outM = (req.outputTokens ?? 0) / 1_000_000;
    const inPrice = rule.inputPricePerUnit ?? rule.unitPrice ?? 0;
    const outPrice = rule.outputPricePerUnit ?? rule.unitPrice ?? 0;
    const estimated = roundCost((inM * inPrice + outM * outPrice) * count * multiplier);
    const dual = convertDualCurrency(estimated, currency, usdToCnyRate);
    return {
      estimatedCost: estimated,
      currency,
      ...dual,
      unitPrice: inPrice,
      unitCount: inM + outM,
      isConfigured: true,
      note: `按每百万 Token 计费（输入 ${inPrice} / 输出 ${outPrice} ${currency}，倍率 ${multiplier}）。`,
    };
  }

  const unitPrice = rule.unitPrice ?? 0;
  let unitCount = count;

  if (rule.unitType === 'video_second') {
    unitCount = (req.durationSec ?? 5) * count;
  } else if (rule.unitType === 'tts_1k_chars') {
    unitCount = ((req.textChars ?? 0) / 1000) * count;
  }

  const estimated = roundCost(unitCount * unitPrice * multiplier);
  const dual = convertDualCurrency(estimated, currency, usdToCnyRate);
  return {
    estimatedCost: estimated,
    currency,
    ...dual,
    unitPrice,
    unitCount: roundCost(unitCount),
    isConfigured: true,
    note: `按 ${rule.unitType} 计费（单价 ${unitPrice} ${currency} × ${roundCost(unitCount)} × 倍率 ${multiplier}）。`,
  };
}

export interface CalibratedBudgetSnapshot {
  budgetUsd: number;
  totalSpentUsd: number;
  remainingUsd: number;
  usageRatio: number;
  creditsPortalUrl: string | null;
}

/** 构造 GCP Vertex 精准直达赠金结算页 URL（规避多账号分流页） */
export function buildGcpCreditsPortalUrl(billingAccountId?: string): string | null {
  const trimmed = billingAccountId?.trim();
  if (!trimmed) return null;
  return `https://console.cloud.google.com/billing/${encodeURIComponent(trimmed)}/credits`;
}

/** 计算云赠金实测校准后的当前剩余预算（校准基线 + 校准时刻后 usage_ledger 增量消耗） */
export function computeCalibratedBudget(
  calibration: BudgetCalibration,
  incrementalLedgerUsd: number,
): CalibratedBudgetSnapshot {
  const totalSpentUsd = roundCost(calibration.calibratedSpentUsd + Math.max(0, incrementalLedgerUsd));
  const remainingUsd = roundCost(Math.max(0, calibration.budgetUsd - totalSpentUsd));
  const usageRatio =
    calibration.budgetUsd > 0 ? Math.min(1, roundCost(totalSpentUsd / calibration.budgetUsd)) : 0;
  const creditsPortalUrl =
    calibration.creditsPortalUrl ?? buildGcpCreditsPortalUrl(calibration.billingAccountId);

  return {
    budgetUsd: calibration.budgetUsd,
    totalSpentUsd,
    remainingUsd,
    usageRatio,
    creditsPortalUrl,
  };
}
