import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent } from 'vue';
import { createMemoryHistory, createRouter, type Router } from 'vue-router';
import { computeTourCardLayout, diffTourLayoutChange, easeOutQuart, lerpRect } from '../src/features/tour/tour-geometry.js';
import { resolveTourStepPath } from '../src/features/tour/tour-navigator.js';
import { ALL_TOUR_IDS, CLOSED_LOOP_JOURNEY_STEPS } from '../src/features/tour/tour-registry.js';
import { useSystemStore } from '../src/stores/system.store.js';
import { useTelemetryStore } from '../src/stores/telemetry.store.js';
import { TOUR_STORAGE_KEY, useTourStore } from '../src/stores/tour.store.js';

interface CapturedCall {
  url: string;
  method: string;
  rawBody: string | undefined;
}

const DummyView = defineComponent({ render: () => null });

function createTestRouter(): Router {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'projects-home', component: DummyView },
      { path: '/settings', name: 'settings', component: DummyView },
      { path: '/studio/:projectId?', name: 'studio-pipeline', component: DummyView },
      { path: '/canvas/:projectId?', name: 'studio-canvas', component: DummyView },
    ],
  });
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (idx: number) => Array.from(map.keys())[idx] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

describe('Spotlight Tour Store 跨页闭环引导、持久化、接力与礼让协同', () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  let capturedCalls: CapturedCall[] = [];
  let remoteToursSeen: string[] = [];
  let remoteProjects: Array<{ id: string; title: string }> = [];
  let storage: Storage;

  beforeEach(() => {
    vi.useFakeTimers();
    setActivePinia(createPinia());
    capturedCalls = [];
    remoteToursSeen = [];
    remoteProjects = [];
    storage = createMemoryStorage();
    Object.defineProperty(globalThis, 'window', {
      value: {
        localStorage: storage,
        setTimeout: globalThis.setTimeout,
        clearTimeout: globalThis.clearTimeout,
      },
      configurable: true,
      writable: true,
    });

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const rawBody = typeof init?.body === 'string' ? init.body : undefined;
      capturedCalls.push({ url, method, rawBody });

      if (url === '/api/v1/onboarding/tours-seen' && method === 'GET') {
        return new Response(JSON.stringify({ ok: true, data: { toursSeen: remoteToursSeen } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/v1/onboarding/tours-seen' && method === 'PUT') {
        const parsed = JSON.parse(rawBody ?? '{}') as { toursSeen: string[] };
        remoteToursSeen = Array.from(new Set(parsed.toursSeen));
        return new Response(JSON.stringify({ ok: true, data: { toursSeen: remoteToursSeen } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/v1/projects' && method === 'GET') {
        return new Response(JSON.stringify({ ok: true, data: remoteProjects }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/v1/onboarding/load-sample' && method === 'POST') {
        const sample = { projectId: 'prj_sample_01', title: '青云问剑' };
        remoteProjects = [{ id: sample.projectId, title: sample.title }];
        return new Response(JSON.stringify({ ok: true, data: sample }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) {
      Reflect.deleteProperty(globalThis, 'window');
    } else {
      Object.defineProperty(globalThis, 'window', {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
    }
  });

  it('CLOSED_LOOP_JOURNEY_STEPS 包含 12 步且完整覆盖 6 大核心阶段路由', () => {
    expect(CLOSED_LOOP_JOURNEY_STEPS).toHaveLength(12);
    const routeKinds = new Set(CLOSED_LOOP_JOURNEY_STEPS.map((s) => s.routeKind));
    expect(routeKinds).toEqual(
      new Set(['home', 'settings', 'studio_script', 'studio_assets', 'studio_storyboard', 'canvas', 'studio_export']),
    );
    expect(resolveTourStepPath('home')).toBe('/');
    expect(resolveTourStepPath('settings')).toBe('/settings');
    expect(resolveTourStepPath('studio_script', 'prj_1')).toBe('/studio/prj_1?stage=script');
    expect(resolveTourStepPath('studio_assets', 'prj_1')).toBe('/studio/prj_1?stage=assets');
    expect(resolveTourStepPath('studio_storyboard', 'prj_1')).toBe('/studio/prj_1?stage=storyboard');
    expect(resolveTourStepPath('canvas', 'prj_1')).toBe('/canvas/prj_1');
    expect(resolveTourStepPath('studio_export', 'prj_1')).toBe('/studio/prj_1?stage=export');
  });

  it('startClosedLoopJourney 自动跨页前进/后退、无剧目时自动载入样片，完成后持久化全量 ID 并阻止复弹', async () => {
    const router = createTestRouter();
    await router.push('/');
    await router.isReady();

    const tour = useTourStore();
    const system = useSystemStore();
    const started = await tour.startClosedLoopJourney(router, { force: true });
    expect(started).toBe(true);
    expect(tour.activeTourId).toBe('journey');
    expect(tour.totalSteps).toBe(12);
    expect(router.currentRoute.value.fullPath).toBe('/');

    // 第 4 步（索引 3）自动跳转设置中心
    await tour.activateStep(3);
    expect(tour.stepIndex).toBe(3);
    expect(router.currentRoute.value.fullPath).toBe('/settings');

    // 第 6 步（索引 5）需要剧目，无剧目时自动调 POST /api/v1/onboarding/load-sample 并跳转剧本台
    await tour.activateStep(5);
    expect(tour.journeyProjectId).toBe('prj_sample_01');
    expect(router.currentRoute.value.fullPath).toBe('/studio/prj_sample_01?stage=script');
    expect(capturedCalls.some((c) => c.url === '/api/v1/onboarding/load-sample' && c.method === 'POST')).toBe(true);

    // 依次前进至资产、分镜、无限画布、导出
    await tour.activateStep(7);
    expect(router.currentRoute.value.fullPath).toBe('/studio/prj_sample_01?stage=assets');
    await tour.activateStep(8);
    expect(router.currentRoute.value.fullPath).toBe('/studio/prj_sample_01?stage=storyboard');
    await tour.activateStep(9);
    expect(router.currentRoute.value.fullPath).toBe('/canvas/prj_sample_01');
    await tour.activateStep(10);
    expect(router.currentRoute.value.fullPath).toBe('/studio/prj_sample_01?stage=export');

    // 后退一步自动切回无限画布
    tour.prevStep();
    await vi.advanceTimersByTimeAsync(20);
    expect(tour.stepIndex).toBe(9);
    expect(router.currentRoute.value.fullPath).toBe('/canvas/prj_sample_01');

    // 跳至最后一步并完成闭环：持久化全部 5 个 ID，弹祝贺 Toast 并回到剧本制片台
    await tour.activateStep(11);
    await tour.completeTour();
    expect(tour.isActive).toBe(false);
    expect(tour.seenTourIds).toEqual([...ALL_TOUR_IDS]);
    expect(remoteToursSeen).toEqual([...ALL_TOUR_IDS]);
    expect(system.toasts.some((t) => t.kind === 'success' && t.message.includes('闭环引导已完成'))).toBe(true);
    expect(router.currentRoute.value.fullPath).toBe('/studio/prj_sample_01?stage=script');

    // 完成后再次调度自动闭环引导不会复弹
    tour.scheduleAutoJourney(router, 400);
    await vi.advanceTimersByTimeAsync(500);
    expect(tour.isActive).toBe(false);

    // resetAllTours 后可再次自动触发闭环引导
    await tour.resetAllTours();
    expect(tour.seenTourIds).toEqual([]);
    expect(remoteToursSeen).toEqual([]);
    tour.scheduleAutoJourney(router, 400);
    await vi.advanceTimersByTimeAsync(500);
    expect(tour.activeTourId).toBe('journey');
  });

  it('跳过跨页闭环引导时一次性持久化全量 ID 且不触发祝贺 Toast', async () => {
    const router = createTestRouter();
    await router.push('/');
    await router.isReady();

    const tour = useTourStore();
    const system = useSystemStore();
    await tour.startClosedLoopJourney({ router, force: true });
    await tour.skipTour();

    expect(tour.isActive).toBe(false);
    expect(tour.seenTourIds).toEqual([...ALL_TOUR_IDS]);
    expect(system.toasts).toHaveLength(0);
  });

  it('hydrate 将后端 toursSeen 与 localStorage 取并集，并用单层纯 JSON 对象回写后端', async () => {
    remoteToursSeen = ['home'];
    storage.setItem(TOUR_STORAGE_KEY, JSON.stringify(['studio', 'home']));

    const tour = useTourStore();
    await tour.hydrate();

    expect(tour.hydrated).toBe(true);
    expect(tour.seenTourIds).toEqual(['home', 'studio']);
    expect(JSON.parse(storage.getItem(TOUR_STORAGE_KEY)!)).toEqual(['home', 'studio']);

    const putCall = capturedCalls.find((c) => c.method === 'PUT' && c.url === '/api/v1/onboarding/tours-seen');
    expect(putCall).toBeDefined();
    expect(JSON.parse(putCall!.rawBody!)).toEqual({ toursSeen: ['home', 'studio'] });
  });

  it('单页模式步骤前进/后退/直达与 pendingTourId 接力保持兼容', async () => {
    remoteToursSeen = ['studio'];
    const tour = useTourStore();
    await tour.hydrate();

    tour.pendingTourId = 'studio';
    tour.scheduleAutoTour('studio', 750);
    expect(tour.pendingTourId).toBeNull();
    expect(tour.activeTourId).toBe('studio');
    expect(tour.totalSteps).toBe(5);

    tour.nextStep();
    expect(tour.stepIndex).toBe(1);
    tour.prevStep();
    expect(tour.stepIndex).toBe(0);
    tour.goToStep(4);
    expect(tour.stepIndex).toBe(4);
    await tour.completeTour();
    expect(tour.isActive).toBe(false);
  });

  it('总导演礼让、活跃模态窗或用户近 3 秒活跃编辑时自动退让不抢焦点', async () => {
    const router = createTestRouter();
    await router.push('/');
    await router.isReady();

    const system = useSystemStore();
    const telemetry = useTelemetryStore();
    const tour = useTourStore();
    await tour.hydrate();

    system.commandPaletteOpen = true;
    expect(await tour.startClosedLoopJourney({ router, force: false })).toBe(false);
    system.commandPaletteOpen = false;

    tour.suppressAutoFor(3500);
    tour.scheduleAutoJourney(router, 400);
    await vi.advanceTimersByTimeAsync(500);
    expect(tour.isActive).toBe(false);

    await vi.advanceTimersByTimeAsync(3200);
    telemetry.markUserInteraction(Date.now());
    tour.scheduleAutoJourney(router, 400);
    await vi.advanceTimersByTimeAsync(500);
    expect(tour.isActive).toBe(false);
  });

  it('tour-geometry 平滑补间与卡片防溢出定位精确计算，同页切步不触发 navigating 闪烁', async () => {
    expect(easeOutQuart(0)).toBe(0);
    expect(easeOutQuart(1)).toBe(1);
    expect(easeOutQuart(0.5)).toBeGreaterThan(0.9);

    const mid = lerpRect({ left: 100, top: 50, width: 200, height: 40 }, { left: 300, top: 150, width: 400, height: 80 }, 0.5);
    expect(mid).toEqual({ left: 200, top: 100, width: 300, height: 60 });

    const bottomLayout = computeTourCardLayout({
      vw: 1280,
      vh: 800,
      cardHeight: 240,
      isCenterMode: false,
      placement: 'bottom',
      spotlight: { left: 10, top: 12, width: 220, height: 44 },
    });
    expect(bottomLayout.x).toBeGreaterThanOrEqual(16);
    expect(bottomLayout.y).toBe(12 + 44 + 16);

    // 底部空间不足时自动翻至上方
    const flippedTop = computeTourCardLayout({
      vw: 1280,
      vh: 800,
      cardHeight: 240,
      isCenterMode: false,
      placement: 'bottom',
      spotlight: { left: 400, top: 720, width: 200, height: 50 },
    });
    expect(flippedTop.y).toBe(720 - 240 - 16);

    // 同页步骤切换时（在无 DOM 单测环境中 isTourElementVisible=true）不闪 navigating=true
    const router = createTestRouter();
    await router.push('/');
    await router.isReady();
    const tour = useTourStore();
    await tour.startClosedLoopJourney(router, { force: true });
    let sawNavigating = false;
    const stopCheck = tour.$subscribe(() => {
      if (tour.navigating) sawNavigating = true;
    });
    await tour.activateStep(1);
    stopCheck();
    expect(tour.stepIndex).toBe(1);
    expect(sawNavigating).toBe(false);

    // [回归#8] diffTourLayoutChange 精准区分 ResizeObserver 首次无变化回调与真实布局变更
    const baseSnap = {
      targetRect: { left: 702, top: 240, width: 280, height: 48 },
      viewportWidth: 1440,
      viewportHeight: 900,
      cardHeight: 248,
    };
    expect(diffTourLayoutChange(baseSnap, { ...baseSnap, targetRect: { ...baseSnap.targetRect } })).toEqual({
      targetChanged: false,
      cardHeightChanged: false,
      viewportChanged: false,
    });
    expect(diffTourLayoutChange(baseSnap, { ...baseSnap, cardHeight: 249 })).toEqual({
      targetChanged: false,
      cardHeightChanged: false,
      viewportChanged: false,
    });
    expect(diffTourLayoutChange(baseSnap, { ...baseSnap, cardHeight: 276 })).toEqual({
      targetChanged: false,
      cardHeightChanged: true,
      viewportChanged: false,
    });
    expect(
      diffTourLayoutChange(baseSnap, { ...baseSnap, targetRect: { left: 702, top: 210, width: 280, height: 48 } }),
    ).toEqual({
      targetChanged: true,
      cardHeightChanged: false,
      viewportChanged: false,
    });
    expect(diffTourLayoutChange(baseSnap, { ...baseSnap, viewportWidth: 1280 })).toEqual({
      targetChanged: false,
      cardHeightChanged: false,
      viewportChanged: true,
    });
    // 目标元素缺失时卡片回退视口正中央
    const centerFallback = computeTourCardLayout({
      vw: 1440,
      vh: 900,
      cardHeight: 240,
      isCenterMode: true,
      spotlight: null,
    });
    expect(centerFallback.x).toBe(Math.round((1440 - centerFallback.width) / 2));
    expect(centerFallback.y).toBe(Math.round((900 - 240) / 2));
  });
});
