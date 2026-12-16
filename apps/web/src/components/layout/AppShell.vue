<script setup lang="ts">
import {
  Activity, AlertCircle, AlertTriangle, ArrowLeft, CheckCircle2, Clapperboard,
  Cpu, Feather, Film, Flame, FolderKanban, Info, LayoutGrid, Loader2,
  Network, Redo2, Settings, Sparkles, Undo2, X,
} from 'lucide-vue-next';
import { computed, defineAsyncComponent, onMounted, onUnmounted, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { registerClientErrorReporter } from '../../api/http.js';
import { useEventStream } from '../../composables/useEventStream.js';
import { useGlobalDirectorBridge } from '../../composables/useGlobalDirectorBridge.js';
import { useKeyboardShortcuts } from '../../composables/useKeyboardShortcuts.js';
import { resolveTourPageFromPath } from '../../features/tour/tour-registry.js';
import SpotlightTourOverlay from '../../features/tour/SpotlightTourOverlay.vue';
import { useCanvasStore } from '../../stores/canvas.store.js';
import { useColabStore } from '../../stores/colab.store.js';
import { useDirectorStore } from '../../stores/director.store.js';
import { useHistoryStore } from '../../stores/history.store.js';
import { useJobsStore } from '../../stores/jobs.store.js';
import { useNavigationStore } from '../../stores/navigation.store.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { useProvidersStore } from '../../stores/providers.store.js';
import { useSystemStore, type ToastNotice } from '../../stores/system.store.js';
import { useTelemetryStore } from '../../stores/telemetry.store.js';
import { useTourStore } from '../../stores/tour.store.js';
import CommandPalette from '../shared/CommandPalette.vue';
import RuntimeDepsNotice from '../shared/RuntimeDepsNotice.vue';
import ThemeToggle from '../shared/ThemeToggle.vue';
import DirectorDockSlot from './DirectorDockSlot.vue';
import DirectorTransitionHud from './DirectorTransitionHud.vue';
import TourHelpMenu from './TourHelpMenu.vue';
import UnifiedModelHubMenu from './UnifiedModelHubMenu.vue';

const ColabComputeModal = defineAsyncComponent(() => import('../../features/colab/ColabComputeModal.vue'));

const emit = defineEmits<{
  (e: 'entity-updated', payload: { entityType: string; entityId: string }): void;
}>();

const system = useSystemStore();
const providers = useProvidersStore();
const jobs = useJobsStore();
const colab = useColabStore();
const projectGraph = useProjectGraphStore();
const canvasStore = useCanvasStore();
const directorStore = useDirectorStore();
const history = useHistoryStore();
const telemetry = useTelemetryStore();
const tour = useTourStore();
const route = useRoute();
const router = useRouter();
const nav = useNavigationStore();
nav.installRouterTracking(router);
useGlobalDirectorBridge();

const SECONDARY_ROUTE_PREFIXES = ['/settings', '/marketplace', '/dev-workbench'] as const;
const isCreationMode = computed(() => route.path.startsWith('/studio') || route.path.startsWith('/canvas'));
const isSecondaryRoute = computed(() => SECONDARY_ROUTE_PREFIXES.some((prefix) => route.path.startsWith(prefix)));

const explicitRouteProjectId = computed(() => (typeof route.params['projectId'] === 'string' ? route.params['projectId'].trim() : ''));
const creationProjectId = computed(() => explicitRouteProjectId.value || (isCreationMode.value ? (projectGraph.project?.id ?? '') : ''));

const centerTabs = computed(() => {
  if (!isCreationMode.value) {
    // 仅当位于显式项目的独立工坊路由时在工坊间保留 :projectId，全局页一律进入无项目全局工坊
    const wp = (route.path.startsWith('/writer/') || route.path.startsWith('/viral/')) && explicitRouteProjectId.value
      ? `/${encodeURIComponent(explicitRouteProjectId.value)}`
      : '';
    return [
      { key: 'home', to: '/', label: '项目', active: route.path === '/' },
      { key: 'writer', to: `/writer${wp}`, label: '剧本工坊', active: route.path.startsWith('/writer') },
      { key: 'viral', to: `/viral${wp}`, label: '爆款复刻', active: route.path.startsWith('/viral') },
    ];
  }
  const suffix = creationProjectId.value ? `/${encodeURIComponent(creationProjectId.value)}` : '';
  const isGraph = route.path.startsWith('/canvas') && route.query['tab'] === 'graph';
  return [
    { key: 'pipeline', to: `/studio${suffix}`, label: '流水线', active: route.path.startsWith('/studio') },
    { key: 'canvas', to: `/canvas${suffix}`, label: '无限画布', active: route.path.startsWith('/canvas') && !isGraph },
    { key: 'graph', to: `/canvas${suffix}?tab=graph`, label: '关系图谱', active: isGraph },
  ];
});

const episodeBadge = computed(() => {
  const count = projectGraph.episodeList.length;
  if (count === 0) return '待建剧集';
  const active = projectGraph.activeEpisode;
  return active ? `第 ${active.episodeNo} 集 · 共 ${count} 集` : `共 ${count} 集`;
});

const hasMissingCoreChannel = computed(
  () => !providers.defaultByModality.text || !providers.defaultByModality.image || !providers.defaultByModality.video,
);

const isColabReady = computed(() => Boolean(colab.status?.comfyReady));

const colabTooltip = computed(() => {
  const st = colab.status;
  if (st?.comfyReady) {
    const gpu = st.runningGpu ?? st.activeRuntime?.accelerator ?? 'GPU';
    const warmedCount = new Set([...st.warmedImageModes, ...st.warmedVideoModes]).size;
    return `Colab GPU 已就绪（${gpu}）· 已预热 ${warmedCount} 个模型`;
  }
  if (st?.runtimeState === 'starting') return `Colab 云端算力启动中 · ${st.bootProgress.stageLabel}`;
  return 'Colab 云端 GPU 算力桥（点击开机与预热模型）';
});

const colabDotClass = computed(() => {
  if (colab.status?.comfyReady) return 'bg-[var(--cd-ok)] shadow-[0_0_8px_rgba(16,185,129,0.85)] animate-pulse';
  if (colab.status?.runtimeState === 'starting') return 'bg-[var(--cd-warn)] animate-pulse';
  return '';
});

const sseDotClass = computed(() => {
  if (system.sseState === 'connected') return 'bg-[var(--cd-ok)] shadow-[0_0_6px_rgba(16,185,129,0.7)]';
  if (system.sseState === 'reconnecting') return 'bg-[var(--cd-warn)] animate-pulse';
  return 'bg-[var(--cd-text-muted)]';
});

const sseTitle = computed(() => {
  const txt = system.sseState === 'connected' ? '实时通道在线 · 零轮询' : system.sseState === 'reconnecting' ? '实时通道重连中' : '实时通道连接中';
  return `${txt}（已收帧 ${system.sseEventCount}）`;
});

function toastBorderClass(kind: ToastNotice['kind']): string {
  if (kind === 'success') return 'border-[var(--cd-ok)]/45';
  if (kind === 'warn') return 'border-[var(--cd-warn)]/45';
  if (kind === 'error') return 'border-[var(--cd-danger)]/50';
  return 'border-[var(--cd-accent-border)]';
}

function jobStatusClass(status: string): string {
  if (status === 'succeeded') return 'cd-pill-ok';
  if (status === 'failed') return 'cd-pill-danger';
  if (status === 'running' || status === 'polling') return 'cd-pill-accent';
  return '';
}

async function runHistoryOp(kind: 'undo' | 'redo'): Promise<void> {
  if (kind === 'undo' ? !history.canUndo : !history.canRedo) return;
  try {
    const res = kind === 'undo' ? await history.undoLatest() : await history.redoLatest();
    if (res) {
      system.pushToast(`${kind === 'undo' ? '已撤销' : '已重做'}：${res.label}`, 'info', 2000);
      if (history.activeProjectId) emit('entity-updated', { entityType: 'project', entityId: history.activeProjectId });
    }
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : `${kind === 'undo' ? '撤销' : '重做'}失败`, 'error', 3000);
  }
}

const handleUndo = () => runHistoryOp('undo');
const handleRedo = () => runHistoryOp('redo');

useKeyboardShortcuts({
  onOpenCommandPalette: () => { system.commandPaletteOpen = !system.commandPaletteOpen; },
  onToggleDirector: () => system.toggleDirector(),
  onUndo: () => { void handleUndo(); },
  onRedo: () => { void handleRedo(); },
  onBack: () => { if (nav.canGoBack) void nav.goBack(router); },
});

useEventStream({
  clientInstanceId: telemetry.clientInstanceId,
  onStateChange: (state) => system.setSseState(state),
  onBatch: (events) => {
    jobs.applySseEventsBatch(events);
    projectGraph.applySseEventsBatch(events);
    canvasStore.applySseEventsBatch(events);
    directorStore.applySseEventsBatch(events);
    for (const evt of events) {
      const p = evt.payload;
      system.recordSseActivity(p.type === 'system.heartbeat', p.type === 'system.heartbeat' ? p.serverTime : undefined);
      if (p.type === 'entity.updated') emit('entity-updated', { entityType: p.entityType, entityId: p.entityId });
      if (
        (p.type === 'command.executed' || p.type === 'command.undone' || p.type === 'command.redone') &&
        history.activeProjectId === p.projectId
      ) {
        void history.loadHistory(p.projectId);
      }
    }
  },
});

let stopActivityTracking: (() => void) | null = null;

watch(() => route.path, (nextPath) => {
  const nextPage = resolveTourPageFromPath(nextPath);
  if (tour.activeTourId && tour.activeTourId !== 'journey' && tour.activeTourId !== nextPage) tour.dismissActive();
  if (nextPage && tour.pendingTourId === nextPage) tour.scheduleAutoTour(nextPage, 120);
});

onMounted(() => {
  registerClientErrorReporter((err) => telemetry.recordClientError(err));
  stopActivityTracking = telemetry.startActivityTracking();
  tour.bindRouter(router);
  void tour.hydrate();
  tour.scheduleAutoJourney(router, 900);
  void Promise.all([system.fetchHealth(), providers.loadAll(), jobs.fetchJobs()]).catch((err) => {
    system.pushToast(err instanceof Error ? err.message : '初始化拉取服务状态失败', 'error', 3500);
  });
  void colab.loadConfig().catch((err) => { console.debug('[colab:config]', err); });
  void colab.loadStatus(false).catch((err) => { console.debug('[colab:status]', err); });
});

onUnmounted(() => {
  stopActivityTracking?.();
  tour.cancelScheduled();
  tour.bindRouter(null);
  system.clearAllToasts();
});
</script>

<template>
  <div class="flex h-screen w-screen flex-col overflow-hidden bg-[var(--cd-bg-base)] text-[var(--cd-text-primary)]">
    <!-- 56px 毛玻璃单行顶栏 -->
    <header class="cd-glass relative z-30 flex h-14 shrink-0 items-center justify-between gap-3 border-b border-[var(--cd-border)] px-5">
      <!-- 左：品牌徽章 / 创作模式上下文 -->
      <div class="flex min-w-0 flex-1 items-center gap-3">
        <template v-if="!isCreationMode">
          <RouterLink to="/" class="group flex shrink-0 items-center gap-2.5 rounded-xl pr-1.5 transition hover:opacity-95" :title="sseTitle">
            <div class="flex h-8 w-8 items-center justify-center rounded-xl bg-gradient-to-br from-[#7c7efa] via-[#6366f1] to-[#4338ca] text-white shadow-[0_4px_14px_rgba(99,102,241,0.42)] ring-1 ring-white/20">
              <Clapperboard class="h-4 w-4" />
            </div>
            <div class="flex items-baseline gap-2">
              <span class="text-[15px] font-bold tracking-tight text-[var(--cd-text-primary)]">导演台</span>
              <span class="hidden text-[12px] font-medium tracking-wide text-[var(--cd-text-muted)] sm:inline">CutDesk</span>
            </div>
            <span class="h-2 w-2 rounded-full" :class="sseDotClass" />
          </RouterLink>
          <template v-if="isSecondaryRoute">
            <span class="h-4 w-px shrink-0 bg-[var(--cd-border)]" />
            <button type="button" class="cd-btn cd-btn-sm shrink-0 border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] !px-2.5 !text-[12.5px] font-medium text-[var(--cd-accent-text)] hover:brightness-110" title="返回上一页 (⌘[ / Alt+←)" @click="void nav.goBack(router, '/')">
              <ArrowLeft class="h-3.5 w-3.5" />
              <span class="max-w-[168px] truncate">返回 {{ nav.previousLabel || '首页' }}</span>
            </button>
          </template>
        </template>

        <template v-else>
          <RouterLink to="/" class="cd-btn cd-btn-sm cd-btn-ghost shrink-0 !px-2.5 !text-[13px] text-[var(--cd-text-secondary)]">
            <ArrowLeft class="h-4 w-4" />
            <span class="hidden sm:inline">返回项目</span>
          </RouterLink>
          <span class="h-4 w-px shrink-0 bg-[var(--cd-border)]" />
          <div class="flex min-w-0 items-center gap-2">
            <div class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]">
              <Film class="h-4 w-4" />
            </div>
            <span class="truncate text-[14px] font-semibold" :title="projectGraph.project?.title ?? '未选择剧目'">
              {{ projectGraph.project?.title ?? '未选择剧目' }}
            </span>
            <span class="cd-pill hidden shrink-0 lg:inline-flex">{{ episodeBadge }}</span>
          </div>
        </template>
      </div>

      <!-- 中：三段式 Segmented 导航 -->
      <nav class="cd-seg shrink-0" data-tour="shell-mode-tabs">
        <RouterLink v-for="tab in centerTabs" :key="tab.key" :to="tab.to" class="cd-seg-btn !text-[13px]" :class="tab.active ? 'cd-seg-btn-active' : ''">
          <FolderKanban v-if="tab.key === 'home'" class="h-4 w-4" />
          <Feather v-else-if="tab.key === 'writer'" class="h-4 w-4" />
          <Flame v-else-if="tab.key === 'viral'" class="h-4 w-4" />
          <Clapperboard v-else-if="tab.key === 'pipeline'" class="h-4 w-4" />
          <LayoutGrid v-else-if="tab.key === 'canvas'" class="h-4 w-4" />
          <Network v-else class="h-4 w-4" />
          <span>{{ tab.label }}</span>
        </RouterLink>
      </nav>

      <!-- 右：模型中枢与快捷工具 -->
      <div class="flex shrink-0 items-center justify-end gap-2">
        <template v-if="isCreationMode">
          <button type="button" class="flex h-9 w-9 items-center justify-center rounded-lg border border-transparent text-[var(--cd-text-secondary)] transition hover:border-[var(--cd-border)] hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)] disabled:cursor-not-allowed disabled:opacity-35" :disabled="!history.canUndo" title="撤销 (⌘Z)" @click="handleUndo">
            <Undo2 class="h-4 w-4" />
          </button>
          <button type="button" class="flex h-9 w-9 items-center justify-center rounded-lg border border-transparent text-[var(--cd-text-secondary)] transition hover:border-[var(--cd-border)] hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)] disabled:cursor-not-allowed disabled:opacity-35" :disabled="!history.canRedo" title="重做 (⇧⌘Z)" @click="handleRedo">
            <Redo2 class="h-4 w-4" />
          </button>
        </template>

        <div class="hidden md:block" data-tour="shell-model-hub">
          <UnifiedModelHubMenu />
        </div>

        <div class="flex items-center gap-2" data-tour="shell-toolbar-tools">
          <button type="button" data-tour="shell-director-btn" class="cd-btn !h-9 rounded-full !px-3.5 !text-[13px] font-medium" :class="system.directorOpen || directorStore.isRunning ? 'cd-btn-primary' : 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)] hover:brightness-110'" title="切换 AI 总导演协同侧栏 (⇧⌘D)" @click="system.toggleDirector()">
            <span v-if="directorStore.isRunning" class="h-2 w-2 animate-pulse rounded-full bg-emerald-300 shadow-[0_0_8px_#6ee7b7]" />
            <Sparkles v-else class="h-4 w-4" />
            <span>AI 总导演</span>
            <kbd v-if="!isCreationMode" class="hidden rounded bg-black/15 px-1.5 py-0.5 font-mono text-[11.5px] opacity-85 xl:inline">⇧⌘D</kbd>
          </button>

          <button type="button" class="relative flex h-9 w-9 items-center justify-center rounded-full border transition" :class="isColabReady ? 'border-[var(--cd-ok)]/40 bg-[var(--cd-ok-bg)] text-[var(--cd-ok)] hover:brightness-110' : 'border-transparent text-[var(--cd-text-secondary)] hover:border-[var(--cd-border)] hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]'" :title="colabTooltip" @click="system.openColabModal()">
            <Cpu class="h-4 w-4" />
            <span v-if="colabDotClass" class="absolute right-1.5 top-1.5 h-2 w-2 rounded-full ring-2 ring-[var(--cd-bg-surface)]" :class="colabDotClass" />
          </button>

          <button type="button" class="flex h-9 items-center gap-1.5 rounded-full border px-3 text-[13px] font-medium transition" :class="jobs.activeJobs.length > 0 ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]' : 'border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] text-[var(--cd-text-secondary)] hover:border-[var(--cd-border-strong)] hover:text-[var(--cd-text-primary)]'" title="后台异步任务队列" @click="system.jobDrawerOpen = !system.jobDrawerOpen">
            <Loader2 v-if="jobs.activeJobs.length > 0" class="h-4 w-4 animate-spin" />
            <Activity v-else class="h-4 w-4" />
            <span class="tabular-nums">{{ jobs.activeJobs.length > 0 ? `${jobs.activeJobs.length} · ${jobs.aggregateProgressPct}%` : jobs.list.length }}</span>
          </button>

          <ThemeToggle />
          <TourHelpMenu />

          <RouterLink to="/settings" class="relative flex h-9 w-9 items-center justify-center rounded-full border border-transparent text-[var(--cd-text-secondary)] transition hover:border-[var(--cd-border)] hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]" :class="route.path.startsWith('/settings') ? 'bg-[var(--cd-bg-active)] text-[var(--cd-text-primary)]' : ''" :title="hasMissingCoreChannel ? '设置中心（仍有核心模态未绑定默认渠道）' : '设置中心'">
            <Settings class="h-4 w-4" />
            <span v-if="hasMissingCoreChannel" class="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-[var(--cd-warn)] ring-2 ring-[var(--cd-bg-surface)]" />
          </RouterLink>
        </div>
      </div>
    </header>

    <RuntimeDepsNotice />

    <!-- 主内容区（电影级光晕底座） + 总导演分屏 -->
    <div class="cd-stage-backdrop relative flex min-h-0 flex-1 overflow-hidden">
      <main class="min-w-0 flex-1" :class="isCreationMode ? 'overflow-hidden p-0' : 'overflow-y-auto px-6 py-6'">
        <slot />
      </main>

      <Transition name="cd-drawer">
        <DirectorDockSlot v-if="system.directorOpen" />
      </Transition>

      <!-- 后台任务抽屉 -->
      <Transition name="cd-popover">
        <aside
          v-if="system.jobDrawerOpen"
          class="cd-glass cd-glass-popover absolute right-4 top-3 z-30 flex max-h-[72vh] w-[360px] flex-col overflow-hidden rounded-2xl border border-[var(--cd-border-strong)] shadow-[var(--cd-shadow-panel)]"
          style="background: var(--cd-overlay-bg)"
        >
          <div class="flex items-center justify-between border-b border-[var(--cd-border)] px-4 py-3">
            <div class="flex items-center gap-2">
              <Activity class="h-4 w-4 text-[var(--cd-accent-text)]" />
              <span class="text-[13.5px] font-semibold">后台任务队列 ({{ jobs.list.length }})</span>
            </div>
            <button type="button" class="rounded-lg p-1 text-[var(--cd-text-muted)] hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]" @click="system.jobDrawerOpen = false">
              <X class="h-4 w-4" />
            </button>
          </div>
          <div class="flex-1 space-y-2.5 overflow-y-auto p-3.5">
            <div v-if="jobs.list.length === 0" class="py-10 text-center text-[13px] text-[var(--cd-text-muted)]">暂无运行或历史任务</div>
            <div v-for="item in jobs.list.slice(0, 15)" :key="item.id" class="rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-card)] p-3 text-[13px]">
              <div class="flex items-center justify-between gap-2">
                <span class="truncate font-mono text-[12px] text-[var(--cd-text-secondary)]">{{ item.jobType }} · {{ item.id.slice(0, 10) }}</span>
                <span class="cd-pill tabular-nums text-[12px]" :class="jobStatusClass(item.status)">{{ item.status }} · {{ item.progressPct }}%</span>
              </div>
              <div v-if="item.progressMsg" class="mt-1.5 truncate text-[12.5px] text-[var(--cd-text-muted)]">{{ item.progressMsg }}</div>
              <div class="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-[var(--cd-seg-track)]">
                <div
                  class="h-full rounded-full transition-all duration-150"
                  :class="item.status === 'failed' ? 'bg-[var(--cd-danger)]' : item.status === 'succeeded' ? 'bg-[var(--cd-ok)]' : 'bg-[var(--cd-accent)]'"
                  :style="{ width: `${item.progressPct}%` }"
                />
              </div>
            </div>
          </div>
        </aside>
      </Transition>
    </div>

    <!-- 全局语义 Toast 通知栈 -->
    <TransitionGroup
      name="cd-msg"
      tag="div"
      class="pointer-events-none fixed bottom-5 left-1/2 z-50 flex -translate-x-1/2 flex-col items-center gap-2"
    >
      <div
        v-for="toast in system.toasts"
        :key="toast.id"
        class="cd-glass-popover pointer-events-auto flex items-center gap-2.5 rounded-xl border px-4 py-2.5 text-[13px] text-[var(--cd-text-primary)] shadow-[var(--cd-shadow-panel)]"
        :class="toastBorderClass(toast.kind)"
        style="background: var(--cd-overlay-bg)"
      >
        <CheckCircle2 v-if="toast.kind === 'success'" class="h-4 w-4 shrink-0 text-[var(--cd-ok)]" />
        <AlertTriangle v-else-if="toast.kind === 'warn'" class="h-4 w-4 shrink-0 text-[var(--cd-warn)]" />
        <AlertCircle v-else-if="toast.kind === 'error'" class="h-4 w-4 shrink-0 text-[var(--cd-danger)]" />
        <Info v-else class="h-4 w-4 shrink-0 text-[var(--cd-accent-text)]" />
        <span>{{ toast.message }}</span>
        <button type="button" class="ml-1 rounded p-0.5 text-[var(--cd-text-muted)] hover:text-[var(--cd-text-primary)]" @click="system.dismissToast(toast.id)">
          <X class="h-3.5 w-3.5" />
        </button>
      </div>
    </TransitionGroup>

    <DirectorTransitionHud />
    <CommandPalette @undo="handleUndo" @redo="handleRedo" />
    <SpotlightTourOverlay />
    <Transition name="cd-modal">
      <ColabComputeModal v-if="system.colabModalOpen" />
    </Transition>
  </div>
</template>
