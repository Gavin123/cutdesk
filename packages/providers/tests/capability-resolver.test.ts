import { describe, expect, it } from 'vitest';
import {
  buildGcpCreditsPortalUrl,
  clampDurationToCapability,
  computeCalibratedBudget,
  estimateProviderCost,
  extractCapabilitiesFromDescription,
  resolveVideoCapabilities,
} from '../src/index.js';

describe('L1 能力解析器与费用/云赠金计算', () => {
  it('能从动态描述中精准提取连续与离散时长并过滤 300s出 等耗时噪声', () => {
    const seedanceDesc = extractCapabilitiesFromDescription(
      '高稳高速通道，约300s出视频，支持 4-15s，1080p，最多9张参考图，超时600s自动退款',
    );
    expect(seedanceDesc.duration).toEqual({ kind: 'range', minSec: 4, maxSec: 15 });
    expect(seedanceDesc.resolutions).toEqual(['1080p']);
    expect(seedanceDesc.maxRefImages).toBe(9);

    const klingDesc = extractCapabilitiesFromDescription(
      '预计120秒出片，支持 5s/10s 两种时长，支持 720p / 1080p',
    );
    expect(klingDesc.duration).toEqual({ kind: 'discrete', valuesSec: [5, 10] });
    expect(klingDesc.resolutions).toEqual(['720p', '1080p']);

    // 纯耗时噪声不应被误识别为视频时长
    const onlyNoise = extractCapabilitiesFromDescription('预计180s完成，平均耗时90秒出图');
    expect(onlyNoise.duration).toBeUndefined();
  });

  it('严格执行三层优先级：渠道覆写 > 动态描述探测 > 内置模型家族知识库', () => {
    const resolved = resolveVideoCapabilities({
      modelId: 'doubao-seedance-2-5-pro',
      discoveredDescription: '支持 4-20s，720p',
      channelOverrides: {
        duration: { kind: 'range', minSec: 5, maxSec: 12 },
        maxRefImages: 6,
      },
    });
    expect(resolved.family).toBe('seedance-2.5');
    expect(resolved.duration).toEqual({ kind: 'range', minSec: 5, maxSec: 12 });
    expect(resolved.resolutions).toEqual(['720p']);
    expect(resolved.maxRefImages).toBe(6);
  });

  it('时长收敛能对连续区间与离散档位给出准确截断提示', () => {
    const rangeClamp = clampDurationToCapability(
      20,
      { kind: 'range', minSec: 4, maxSec: 15 },
      'seedance-2.0',
    );
    expect(rangeClamp.resolvedSec).toBe(15);
    expect(rangeClamp.wasTruncated).toBe(true);
    expect(rangeClamp.warning).toContain('截断为 15s');

    const discreteClamp = clampDurationToCapability(
      12,
      { kind: 'discrete', valuesSec: [4, 6, 8] },
      'veo-3',
    );
    expect(discreteClamp.resolvedSec).toBe(8);
    expect(discreteClamp.wasTruncated).toBe(true);

    const nearestClamp = clampDurationToCapability(
      7,
      { kind: 'discrete', valuesSec: [4, 6, 8] },
      'veo-3',
    );
    expect([6, 8]).toContain(nearestClamp.resolvedSec);
    expect(nearestClamp.wasAdjusted).toBe(true);
  });

  it('费用预估与云赠金校准链接拼装准确无误', () => {
    const videoCost = estimateProviderCost(
      { modality: 'video', modelId: 'seedance-2.5', durationSec: 10, count: 3 },
      {
        currency: 'USD',
        usdToCnyRate: 7.2,
        priceMultiplier: 0.8,
        modelOverrides: { 'seedance-2.5': { unitType: 'video_second', unitPrice: 0.05 } },
      },
    );
    expect(videoCost.isConfigured).toBe(true);
    expect(videoCost.estimatedCost).toBe(1.2);
    expect(videoCost.estimatedCostUsd).toBe(1.2);
    expect(videoCost.estimatedCostCny).toBe(8.64);

    const cnyCost = estimateProviderCost(
      { modality: 'image', modelId: 'flux-pro', count: 2 },
      {
        currency: 'CNY',
        usdToCnyRate: 7.2,
        priceMultiplier: 1,
        modelOverrides: { 'flux-pro': { unitType: 'image', unitPrice: 3.6 } },
      },
    );
    expect(cnyCost.estimatedCost).toBe(7.2);
    expect(cnyCost.estimatedCostCny).toBe(7.2);
    expect(cnyCost.estimatedCostUsd).toBe(1);

    expect(buildGcpCreditsPortalUrl('01A2B3-C4D5E6-F78901')).toBe(
      'https://console.cloud.google.com/billing/01A2B3-C4D5E6-F78901/credits',
    );

    const budget = computeCalibratedBudget(
      {
        budgetUsd: 300,
        calibratedSpentUsd: 42.5,
        calibratedAt: '2026-12-10T10:00:00Z',
        billingAccountId: '01A2B3-C4D5E6-F78901',
      },
      7.5,
    );
    expect(budget.totalSpentUsd).toBe(50);
    expect(budget.remainingUsd).toBe(250);
    expect(budget.creditsPortalUrl).toContain('/billing/01A2B3-C4D5E6-F78901/credits');
  });
});
