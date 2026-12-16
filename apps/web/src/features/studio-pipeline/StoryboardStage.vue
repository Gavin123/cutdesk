<script setup lang="ts">
import type { Shot } from '@cutdesk/shared';
import { useVirtualizer } from '@tanstack/vue-virtual';
import { AlertTriangle, Film, ImagePlus, Layers, MessageSquare, Plus, ShieldCheck, Sparkles, Volume2 } from 'lucide-vue-next';
import { computed, ref, watch } from 'vue';
import { apiRequest } from '../../api/http.js';
import CostContinuityGuard, {
  type PreFlightAuditPayload,
} from '../../components/shared/CostContinuityGuard.vue';
import StudioSplitter from '../../components/shared/StudioSplitter.vue';
import { useHoverVideoPool } from '../../composables/useHoverVideoPool.js';
import { useColabStore } from '../../stores/colab.store.js';
import { useHistoryStore } from '../../stores/history.store.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { useProvidersStore } from '../../stores/providers.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import { useTelemetryStore } from '../../stores/telemetry.store.js';
import { getModalityColabWarmIssue } from './colab-warm-guard.js';
import ShotInspectorPanel from './ShotInspectorPanel.vue';

defineEmits<{ (e: 'next-stage'): void }>();

const colab = useColabStore();
const graph = useProjectGraphStore();
const history = useHistoryStore();
const providers = useProvidersStore();
const system = useSystemStore();
const telemetry = useTelemetryStore();
const hoverPool = useHoverVideoPool();

type ShotFilterTab = 'all' | 'pending' | 'ready';

const listContainerRef = ref<HTMLElement | null>(null);
const leftWidthPx = ref(260);
const effectiveLeftWidthPx = computed(() =>
  system.directorOpen ? Math.min(leftWidthPx.value, 224) : leftWidthPx.value,
);
const statusFilter = ref<ShotFilterTab>('all');
const selectedShotId = ref<string | null>(null);
const checkedShotIds = ref<string[]>([]);

const pendingBatchKind = ref<'image' | 'video' | 'tts' | null>(null);
const pendingBatchShotIds = ref<string[]>([]);
const preFlightAudit = ref<PreFlightAuditPayload | null>(null);
const dispatching = ref(false);

const allShots = computed(() => graph.activeEpisodeShots);
const readyShotsCount = computed(() => allShots.value.filter((s) => Boolean(s.activeVideoTakeId)).length);
const pendingShotsCount = computed(() => allShots.value.length - readyShotsCount.value);

const visibleShots = computed(() => {
  if (statusFilter.value === 'ready') return allShots.value.filter((s) => Boolean(s.activeVideoTakeId));
  if (statusFilter.value === 'pending') return allShots.value.filter((s) => !s.activeVideoTakeId);
  return allShots.value;
});

const selectedShot = computed(
  () => visibleShots.value.find((s) => s.id === selectedShotId.value) ?? visibleShots.value[0] ?? null,
);

const selectedShotIndex = computed(() =>
  selectedShot.value ? visibleShots.value.findIndex((s) => s.id === selectedShot.value!.id) : -1,
);

const checkedSet = computed(() => new Set(checkedShotIds.value));

const colabWarmWarning = computed(() => {
  const videoIssue = getModalityColabWarmIssue('video', providers.configs, providers.defaultByModality, colab.status);
  const imageIssue = getModalityColabWarmIssue('image', providers.configs, providers.defaultByModality, colab.status);
  const labels = [videoIssue.unwarmed ? '视频' : '', imageIssue.unwarmed ? '图像' : ''].filter(Boolean);
  return labels.length > 0 ? labels.join(' / ') : null;
});

watch(
  allShots,
  (list) => {
    const validIds = new Set(list.map((s) => s.id));
    checkedShotIds.value = checkedShotIds.value.filter((id) => validIds.has(id));
    if (!selectedShotId.value || !validIds.has(selectedShotId.value)) {
      selectedShotId.value = list[0]?.id ?? null;
    }
  },
  { immediate: true },
);

watch(
  () => telemetry.selectedShotIds[0] ?? null,
  (focusedId) => {
    if (focusedId && allShots.value.some((s) => s.id === focusedId)) {
      selectedShotId.value = focusedId;
    }
  },
);

watch(selectedShotId, (id) => {
  if (id && telemetry.selectedShotIds[0] !== id) {
    telemetry.selectedShotIds = [id];
  }
});

const rowVirtualizer = useVirtualizer(
  computed(() => ({
    count: visibleShots.value.length,
    getScrollElement: () => listContainerRef.value,
    estimateSize: () => 98,
    overscan: 6,
  })),
);

function getShotThumbUrl(shot: Shot): string | null {
  if (shot.activeImageTakeId) {
    const take = graph.takesById[shot.activeImageTakeId];
    const url = graph.getMediaUrl(take?.mediaFileId, 'thumb');
    if (url) return url;
  }
  const refs = graph.shotRefsByShotId[shot.id] ?? [];
  for (const r of refs) {
    const a = graph.assetsById[r.assetId];
    const url = graph.getMediaUrl(a?.identityPortraitMediaId, 'thumb');
    if (url) return url;
  }
  return null;
}

function getShotVideoUrl(shot: Shot): string | null {
  if (!shot.activeVideoTakeId) return null;
  const take = graph.takesById[shot.activeVideoTakeId];
  return graph.getMediaUrl(take?.mediaFileId, 'original');
}

function toggleCheckShot(shotId: string): void {
  if (checkedSet.value.has(shotId)) {
    checkedShotIds.value = checkedShotIds.value.filter((id) => id !== shotId);
  } else {
    checkedShotIds.value = [...checkedShotIds.value, shotId];
  }
}

function selectAllVisible(): void {
  const visibleIds = visibleShots.value.map((s) => s.id);
  const allChecked = visibleIds.length > 0 && visibleIds.every((id) => checkedSet.value.has(id));
  checkedShotIds.value = allChecked ? [] : visibleIds;
}

function selectPendingOnly(): void {
  checkedShotIds.value = allShots.value.filter((s) => !s.activeVideoTakeId).map((s) => s.id);
}

function handleNavigate(delta: -1 | 1): void {
  const nextIdx = selectedShotIndex.value + delta;
  const target = visibleShots.value[nextIdx];
  if (target) selectedShotId.value = target.id;
}

async function handleAddShot(): Promise<void> {
  const ep = graph.activeEpisode;
  const pid = graph.project?.id;
  if (!ep || !pid) return;
  try {
    const res = await apiRequest<{ shot: Shot }>(`/api/v1/studio/episodes/${ep.id}/shots`, {
      method: 'POST',
      body: {
        sceneId: graph.activeEpisodeScenes[0]?.id ?? null,
        durationSec: 5,
        visualPrompt: '新镜头画面描述，输入 @ 关联角色、# 关联场景',
      },
    });
    await Promise.all([graph.refreshCurrent(), history.loadHistory(pid)]);
    statusFilter.value = 'all';
    selectedShotId.value = res.shot.id;
    system.pushToast(`已新增第 ${res.shot.shotNo} 镜`, 'success');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '新增分镜失败', 'error', 3500);
  }
}

async function openPreFlightGuard(kind: 'image' | 'video' | 'tts', targetIds?: string[]): Promise<void> {
  const ep = graph.activeEpisode;
  if (!ep) return;
  const ids =
    targetIds && targetIds.length > 0
      ? targetIds
      : checkedShotIds.value.length > 0
        ? checkedShotIds.value
        : visibleShots.value.map((s) => s.id);
  if (ids.length === 0) {
    system.pushToast('当前没有可派发的分镜', 'warn');
    return;
  }
  try {
    const query = `shotIds=${encodeURIComponent(ids.join(','))}&kind=${encodeURIComponent(kind)}`;
    preFlightAudit.value = await apiRequest<PreFlightAuditPayload>(
      `/api/v1/studio/episodes/${ep.id}/continuity-audit?${query}`,
    );
    pendingBatchKind.value = kind;
    pendingBatchShotIds.value = ids;
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '运行连续性体检失败', 'error', 3500);
  }
}

async function confirmBatchDispatch(): Promise<void> {
  const pid = graph.project?.id;
  const ep = graph.activeEpisode;
  if (!pid || !ep || !pendingBatchKind.value || pendingBatchShotIds.value.length === 0) return;
  dispatching.value = true;
  try {
    const res = await apiRequest<{ batchId: string; jobs: unknown[] }>('/api/v1/studio/shots/batch-generate', {
      method: 'POST',
      body: { projectId: pid, episodeId: ep.id, shotIds: pendingBatchShotIds.value, kind: pendingBatchKind.value },
    });
    system.pushToast(`已派发 ${res.jobs.length} 镜异步任务，进度将在顶栏实时更新`, 'success', 3200);
    preFlightAudit.value = null;
    pendingBatchKind.value = null;
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '批量派发生成任务失败', 'error', 4000);
  } finally {
    dispatching.value = false;
  }
}
</script>

<template>
  <div data-tour="storyboard-workspace" class="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden">
    <!-- Pre-Flight 费用与连续性体检确认条 -->
    <CostContinuityGuard
      v-if="preFlightAudit && pendingBatchKind"
      :audit="preFlightAudit"
      :shot-count="pendingBatchShotIds.length"
      :kind="pendingBatchKind"
      :kind-label="pendingBatchKind === 'video' ? '视频生成' : pendingBatchKind === 'image' ? '首帧出图' : '角色配音'"
      :submitting="dispatching"
      @confirm="confirmBatchDispatch"
      @cancel="preFlightAudit = null"
    />

    <!-- 三栏高密度 NLE 制片台主体（全高自适应，零写死高度） -->
    <div class="flex min-h-0 flex-1 overflow-x-auto overflow-y-hidden">
      <!-- 左栏：分镜列表轨（@tanstack/vue-virtual + Sticky Batch Dock） -->
      <aside class="cd-card flex min-h-0 shrink-0 flex-col overflow-hidden" :style="{ width: `${effectiveLeftWidthPx}px` }">
        <div class="shrink-0 space-y-2.5 border-b border-[var(--cd-border)] p-3">
          <div class="flex items-center justify-between gap-2">
            <span class="text-[14.5px] font-semibold text-[var(--cd-text-primary)]">分镜轨 ({{ allShots.length }})</span>
            <button type="button" class="cd-btn cd-btn-sm !h-7 !px-2.5" @click="handleAddShot">
              <Plus class="h-3.5 w-3.5" /><span>加一镜</span>
            </button>
          </div>

          <div class="cd-seg w-full">
            <button type="button" class="cd-seg-btn !h-7 flex-1 justify-center !px-1 !text-[12px]" :class="{ 'cd-seg-btn-active': statusFilter === 'all' }" @click="statusFilter = 'all'">
              全部 {{ allShots.length }}
            </button>
            <button type="button" class="cd-seg-btn !h-7 flex-1 justify-center !px-1 !text-[12px]" :class="{ 'cd-seg-btn-active': statusFilter === 'pending' }" @click="statusFilter = 'pending'">
              待生 {{ pendingShotsCount }}
            </button>
            <button type="button" class="cd-seg-btn !h-7 flex-1 justify-center !px-1 !text-[12px]" :class="{ 'cd-seg-btn-active': statusFilter === 'ready' }" @click="statusFilter = 'ready'">
              成片 {{ readyShotsCount }}
            </button>
          </div>

          <div class="flex items-center justify-between text-[12px]">
            <div class="flex items-center gap-2.5">
              <button type="button" class="font-medium text-[var(--cd-accent-text)] hover:underline" @click="selectAllVisible">全选</button>
              <button type="button" class="text-[var(--cd-text-secondary)] hover:text-[var(--cd-text-primary)]" @click="selectPendingOnly">选未成片</button>
              <button v-if="checkedShotIds.length > 0" type="button" class="text-[var(--cd-text-muted)] hover:text-[var(--cd-text-primary)]" @click="checkedShotIds = []">清空</button>
            </div>
            <span class="font-mono tabular-nums text-[var(--cd-text-muted)]">
              {{ checkedShotIds.length > 0 ? `已选 ${checkedShotIds.length}` : '默认全部' }}
            </span>
          </div>
        </div>

        <!-- 虚拟滚动紧凑胶片风行卡 -->
        <div ref="listContainerRef" class="min-h-0 flex-1 overflow-y-auto p-2.5">
          <div v-if="visibleShots.length === 0" class="flex h-full items-center justify-center p-4 text-center text-[13px] text-[var(--cd-text-muted)]">
            暂无匹配分镜，请切换筛选或新增分镜。
          </div>
          <div v-else class="relative w-full" :style="{ height: `${rowVirtualizer.getTotalSize()}px` }">
            <template v-for="vRow in rowVirtualizer.getVirtualItems()" :key="vRow.index">
              <div
                v-if="visibleShots[vRow.index]"
                class="absolute left-0 top-0 w-full pb-2"
                :style="{ transform: `translateY(${vRow.start}px)` }"
              >
                <div
                  class="flex cursor-pointer items-center gap-2.5 rounded-xl border p-2 transition"
                  :class="selectedShot?.id === visibleShots[vRow.index]!.id ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] shadow-[var(--cd-shadow-card)]' : 'border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] hover:border-[var(--cd-border-strong)]'"
                  @click="selectedShotId = visibleShots[vRow.index]!.id"
                  @mouseenter="hoverPool.activateHover(visibleShots[vRow.index]!.id, getShotVideoUrl(visibleShots[vRow.index]!))"
                  @mouseleave="hoverPool.releaseHover(visibleShots[vRow.index]!.id)"
                >
                  <input
                    type="checkbox"
                    :checked="checkedSet.has(visibleShots[vRow.index]!.id)"
                    class="h-4 w-4 shrink-0 accent-[var(--cd-accent)]"
                    @click.stop="toggleCheckShot(visibleShots[vRow.index]!.id)"
                  />

                  <div class="relative flex h-16 w-20 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-[var(--cd-bg-media)]">
                    <video v-if="hoverPool.activeHoverKey.value === visibleShots[vRow.index]!.id && hoverPool.activeVideoUrl.value" :src="hoverPool.activeVideoUrl.value" autoplay muted loop playsinline class="h-full w-full object-cover" />
                    <img v-else-if="getShotThumbUrl(visibleShots[vRow.index]!)" :src="getShotThumbUrl(visibleShots[vRow.index]!)!" :alt="`镜 ${visibleShots[vRow.index]!.shotNo}`" class="h-full w-full object-cover" />
                    <Film v-else class="h-4 w-4 text-white/35" />
                    <span class="absolute bottom-0.5 right-0.5 rounded bg-black/75 px-1 font-mono text-[11px] text-white">{{ visibleShots[vRow.index]!.durationSec }}s</span>
                  </div>

                  <div class="min-w-0 flex-1 space-y-1">
                    <div class="flex items-center justify-between gap-1">
                      <span class="font-mono text-[13.5px] font-semibold text-[var(--cd-text-primary)]">
                        #{{ String(visibleShots[vRow.index]!.shotNo).padStart(2, '0') }}
                      </span>
                      <div class="flex items-center gap-1.5">
                        <AlertTriangle v-if="visibleShots[vRow.index]!.continuityStatus === 'stale_upstream'" class="h-3.5 w-3.5 text-[var(--cd-warn)]" title="上游尾帧已变" />
                        <span
                          class="h-2.5 w-2.5 rounded-full"
                          :class="visibleShots[vRow.index]!.activeVideoTakeId ? 'bg-[var(--cd-ok)]' : visibleShots[vRow.index]!.activeImageTakeId ? 'bg-[var(--cd-accent)]' : 'bg-[var(--cd-text-muted)]'"
                        />
                      </div>
                    </div>
                    <p class="line-clamp-2 text-[12px] leading-snug text-[var(--cd-text-secondary)]">
                      {{ visibleShots[vRow.index]!.visualPrompt }}
                    </p>
                    <div class="flex items-center gap-2 text-[12px] text-[var(--cd-text-muted)]">
                      <span class="inline-flex items-center gap-1"><Layers class="h-3 w-3" />{{ (graph.shotRefsByShotId[visibleShots[vRow.index]!.id] ?? []).length }}</span>
                      <span v-if="visibleShots[vRow.index]!.dialogueLines.length > 0" class="inline-flex items-center gap-1"><MessageSquare class="h-3 w-3" />{{ visibleShots[vRow.index]!.dialogueLines.length }}</span>
                    </div>
                  </div>
                </div>
              </div>
            </template>
          </div>
        </div>

        <!-- Sticky Batch Dock -->
        <div class="shrink-0 space-y-2 border-t border-[var(--cd-border)] bg-[var(--cd-bg-surface)] p-3">
          <div v-if="colabWarmWarning" class="rounded-xl border border-amber-500/40 bg-amber-500/12 px-2.5 py-2 text-[12px] leading-snug text-amber-300">
            <div class="flex items-start gap-1.5">
              <AlertTriangle class="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--cd-warn)]" />
              <span class="text-[var(--cd-warn)]">当前选定的 Colab 模型（{{ colabWarmWarning }}）尚未在 GPU 预热，请先在顶栏 Colab 控制台开机预热后再生成。</span>
            </div>
            <button type="button" class="mt-1.5 text-[12px] font-semibold text-[var(--cd-warn)] underline underline-offset-2 hover:brightness-110" @click="system.openColabModal()">
              打开 Colab 控制台预热 →
            </button>
          </div>

          <button type="button" class="cd-btn cd-btn-primary w-full" @click="openPreFlightGuard('video')">
            <Sparkles class="h-4 w-4" />
            <span>批量生成视频{{ checkedShotIds.length > 0 ? ` (${checkedShotIds.length})` : '' }}</span>
          </button>
          <div class="grid grid-cols-3 gap-1.5">
            <button type="button" class="cd-btn cd-btn-sm !px-1.5 !text-[12px]" @click="openPreFlightGuard('image')">
              <ImagePlus class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" /><span>首帧</span>
            </button>
            <button type="button" class="cd-btn cd-btn-sm !px-1.5 !text-[12px]" @click="openPreFlightGuard('tts')">
              <Volume2 class="h-3.5 w-3.5 text-[var(--cd-warn)]" /><span>配音</span>
            </button>
            <button type="button" class="cd-btn cd-btn-sm !px-1.5 !text-[12px]" @click="openPreFlightGuard('video')">
              <ShieldCheck class="h-3.5 w-3.5 text-[var(--cd-ok)]" /><span>体检</span>
            </button>
          </div>
        </div>
      </aside>

      <StudioSplitter orientation="vertical" :hud-text="`${leftWidthPx}px`" @drag-delta="(d) => (leftWidthPx = Math.min(390, Math.max(224, leftWidthPx + d)))" />

      <!-- 中栏 + StudioSplitter + 右栏 Cinema 舞台 -->
      <ShotInspectorPanel
        v-if="selectedShot"
        :shot="selectedShot"
        :shot-index="selectedShotIndex"
        :total-shots="visibleShots.length"
        @generate-single="(kind) => openPreFlightGuard(kind, [selectedShot!.id])"
        @navigate="handleNavigate"
      />
      <div v-else class="cd-card flex flex-1 items-center justify-center text-[14px] text-[var(--cd-text-muted)]">
        当前剧集暂无分镜，请先在 Step 01 执行 AI 拆镜或点击左侧「加一镜」。
      </div>
    </div>
  </div>
</template>
