import type { CutDeskSseEvent } from '@cutdesk/shared';
import { createPinia, setActivePinia } from 'pinia';
import { describe, expect, it, vi } from 'vitest';
import { createRafEventBatcher } from '../src/composables/useEventStream.js';
import { isImeComposingEvent, useImeSafeEnter } from '../src/composables/useImeSafeEnter.js';
import { useHistoryStore } from '../src/stores/history.store.js';
import { useJobsStore } from '../src/stores/jobs.store.js';
import { useTelemetryStore, USER_ACTIVITY_LOCK_MS } from '../src/stores/telemetry.store.js';

describe('@cutdesk/web 核心交互原语与 rAF 微批合并单测', () => {
  it('useImeSafeEnter 严格拦截中文输入法 isComposing 与 keyCode=229 选词回车，放行纯回车', () => {
    const onSubmit = vi.fn();
    const { onKeydown } = useImeSafeEnter({ onSubmit });

    expect(isImeComposingEvent({ isComposing: true, keyCode: 13 })).toBe(true);
    expect(isImeComposingEvent({ isComposing: false, keyCode: 229 })).toBe(true);
    expect(isImeComposingEvent({ isComposing: false, keyCode: 13 })).toBe(false);

    // 中文选词确认回车绝不触发提交
    onKeydown({
      key: 'Enter',
      isComposing: true,
      keyCode: 13,
      shiftKey: false,
      metaKey: false,
      ctrlKey: false,
      preventDefault: vi.fn(),
    } as unknown as KeyboardEvent);
    onKeydown({
      key: 'Enter',
      isComposing: false,
      keyCode: 229,
      shiftKey: false,
      metaKey: false,
      ctrlKey: false,
      preventDefault: vi.fn(),
    } as unknown as KeyboardEvent);
    // Shift+Enter 保留换行不提交
    onKeydown({
      key: 'Enter',
      isComposing: false,
      keyCode: 13,
      shiftKey: true,
      metaKey: false,
      ctrlKey: false,
      preventDefault: vi.fn(),
    } as unknown as KeyboardEvent);
    expect(onSubmit).not.toHaveBeenCalled();

    // 正常纯回车触发提交并阻止默认换行
    const preventDefault = vi.fn();
    onKeydown({
      key: 'Enter',
      isComposing: false,
      keyCode: 13,
      shiftKey: false,
      metaKey: false,
      ctrlKey: false,
      preventDefault,
    } as unknown as KeyboardEvent);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(preventDefault).toHaveBeenCalledTimes(1);
  });

  it('createRafEventBatcher 将同一帧内多条 SSE 进度事件合并为单次批量回调', () => {
    const flushedBatches: CutDeskSseEvent[][] = [];
    let pendingFrame: (() => void) | null = null;
    const batcher = createRafEventBatcher(
      (events) => flushedBatches.push(events),
      (cb) => {
        pendingFrame = cb;
        return 1;
      },
      () => {
        pendingFrame = null;
      },
    );

    const makeProgress = (id: string, pct: number): CutDeskSseEvent => ({
      id,
      timestamp: '2026-12-10T10:00:00Z',
      projectId: 'prj_01WEBTEST1',
      payload: {
        type: 'job.progress',
        jobId: 'job_01WEBTEST1',
        projectId: 'prj_01WEBTEST1',
        batchId: null,
        progressPct: pct,
        progressMsg: '渲染中',
      },
    });

    batcher.push(makeProgress('1', 20));
    batcher.push(makeProgress('2', 40));
    batcher.push(makeProgress('3', 65));
    expect(flushedBatches).toHaveLength(0);

    // 触发单次动画帧刷新：3 条事件合并为 1 次回调
    pendingFrame!();
    expect(flushedBatches).toHaveLength(1);
    expect(flushedBatches[0]).toHaveLength(3);
  });

  it('telemetryStore 正确维护 3 秒键鼠活跃防抢焦点锁与脏手稿集合', () => {
    setActivePinia(createPinia());
    const store = useTelemetryStore();

    expect(store.isUserActivityLocked).toBe(false);

    const baseTime = 1_700_000_000_000;
    store.markUserInteraction(baseTime);
    expect(store.isUserActivityLocked).toBe(true);
    expect(store.lastInteractionAgoMs).toBe(0);

    // 模拟 3.5 秒无交互后锁释放
    store.lastInteractionAtMs = baseTime - USER_ACTIVITY_LOCK_MS - 500;
    expect(store.isUserActivityLocked).toBe(false);

    // 脏手稿实体注册与清理
    store.setDirtyEntity('prj_01A', true);
    expect(store.beacon.dirtyEntityIds).toEqual(['prj_01A']);
    store.setDirtyEntity('prj_01A', false);
    expect(store.beacon.dirtyEntityIds).toEqual([]);
  });

  it('historyStore 严格仅允许重做栈顶连续已撤销命令，提交新命令后禁止重做旧撤销分支', () => {
    setActivePinia(createPinia());
    const history = useHistoryStore();

    // 按 createdAt DESC：[C3(已撤), C2(已撤), C1(生效)] -> 下一个应重做 C2（先撤后做顺序恢复）
    history.items = [
      { id: 'cmd_3', projectId: 'prj_1', actor: 'user', commandType: 'project.update', undoScope: 'single_entity', label: '改3', isUndone: true, createdAt: '2026-12-10T10:03:00Z' },
      { id: 'cmd_2', projectId: 'prj_1', actor: 'user', commandType: 'project.update', undoScope: 'single_entity', label: '改2', isUndone: true, createdAt: '2026-12-10T10:02:00Z' },
      { id: 'cmd_1', projectId: 'prj_1', actor: 'user', commandType: 'project.update', undoScope: 'single_entity', label: '改1', isUndone: false, createdAt: '2026-12-10T10:01:00Z' },
    ];
    expect(history.nextUndoable?.id).toBe('cmd_1');
    expect(history.nextRedoable?.id).toBe('cmd_2');

    // 提交新命令 C4 后，栈顶为生效态 -> 旧的 C3/C2 不可再重做，防止覆盖 C4
    history.items.unshift({
      id: 'cmd_4',
      projectId: 'prj_1',
      actor: 'user',
      commandType: 'project.update',
      undoScope: 'single_entity',
      label: '改4',
      isUndone: false,
      createdAt: '2026-12-10T10:04:00Z',
    });
    expect(history.nextUndoable?.id).toBe('cmd_4');
    expect(history.nextRedoable).toBeNull();
    expect(history.canRedo).toBe(false);
  });

  it('jobsStore 按剧目隔离任务列表并在 SSE 终态事件同步更新状态文案', () => {
    setActivePinia(createPinia());
    const jobs = useJobsStore();

    jobs.applySseEventsBatch([
      {
        id: '1',
        timestamp: '2026-12-10T10:00:00Z',
        projectId: 'prj_A',
        payload: {
          type: 'job.created',
          job: {
            id: 'job_A',
            projectId: 'prj_A',
            episodeId: null,
            jobType: 'video_generate',
            status: 'queued',
            initiator: 'user',
            directorSessionId: null,
            batchId: null,
            targetEntityType: null,
            targetEntityId: null,
            expectedEpoch: null,
            providerConfigId: 'cfg_1',
            modelId: 'mock-seedance-2.5',
            externalTaskId: null,
            payload: {},
            result: null,
            progressPct: 0,
            progressMsg: '排队中',
            estimatedCostUsd: null,
            actualCostUsd: null,
            attempts: 0,
            maxAttempts: 3,
            nextRunAt: null,
            errorCode: null,
            errorMessage: null,
            startedAt: null,
            finishedAt: null,
            createdAt: '2026-12-10T10:00:00Z',
            updatedAt: '2026-12-10T10:00:00Z',
          },
        },
      },
      {
        id: '2',
        timestamp: '2026-12-10T10:00:01Z',
        projectId: 'prj_A',
        payload: {
          type: 'job.status_changed',
          jobId: 'job_A',
          projectId: 'prj_A',
          batchId: null,
          status: 'cancelled',
          errorCode: 'CANCELLED',
          errorMessage: '任务已被用户手动取消。',
        },
      },
    ]);

    expect(jobs.jobsForProject('prj_A')).toHaveLength(1);
    expect(jobs.jobsForProject('prj_B')).toHaveLength(0);
    expect(jobs.byId['job_A']?.progressMsg).toBe('任务已被用户手动取消。');
  });
});
