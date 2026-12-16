import {
  DIRECTOR_FORM_TARGET_ROUTES,
  GLOBAL_MODAL_LABELS,
  isSettingsSection,
  type ChoreographyAckStatus,
  type DirectorChoreographyEvent,
  type DirectorFormTarget,
  type GlobalModalId,
  type PipelineStage,
  type UiSurface,
} from '@cutdesk/shared';
import type { RouteLocationNormalizedLoaded, Router } from 'vue-router';
import type { ThemePreference } from './system.store.js';

export interface PendingFormFill {
  id: string;
  actionId?: string;
  sessionId?: string;
  formTarget: DirectorFormTarget;
  formFields: Record<string, unknown>;
  entityId?: string;
  label?: string;
  receivedAt: number;
}

export interface PendingControl {
  id: string;
  actionId?: string;
  sessionId?: string;
  controlKey: string;
  controlValue: unknown;
  label?: string;
  receivedAt: number;
}

export interface DirectorHudState {
  visible: boolean;
  mode: 'executing' | 'queued';
  label: string;
  detail?: string;
}

export interface ChoreographyExecContext {
  router: Pick<Router, 'push' | 'replace' | 'currentRoute'>;
  fallbackProjectId?: string | null;
}

export type ConsumerAckStatus = Extract<ChoreographyAckStatus, 'applied' | 'dirty_blocked' | 'invalid_target'>;

const SURFACE_LABEL: Record<UiSurface, string> = {
  projects: '项目首页',
  pipeline: '制片流水线',
  canvas: '无限画布',
  split_dual: '分镜与画布双栏',
  writer: 'AI 剧本工坊',
  viral: '爆款拉片台',
  settings: '设置中心',
  marketplace: '技能与模型广场',
};

const STAGE_LABEL: Record<PipelineStage, string> = {
  script: '剧本拆镜',
  assets: '资产制作',
  storyboard: '分镜与视频',
  export: '拼接导出',
};

export function isGlobalModalId(value: unknown): value is GlobalModalId {
  return value === 'colab_compute' || value === 'job_drawer' || value === 'command_palette';
}

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'dark' || value === 'light' || value === 'system';
}

export function isGlobalControlKey(key: string): boolean {
  return key === 'open_modal' || key === 'close_modal' || key === 'theme_mode';
}

/** 推导编排动作的目标表面与流水线阶段（统一读取 @cutdesk/shared 单源表） */
export function resolveChoreographyTargetSurface(evt: DirectorChoreographyEvent): {
  surface?: UiSurface;
  stage?: PipelineStage;
} {
  let surface = evt.surface;
  let stage = evt.pipelineStage;

  if (!surface) {
    if (evt.action === 'focus_asset' || evt.entityType === 'asset') {
      surface = 'pipeline';
      stage ??= 'assets';
    } else if (evt.action === 'focus_shot' || evt.action === 'open_inspector' || evt.entityType === 'shot') {
      surface = 'pipeline';
      stage ??= 'storyboard';
    } else if (evt.action === 'focus_canvas_node' || evt.entityType === 'canvas_node') {
      surface = 'canvas';
    } else if (evt.action === 'switch_stage' && stage) {
      surface = 'pipeline';
    } else if (evt.action === 'fill_form' && evt.formTarget) {
      const route = DIRECTOR_FORM_TARGET_ROUTES[evt.formTarget];
      surface = route.surface;
      stage ??= route.pipelineStage;
    }
  } else if (surface === 'pipeline' && !stage) {
    if (evt.action === 'focus_asset' || evt.entityType === 'asset') stage = 'assets';
    else if (evt.action === 'focus_shot' || evt.action === 'open_inspector' || evt.entityType === 'shot') stage = 'storyboard';
    else if (evt.action === 'fill_form' && evt.formTarget) stage = DIRECTOR_FORM_TARGET_ROUTES[evt.formTarget].pipelineStage;
  }

  return { surface, stage };
}

/** 纯函数推导总导演编排动作的目标前端路由（覆盖全站 7 类工作面与精确 query） */
export function resolveChoreographyRoute(
  evt: DirectorChoreographyEvent,
  fallbackProjectId?: string | null,
): string | null {
  const pid = evt.projectId ?? fallbackProjectId ?? null;
  const { surface, stage } = resolveChoreographyTargetSurface(evt);

  if (!surface) return null;
  if (surface === 'projects') return '/';
  if (surface === 'marketplace') return '/marketplace';
  if (surface === 'settings') {
    if (evt.tab !== undefined) {
      if (!isSettingsSection(evt.tab)) return null;
      return `/settings?section=${encodeURIComponent(evt.tab)}`;
    }
    return '/settings';
  }
  if (surface === 'writer') return pid ? `/writer/${encodeURIComponent(pid)}` : '/writer';
  if (surface === 'viral') return pid ? `/viral/${encodeURIComponent(pid)}` : '/viral';
  if (surface === 'split_dual') {
    const base = pid ? `/canvas/${encodeURIComponent(pid)}` : '/canvas';
    return `${base}?tab=split_dual`;
  }
  if (surface === 'canvas') {
    const base = pid ? `/canvas/${encodeURIComponent(pid)}` : '/canvas';
    if (evt.tab === 'graph' || evt.tab === 'split_dual') return `${base}?tab=${evt.tab}`;
    return base;
  }

  const base = pid ? `/studio/${encodeURIComponent(pid)}` : '/studio';
  const params = new URLSearchParams();
  if (stage) params.set('stage', stage);
  if ((evt.entityType === 'asset' || evt.action === 'focus_asset') && evt.entityId) {
    params.set('assetId', evt.entityId);
  }
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

/** 检测 Vue Router 4 返回值是否为被守卫阻断/中止/取消的导航失败（排除无害的重复同路径导航） */
export function isBlockingNavigationFailure(navResult: unknown): boolean {
  if (!navResult || typeof navResult !== 'object') return false;
  if ('type' in navResult && typeof (navResult as { type?: unknown }).type === 'number') {
    const type = (navResult as { type: number }).type;
    // Vue Router NavigationFailureType: aborted=4, cancelled=8, duplicated=16
    return (type & (4 | 8)) !== 0;
  }
  return navResult instanceof Error;
}

/** 校验导航或同页动作后的真实路由与状态是否抵达预期目标；不符时返回简短中文原因 */
export function verifyChoreographyArrival(
  evt: DirectorChoreographyEvent,
  currentRoute: Pick<RouteLocationNormalizedLoaded, 'path' | 'fullPath' | 'query'>,
  actualState: { surface: UiSurface; pipelineStage: PipelineStage | null; activeTab: string | null },
): string | null {
  const { surface, stage } = resolveChoreographyTargetSurface(evt);
  if (!surface) return null;

  if (surface === 'projects' && currentRoute.path !== '/') {
    return `未能抵达项目首页，当前停留在 ${currentRoute.fullPath}`;
  }
  if (surface === 'marketplace' && !currentRoute.path.startsWith('/marketplace')) {
    return `未能抵达技能广场，当前停留在 ${currentRoute.fullPath}`;
  }
  if (surface === 'settings') {
    if (!currentRoute.path.startsWith('/settings')) {
      return `未能抵达设置中心，当前停留在 ${currentRoute.fullPath}`;
    }
    if (evt.tab && currentRoute.query['section'] !== evt.tab && actualState.activeTab !== evt.tab) {
      return `未能切换至设置分区 "${evt.tab}"，当前分区为 "${String(currentRoute.query['section'] ?? actualState.activeTab ?? '')}"`;
    }
  }
  if (surface === 'writer' && !currentRoute.path.startsWith('/writer')) {
    return `未能抵达剧本工坊，当前停留在 ${currentRoute.fullPath}`;
  }
  if (surface === 'viral' && !currentRoute.path.startsWith('/viral')) {
    return `未能抵达爆款拉片台，当前停留在 ${currentRoute.fullPath}`;
  }
  if (surface === 'split_dual') {
    if (!currentRoute.path.startsWith('/canvas') || (currentRoute.query['tab'] !== 'split_dual' && actualState.activeTab !== 'split_dual')) {
      return `未能抵达双栏画布视图，当前停留在 ${currentRoute.fullPath}`;
    }
  }
  if (surface === 'canvas') {
    if (!currentRoute.path.startsWith('/canvas')) {
      return `未能抵达无限画布，当前停留在 ${currentRoute.fullPath}`;
    }
    if (evt.tab && evt.tab !== 'canvas' && currentRoute.query['tab'] !== evt.tab && actualState.activeTab !== evt.tab) {
      return `未能切换画布页签 "${evt.tab}"，当前停留在 ${currentRoute.fullPath}`;
    }
  }
  if (surface === 'pipeline') {
    if (!currentRoute.path.startsWith('/studio')) {
      return `未能抵达制片流水线，当前停留在 ${currentRoute.fullPath}`;
    }
    if (stage && currentRoute.query['stage'] !== stage && actualState.pipelineStage !== stage) {
      return `未能切换流水线阶段 "${stage}"，当前阶段为 "${String(actualState.pipelineStage ?? '')}"`;
    }
  }
  return null;
}

/** 校验聚焦实体目标是否存在于已加载的本地图谱/画布状态中 */
export function verifyEntityFocusExists(
  evt: DirectorChoreographyEvent,
  stores: {
    hasLoadedProject: boolean;
    hasShot: (id: string) => boolean;
    hasAsset: (id: string) => boolean;
    hasCanvasNodes: boolean;
    hasCanvasNode: (id: string) => boolean;
  },
): string | null {
  if (!evt.entityId) return null;
  if ((evt.action === 'focus_shot' || evt.action === 'open_inspector' || evt.entityType === 'shot') && stores.hasLoadedProject) {
    if (!stores.hasShot(evt.entityId)) return `目标分镜 "${evt.entityId}" 不存在或不属于当前剧目`;
  }
  if ((evt.action === 'focus_asset' || evt.entityType === 'asset') && stores.hasLoadedProject) {
    if (!stores.hasAsset(evt.entityId)) return `目标资产 "${evt.entityId}" 不存在或不属于当前剧目`;
  }
  if ((evt.action === 'focus_canvas_node' || evt.entityType === 'canvas_node') && stores.hasCanvasNodes) {
    if (!stores.hasCanvasNode(evt.entityId)) return `目标画布节点 "${evt.entityId}" 不存在`;
  }
  return null;
}

/** 生成总导演编排动作的中文 HUD 描述文案 */
export function describeChoreographyAction(evt: DirectorChoreographyEvent): string {
  if (evt.label) return evt.label;
  if (evt.action === 'fill_form' && evt.formTarget) {
    return `AI 总导演正在预填「${DIRECTOR_FORM_TARGET_ROUTES[evt.formTarget].label}」`;
  }
  if (evt.action === 'switch_stage' && evt.pipelineStage) return `切换到「${STAGE_LABEL[evt.pipelineStage]}」阶段`;
  if (evt.action === 'focus_asset') return '定位并聚焦目标资产';
  if (evt.action === 'focus_shot' || evt.action === 'open_inspector') return '定位并打开目标分镜';
  if (evt.action === 'focus_canvas_node') return '定位并聚焦画布节点';
  if (evt.action === 'refresh_view') return '刷新当前工作台视图';
  if (evt.action === 'set_control') {
    if (evt.controlKey === 'open_modal') {
      const target = evt.modalId ?? evt.controlValue;
      return isGlobalModalId(target) ? `打开「${GLOBAL_MODAL_LABELS[target]}」` : '打开全局弹窗';
    }
    if (evt.controlKey === 'close_modal') return '关闭全局弹窗';
    if (evt.controlKey === 'theme_mode') return '切换界面主题模式';
    return '同步切换界面视图控件';
  }
  if (evt.modalId) return `打开「${GLOBAL_MODAL_LABELS[evt.modalId]}」`;
  if (evt.surface) return `前往「${SURFACE_LABEL[evt.surface]}${evt.pipelineStage ? ` · ${STAGE_LABEL[evt.pipelineStage]}` : ''}」`;
  return 'AI 总导演已协同聚焦';
}

export interface GlobalModalSystemAdapter {
  colabModalOpen: boolean;
  jobDrawerOpen: boolean;
  commandPaletteOpen: boolean;
  openColabModal: () => void;
  closeColabModal: () => void;
  setThemeMode: (mode: ThemePreference) => void;
}

/** 同步全局弹窗开闭状态到 telemetry，并处理 open_modal / close_modal / theme_mode 直驱指令 */
export function applyGlobalControlCommand(
  evt: DirectorChoreographyEvent,
  system: GlobalModalSystemAdapter,
  setActiveModal: (modal: GlobalModalId | null) => void,
): string | null {
  const syncModal = () => {
    if (system.commandPaletteOpen) setActiveModal('command_palette');
    else if (system.colabModalOpen) setActiveModal('colab_compute');
    else if (system.jobDrawerOpen) setActiveModal('job_drawer');
    else setActiveModal(null);
  };
  const openModal = (modalId: GlobalModalId) => {
    if (modalId === 'colab_compute') system.openColabModal();
    else if (modalId === 'job_drawer') system.jobDrawerOpen = true;
    else system.commandPaletteOpen = true;
    syncModal();
  };
  const closeModal = (modalId?: GlobalModalId) => {
    if (!modalId || modalId === 'colab_compute') system.closeColabModal();
    if (!modalId || modalId === 'job_drawer') system.jobDrawerOpen = false;
    if (!modalId || modalId === 'command_palette') system.commandPaletteOpen = false;
    syncModal();
  };

  if (evt.action === 'set_control' && evt.controlKey === 'open_modal') {
    const target = evt.modalId ?? evt.controlValue;
    if (!isGlobalModalId(target)) return `无效的全局弹窗标识 "${String(target ?? '')}"`;
    openModal(target);
    return null;
  }
  if (evt.action === 'set_control' && evt.controlKey === 'close_modal') {
    const target = evt.modalId ?? evt.controlValue;
    if (target === undefined || target === null || target === '' || target === 'all') {
      closeModal();
      return null;
    }
    if (!isGlobalModalId(target)) return `无效的全局弹窗标识 "${String(target)}"`;
    closeModal(target);
    return null;
  }
  if (evt.action === 'set_control' && evt.controlKey === 'theme_mode') {
    if (!isThemePreference(evt.controlValue)) return `无效的主题模式 "${String(evt.controlValue ?? '')}"`;
    system.setThemeMode(evt.controlValue);
    return null;
  }
  if (evt.modalId) openModal(evt.modalId);
  return null;
}
