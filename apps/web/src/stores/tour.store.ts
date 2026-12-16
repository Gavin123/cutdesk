import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import type { Router } from 'vue-router';
import { apiRequest } from '../api/http.js';
import {
  ensureJourneyProjectId, isTourElementVisible, normalizeTourIds, readLocalSeenTours,
  resolveTourStepPath, TOUR_STORAGE_KEY, waitForTourSelector, writeLocalSeenTours,
} from '../features/tour/tour-navigator.js';
import {
  ALL_TOUR_IDS, CLOSED_LOOP_JOURNEY_STEPS, TOUR_REGISTRY,
  type TourId, type TourPageId, type TourStepDef,
} from '../features/tour/tour-registry.js';
import { useProjectGraphStore } from './project-graph.store.js';
import { useSystemStore } from './system.store.js';
import { useTelemetryStore } from './telemetry.store.js';

export { TOUR_STORAGE_KEY };

export interface JourneyStartOptions { force?: boolean; router?: Router; }
const hasBlockingDialogOpen = (): boolean => typeof document !== 'undefined' && Boolean(document.querySelector('[role="dialog"]'));
const isRouterInstance = (v: unknown): v is Router => typeof v === 'object' && v !== null && 'push' in v && 'currentRoute' in v;

/** 实景页面聚光灯蒙层与全流程跨页闭环引导 Store */
export const useTourStore = defineStore('tour', () => {
  const system = useSystemStore();
  const telemetry = useTelemetryStore();
  const projectGraph = useProjectGraphStore();

  const hydrated = ref(false);
  const seenTourIds = ref<string[]>(readLocalSeenTours());
  const activeTourId = ref<TourId | null>(null);
  const activeSteps = ref<TourStepDef[]>([]);
  const stepIndex = ref(0);
  const pendingTourId = ref<TourPageId | null>(null);
  const suppressedUntil = ref(0);
  const navigating = ref(false);
  const journeyProjectId = ref<string | null>(null);

  let autoTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  let hydratePromise: Promise<void> | null = null;
  let boundRouter: Router | null = null;
  let transitionToken = 0;
  let activeWaitSignal: { cancelled: boolean } | null = null;

  const isActive = computed(() => activeTourId.value !== null && activeSteps.value.length > 0);
  const isJourneyMode = computed(() => activeTourId.value === 'journey');
  const totalSteps = computed(() => activeSteps.value.length);
  const currentStep = computed<TourStepDef | null>(() => activeSteps.value[stepIndex.value] ?? null);

  const isUiBlocked = (): boolean => system.commandPaletteOpen || system.colabModalOpen || hasBlockingDialogOpen();
  const bindRouter = (router: Router | null): void => { boundRouter = router; };

  function cancelTransition(): void {
    transitionToken += 1;
    if (activeWaitSignal) { activeWaitSignal.cancelled = true; activeWaitSignal = null; }
    navigating.value = false;
  }

  function cancelScheduled(): void {
    if (autoTimer !== null) { globalThis.clearTimeout(autoTimer); autoTimer = null; }
  }

  function clearActiveState(): void {
    cancelTransition();
    activeTourId.value = null;
    activeSteps.value = [];
    stepIndex.value = 0;
  }

  async function persistSeenTours(nextIds: string[]): Promise<void> {
    const normalized = normalizeTourIds(nextIds);
    seenTourIds.value = normalized;
    writeLocalSeenTours(normalized);
    try {
      const res = await apiRequest<{ toursSeen: string[] }>('/api/v1/onboarding/tours-seen', {
        method: 'PUT', body: { toursSeen: normalized },
      });
      const synced = normalizeTourIds(res.toursSeen);
      seenTourIds.value = synced;
      writeLocalSeenTours(synced);
    } catch (err) {
      console.debug('[tour:persist]', err);
    }
  }

  /** 启动时拉取后端持久化引导记录并与本地存储取并集回写 */
  async function hydrate(): Promise<void> {
    if (hydratePromise) return hydratePromise;
    hydratePromise = (async () => {
      const localIds = readLocalSeenTours();
      try {
        const res = await apiRequest<{ toursSeen: string[] }>('/api/v1/onboarding/tours-seen');
        const remoteIds = normalizeTourIds(res.toursSeen);
        const merged = normalizeTourIds([...remoteIds, ...localIds]);
        seenTourIds.value = merged;
        writeLocalSeenTours(merged);
        if (merged.length > remoteIds.length) {
          await apiRequest<{ toursSeen: string[] }>('/api/v1/onboarding/tours-seen', { method: 'PUT', body: { toursSeen: merged } });
        }
      } catch (err) {
        console.debug('[tour:hydrate]', err);
        seenTourIds.value = localIds;
      } finally {
        hydrated.value = true;
        hydratePromise = null;
      }
    })();
    return hydratePromise;
  }

  /** 激活指定步骤；在跨页闭环模式下自动准备样片剧目、切换路由并等待目标锚点就绪 */
  async function activateStep(idx: number, routerOverride?: Router | null): Promise<boolean> {
    if (!isActive.value) return false;
    const clamped = Math.max(0, Math.min(activeSteps.value.length - 1, Math.trunc(idx)));
    const step = activeSteps.value[clamped];
    if (!step) return false;
    if (activeTourId.value !== 'journey' || !step.routeKind) { stepIndex.value = clamped; return true; }

    cancelTransition();
    const myToken = ++transitionToken;
    const activeRouter = routerOverride ?? boundRouter;

    let pid = journeyProjectId.value ?? telemetry.activeProjectId ?? projectGraph.project?.id ?? null;
    if (step.needsProject && !pid) {
      navigating.value = true;
      pid = await ensureJourneyProjectId(null);
      if (myToken !== transitionToken) return false;
      if (pid) journeyProjectId.value = pid;
    } else if (pid && !journeyProjectId.value) {
      journeyProjectId.value = pid;
    }

    const targetPath = resolveTourStepPath(step.routeKind, pid);
    const needsRoutePush = Boolean(activeRouter && activeRouter.currentRoute.value.fullPath !== targetPath);
    if (needsRoutePush && activeRouter) {
      navigating.value = true;
      try { await activeRouter.push(targetPath); } catch (err) { console.debug('[tour:route-push]', err); }
      if (myToken !== transitionToken) return false;
    }

    // 同页且目标锚点已可见时直接丝滑切步，绝不闪烁 navigating 状态
    const needsWaitSelector = Boolean(
      step.targetSelector && (needsRoutePush || !isTourElementVisible(step.targetSelector)),
    );
    if (needsWaitSelector && step.targetSelector) {
      const signal = { cancelled: false };
      activeWaitSignal = signal;
      navigating.value = true;
      await waitForTourSelector(step.targetSelector, 2400, signal, needsRoutePush);
      if (activeWaitSignal === signal) activeWaitSignal = null;
      if (myToken !== transitionToken) return false;
    }

    navigating.value = false;
    stepIndex.value = clamped;
    return true;
  }

  /** 启动指定单页实景指引，过滤不可见锚点并在非强制模式礼让活跃弹窗 */
  function startTour(tourId: TourPageId, options: { force?: boolean } = {}): boolean {
    cancelScheduled();
    cancelTransition();
    if (options.force !== true && isUiBlocked()) return false;
    const validSteps = TOUR_REGISTRY[tourId].steps.filter((s) => s.targetSelector === null || isTourElementVisible(s.targetSelector));
    if (validSteps.length === 0) return false;
    activeTourId.value = tourId;
    activeSteps.value = validSteps;
    stepIndex.value = 0;
    return true;
  }

  /** 启动全流程 12 步跨页闭环实景引导（兼容 (router, opts) 与 (opts) 两种传参） */
  async function startClosedLoopJourney(
    routerOrOptions?: Router | JourneyStartOptions,
    maybeOptions?: { force?: boolean },
  ): Promise<boolean> {
    const routerArg = isRouterInstance(routerOrOptions) ? routerOrOptions : routerOrOptions?.router;
    const force = isRouterInstance(routerOrOptions) ? maybeOptions?.force : routerOrOptions?.force;
    cancelScheduled();
    if (force !== true && isUiBlocked()) return false;
    if (routerArg) bindRouter(routerArg);
    activeTourId.value = 'journey';
    activeSteps.value = [...CLOSED_LOOP_JOURNEY_STEPS];
    stepIndex.value = 0;
    return activateStep(0, routerArg ?? boundRouter);
  }

  function scheduleDeferred(checkId: TourId, delayMs: number, run: () => Promise<void> | void): void {
    cancelScheduled();
    if (seenTourIds.value.includes(checkId) || activeTourId.value !== null) return;
    autoTimer = globalThis.setTimeout(() => {
      autoTimer = null;
      void (async () => {
        if (!hydrated.value) await hydrate();
        if (seenTourIds.value.includes(checkId) || activeTourId.value !== null) return;
        if (Date.now() < suppressedUntil.value || telemetry.isUserActivityLocked || isUiBlocked()) return;
        await run();
      })();
    }, delayMs);
  }

  /** 首次进入应用自动调度跨页闭环引导 */
  function scheduleAutoJourney(routerOrDelay?: Router | number, maybeDelayMs?: number): void {
    const delayMs = typeof routerOrDelay === 'number' ? routerOrDelay : (maybeDelayMs ?? 650);
    if (isRouterInstance(routerOrDelay)) bindRouter(routerOrDelay);
    scheduleDeferred('journey', delayMs, () => { void startClosedLoopJourney({ force: false }); });
  }

  /** 单页挂载按需调度或消费 pendingTourId 强制接力 */
  function scheduleAutoTour(tourId: TourPageId, delayMs = 650): void {
    if (pendingTourId.value === tourId) {
      cancelScheduled();
      pendingTourId.value = null;
      startTour(tourId, { force: true });
      return;
    }
    scheduleDeferred(tourId, delayMs, () => { startTour(tourId, { force: false }); });
  }

  function nextStep(): void {
    if (!isActive.value) return;
    if (stepIndex.value < activeSteps.value.length - 1) {
      if (activeTourId.value === 'journey') void activateStep(stepIndex.value + 1);
      else stepIndex.value += 1;
      return;
    }
    void completeTour();
  }

  function prevStep(): void {
    if (!isActive.value || stepIndex.value <= 0) return;
    if (activeTourId.value === 'journey') void activateStep(stepIndex.value - 1);
    else stepIndex.value -= 1;
  }

  function goToStep(idx: number): void {
    if (!isActive.value) return;
    const clamped = Math.max(0, Math.min(activeSteps.value.length - 1, Math.trunc(idx)));
    if (activeTourId.value === 'journey') void activateStep(clamped);
    else stepIndex.value = clamped;
  }

  async function finalizeTour(completed: boolean): Promise<void> {
    const id = activeTourId.value;
    const pid = journeyProjectId.value ?? telemetry.activeProjectId ?? projectGraph.project?.id ?? null;
    clearActiveState();
    if (!id) return;
    await persistSeenTours(id === 'journey' ? [...seenTourIds.value, ...ALL_TOUR_IDS] : [...seenTourIds.value, id]);
    if (completed && id === 'journey') {
      system.pushToast('全流程实景闭环引导已完成，现在即可开始创作你的首部短剧！', 'success', 3600);
      if (boundRouter && pid) {
        const target = resolveTourStepPath('studio_script', pid);
        if (boundRouter.currentRoute.value.fullPath !== target) {
          try { await boundRouter.push(target); } catch (err) { console.debug('[tour:complete-redirect]', err); }
        }
      }
    }
  }

  const completeTour = (): Promise<void> => finalizeTour(true);
  const skipTour = (): Promise<void> => finalizeTour(false);
  const dismissActive = (): void => { cancelScheduled(); clearActiveState(); };
  const suppressAutoFor = (ms = 3500): void => { cancelScheduled(); suppressedUntil.value = Math.max(suppressedUntil.value, Date.now() + ms); };
  async function resetAllTours(): Promise<void> { cancelScheduled(); clearActiveState(); journeyProjectId.value = null; await persistSeenTours([]); }

  return {
    hydrated, seenTourIds, activeTourId, activeSteps, stepIndex, pendingTourId, suppressedUntil,
    navigating, journeyProjectId, isActive, isJourneyMode, totalSteps, currentStep,
    bindRouter, hydrate, startTour, startClosedLoopJourney, scheduleAutoJourney, scheduleAutoTour,
    activateStep, nextStep, prevStep, goToStep, skipTour, completeTour, dismissActive, suppressAutoFor,
    cancelScheduled, resetAllTours,
  };
});
