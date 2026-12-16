import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it } from 'vitest';
import { defineComponent } from 'vue';
import { createMemoryHistory, createRouter, type Router } from 'vue-router';
import { resolveRouteLabel, useNavigationStore } from '../src/stores/navigation.store.js';

const DummyView = defineComponent({ render: () => null });

function createTestRouter(): Router {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'projects-home', component: DummyView },
      { path: '/dev-workbench', name: 'dev-workbench', component: DummyView },
      { path: '/studio/:projectId?', name: 'studio-pipeline', component: DummyView },
      { path: '/canvas/:projectId?', name: 'studio-canvas', component: DummyView },
      { path: '/writer/:projectId?', name: 'writer-studio', component: DummyView },
      { path: '/viral/:projectId?', name: 'viral-studio', component: DummyView },
      { path: '/settings', name: 'settings', component: DummyView },
      { path: '/marketplace', name: 'marketplace', component: DummyView },
    ],
  });
}

describe('全站页面导航栈 Store（navigation.store）', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('在设置中心多次切换 section 后调用 goBack() 一步直达带 stage 的剧集流水线', async () => {
    const router = createTestRouter();
    const nav = useNavigationStore();
    nav.installRouterTracking(router);

    await router.push('/studio/prj_1?stage=assets');
    await router.isReady();
    nav.syncCurrentProjectTitle('prj_1', '青云剑影');

    await router.push('/settings');
    await router.replace('/settings?section=skills');
    await router.push('/settings?section=styles');

    // 同页折叠：设置页多次切 Tab 仅占 1 格栈位，返回按钮显示剧名流水线
    expect(nav.stack).toHaveLength(2);
    expect(nav.canGoBack).toBe(true);
    expect(nav.previousEntry?.fullPath).toBe('/studio/prj_1?stage=assets');
    expect(nav.previousLabel).toBe('青云剑影 · 流水线');
    expect(nav.lastCreationFullPath).toBe('/studio/prj_1?stage=assets');

    await nav.goBack(router);
    expect(router.currentRoute.value.fullPath).toBe('/studio/prj_1?stage=assets');
    expect(nav.stack).toHaveLength(1);
    expect(nav.canGoBack).toBe(false);
  });

  it('从设置中心进入研发联调面板后 goBack() 精准返回设置中心', async () => {
    const router = createTestRouter();
    const nav = useNavigationStore();
    nav.installRouterTracking(router);

    await router.push('/settings?section=general_desktop');
    await router.isReady();
    await router.push('/dev-workbench');

    expect(nav.canGoBack).toBe(true);
    expect(nav.previousLabel).toBe('设置中心');

    await nav.goBack(router, '/settings');
    expect(router.currentRoute.value.fullPath).toBe('/settings?section=general_desktop');
  });

  it('无限画布与角色关系图谱视为独立逻辑页，连续 goBack() 逐级精准回退', async () => {
    const router = createTestRouter();
    const nav = useNavigationStore();
    nav.installRouterTracking(router);

    await router.push('/canvas/prj_1');
    await router.isReady();
    await router.push('/canvas/prj_1?tab=graph');
    await router.push('/settings');

    expect(nav.stack.map((item) => item.fullPath)).toEqual([
      '/canvas/prj_1',
      '/canvas/prj_1?tab=graph',
      '/settings',
    ]);
    expect(nav.previousLabel).toBe('角色关系图谱');

    await nav.goBack(router);
    expect(router.currentRoute.value.fullPath).toBe('/canvas/prj_1?tab=graph');
    expect(nav.previousLabel).toBe('无限画布');

    await nav.goBack(router);
    expect(router.currentRoute.value.fullPath).toBe('/canvas/prj_1');
    expect(nav.canGoBack).toBe(false);
  });

  it('空栈直访 /settings 时 goBack() 优雅回退至 / 且不抛错', async () => {
    const router = createTestRouter();
    const nav = useNavigationStore();

    // 场景 1：完全空栈直接调用 goBack
    await router.push('/settings');
    await router.isReady();
    expect(nav.stack).toHaveLength(0);
    await expect(nav.goBack(router)).resolves.toBeUndefined();
    expect(router.currentRoute.value.fullPath).toBe('/');

    // 场景 2：安装追踪后直访 /settings（栈仅 1 条无上一页）
    nav.stack = [];
    nav.lastCreationFullPath = null;
    nav.installRouterTracking(router);
    await router.push('/settings');
    nav.stack = nav.stack.slice(-1);
    expect(nav.canGoBack).toBe(false);

    await nav.goBack(router);
    expect(router.currentRoute.value.fullPath).toBe('/');
    expect(nav.canGoBack).toBe(false);
  });

  it('幂等注册路由追踪、/studio 自动补全 projectId 不产生死循环、中文路由标签映射完整', async () => {
    const router = createTestRouter();
    const nav = useNavigationStore();
    nav.installRouterTracking(router);
    nav.installRouterTracking(router);

    await router.push('/');
    await router.isReady();
    expect(resolveRouteLabel(router.currentRoute.value)).toBe('项目首页');

    await router.push('/studio');
    await router.replace('/studio/prj_99?stage=storyboard');
    expect(nav.stack.map((item) => item.fullPath)).toEqual(['/', '/studio/prj_99?stage=storyboard']);
    expect(resolveRouteLabel(router.currentRoute.value)).toBe('剧集流水线');
    expect(resolveRouteLabel(router.currentRoute.value, '长安十二时辰超长副标题')).toBe(
      '长安十二时辰超长副标题 · 流水线',
    );

    await router.push('/marketplace');
    expect(resolveRouteLabel(router.currentRoute.value)).toBe('技能与模型广场');
    await router.push('/writer/prj_99');
    expect(resolveRouteLabel(router.currentRoute.value)).toBe('创意编剧台');
    await router.push('/viral/prj_99');
    expect(resolveRouteLabel(router.currentRoute.value)).toBe('爆款拉片台');
  });
});
