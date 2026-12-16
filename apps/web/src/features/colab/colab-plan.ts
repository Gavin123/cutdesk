import type { ColabCatalogSnapshot, ColabGpuTier, ColabSuiteConfig } from '../../stores/colab-types.js';
import type { useColabStore } from '../../stores/colab.store.js';

export type ColabPage = 'models' | 'quality' | 'gpu' | 'logs';
export type ColabPlan = ReturnType<typeof createPlan>;

/** 只编辑预热与排队字段，账号和网盘由各自的表单维护。 */
export function createPlan(config: ColabSuiteConfig) {
  const { strategyPreset, intervalSec, maxAttempts, maxDurationMin } = config.autoAcquire;
  return {
    selectedModes: [...new Set(config.selectedModes)],
    h3Preset: { ...config.h3Preset },
    gpuPriority: [...new Set(config.gpuPriority)],
    autoAcquire: { strategyPreset, intervalSec, maxAttempts, maxDurationMin },
  };
}

export function applyStrategy(plan: ColabPlan, strategy: ColabCatalogSnapshot['gpuStrategies'][number]) {
  const { id, intervalSec, maxAttempts, maxDurationMin } = strategy;
  if (id === 'custom') {
    plan.autoAcquire.strategyPreset = id;
    return;
  }
  plan.gpuPriority = [...strategy.gpuPriority];
  plan.autoAcquire = { strategyPreset: id, intervalSec, maxAttempts, maxDurationMin };
}

export function setPriority(plan: ColabPlan, tiers: ColabGpuTier[]) {
  if (!tiers.length) return;
  plan.gpuPriority = tiers;
  plan.autoAcquire.strategyPreset = 'custom';
}

export function changeModel(ids: string[], id: string, primary = false) {
  const other = ids.filter((key) => key !== id);
  if (ids.includes(id)) {
    if (primary) return [id, ...other];
    if (!other.length) throw new Error('请至少保留一个预热模型');
    return other;
  }
  if (ids.length >= 24) throw new Error('最多可同时预热 24 个模型');
  return [...ids, id];
}

export function hasH3Video(ids: string[], models: Pick<ColabCatalogSnapshot['models'][number], 'id' | 'family' | 'mediaType'>[]) {
  return models.some(model => ids.includes(model.id) && model.mediaType === 'video' && model.family === 'MiniMax-H3');
}

export function planError(plan: ColabPlan, catalog: ColabCatalogSnapshot): string | undefined {
  const { steps, cfgScale } = plan.h3Preset;
  const { intervalSec, maxAttempts, maxDurationMin } = plan.autoAcquire;
  if (plan.selectedModes.some((id) => !catalog.models.some((m) => m.id === id))) return '部分模型已不在目录中，请重新选择';
  if (!Number.isInteger(steps) || steps < 4 || steps > 60) return '采样步数应为 4 至 60 的整数';
  if (!Number.isFinite(cfgScale) || cfgScale < 1 || cfgScale > 15) return 'CFG 应在 1 至 15 之间';
  if (!Number.isInteger(intervalSec) || intervalSec < 20 || intervalSec > 300) return '排队间隔应为 20 至 300 秒的整数';
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 60) return '尝试次数应为 1 至 60 的整数';
  if (!Number.isInteger(maxDurationMin) || maxDurationMin < 2 || maxDurationMin > 120) return '排队时长应为 2 至 120 分钟的整数';
}

/** 排队接口从服务端读取已保存的预热模型，保存失败时不得发起申请。 */
export async function submitPlan(
  colab: Pick<ReturnType<typeof useColabStore>, 'saveConfig' | 'startGpu' | 'startAutoAcquire'>,
  plan: ColabPlan,
  action: 'save' | 'queue' | 'start',
) {
  const saved = await colab.saveConfig(plan);
  if (action === 'queue') {
    const { intervalSec, maxAttempts, maxDurationMin } = saved.autoAcquire;
    await colab.startAutoAcquire({ gpuPriority: saved.gpuPriority, intervalSec, maxAttempts, maxDurationMin });
  } else if (action === 'start') {
    await colab.startGpu({ selectedModes: saved.selectedModes });
  }
}
