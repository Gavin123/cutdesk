import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import type { RouteLocationNormalizedLoaded, Router } from 'vue-router';
import { useProjectGraphStore } from './project-graph.store.js';

export interface NavHistoryEntry {
  fullPath: string;
  path: string;
  name: string;
  label: string;
  tabKey?: string;
}

const MAX_STACK_SIZE = 40;
const MAX_LABEL_LEN = 14;

/** 根据路由路径与剧名生成返回按钮展示的中文标签 */
export function resolveRouteLabel(to: RouteLocationNormalizedLoaded, projectTitle?: string | null): string {
  const { path } = to;
  if (path === '/') return '项目首页';
  if (path === '/studio' || path.startsWith('/studio/')) return projectTitle ? `${projectTitle} · 流水线` : '剧集流水线';
  if (path === '/canvas' || path.startsWith('/canvas/')) return to.query['tab'] === 'graph' ? '角色关系图谱' : '无限画布';
  if (path === '/settings' || path.startsWith('/settings/')) return '设置中心';
  if (path === '/marketplace' || path.startsWith('/marketplace/')) return '技能与模型广场';
  if (path === '/writer' || path.startsWith('/writer/')) return '创意编剧台';
  if (path === '/viral' || path.startsWith('/viral/')) return '爆款拉片台';
  if (path === '/dev-workbench' || path.startsWith('/dev-workbench/')) return '研发联调面板';
  return typeof to.name === 'string' && to.name ? to.name : '上一页';
}

function resolveTabKey(to: RouteLocationNormalizedLoaded): string | undefined {
  if (to.path === '/canvas' || to.path.startsWith('/canvas/')) return to.query['tab'] === 'graph' ? 'graph' : 'canvas';
  return undefined;
}

function isCreationPath(path: string): boolean {
  return path === '/studio' || path.startsWith('/studio/') || path === '/canvas' || path.startsWith('/canvas/');
}

function isSameLogicalPage(top: NavHistoryEntry, next: NavHistoryEntry): boolean {
  if (top.tabKey !== next.tabKey) return false;
  if (top.path === next.path) return true;
  return (top.path === '/studio' && next.path.startsWith('/studio/')) || (top.path === '/canvas' && next.path.startsWith('/canvas/'));
}

function truncateLabel(label: string): string {
  return label.length > MAX_LABEL_LEN ? `${label.slice(0, MAX_LABEL_LEN - 1)}…` : label;
}

/** 全站统一导航历史栈 Store：支持同页折叠、创作态上下文记忆与优雅回退 */
export const useNavigationStore = defineStore('navigation', () => {
  const stack = ref<NavHistoryEntry[]>([]);
  const lastCreationFullPath = ref<string | null>(null);
  let trackedRouter: Router | null = null;
  let unregisterAfterEach: (() => void) | null = null;
  let isPopping = false;

  const canGoBack = computed(() => stack.value.length > 1);
  const previousEntry = computed<NavHistoryEntry | null>(() => (stack.value.length > 1 ? stack.value[stack.value.length - 2]! : null));
  const previousLabel = computed(() => truncateLabel(previousEntry.value?.label ?? ''));

  function recordRoute(to: RouteLocationNormalizedLoaded): void {
    if (isCreationPath(to.path)) lastCreationFullPath.value = to.fullPath;
    if (isPopping) return;

    let projectTitle: string | null = null;
    if (to.path === '/studio' || to.path.startsWith('/studio/')) {
      const projectGraph = useProjectGraphStore();
      const routePid = typeof to.params['projectId'] === 'string' ? to.params['projectId'] : '';
      if (projectGraph.project && (!routePid || projectGraph.project.id === routePid)) {
        projectTitle = projectGraph.project.title;
      }
    }

    const tabKey = resolveTabKey(to);
    const entry: NavHistoryEntry = {
      fullPath: to.fullPath,
      path: to.path,
      name: typeof to.name === 'string' ? to.name : '',
      label: resolveRouteLabel(to, projectTitle),
      ...(tabKey !== undefined ? { tabKey } : {}),
    };

    const top = stack.value[stack.value.length - 1];
    if (top && isSameLogicalPage(top, entry)) {
      stack.value[stack.value.length - 1] = entry;
      return;
    }
    stack.value.push(entry);
    if (stack.value.length > MAX_STACK_SIZE) stack.value.shift();
  }

  /** 幂等挂载路由后置追踪钩子，防止重复注册 */
  function installRouterTracking(router: Router): void {
    if (trackedRouter === router) return;
    unregisterAfterEach?.();
    trackedRouter = router;
    if (stack.value.length === 0 && router.currentRoute.value.matched.length > 0) recordRoute(router.currentRoute.value);
    unregisterAfterEach = router.afterEach((to, _from, failure) => {
      if (!failure) recordRoute(to);
    });
  }

  /** 返回上一逻辑页；栈底无历史时优雅回退至指定路径或最近创作页 */
  async function goBack(router: Router, fallback = '/'): Promise<void> {
    if (stack.value.length > 1) {
      stack.value.pop();
      const target = stack.value[stack.value.length - 1]!;
      isPopping = true;
      try {
        await router.push(target.fullPath);
      } finally {
        isPopping = false;
      }
      return;
    }

    const currentFullPath = stack.value[0]?.fullPath ?? router.currentRoute.value.fullPath;
    const fallbackTarget =
      fallback !== '/'
        ? fallback
        : lastCreationFullPath.value && lastCreationFullPath.value !== currentFullPath
          ? lastCreationFullPath.value
          : fallback;

    stack.value = [];
    if (router.currentRoute.value.fullPath === fallbackTarget) {
      recordRoute(router.currentRoute.value);
      return;
    }
    await router.push(fallbackTarget);
  }

  /** 剧目图谱加载完成后刷新栈顶流水线标题 */
  function syncCurrentProjectTitle(projectId: string, title: string): void {
    const top = stack.value[stack.value.length - 1];
    if (top && top.path === `/studio/${projectId}`) top.label = `${title} · 流水线`;
  }

  return {
    stack, lastCreationFullPath, canGoBack, previousEntry, previousLabel,
    installRouterTracking, goBack, syncCurrentProjectTitle,
  };
});
