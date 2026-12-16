import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import {
  resolveChoreographyRoute,
  useDirectorBridgeStore,
  type ChoreographyExecContext,
} from '../src/stores/director-bridge.store.js';
import { useTelemetryStore } from '../src/stores/telemetry.store.js';

function createMockExecContext(initialPath = '/'): {
  ctx: ChoreographyExecContext;
  push: ReturnType<typeof vi.fn>;
  replace: ReturnType<typeof vi.fn>;
  setPath: (path: string, query?: Record<string, string>) => void;
} {
  const currentRoute = ref({
    path: initialPath,
    fullPath: initialPath,
    query: {} as Record<string, string>,
  });
  const push = vi.fn(async (to: string) => {
    currentRoute.value = { path: to.split('?')[0]!, fullPath: to, query: {} };
  });
  const replace = vi.fn(async (loc: { query?: Record<string, unknown> }) => {
    const query: Record<string, string> = {};
    if (loc.query) {
      for (const [k, v] of Object.entries(loc.query)) {
        if (typeof v === 'string') query[k] = v;
      }
    }
    const qs = new URLSearchParams(query).toString();
    currentRoute.value = {
      path: currentRoute.value.path,
      fullPath: qs ? `${currentRoute.value.path}?${qs}` : currentRoute.value.path,
      query,
    };
  });
  return {
    ctx: {
      router: {
        push: push as unknown as ChoreographyExecContext['router']['push'],
        replace: replace as unknown as ChoreographyExecContext['router']['replace'],
        currentRoute: currentRoute as unknown as ChoreographyExecContext['router']['currentRoute'],
      },
      fallbackProjectId: 'prj_01TESTPROJECT',
    },
    push,
    replace,
    setPath: (path: string, query: Record<string, string> = {}) => {
      const qs = new URLSearchParams(query).toString();
      currentRoute.value = { path, fullPath: qs ? `${path}?${qs}` : path, query };
    },
  };
}

describe('director-bridge.store：全应用路由推导、3 秒活跃锁退让与安全填表', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    useDirectorBridgeStore().clearHudTimer();
  });

  it('resolveChoreographyRoute 覆盖全站 7 类路由与精确 query 推导', () => {
    const pid = 'prj_01DEMO';

    expect(resolveChoreographyRoute({ action: 'navigate', surface: 'projects', respectUserActivityLock: true }, pid)).toBe('/');
    expect(
      resolveChoreographyRoute(
        {
          action: 'focus_asset',
          surface: 'pipeline',
          pipelineStage: 'assets',
          entityType: 'asset',
          entityId: 'ast_01CHAR',
          respectUserActivityLock: true,
        },
        pid,
      ),
    ).toBe('/studio/prj_01DEMO?stage=assets&assetId=ast_01CHAR');
    expect(
      resolveChoreographyRoute(
        { action: 'navigate', surface: 'canvas', tab: 'graph', respectUserActivityLock: true },
        pid,
      ),
    ).toBe('/canvas/prj_01DEMO?tab=graph');
    expect(resolveChoreographyRoute({ action: 'navigate', surface: 'writer', respectUserActivityLock: true }, pid)).toBe(
      '/writer/prj_01DEMO',
    );
    expect(resolveChoreographyRoute({ action: 'navigate', surface: 'viral', respectUserActivityLock: true }, pid)).toBe(
      '/viral/prj_01DEMO',
    );
    expect(
      resolveChoreographyRoute(
        { action: 'navigate', surface: 'settings', tab: 'skills', respectUserActivityLock: true },
        pid,
      ),
    ).toBe('/settings?section=skills');
    expect(
      resolveChoreographyRoute({ action: 'navigate', surface: 'marketplace', respectUserActivityLock: true }, pid),
    ).toBe('/marketplace');
  });

  it('3 秒活跃编辑锁生效时暂存 queuedEvent 不立刻跳页，applyQueuedNow 后才真正导航', () => {
    const telemetry = useTelemetryStore();
    const bridge = useDirectorBridgeStore();
    const { ctx, push } = createMockExecContext('/studio/prj_01TESTPROJECT');

    // 模拟用户近 3 秒正在活跃输入
    telemetry.markUserInteraction(Date.now());
    expect(telemetry.isUserActivelyEditing()).toBe(true);

    bridge.executeChoreography(
      {
        action: 'focus_asset',
        surface: 'pipeline',
        pipelineStage: 'assets',
        entityType: 'asset',
        entityId: 'ast_01HERO',
        respectUserActivityLock: true,
      },
      ctx,
    );

    expect(push).not.toHaveBeenCalled();
    expect(bridge.queuedEvent?.entityId).toBe('ast_01HERO');
    expect(bridge.hud.visible).toBe(true);
    expect(bridge.hud.mode).toBe('queued');

    // 用户点击「立即应用」后才真正导航并更新聚焦实体
    bridge.applyQueuedNow(ctx);

    expect(push).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith('/studio/prj_01TESTPROJECT?stage=assets&assetId=ast_01HERO');
    expect(telemetry.selectedAssetIds).toEqual(['ast_01HERO']);
    expect(bridge.queuedEvent).toBeNull();
    expect(bridge.hud.mode).toBe('executing');
  });

  it('fill_form 写入 pendingFormFill 并可被 consumeFormFill 精确消费，同时支持 set_control 与 switch_stage', () => {
    const telemetry = useTelemetryStore();
    const bridge = useDirectorBridgeStore();
    const { ctx, push, replace, setPath } = createMockExecContext('/');

    // 初始空闲态直接执行 fill_form
    expect(telemetry.isUserActivelyEditing()).toBe(false);
    bridge.executeChoreography(
      {
        action: 'fill_form',
        formTarget: 'shot_editor',
        entityId: 'sht_01SHOT',
        formFields: { shotSize: '特写', cameraMove: '缓慢推镜', visualPrompt: '@陆小凡 雨夜回眸' },
        respectUserActivityLock: true,
      },
      ctx,
    );

    expect(push).toHaveBeenCalledWith('/studio/prj_01TESTPROJECT?stage=storyboard');
    expect(bridge.pendingFormFill).not.toBeNull();
    expect(bridge.pendingFormFill?.formTarget).toBe('shot_editor');
    expect(bridge.pendingFormFill?.entityId).toBe('sht_01SHOT');
    expect(bridge.pendingFormFill?.formFields['shotSize']).toBe('特写');

    const fillId = bridge.pendingFormFill!.id;
    // 错误 id 不误消费
    bridge.consumeFormFill('fill_wrong_id');
    expect(bridge.pendingFormFill).not.toBeNull();

    // 匹配 id 精确消费
    bridge.consumeFormFill(fillId);
    expect(bridge.pendingFormFill).toBeNull();

    // 验证 set_control 写入与消费
    bridge.executeChoreography(
      { action: 'set_control', controlKey: 'canvas_tab', controlValue: 'graph', respectUserActivityLock: false },
      ctx,
    );
    expect(bridge.pendingControl?.controlKey).toBe('canvas_tab');
    expect(bridge.pendingControl?.controlValue).toBe('graph');
    bridge.consumeControl(bridge.pendingControl!.id);
    expect(bridge.pendingControl).toBeNull();

    // 验证位于 /studio 下 switch_stage 使用 router.replace 更新 query
    setPath('/studio/prj_01TESTPROJECT', { stage: 'script' });
    bridge.executeChoreography(
      { action: 'switch_stage', pipelineStage: 'export', respectUserActivityLock: false },
      ctx,
    );
    expect(replace).toHaveBeenCalledWith({ query: { stage: 'export' } });
    expect(telemetry.pipelineStage).toBe('export');
  });
});
