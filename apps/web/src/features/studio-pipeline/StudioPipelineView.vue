<script setup lang="ts">
import type { PipelineStage, Project } from '@cutdesk/shared';
import { ArrowRight, ChevronDown, Film, Layers, Palette, Plus } from 'lucide-vue-next';
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { apiRequest } from '../../api/http.js';
import StudioSplitter from '../../components/shared/StudioSplitter.vue';
import StylePresetPicker from '../../components/shared/StylePresetPicker.vue';
import { useHistoryStore } from '../../stores/history.store.js';
import { useJobsStore } from '../../stores/jobs.store.js';
import { useNavigationStore } from '../../stores/navigation.store.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { useStylesStore } from '../../stores/styles.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import { useTelemetryStore } from '../../stores/telemetry.store.js';
import AssetStage from './AssetStage.vue';
import CreateEpisodeModal from './CreateEpisodeModal.vue';
import ExportStage from './ExportStage.vue';
import ScriptStage from './ScriptStage.vue';
import StoryboardStage from './StoryboardStage.vue';
import StudioStepRail from './StudioStepRail.vue';

const route = useRoute();
const router = useRouter();
const graph = useProjectGraphStore();
const history = useHistoryStore();
const jobs = useJobsStore();
const nav = useNavigationStore();
const stylesStore = useStylesStore();
const system = useSystemStore();
const telemetry = useTelemetryStore();

const VALID_STAGES = new Set<PipelineStage>(['script', 'assets', 'storyboard', 'export']);
function parseStageQuery(raw: unknown): PipelineStage | null {
  return typeof raw === 'string' && VALID_STAGES.has(raw as PipelineStage) ? (raw as PipelineStage) : null;
}

const projects = ref<Project[]>([]);
const activeStage = ref<PipelineStage>(parseStageQuery(route.query['stage']) ?? 'script');
const railCollapsed = ref(false);
const railWidthPx = ref(210);
const styleMenuOpen = ref(false);
const styleMenuRef = ref<HTMLElement | null>(null);
const updatingStyle = ref(false);
const createEpisodeOpen = ref(false);

const nextEpisodeNo = computed(() => {
  const maxNo = graph.episodeList.reduce((acc, ep) => Math.max(acc, ep.episodeNo), 0);
  return maxNo + 1;
});

/** 新建剧集后自动切回剧本阶段便于立即编写 */
function handleEpisodeCreated(): void {
  if (activeStage.value !== 'script') setStage('script');
}

const matchedProjectStyle = computed(() =>
  stylesStore.findPreset(graph.project?.visualStylePreset),
);
const activeStyleLabel = computed(
  () => matchedProjectStyle.value?.name ?? (graph.project?.visualStylePreset || '选择影视画风'),
);
const activeStyleGradient = computed(() => {
  const colors = matchedProjectStyle.value?.paletteColors;
  return colors && colors.length >= 2
    ? `linear-gradient(135deg, ${colors.join(', ')})`
    : 'linear-gradient(135deg, #6366f1, #ec4899)';
});

const STAGE_META: Record<PipelineStage, { step: string; title: string; next: PipelineStage | null; nextLabel: string }> = {
  script: { step: 'STEP 01', title: '剧本 · 内容改写与拆镜', next: 'assets', nextLabel: '下一步：资产制作' },
  assets: { step: 'STEP 02', title: '资产制作 · 角色/场景/道具', next: 'storyboard', nextLabel: '下一步：视频制作' },
  storyboard: { step: 'STEP 03', title: '视频制作 · 分镜拆分与出片', next: 'export', nextLabel: '下一步：拼接导出' },
  export: { step: 'STEP 04', title: '拼接导出 · 合成与多格式交付', next: null, nextLabel: '' },
};

const currentMeta = computed(() => STAGE_META[activeStage.value]);

const readyMap = computed<Record<PipelineStage, boolean>>(() => {
  const ep = graph.activeEpisode;
  const epId = graph.activeEpisodeId;
  const shots = graph.activeEpisodeShots;
  const assets = graph.assetList;
  const archived = epId ? graph.getTakes('episode', epId, 'video') : [];
  return {
    script: Boolean(ep && ep.rawScript.trim().length > 0 && shots.length > 0),
    assets: assets.length > 0 && assets.some((a) => Boolean(a.identityPortraitMediaId)),
    storyboard: shots.length > 0 && shots.some((s) => Boolean(s.activeVideoTakeId)),
    export: archived.length > 0,
  };
});

const stepBadgeMap = computed<Record<PipelineStage, string>>(() => {
  const scenesCount = graph.activeEpisodeScenes.length;
  const shots = graph.activeEpisodeShots;
  const readyVideos = shots.filter((s) => Boolean(s.activeVideoTakeId)).length;
  const assets = graph.assetList;
  const readyAssets = assets.filter((a) => Boolean(a.identityPortraitMediaId)).length;
  const epId = graph.activeEpisodeId;
  const exportsCount = epId ? graph.getTakes('episode', epId, 'video').length : 0;
  return {
    script: shots.length > 0 ? `${scenesCount} 场 · ${shots.length} 镜` : '待拆镜',
    assets: assets.length > 0 ? `${readyAssets}/${assets.length} 已出图` : '待建资产',
    storyboard: shots.length > 0 ? `${readyVideos}/${shots.length} 已成片` : '暂无分镜',
    export: exportsCount > 0 ? `${exportsCount} 版成片` : '待合成',
  };
});

function handleRailDrag(deltaPx: number): void {
  railWidthPx.value = Math.min(280, Math.max(180, railWidthPx.value + deltaPx));
}

async function initProjectsAndGraph(): Promise<void> {
  try {
    projects.value = await apiRequest<Project[]>('/api/v1/projects');
    const routePid = typeof route.params['projectId'] === 'string' ? route.params['projectId'] : null;
    const targetId =
      (routePid && projects.value.some((p) => p.id === routePid) ? routePid : null) ??
      graph.project?.id ??
      projects.value[0]?.id ??
      null;
    if (targetId) await switchProject(targetId);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '加载剧目失败', 'error', 3500);
  }
}

async function switchProject(projectId: string): Promise<void> {
  if (!projectId) return;
  telemetry.setActiveProject(projectId);
  await Promise.all([graph.loadProjectGraph(projectId), history.loadHistory(projectId), jobs.fetchJobs(projectId)]);
  if (route.params['projectId'] !== projectId) {
    await router.replace({ path: `/studio/${projectId}`, query: route.query });
  }
}

function setStage(stage: PipelineStage): void {
  activeStage.value = stage;
  telemetry.pipelineStage = stage;
  if (route.query['stage'] !== stage) {
    const { assetId: _ignored, ...rest } = route.query;
    const nextQuery = stage === 'assets' ? { ...route.query, stage } : { ...rest, stage };
    void router.replace({ query: nextQuery });
  }
}

watch(
  () => route.query['stage'],
  (raw) => {
    const parsed = parseStageQuery(raw);
    if (parsed && parsed !== activeStage.value) {
      activeStage.value = parsed;
      telemetry.pipelineStage = parsed;
    }
  },
);

watch(
  () => graph.project,
  (project) => {
    if (project) nav.syncCurrentProjectTitle(project.id, project.title);
  },
  { immediate: true },
);

watch(
  () => graph.activeEpisodeId,
  (epId) => {
    telemetry.activeEpisodeId = epId;
  },
  { immediate: true },
);

watch(
  () => [system.directorOpen, activeStage.value] as const,
  ([directorOn, stage]) => {
    // 1440px 级窄屏在分镜三栏与总导演同开时，自动轻收步骤轨为图标栏，保护中栏提示词宽度
    if (directorOn && stage === 'storyboard' && typeof window !== 'undefined' && window.innerWidth < 1680) {
      railCollapsed.value = true;
    }
  },
);

watch(
  () => route.params['projectId'],
  (nextPid) => {
    if (typeof nextPid === 'string' && nextPid && nextPid !== graph.project?.id) {
      void switchProject(nextPid);
    }
  },
);

async function handleSwitchProjectStyle(slug: string): Promise<void> {
  const pid = graph.project?.id;
  if (!pid || updatingStyle.value) return;
  updatingStyle.value = true;
  try {
    await apiRequest(`/api/v1/projects/${encodeURIComponent(pid)}`, {
      method: 'PATCH',
      body: { visualStylePreset: slug },
    });
    styleMenuOpen.value = false;
    await Promise.all([graph.refreshCurrent(), history.loadHistory(pid)]);
    const targetName = stylesStore.findPreset(slug)?.name ?? slug;
    system.pushToast(`已将剧目画风切换为「${targetName}」（生图与视频双轨立即生效）`, 'success', 2600);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '切换剧目画风失败', 'error', 3400);
  } finally {
    updatingStyle.value = false;
  }
}

function handleStyleDocPointerDown(event: PointerEvent): void {
  if (styleMenuOpen.value && styleMenuRef.value && event.target instanceof Node && !styleMenuRef.value.contains(event.target)) {
    styleMenuOpen.value = false;
  }
}

function handleStyleDocKeydown(event: KeyboardEvent): void {
  if (styleMenuOpen.value && event.key === 'Escape') styleMenuOpen.value = false;
}

onMounted(() => {
  telemetry.surface = 'pipeline';
  telemetry.pipelineStage = activeStage.value;
  document.addEventListener('pointerdown', handleStyleDocPointerDown);
  document.addEventListener('keydown', handleStyleDocKeydown);
  void initProjectsAndGraph();
  void stylesStore.fetchPresets().catch((err: unknown) => { console.debug('[styles:load]', err); });
});

onUnmounted(() => {
  document.removeEventListener('pointerdown', handleStyleDocPointerDown);
  document.removeEventListener('keydown', handleStyleDocKeydown);
  telemetry.pipelineStage = null;
});
</script>

<template>
  <div class="flex h-full min-h-0 w-full overflow-hidden bg-[var(--cd-bg-base)]">
    <StudioStepRail
      :active-stage="activeStage"
      :collapsed="railCollapsed"
      :width-px="railWidthPx"
      :ready-map="readyMap"
      :step-badge-map="stepBadgeMap"
      :refreshing="graph.loading"
      @select-stage="setStage"
      @refresh="graph.refreshCurrent()"
      @toggle-collapse="railCollapsed = !railCollapsed"
    />

    <StudioSplitter
      v-if="!railCollapsed"
      orientation="vertical"
      :hud-text="`${railWidthPx}px`"
      @drag-delta="handleRailDrag"
    />

    <!-- 右侧全高主区 -->
    <div class="flex min-w-0 flex-1 flex-col overflow-hidden">
      <header class="cd-glass sticky top-0 z-20 flex h-14 shrink-0 items-center justify-between gap-3 border-b border-[var(--cd-border)] px-5 shadow-[var(--cd-inset-highlight)]">
        <div class="flex min-w-0 items-center gap-3">
          <span class="shrink-0 rounded-lg border border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] px-2.5 py-1 font-mono text-[12px] font-semibold tracking-wider text-[var(--cd-accent-text)]">
            {{ currentMeta.step }}
          </span>
          <h1 class="truncate text-[18px] font-semibold tracking-tight text-[var(--cd-text-primary)]">{{ currentMeta.title }}</h1>
          <div class="hidden h-4 w-px bg-[var(--cd-border-strong)] md:block" />

          <select
            :value="graph.project?.id ?? ''"
            class="cd-select !h-9 !w-auto max-w-[184px] !py-0 !text-[13px]"
            @change="switchProject(($event.target as HTMLSelectElement).value)"
          >
            <option v-if="projects.length === 0" value="">暂无剧目</option>
            <option v-for="p in projects" :key="p.id" :value="p.id">{{ p.title }}</option>
          </select>

          <div v-if="graph.project" class="flex items-center gap-1.5">
            <select
              v-if="graph.episodeList.length > 0"
              :value="graph.activeEpisodeId ?? ''"
              class="cd-select !h-9 !w-auto max-w-[196px] !py-0 !text-[13px]"
              @change="graph.selectEpisode(($event.target as HTMLSelectElement).value || null)"
            >
              <option v-for="ep in graph.episodeList" :key="ep.id" :value="ep.id">
                EP{{ ep.episodeNo }} · {{ ep.title }}
              </option>
            </select>
            <button
              type="button"
              class="cd-btn cd-btn-sm shrink-0"
              :class="graph.episodeList.length > 0 ? '!h-9 !w-9 !px-0 justify-center' : 'cd-btn-primary !h-9'"
              title="新建剧集"
              @click="createEpisodeOpen = true"
            >
              <Plus class="h-4 w-4" />
              <span v-if="graph.episodeList.length === 0">新建剧集</span>
            </button>
          </div>

          <span v-if="graph.project" class="cd-pill hidden font-mono text-[12px] xl:inline-flex">
            <Layers class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" />
            <span>{{ graph.project.aspectRatio }}</span>
          </span>
          <div v-if="graph.project" ref="styleMenuRef" class="relative hidden xl:block">
            <button
              type="button"
              class="cd-pill max-w-[200px] cursor-pointer text-[12px] transition hover:border-[var(--cd-accent-border)] hover:text-[var(--cd-text-primary)]"
              :title="matchedProjectStyle?.videoStylePhrase ?? graph.project.visualStylePreset"
              :disabled="updatingStyle"
              @click="styleMenuOpen = !styleMenuOpen"
            >
              <span class="h-3 w-3 shrink-0 rounded-full ring-1 ring-white/30" :style="{ background: activeStyleGradient }" />
              <Palette class="h-3.5 w-3.5 shrink-0 text-[var(--cd-accent-text)]" />
              <span class="truncate font-medium">{{ activeStyleLabel }}</span>
              <ChevronDown class="h-3.5 w-3.5 shrink-0 opacity-65 transition-transform" :class="styleMenuOpen ? 'rotate-180' : ''" />
            </button>

            <Transition name="cd-popover">
              <div
                v-if="styleMenuOpen"
                class="cd-glass-popover absolute right-0 top-10 z-40 w-[520px] max-w-[calc(100vw-3rem)] rounded-2xl border border-[var(--cd-border-strong)] p-3.5 shadow-[var(--cd-shadow-panel)]"
                style="background: var(--cd-overlay-bg)"
              >
                <div class="mb-2.5 flex items-center justify-between gap-2 border-b border-[var(--cd-border)] pb-2">
                  <div>
                    <div class="text-[13.5px] font-semibold text-[var(--cd-text-primary)]">切换剧目影视画风（双轨实时生效）</div>
                    <div class="text-[11.5px] text-[var(--cd-text-muted)]">真人系角色定妆自动切 85mm 影棚白底防 CG 漂移，视频通道注入纯中文光影短语</div>
                  </div>
                </div>
                <StylePresetPicker
                  compact
                  :model-value="matchedProjectStyle?.slug ?? graph.project.visualStylePreset"
                  @update:model-value="handleSwitchProjectStyle"
                />
              </div>
            </Transition>
          </div>
        </div>

        <button
          v-if="currentMeta.next"
          type="button"
          class="cd-btn cd-btn-primary shrink-0"
          :disabled="!graph.project"
          @click="setStage(currentMeta.next)"
        >
          <span>{{ currentMeta.nextLabel }}</span>
          <ArrowRight class="h-4 w-4" />
        </button>
      </header>

      <div class="flex min-h-0 flex-1 flex-col overflow-hidden p-4">
        <div v-if="!graph.project" class="cd-card flex flex-1 flex-col items-center justify-center gap-3.5 p-10 text-center">
          <div class="flex h-14 w-14 items-center justify-center rounded-2xl border border-[var(--cd-border-strong)] bg-[var(--cd-bg-elevated)] text-[var(--cd-accent-text)] shadow-[var(--cd-shadow-card)]">
            <Film class="h-6 w-6" />
          </div>
          <p class="text-[16px] font-semibold tracking-tight text-[var(--cd-text-primary)]">尚未选择剧目</p>
          <p class="max-w-md text-[13.5px] leading-relaxed text-[var(--cd-text-secondary)]">
            请先在「项目首页」一键载入演示样片或新建剧目后，即可开启四步制片流水线。
          </p>
        </div>

        <template v-else>
          <ScriptStage v-if="activeStage === 'script'" @next-stage="setStage('assets')" @open-create-episode="createEpisodeOpen = true" />
          <AssetStage v-else-if="activeStage === 'assets'" @next-stage="setStage('storyboard')" />
          <StoryboardStage v-else-if="activeStage === 'storyboard'" @next-stage="setStage('export')" />
          <ExportStage v-else />
        </template>
      </div>
    </div>

    <CreateEpisodeModal
      v-if="graph.project"
      v-model:open="createEpisodeOpen"
      :project-id="graph.project.id"
      :next-episode-no="nextEpisodeNo"
      @created="handleEpisodeCreated"
    />
  </div>
</template>
