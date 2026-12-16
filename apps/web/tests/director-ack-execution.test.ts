import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, ref } from 'vue';
import { directorApi } from '../src/features/director/director-api.js';
import {
  useDirectorBridgeStore,
  type ChoreographyExecContext,
} from '../src/stores/director-bridge.store.js';
import { useDirectorStore } from '../src/stores/director.store.js';
import { useProjectGraphStore } from '../src/stores/project-graph.store.js';
import { useTelemetryStore } from '../src/stores/telemetry.store.js';

function createCustomRouterCtx(
  initialPath: string,
  pushHandler: (to: string, currentRoute: ReturnType<typeof ref<{ path: string; fullPath: string; query: Record<string, string> }>>) => Promise<unknown> | unknown,
): { ctx: ChoreographyExecContext; push: ReturnType<typeof vi.fn> } {
  const currentRoute = ref({
    path: initialPath.split('?')[0]!,
    fullPath: initialPath,
    query: Object.fromEntries(new URLSearchParams(initialPath.split('?')[1] ?? '').entries()),
  });
  const push = vi.fn(async (to: string) => pushHandler(to, currentRoute));
  const replace = vi.fn(async (loc: { query?: Record<string, unknown> }) => {
    const query: Record<string, string> = {};
    for (const [k, v] of Object.entries(loc.query ?? {})) {
      if (typeof v === 'string') query[k] = v;
    }
    const qs = new URLSearchParams(query).toString();
    currentRoute.value = { path: currentRoute.value.path, fullPath: qs ? `${currentRoute.value.path}?${qs}` : currentRoute.value.path, query };
  });
  return {
    ctx: {
      router: {
        push: push as unknown as ChoreographyExecContext['router']['push'],
        replace: replace as unknown as ChoreographyExecContext['router']['replace'],
        currentRoute: currentRoute as unknown as ChoreographyExecContext['router']['currentRoute'],
      },
      fallbackProjectId: 'prj_01D2',
    },
    push,
  };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await nextTick();
  await Promise.resolve();
  await nextTick();
}

describe('CD-001 阶段 D：前端真实执行回执、导航失败拦截、表单延迟挂载与脏草稿保护（T08）', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    const bridge = useDirectorBridgeStore();
    bridge.clearHudTimer();
    bridge.clearPendingInteractions();
    bridge.setConsumerWaitTimeoutForTest(850);
    vi.restoreAllMocks();
  });

  it('路由抛错、守卫返回 aborted 失败或被重定向至其他页面时，一律回传 invalid_target 绝不假报 applied', async () => {
    const bridge = useDirectorBridgeStore();
    const ackSpy = vi.spyOn(directorApi, 'sendChoreographyAck').mockResolvedValue({ accepted: true, matched: true });

    // 1) push 抛错
    const errRouter = createCustomRouterCtx('/', async () => {
      throw new Error('路由解析失败');
    });
    bridge.executeChoreography(
      { actionId: 'act_nav_throw', action: 'navigate', surface: 'settings', tab: 'agent_mcp', respectUserActivityLock: false },
      errRouter.ctx,
    );
    await flush();
    expect(ackSpy).toHaveBeenLastCalledWith(expect.objectContaining({ actionId: 'act_nav_throw', status: 'invalid_target' }));

    // 2) 守卫返回 NavigationFailure(aborted=4)
    const abortedRouter = createCustomRouterCtx('/', async () => ({ type: 4, from: {}, to: {} }));
    bridge.executeChoreography(
      { actionId: 'act_nav_aborted', action: 'navigate', surface: 'settings', tab: 'agent_mcp', respectUserActivityLock: false },
      abortedRouter.ctx,
    );
    await flush();
    expect(ackSpy).toHaveBeenLastCalledWith(expect.objectContaining({ actionId: 'act_nav_aborted', status: 'invalid_target' }));

    // 3) 守卫重定向到无关页面（目标是 /settings?section=agent_mcp，却落到 /）
    const redirectRouter = createCustomRouterCtx('/studio/prj_01D2', async (_to, routeRef) => {
      routeRef.value = { path: '/', fullPath: '/', query: {} };
    });
    bridge.executeChoreography(
      { actionId: 'act_nav_redirect', action: 'navigate', surface: 'settings', tab: 'agent_mcp', respectUserActivityLock: false },
      redirectRouter.ctx,
    );
    await flush();
    expect(ackSpy).toHaveBeenLastCalledWith(expect.objectContaining({ actionId: 'act_nav_redirect', status: 'invalid_target' }));
  });

  it('fill_form 真实等待消费者上报 applied / dirty_blocked / invalid_target；超时未挂载自动清理并回报 not_mounted', async () => {
    const telemetry = useTelemetryStore();
    const bridge = useDirectorBridgeStore();
    bridge.setConsumerWaitTimeoutForTest(40);
    const ackSpy = vi.spyOn(directorApi, 'sendChoreographyAck').mockResolvedValue({ accepted: true, matched: true });

    const { ctx } = createCustomRouterCtx('/studio/prj_01D2?stage=script', async (to, routeRef) => {
      const [p, qs = ''] = to.split('?');
      routeRef.value = { path: p!, fullPath: to, query: Object.fromEntries(new URLSearchParams(qs).entries()) };
      telemetry.surface = 'pipeline';
      telemetry.pipelineStage = 'script';
    });
    telemetry.surface = 'pipeline';
    telemetry.pipelineStage = 'script';

    // 1) 延迟挂载的消费者在 15ms 后上报 dirty_blocked（如 ScriptStage 检测到未保存手稿）
    bridge.executeChoreography(
      {
        actionId: 'act_fill_dirty',
        action: 'fill_form',
        formTarget: 'script_draft',
        formFields: { rawScript: 'AI 生成草稿' },
        respectUserActivityLock: false,
      },
      ctx,
    );
    await flush();
    expect(ackSpy).not.toHaveBeenCalled(); // 未被消费者确认前绝不提前发 applied
    const fillId = bridge.pendingFormFill!.id;
    bridge.reportFormFillResult(fillId, 'dirty_blocked', '检测到未保存剧本手稿');
    await flush();
    expect(ackSpy).toHaveBeenCalledTimes(1);
    expect(ackSpy).toHaveBeenLastCalledWith(expect.objectContaining({ actionId: 'act_fill_dirty', status: 'dirty_blocked' }));
    expect(bridge.pendingFormFill).toBeNull();

    // 2) 目标表单未挂载超时：必须清空 pendingFormFill（绝不留到下次误入自动写入）并回传 not_mounted
    bridge.executeChoreography(
      {
        actionId: 'act_fill_unmounted',
        action: 'fill_form',
        formTarget: 'script_draft',
        formFields: { rawScript: '不应延迟写入' },
        respectUserActivityLock: false,
      },
      ctx,
    );
    await new Promise((r) => setTimeout(r, 70));
    await flush();
    expect(bridge.pendingFormFill).toBeNull();
    expect(ackSpy).toHaveBeenLastCalledWith(expect.objectContaining({ actionId: 'act_fill_unmounted', status: 'not_mounted' }));
  });

  it('会话切换仍绑定原发起 sessionId，新操作取代旧挂起项后旧回调不可完成新动作，锁后取消不执行，不存在实体聚焦报 invalid_target', async () => {
    const telemetry = useTelemetryStore();
    const director = useDirectorStore();
    const graph = useProjectGraphStore();
    const bridge = useDirectorBridgeStore();
    const ackSpy = vi.spyOn(directorApi, 'sendChoreographyAck').mockResolvedValue({ accepted: true, matched: true });

    // 1) 模拟已加载剧目但目标镜头不存在 -> focus_shot 必须报 invalid_target
    graph.project = {
      id: 'prj_01D2',
      title: '测试剧',
      aspectRatio: '16:9',
      visualStylePreset: 'cinematic',
      status: 'active',
      createdAt: '2026-12-12T00:00:00Z',
      updatedAt: '2026-12-12T00:00:00Z',
    } as never;
    const { ctx } = createCustomRouterCtx('/studio/prj_01D2?stage=storyboard', async (to, routeRef) => {
      const [p, qs = ''] = to.split('?');
      routeRef.value = { path: p!, fullPath: to, query: Object.fromEntries(new URLSearchParams(qs).entries()) };
      telemetry.surface = 'pipeline';
      telemetry.pipelineStage = 'storyboard';
    });
    telemetry.surface = 'pipeline';
    telemetry.pipelineStage = 'storyboard';

    bridge.executeChoreography(
      { actionId: 'act_missing_shot', action: 'focus_shot', entityType: 'shot', entityId: 'sht_NONEXISTENT', respectUserActivityLock: false },
      ctx,
      'ses_origin_A',
    );
    await flush();
    expect(ackSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ actionId: 'act_missing_shot', sessionId: 'ses_origin_A', status: 'invalid_target' }),
    );

    // 2) 会话切换期间：原操作来自 ses_origin_A，切换为 ses_other_B 后仍须用 ses_origin_A 回传；且旧 fillId 无法完成新动作
    bridge.executeChoreography(
      { actionId: 'act_fill_old', action: 'fill_form', formTarget: 'shot_editor', formFields: { shotSize: '近景' }, respectUserActivityLock: false },
      ctx,
      'ses_origin_A',
    );
    const oldFillId = bridge.pendingFormFill!.id;
    director.activeSession = { id: 'ses_other_B' } as never;

    bridge.executeChoreography(
      { actionId: 'act_fill_new', action: 'fill_form', formTarget: 'shot_editor', formFields: { shotSize: '特写' }, respectUserActivityLock: false },
      ctx,
      'ses_other_B',
    );
    const newFillId = bridge.pendingFormFill!.id;
    // 旧回调试图完成新挂起项必须被忽略
    bridge.reportFormFillResult(oldFillId, 'applied');
    expect(bridge.pendingFormFill?.id).toBe(newFillId);
    // 新回调正常完成
    bridge.reportFormFillResult(newFillId, 'applied');
    await flush();
    expect(ackSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ actionId: 'act_fill_new', sessionId: 'ses_other_B', status: 'applied' }),
    );

    // 3) 用户锁挂起后点击取消（dismissQueued）：清空不执行且不发第二次 ACK
    const ackCountBeforeLock = ackSpy.mock.calls.length;
    telemetry.markUserInteraction(Date.now());
    bridge.executeChoreography(
      { actionId: 'act_lock_dismiss', action: 'navigate', surface: 'settings', tab: 'agent_mcp', respectUserActivityLock: true },
      ctx,
      'ses_other_B',
    );
    expect(bridge.queuedEvent?.actionId).toBe('act_lock_dismiss');
    expect(ackSpy).toHaveBeenCalledTimes(ackCountBeforeLock + 1);
    bridge.dismissQueued();
    expect(bridge.queuedEvent).toBeNull();
    bridge.applyQueuedNow(ctx);
    await flush();
    expect(ackSpy).toHaveBeenCalledTimes(ackCountBeforeLock + 1);
  });
});
