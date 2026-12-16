import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useDirectorStore } from '../src/stores/director.store.js';
import { useTelemetryStore } from '../src/stores/telemetry.store.js';

describe('M2.1 前端协同：3 秒键鼠防抢焦点退让与跟随视角控制', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('用户近 3 秒有活跃键鼠编辑时，总导演协同聚焦必须静默退让并挂起微徽标，绝不抢夺焦点', () => {
    const telemetry = useTelemetryStore();
    const director = useDirectorStore();
    const onChoreography = vi.fn();
    director.registerChoreographyHandler(onChoreography);

    // 模拟用户刚刚键入或拖拽
    telemetry.markUserInteraction(Date.now());
    expect(telemetry.isUserActivityLocked).toBe(true);

    director.handleIncomingChoreography({
      action: 'focus_shot',
      surface: 'split_dual',
      entityType: 'shot',
      entityId: 'sht_01TESTSHOT',
      respectUserActivityLock: true,
    });

    // 必须退让：绝不触发聚焦跳转，转为 deferredChoreography 微徽标
    expect(onChoreography).not.toHaveBeenCalled();
    expect(director.deferredChoreography?.entityId).toBe('sht_01TESTSHOT');

    // 用户主动点击「导演已更新·定位」微徽标后立即定位并清空徽标
    director.applyDeferredChoreography();
    expect(onChoreography).toHaveBeenCalledTimes(1);
    expect(director.deferredChoreography).toBeNull();
  });

  it('用户空闲且开启跟随时正常平滑聚焦；关闭跟随开关时保持退让', () => {
    const telemetry = useTelemetryStore();
    const director = useDirectorStore();
    const onChoreography = vi.fn();
    director.registerChoreographyHandler(onChoreography);

    // 初始空闲态（lastInteractionAtMs === 0）且 followDirectorEnabled === true
    expect(telemetry.isUserActivityLocked).toBe(false);
    director.handleIncomingChoreography({
      action: 'highlight',
      entityType: 'shot',
      entityId: 'sht_02TESTSHOT',
      respectUserActivityLock: true,
    });
    expect(onChoreography).toHaveBeenCalledTimes(1);
    expect(director.deferredChoreography).toBeNull();

    // 用户关闭「跟随导演视角」开关后，即使空闲也退让
    telemetry.followDirectorEnabled = false;
    director.handleIncomingChoreography({
      action: 'navigate',
      surface: 'canvas',
      respectUserActivityLock: true,
    });
    expect(onChoreography).toHaveBeenCalledTimes(1);
    expect(director.deferredChoreography?.surface).toBe('canvas');
  });
});
