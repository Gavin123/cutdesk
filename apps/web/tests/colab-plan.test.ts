import { describe, expect, it, vi } from 'vitest';
import { applyStrategy, changeModel, createPlan, hasH3Video, planError, setPriority, submitPlan } from '../src/features/colab/colab-plan.js';
import type { ColabSuiteConfig } from '../src/stores/colab-types.js';

function config(): ColabSuiteConfig {
  return {
    apiMode: 'auto', quotaProject: '', idleShutdownMinutes: 20, autoSwitchAccount: true,
    gpuPriority: ['A100', 'L4'], selectedModes: ['video'],
    h3Preset: {
      presetId: 'drama_continuity', precision: 'fp8', qualityTier: 'balanced', steps: 12, cfgScale: 3.5,
      enableAntiBurn: true, enableMotionStabilizer: true, enableSeamlessAnimeVae: false,
    },
    autoAcquire: {
      strategyPreset: 'balanced', enabled: false, intervalSec: 45, maxAttempts: 20, maxDurationMin: 30,
      autoWarmup: true, keepAliveHold: false,
    },
    rcloneRemoteDir: 'gdrive:CutDesk', driveOwnerEmail: '', activeAccountAlias: '', accounts: [],
    keepAliveHold: false, rcloneConfExists: false,
  };
}

function actions() {
  return {
    saveConfig: vi.fn().mockResolvedValue(config()),
    startGpu: vi.fn().mockResolvedValue(undefined),
    startAutoAcquire: vi.fn().mockResolvedValue(undefined),
  };
}

describe('Colab 预热草稿', () => {
  it('仅选中 H3 视频模型时显示专属预设', () => {
    const models = [
      { id: 'wan', family: 'Wan', mediaType: 'video' as const },
      { id: 'h3', family: 'MiniMax-H3', mediaType: 'video' as const },
      { id: 'image', family: 'MiniMax-H3', mediaType: 'image' as const },
    ];
    expect(hasH3Video(['wan', 'image'], models)).toBe(false);
    expect(hasH3Video(['wan', 'h3'], models)).toBe(true);
  });
  it('编辑草稿不改变账号、网盘和已保存的预热参数', () => {
    const saved = config();
    const draft = createPlan(saved);
    draft.h3Preset.steps = 32;
    draft.autoAcquire.intervalSec = 80;
    draft.selectedModes.push('image');
    draft.gpuPriority.reverse();
    expect(saved).toEqual(config());
    expect(Object.keys(draft).sort()).toEqual(['autoAcquire', 'gpuPriority', 'h3Preset', 'selectedModes']);
    expect(draft.autoAcquire).not.toHaveProperty('enabled');
  });

  it('选择和移除模型，切换主模型不打乱其他顺序', () => {
    const ids = changeModel(['v', 'i'], 'w');
    expect(changeModel(ids, 'w', true)).toEqual(['w', 'v', 'i']);
    expect(changeModel(ids, 'v')).toEqual(['i', 'w']);
    expect(() => changeModel(['v'], 'v')).toThrow('至少');
    expect(() => changeModel(Array.from({ length: 24 }, (_, i) => String(i)), 'new')).toThrow('24');
  });

  it('预设同时更新卡型和排队限制，手动调整保留至少一个卡型', () => {
    const draft = createPlan(config());
    applyStrategy(draft, {
      id: 'budget_t4', name: '经济', description: '', gpuPriority: ['L4', 'T4'],
      intervalSec: 35, maxAttempts: 16, maxDurationMin: 20,
    });
    expect(draft.gpuPriority).toEqual(['L4', 'T4']);
    expect(draft.autoAcquire).toEqual({ strategyPreset: 'budget_t4', intervalSec: 35, maxAttempts: 16, maxDurationMin: 20 });
    setPriority(draft, ['T4']);
    setPriority(draft, []);
    expect(draft.gpuPriority).toEqual(['T4']);
    expect(draft.autoAcquire.strategyPreset).toBe('custom');
  });

  it('目录移除后不允许提交失效的模型', () => {
    const catalog = { models: [], h3Recipes: [], gpuStrategies: [], gpus: [] };
    expect(planError(createPlan(config()), catalog)).toContain('重新选择');
  });

  it('先保存本次选择，再用保存结果提交排队', async () => {
    const colab = actions();
    const draft = createPlan(config());
    draft.selectedModes = ['image', 'video'];
    setPriority(draft, ['L4']);
    colab.saveConfig.mockResolvedValue({ ...config(), ...draft });
    await submitPlan(colab, draft, 'queue');
    expect(colab.saveConfig).toHaveBeenCalledWith(draft);
    expect(colab.saveConfig.mock.invocationCallOrder[0]).toBeLessThan(colab.startAutoAcquire.mock.invocationCallOrder[0]!);
    expect(colab.startAutoAcquire).toHaveBeenCalledWith({ gpuPriority: ['L4'], intervalSec: 45, maxAttempts: 20, maxDurationMin: 30 });
    expect(colab.startGpu).not.toHaveBeenCalled();
  });

  it.each(['start', 'queue'] as const)('保存失败时禁止继续申请 %s', async (action) => {
    const colab = actions();
    colab.saveConfig.mockRejectedValue(new Error('保存失败'));
    await expect(submitPlan(colab, createPlan(config()), action)).rejects.toThrow('保存失败');
    expect(colab.startGpu).not.toHaveBeenCalled();
    expect(colab.startAutoAcquire).not.toHaveBeenCalled();
  });

  it('只保存不触发开机，开机时提交已保存的模型顺序', async () => {
    const colab = actions();
    const draft = createPlan(config());
    await submitPlan(colab, draft, 'save');
    expect(colab.startGpu).not.toHaveBeenCalled();
    await submitPlan(colab, draft, 'start');
    expect(colab.startGpu).toHaveBeenCalledWith({ selectedModes: ['video'] });
    expect(colab.startAutoAcquire).not.toHaveBeenCalled();
  });
});
