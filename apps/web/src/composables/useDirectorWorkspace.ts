import type { DirectorScope, Project, UiSurface } from '@cutdesk/shared';
import { onUnmounted, watch } from 'vue';
import { useRoute } from 'vue-router';
import { apiRequest } from '../api/http.js';
import { useDirectorBridgeStore } from '../stores/director-bridge.store.js';
import { useDirectorStore } from '../stores/director.store.js';
import { useProjectGraphStore } from '../stores/project-graph.store.js';
import { useSystemStore } from '../stores/system.store.js';
import { useTelemetryStore } from '../stores/telemetry.store.js';

const HEARTBEAT_RENEWAL_MS = 20_000;

export interface ResolvedRouteWorkspace {
  surface: UiSurface;
  routeArea: string;
  explicitProjectId: string | null;
}

/** 纯函数路由→工作面与显式项目解析（独立页面一律归属全局作用域，绝不隐式继承旧项目） */
export function resolveRouteWorkspace(
  path: string,
  params: Record<string, unknown>,
  query: Record<string, unknown>,
): ResolvedRouteWorkspace {
  const rawPid = params['projectId'];
  const explicitProjectId = typeof rawPid === 'string' && rawPid.trim() ? rawPid.trim() : null;

  if (path.startsWith('/studio')) {
    return { surface: 'pipeline', routeArea: 'pipeline', explicitProjectId };
  }
  if (path.startsWith('/canvas')) {
    const surface: UiSurface = query['tab'] === 'split_dual' ? 'split_dual' : 'canvas';
    return { surface, routeArea: 'canvas', explicitProjectId };
  }
  if (path.startsWith('/writer')) {
    return { surface: 'writer', routeArea: 'writer', explicitProjectId };
  }
  if (path.startsWith('/viral')) {
    return { surface: 'viral', routeArea: 'viral', explicitProjectId };
  }
  if (path.startsWith('/settings')) {
    return { surface: 'settings', routeArea: 'settings', explicitProjectId: null };
  }
  if (path.startsWith('/marketplace')) {
    return { surface: 'marketplace', routeArea: 'marketplace', explicitProjectId: null };
  }
  return { surface: 'projects', routeArea: 'projects', explicitProjectId: null };
}

/** 唯一工作区作用域驱动器：跟随路由切换总导演作用域、核验 URL 项目有效性、立即上报信标并维护 20s 续期心跳 */
export function useDirectorWorkspace(): void {
  const route = useRoute();
  const telemetry = useTelemetryStore();
  const director = useDirectorStore();
  const bridge = useDirectorBridgeStore();
  const graph = useProjectGraphStore();
  const system = useSystemStore();

  let syncVersion = 0;
  let lastArea = '';
  let lastScopeKey = '';

  async function verifyProjectExists(projectId: string): Promise<boolean> {
    if (graph.project?.id === projectId) return true;
    try {
      const list = await apiRequest<Project[]>('/api/v1/projects');
      return list.some((item) => item.id === projectId);
    } catch {
      // 网络短暂异常时不误判为无效项目，由页面主请求承担真实报错
      return true;
    }
  }

  async function syncFromRoute(): Promise<void> {
    const version = ++syncVersion;
    const resolved = resolveRouteWorkspace(
      route.path,
      route.params as Record<string, unknown>,
      route.query as Record<string, unknown>,
    );

    const areaChanged = lastArea !== '' && lastArea !== resolved.routeArea;
    lastArea = resolved.routeArea;
    if (areaChanged) {
      telemetry.resetCrossPageState(resolved.surface);
    }

    let finalScope: DirectorScope = resolved.explicitProjectId
      ? { scope: 'project', projectId: resolved.explicitProjectId }
      : { scope: 'global', projectId: null };
    telemetry.invalidProjectError = null;

    if (resolved.explicitProjectId && (resolved.surface === 'writer' || resolved.surface === 'viral')) {
      const exists = await verifyProjectExists(resolved.explicitProjectId);
      if (version !== syncVersion) return;
      if (!exists) {
        telemetry.invalidProjectError = `目标剧目 "${resolved.explicitProjectId}" 不存在或已删除，已切换为全局自由模式。`;
        finalScope = { scope: 'global', projectId: null };
      }
    }

    const nextScopeKey = finalScope.scope === 'global' ? 'global' : `project:${finalScope.projectId}`;
    const scopeChanged = nextScopeKey !== lastScopeKey;
    lastScopeKey = nextScopeKey;

    telemetry.advanceWorkspace(resolved.surface, finalScope.projectId);

    if (scopeChanged) {
      bridge.clearPendingInteractions();
      bridge.dismissQueued();
    }

    director.cancelPendingBeaconSync();
    void director.sendImmediateBeaconSync();

    if (scopeChanged) {
      void director.loadScopeDirectorContext(finalScope).catch((err) => {
        system.pushToast(err instanceof Error ? err.message : '加载总导演工作区上下文失败', 'error', 2800);
      });
    }
  }

  watch(
    () => [route.path, route.params['projectId'], route.query['tab']] as const,
    () => {
      void syncFromRoute();
    },
    { immediate: true },
  );

  // 可见页 20 秒低成本心跳续期（复用当前 workspaceSeq，绝不制造伪状态变更）
  const heartbeatTimer = globalThis.setInterval(() => {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
    void director.sendImmediateBeaconSync({ heartbeatOnly: true });
  }, HEARTBEAT_RENEWAL_MS);

  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      void director.sendImmediateBeaconSync({ heartbeatOnly: true });
    }
  };
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  onUnmounted(() => {
    globalThis.clearInterval(heartbeatTimer);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    director.cancelPendingBeaconSync();
  });
}
