import type {
  ClientUiBeacon,
  DirectorScope,
  GlobalModalId,
  PipelineStage,
  UiSurface,
  WorkspaceFocus,
} from '@cutdesk/shared';
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';

/** 用户近 3 秒有键鼠活跃操作时，总导演协同自动静默退让不抢焦点 */
export const USER_ACTIVITY_LOCK_MS = 3_000;
const ERROR_RETENTION_MS = 60_000;
/** 拥有独立子标签状态的工作面（跨页切换进入时由目标页面自行上报真实 activeTab） */
const TAB_OWNED_SURFACES: ReadonlySet<UiSurface> = new Set([
  'settings',
  'marketplace',
  'canvas',
  'split_dual',
  'writer',
]);

export type BeaconSyncState = 'idle' | 'syncing' | 'synced' | 'offline';

function createWindowInstanceId(): string {
  const rand =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `win_${Date.now().toString(36)}_${rand}`;
}

function makeWorkspaceId(surface: UiSurface, projectId: string | null): string {
  return projectId ? `ws_${surface}_${projectId}` : `ws_${surface}_global`;
}

/** 全局全态感知信标、单窗口工作区身份与 3 秒键鼠活跃防抢焦点锁 Store */
export const useTelemetryStore = defineStore('telemetry', () => {
  const clientInstanceId = ref<string>(createWindowInstanceId());
  const surface = ref<UiSurface>('projects');
  const activeProjectId = ref<string | null>(null);
  const activeEpisodeId = ref<string | null>(null);
  const pipelineStage = ref<PipelineStage | null>(null);
  const workspaceId = ref<string>(makeWorkspaceId('projects', null));
  const workspaceSeq = ref<number>(1);
  const lastBeaconSentAtMs = ref<number | null>(null);
  const beaconSyncState = ref<BeaconSyncState>('idle');
  const invalidProjectError = ref<string | null>(null);

  const selectedShotIds = ref<string[]>([]);
  const selectedAssetIds = ref<string[]>([]);
  const selectedCanvasNodeIds = ref<string[]>([]);
  const activeTakeId = ref<string | null>(null);

  const dirtyEntityIds = ref<string[]>([]);
  const recentClientError = ref<{ code?: string; message: string; occurredAt: string } | null>(null);
  const activeTab = ref<string | null>(null);
  const activeModal = ref<GlobalModalId | null>(null);
  const formSummary = ref<string | null>(null);
  const pageContextSummary = ref<string | null>(null);

  const isComposingOrTyping = ref(false);
  const followDirectorEnabled = ref(true);
  const lastInteractionAtMs = ref(0);
  const nowTickMs = ref(Date.now());

  let tickTimer: number | null = null;
  let listenersBound = false;

  const workspaceScope = computed<DirectorScope>(() =>
    activeProjectId.value
      ? { scope: 'project', projectId: activeProjectId.value }
      : { scope: 'global', projectId: null },
  );

  const workspaceFocus = ref<WorkspaceFocus>({ kind: 'generic' });

  const lastInteractionAgoMs = computed(() =>
    lastInteractionAtMs.value === 0 ? 999_999 : Math.max(0, nowTickMs.value - lastInteractionAtMs.value),
  );

  /** true 表示用户正处于近 3 秒活跃编辑态，总导演绝不可抢夺焦点或强切镜头 */
  const isUserActivityLocked = computed(
    () => isComposingOrTyping.value || lastInteractionAgoMs.value < USER_ACTIVITY_LOCK_MS,
  );

  function buildBeacon(seqOverride?: number): ClientUiBeacon {
    let validError = recentClientError.value;
    if (validError && nowTickMs.value - Date.parse(validError.occurredAt) > ERROR_RETENTION_MS) {
      validError = null;
    }

    return {
      surface: surface.value,
      activeIds: {
        projectId: activeProjectId.value,
        episodeId: activeEpisodeId.value,
        pipelineStage: pipelineStage.value,
      },
      selection: {
        shotIds: selectedShotIds.value,
        assetIds: selectedAssetIds.value,
        canvasNodeIds: selectedCanvasNodeIds.value,
        activeTakeId: activeTakeId.value,
      },
      viewport: {},
      dirtyEntityIds: dirtyEntityIds.value,
      recentClientError: validError,
      activeTab: activeTab.value,
      activeModal: activeModal.value,
      formSummary: formSummary.value,
      pageContextSummary: pageContextSummary.value,
      userActivity: {
        isComposingOrTyping: isComposingOrTyping.value,
        lastInteractionAgoMs: lastInteractionAgoMs.value,
        followDirectorEnabled: followDirectorEnabled.value,
      },
      workspace: {
        version: 1,
        clientInstanceId: clientInstanceId.value,
        workspaceId: workspaceId.value,
        seq: seqOverride ?? workspaceSeq.value,
        scope: workspaceScope.value,
        focus: workspaceFocus.value,
      },
    };
  }

  const beacon = computed<ClientUiBeacon>(() => buildBeacon());

  function bumpWorkspaceSeq(): number {
    workspaceSeq.value += 1;
    return workspaceSeq.value;
  }

  /** 切换工作面或作用域时推进工作区标识与单调序号 */
  function advanceWorkspace(nextSurface: UiSurface, nextProjectId: string | null): void {
    const scopeChanged = activeProjectId.value !== nextProjectId;
    const surfaceChanged = surface.value !== nextSurface;
    surface.value = nextSurface;
    activeProjectId.value = nextProjectId;
    if (scopeChanged) {
      activeEpisodeId.value = null;
      selectedShotIds.value = [];
      selectedAssetIds.value = [];
      selectedCanvasNodeIds.value = [];
      activeTakeId.value = null;
    }
    const nextWsId = makeWorkspaceId(nextSurface, nextProjectId);
    if (nextWsId !== workspaceId.value || scopeChanged || surfaceChanged) {
      workspaceId.value = nextWsId;
      workspaceSeq.value += 1;
    }
  }

  /** 发送消息或立即上报信标前递增 seq，生成保证最新版本的瞬时快照 */
  function buildImmediateBeaconSnapshot(): ClientUiBeacon {
    const nextSeq = bumpWorkspaceSeq();
    return buildBeacon(nextSeq);
  }

  function markBeaconSyncing(): void {
    beaconSyncState.value = 'syncing';
  }

  function markBeaconSynced(nowMs = Date.now()): void {
    lastBeaconSentAtMs.value = nowMs;
    beaconSyncState.value = 'synced';
  }

  function markBeaconOffline(): void {
    beaconSyncState.value = 'offline';
  }

  function markUserInteraction(now = Date.now()): void {
    lastInteractionAtMs.value = now;
    nowTickMs.value = now;
  }

  /** 用户刚向总导演主动发令时解除防抢焦点锁，避免自己的回车键拦截 AI 即时导航 */
  function clearUserActivityLock(): void {
    lastInteractionAtMs.value = 0;
    isComposingOrTyping.value = false;
    nowTickMs.value = Date.now();
  }

  function setDirtyEntity(entityId: string, dirty: boolean): void {
    if (dirty) {
      if (!dirtyEntityIds.value.includes(entityId)) {
        dirtyEntityIds.value.push(entityId);
      }
    } else {
      dirtyEntityIds.value = dirtyEntityIds.value.filter((id) => id !== entityId);
    }
  }

  function recordClientError(err: { code?: string; message: string }): void {
    recentClientError.value = {
      ...(err.code ? { code: err.code } : {}),
      message: err.message,
      occurredAt: new Date().toISOString(),
    };
  }

  function setActiveProject(projectId: string | null): void {
    if (activeProjectId.value !== projectId) {
      activeProjectId.value = projectId;
      workspaceId.value = makeWorkspaceId(surface.value, projectId);
      workspaceSeq.value += 1;
      if (!projectId) activeEpisodeId.value = null;
    }
  }

  function setActiveTab(tab: string | null): void {
    activeTab.value = tab;
  }

  function setActiveModal(modal: GlobalModalId | null): void {
    activeModal.value = modal;
  }

  function setFormSummary(summary: string | null): void {
    formSummary.value = summary;
  }

  function setPageContextSummary(summary: string | null): void {
    pageContextSummary.value = summary ? summary.slice(0, 320) : null;
  }

  function setWorkspaceFocus(focus: WorkspaceFocus): void {
    workspaceFocus.value = focus;
  }

  /** 跨工作面切换时清理上一工作面的阶段、选区与摘要残留 */
  function resetCrossPageState(nextSurface: UiSurface): void {
    if (nextSurface !== 'pipeline') {
      pipelineStage.value = null;
    }
    selectedShotIds.value = [];
    selectedAssetIds.value = [];
    selectedCanvasNodeIds.value = [];
    activeTakeId.value = null;
    formSummary.value = null;
    pageContextSummary.value = null;
    workspaceFocus.value = { kind: 'generic' };
    if (!TAB_OWNED_SURFACES.has(nextSurface)) {
      activeTab.value = null;
    }
  }

  function isUserActivelyEditing(): boolean {
    return isUserActivityLocked.value;
  }

  function isInsideDirectorPanel(e: Event): boolean {
    const target = e.target;
    return target instanceof Element && target.closest('[data-director-panel]') !== null;
  }

  const onWindowInteraction = (e: Event) => {
    if (isInsideDirectorPanel(e)) return;
    markUserInteraction();
  };
  const onCompositionStart = (e: Event) => {
    if (isInsideDirectorPanel(e)) return;
    isComposingOrTyping.value = true;
    markUserInteraction();
  };
  const onCompositionEnd = (e: Event) => {
    if (isInsideDirectorPanel(e)) return;
    isComposingOrTyping.value = false;
    markUserInteraction();
  };

  /** 绑定全局键鼠与 IME 组合态活跃感知监听，每 500ms 轻刷时间游标用于 3 秒防抢焦点锁自动解锁 */
  function startActivityTracking(): () => void {
    if (!listenersBound) {
      listenersBound = true;
      window.addEventListener('pointerdown', onWindowInteraction, { passive: true });
      window.addEventListener('keydown', onWindowInteraction, { passive: true });
      window.addEventListener('wheel', onWindowInteraction, { passive: true });
      window.addEventListener('compositionstart', onCompositionStart, { passive: true });
      window.addEventListener('compositionend', onCompositionEnd, { passive: true });
      tickTimer = window.setInterval(() => {
        nowTickMs.value = Date.now();
      }, 500);
    }

    return () => {
      if (!listenersBound) return;
      listenersBound = false;
      window.removeEventListener('pointerdown', onWindowInteraction);
      window.removeEventListener('keydown', onWindowInteraction);
      window.removeEventListener('wheel', onWindowInteraction);
      window.removeEventListener('compositionstart', onCompositionStart);
      window.removeEventListener('compositionend', onCompositionEnd);
      if (tickTimer !== null) {
        window.clearInterval(tickTimer);
        tickTimer = null;
      }
    };
  }

  return {
    clientInstanceId,
    workspaceId,
    workspaceSeq,
    workspaceScope,
    workspaceFocus,
    lastBeaconSentAtMs,
    beaconSyncState,
    invalidProjectError,
    surface,
    activeProjectId,
    activeEpisodeId,
    pipelineStage,
    selectedShotIds,
    selectedAssetIds,
    selectedCanvasNodeIds,
    activeTakeId,
    dirtyEntityIds,
    recentClientError,
    activeTab,
    activeModal,
    formSummary,
    pageContextSummary,
    isComposingOrTyping,
    followDirectorEnabled,
    lastInteractionAtMs,
    lastInteractionAgoMs,
    isUserActivityLocked,
    beacon,
    bumpWorkspaceSeq,
    advanceWorkspace,
    buildImmediateBeaconSnapshot,
    markBeaconSyncing,
    markBeaconSynced,
    markBeaconOffline,
    markUserInteraction,
    clearUserActivityLock,
    setDirtyEntity,
    recordClientError,
    setActiveProject,
    setActiveTab,
    setActiveModal,
    setFormSummary,
    setPageContextSummary,
    setWorkspaceFocus,
    resetCrossPageState,
    isUserActivelyEditing,
    startActivityTracking,
  };
});
