import {
  isSettingsSection,
  SETTINGS_SECTIONS,
  type ChoreographyAckStatus,
  type DirectorChoreographyEvent,
} from '@cutdesk/shared';
import { defineStore } from 'pinia';
import { nextTick, ref } from 'vue';
import { directorApi } from '../features/director/director-api.js';
import { useCanvasStore } from './canvas.store.js';
import {
  applyGlobalControlCommand,
  describeChoreographyAction,
  isBlockingNavigationFailure,
  isGlobalControlKey,
  resolveChoreographyRoute,
  verifyChoreographyArrival,
  verifyEntityFocusExists,
  type ChoreographyExecContext,
  type ConsumerAckStatus,
  type DirectorHudState,
  type PendingControl,
  type PendingFormFill,
} from './director-bridge-helpers.js';
import { useDirectorStore } from './director.store.js';
import { useProjectGraphStore } from './project-graph.store.js';
import { useSystemStore } from './system.store.js';
import { useTelemetryStore } from './telemetry.store.js';
import { useTourStore } from './tour.store.js';

export {
  describeChoreographyAction,
  resolveChoreographyRoute,
  type ChoreographyExecContext,
  type ConsumerAckStatus,
  type DirectorHudState,
  type PendingControl,
  type PendingFormFill,
};

interface PendingConsumerWaiter {
  id: string;
  resolve: (result: { status: ChoreographyAckStatus; message?: string }) => void;
  timer: ReturnType<typeof setTimeout>;
}

const HUD_AUTO_HIDE_MS = 2_600;
const DEFAULT_CONSUMER_WAIT_MS = 850;

/** 总导演全应用跨页导航、控件驱动与安全表单预填中央总线 Store（唯一排队与真实执行回执所有者） */
export const useDirectorBridgeStore = defineStore('director-bridge', () => {
  const telemetry = useTelemetryStore();
  const graph = useProjectGraphStore();
  const canvas = useCanvasStore();
  const director = useDirectorStore();
  const system = useSystemStore();
  const tour = useTourStore();

  const pendingFormFill = ref<PendingFormFill | null>(null);
  const pendingControl = ref<PendingControl | null>(null);
  const queuedEvent = ref<DirectorChoreographyEvent | null>(null);
  const hud = ref<DirectorHudState>({ visible: false, mode: 'executing', label: '' });

  let seq = 0;
  let execSeq = 0;
  let consumerWaitMs = DEFAULT_CONSUMER_WAIT_MS;
  let hudTimer: ReturnType<typeof setTimeout> | null = null;
  let boundContext: ChoreographyExecContext | null = null;
  let queuedOriginSessionId: string | undefined;
  let formWaiter: PendingConsumerWaiter | null = null;
  let controlWaiter: PendingConsumerWaiter | null = null;
  let inChoreographyNav = false;

  const nextId = (prefix: string): string => `${prefix}_${Date.now().toString(36)}_${(seq += 1)}`;
  const registerExecContext = (ctx: ChoreographyExecContext | null): void => {
    boundContext = ctx;
    if (!ctx) clearPendingInteractions();
  };
  const setConsumerWaitTimeoutForTest = (ms: number): void => { consumerWaitMs = ms; };

  function clearHudTimer(): void {
    if (hudTimer !== null) { globalThis.clearTimeout(hudTimer); hudTimer = null; }
  }

  function settleWaiter(
    kind: 'form' | 'control',
    id: string,
    status: ChoreographyAckStatus,
    message?: string,
  ): void {
    const waiter = kind === 'form' ? formWaiter : controlWaiter;
    if (!waiter || waiter.id !== id) return;
    if (kind === 'form') formWaiter = null;
    else controlWaiter = null;
    globalThis.clearTimeout(waiter.timer);
    waiter.resolve({ status, ...(message ? { message } : {}) });
  }

  /** 清理在途挂起的表单/控件项与等待定时器（防止跨项目、卸载或新操作取代时旧回调错乱执行） */
  function clearPendingInteractions(force = false): void {
    if (!force && inChoreographyNav) return;
    if (formWaiter) settleWaiter('form', formWaiter.id, 'not_mounted', '挂起表单预填已取消或被新操作取代');
    if (controlWaiter) settleWaiter('control', controlWaiter.id, 'not_mounted', '挂起控件动作已取消或被新操作取代');
    pendingFormFill.value = null;
    pendingControl.value = null;
  }

  function showExecutingHud(label: string, detail?: string): void {
    clearHudTimer();
    hud.value = { visible: true, mode: 'executing', label, ...(detail ? { detail } : {}) };
    hudTimer = globalThis.setTimeout(() => {
      hudTimer = null;
      if (hud.value.mode === 'executing') hud.value = { ...hud.value, visible: false };
    }, HUD_AUTO_HIDE_MS);
  }

  function stageQueuedEvent(evt: DirectorChoreographyEvent, originSessionId?: string): void {
    clearHudTimer();
    queuedEvent.value = evt;
    queuedOriginSessionId = originSessionId ?? director.activeSession?.id;
    director.deferredChoreography = evt;
    hud.value = {
      visible: true,
      mode: 'queued',
      label: '您正在编辑，已暂存 AI 操作',
      detail: describeChoreographyAction(evt),
    };
  }

  function sendAck(
    evt: DirectorChoreographyEvent,
    status: ChoreographyAckStatus,
    ctx?: ChoreographyExecContext | null,
    message?: string,
    originSessionId?: string,
  ): void {
    if (!evt.actionId) return;
    const sid = originSessionId ?? director.activeSession?.id;
    const fullPath = ctx?.router.currentRoute.value.fullPath;
    void directorApi
      .sendChoreographyAck({
        actionId: evt.actionId,
        ...(sid ? { sessionId: sid } : {}),
        clientInstanceId: telemetry.clientInstanceId,
        workspaceId: telemetry.workspaceId,
        status,
        ...(message ? { message } : {}),
        actualState: {
          surface: telemetry.surface,
          pipelineStage: telemetry.pipelineStage,
          activeTab: telemetry.activeTab,
          activeModal: telemetry.activeModal,
          ...(fullPath ? { routeFullPath: fullPath.slice(0, 260) } : {}),
        },
        occurredAt: new Date().toISOString(),
      })
      .catch((err) => console.debug('[director-ack]', err));
  }

  function applyFocusState(evt: DirectorChoreographyEvent): void {
    if (evt.pipelineStage) telemetry.pipelineStage = evt.pipelineStage;
    if (evt.episodeId) graph.selectEpisode(evt.episodeId);
    if ((evt.action === 'focus_shot' || evt.action === 'open_inspector' || evt.entityType === 'shot') && evt.entityId) {
      telemetry.selectedShotIds = [evt.entityId];
    } else if ((evt.action === 'focus_asset' || evt.entityType === 'asset') && evt.entityId) {
      telemetry.selectedAssetIds = [evt.entityId];
    } else if ((evt.action === 'focus_canvas_node' || evt.entityType === 'canvas_node') && evt.entityId) {
      telemetry.selectedCanvasNodeIds = [evt.entityId];
    }
  }

  function createConsumerWaiter(kind: 'form' | 'control', id: string): Promise<{ status: ChoreographyAckStatus; message?: string }> {
    return new Promise((resolve) => {
      const timer = globalThis.setTimeout(() => {
        const current = kind === 'form' ? formWaiter : controlWaiter;
        if (current?.id !== id) return;
        if (kind === 'form') {
          formWaiter = null;
          if (pendingFormFill.value?.id === id) pendingFormFill.value = null;
          resolve({ status: 'not_mounted', message: '目标表单未在当前视图挂载，已撤销本次预填' });
        } else {
          controlWaiter = null;
          if (pendingControl.value?.id === id) pendingControl.value = null;
          resolve({ status: 'not_mounted', message: '目标页面控件未在当前视图挂载' });
        }
      }, consumerWaitMs);
      if (kind === 'form') formWaiter = { id, resolve, timer };
      else controlWaiter = { id, resolve, timer };
    });
  }

  async function runImmediate(
    evt: DirectorChoreographyEvent,
    ctx: ChoreographyExecContext,
    originSessionId?: string,
  ): Promise<void> {
    const mySeq = (execSeq += 1);
    const sid = originSessionId ?? director.activeSession?.id;

    if (evt.surface === 'settings' && evt.tab !== undefined && !isSettingsSection(evt.tab)) {
      sendAck(evt, 'invalid_target', ctx, `无效的设置分区 "${evt.tab}"，合法分区仅限：${SETTINGS_SECTIONS.join(', ')}`, sid);
      return;
    }
    const invalidControlMsg = applyGlobalControlCommand(evt, system, (m) => telemetry.setActiveModal(m));
    if (invalidControlMsg) {
      sendAck(evt, 'invalid_target', ctx, invalidControlMsg, sid);
      return;
    }

    tour.dismissActive();
    tour.suppressAutoFor(3500);
    clearPendingInteractions(true);

    const pid = evt.projectId ?? ctx.fallbackProjectId ?? telemetry.activeProjectId ?? null;
    const cur = ctx.router.currentRoute.value;
    let navPromise: Promise<unknown> | undefined;

    if (evt.action === 'switch_stage' && evt.pipelineStage && cur.path.startsWith('/studio')) {
      telemetry.pipelineStage = evt.pipelineStage;
      navPromise = Promise.resolve(ctx.router.replace({ query: { ...cur.query, stage: evt.pipelineStage } }));
    } else {
      const targetUrl = resolveChoreographyRoute(evt, pid);
      if (targetUrl && cur.fullPath !== targetUrl) {
        navPromise = Promise.resolve(ctx.router.push(targetUrl));
      }
    }

    applyFocusState(evt);

    let formWaiterPromise: Promise<{ status: ChoreographyAckStatus; message?: string }> | null = null;
    if (evt.action === 'fill_form' && evt.formTarget) {
      const fillId = nextId('fill');
      if (evt.actionId) formWaiterPromise = createConsumerWaiter('form', fillId);
      pendingFormFill.value = {
        id: fillId,
        ...(evt.actionId ? { actionId: evt.actionId } : {}),
        ...(sid ? { sessionId: sid } : {}),
        formTarget: evt.formTarget,
        formFields: evt.formFields ?? {},
        ...(evt.entityId ? { entityId: evt.entityId } : {}),
        ...(evt.label ? { label: evt.label } : {}),
        receivedAt: Date.now(),
      };
    }

    let controlWaiterPromise: Promise<{ status: ChoreographyAckStatus; message?: string }> | null = null;
    if (evt.action === 'set_control' && evt.controlKey && !isGlobalControlKey(evt.controlKey)) {
      const ctrlId = nextId('ctrl');
      if (evt.actionId) controlWaiterPromise = createConsumerWaiter('control', ctrlId);
      pendingControl.value = {
        id: ctrlId,
        ...(evt.actionId ? { actionId: evt.actionId } : {}),
        ...(sid ? { sessionId: sid } : {}),
        controlKey: evt.controlKey,
        controlValue: evt.controlValue,
        ...(evt.label ? { label: evt.label } : {}),
        receivedAt: Date.now(),
      };
    }

    if (evt.autoRefresh || evt.action === 'refresh_view') {
      void graph.refreshCurrent();
      const isCanvasView = cur.path.startsWith('/canvas') || evt.surface === 'canvas' || evt.surface === 'split_dual';
      const canvasPid = pid ?? canvas.projectId;
      if (isCanvasView && canvasPid) {
        const epId = evt.episodeId ?? telemetry.activeEpisodeId ?? graph.activeEpisodeId ?? canvas.episodeId;
        void canvas.loadCanvas(canvasPid, epId).catch((err) => console.debug('[director-bridge:refresh-canvas]', err));
      }
    }
    showExecutingHud(describeChoreographyAction(evt));

    if (navPromise) {
      inChoreographyNav = true;
      try {
        const navRes = await navPromise;
        if (isBlockingNavigationFailure(navRes)) {
          clearPendingInteractions(true);
          sendAck(evt, 'invalid_target', ctx, '页面导航被路由守卫中止或取消', sid);
          return;
        }
      } catch (err) {
        clearPendingInteractions(true);
        sendAck(evt, 'invalid_target', ctx, err instanceof Error && err.message ? err.message : '目标路由导航失败', sid);
        return;
      } finally {
        inChoreographyNav = false;
      }
      await nextTick();
      applyFocusState(evt);
    }

    if (mySeq !== execSeq) return;

    const arrivalErr = verifyChoreographyArrival(evt, ctx.router.currentRoute.value, {
      surface: telemetry.surface,
      pipelineStage: telemetry.pipelineStage,
      activeTab: telemetry.activeTab,
    });
    if (arrivalErr) {
      clearPendingInteractions(true);
      sendAck(evt, 'invalid_target', ctx, arrivalErr, sid);
      return;
    }

    const focusErr = verifyEntityFocusExists(evt, {
      hasLoadedProject: Boolean(graph.project),
      hasShot: (id) => Boolean(graph.shotsById[id]),
      hasAsset: (id) => Boolean(graph.assetsById[id]),
      hasCanvasNodes: canvas.nodes.length > 0,
      hasCanvasNode: (id) => canvas.nodes.some((n) => n.id === id),
    });
    if (focusErr) {
      clearPendingInteractions(true);
      sendAck(evt, 'invalid_target', ctx, focusErr, sid);
      return;
    }

    if (formWaiterPromise) {
      const outcome = await formWaiterPromise;
      if (mySeq === execSeq) sendAck(evt, outcome.status, ctx, outcome.message, sid);
      return;
    }

    if (controlWaiterPromise) {
      const outcome = await controlWaiterPromise;
      if (mySeq === execSeq) sendAck(evt, outcome.status, ctx, outcome.message, sid);
      return;
    }

    await nextTick();
    if (mySeq === execSeq) sendAck(evt, 'applied', ctx, undefined, sid);
  }

  function executeChoreography(
    evt: DirectorChoreographyEvent,
    ctx?: ChoreographyExecContext,
    originSessionId?: string,
  ): void {
    const resolved = ctx ?? boundContext;
    const sid = originSessionId ?? director.activeSession?.id;
    if (evt.respectUserActivityLock !== false && (telemetry.isUserActivelyEditing() || !telemetry.followDirectorEnabled)) {
      stageQueuedEvent(evt, sid);
      sendAck(evt, 'queued_by_user_lock', resolved, '用户正在活跃编辑或已关闭自动跟随，指令已暂存顶部待确认条', sid);
      return;
    }
    queuedEvent.value = null;
    queuedOriginSessionId = undefined;
    director.deferredChoreography = null;
    if (resolved) void runImmediate(evt, resolved, sid);
  }

  function applyQueuedNow(ctx?: ChoreographyExecContext): void {
    const evt = queuedEvent.value;
    const sid = queuedOriginSessionId;
    const resolved = ctx ?? boundContext;
    queuedEvent.value = null;
    queuedOriginSessionId = undefined;
    director.deferredChoreography = null;
    if (!evt || !resolved) { hud.value = { ...hud.value, visible: false }; return; }
    void runImmediate({ ...evt, respectUserActivityLock: false }, resolved, sid);
  }

  function dismissQueued(): void {
    clearHudTimer();
    queuedEvent.value = null;
    queuedOriginSessionId = undefined;
    director.deferredChoreography = null;
    hud.value = { ...hud.value, visible: false };
  }

  function reportFormFillResult(id: string, status: ConsumerAckStatus, message?: string): void {
    if (pendingFormFill.value?.id !== id) return;
    pendingFormFill.value = null;
    settleWaiter('form', id, status, message);
  }

  function reportControlResult(
    id: string,
    status: Extract<ChoreographyAckStatus, 'applied' | 'invalid_target'>,
    message?: string,
  ): void {
    if (pendingControl.value?.id !== id) return;
    pendingControl.value = null;
    settleWaiter('control', id, status, message);
  }

  const consumeFormFill = (id: string): void => reportFormFillResult(id, 'applied');
  const consumeControl = (id: string): void => reportControlResult(id, 'applied');

  return {
    pendingFormFill, pendingControl, queuedEvent, hud,
    registerExecContext, setConsumerWaitTimeoutForTest, stageQueuedEvent,
    executeChoreography, applyQueuedNow, dismissQueued, clearPendingInteractions,
    reportFormFillResult, reportControlResult, consumeFormFill, consumeControl, clearHudTimer,
  };
});
