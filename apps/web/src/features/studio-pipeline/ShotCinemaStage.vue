<script setup lang="ts">
import type { Shot, Take } from '@cutdesk/shared';
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Film,
  ImagePlus,
  Link2,
  Sparkles,
  Volume2,
  Wand2,
} from 'lucide-vue-next';
import { computed, onUnmounted, ref, watch } from 'vue';
import ImageEditStudioModal from '../../components/image-edit/ImageEditStudioModal.vue';
import TakeFilmstrip from '../../components/shared/TakeFilmstrip.vue';
import { useColabStore } from '../../stores/colab.store.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { useProvidersStore } from '../../stores/providers.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import { useTelemetryStore } from '../../stores/telemetry.store.js';
import { getModalityColabWarmIssue } from './colab-warm-guard.js';

const props = defineProps<{
  shot: Shot;
  shotIndex: number;
  totalShots: number;
  continuityMode: 'independent' | 'chain_prev_tail';
  tailFrameFromShotId: string | null;
  upstreamCandidates: Shot[];
  extractingTail: boolean;
  defaultVideoModelLabel: string;
}>();

const emit = defineEmits<{
  (e: 'navigate', delta: -1 | 1): void;
  (e: 'change-continuity-mode', mode: 'independent' | 'chain_prev_tail'): void;
  (e: 'change-tail-source', shotId: string | null): void;
  (e: 'extract-tail'): void;
  (e: 'generate-single', kind: 'image' | 'video' | 'tts'): void;
}>();

const colab = useColabStore();
const graph = useProjectGraphStore();
const providers = useProvidersStore();
const system = useSystemStore();
const telemetry = useTelemetryStore();

const videoWarmIssue = computed(() =>
  getModalityColabWarmIssue('video', providers.configs, providers.defaultByModality, colab.status),
);
const imageWarmIssue = computed(() =>
  getModalityColabWarmIssue('image', providers.configs, providers.defaultByModality, colab.status),
);
const colabWarmLabels = computed(() =>
  [videoWarmIssue.value.unwarmed ? '视频' : '', imageWarmIssue.value.unwarmed ? '首帧图像' : ''].filter(Boolean),
);

const takeTab = ref<'video' | 'image' | 'tts'>('video');
const editFirstFrameOpen = ref(false);
const previewTakeIds = ref<Record<'video' | 'image' | 'tts', string | null>>({
  video: null,
  image: null,
  tts: null,
});

watch(
  () => props.shot.id,
  () => {
    previewTakeIds.value = { video: null, image: null, tts: null };
    editFirstFrameOpen.value = false;
  },
);

const imageTakes = computed(() => graph.getTakes('shot', props.shot.id, 'image'));
const videoTakes = computed(() => graph.getTakes('shot', props.shot.id, 'video'));
const audioTakes = computed(() => graph.getTakes('shot', props.shot.id, 'tts'));

const activeImageTake = computed(
  () =>
    imageTakes.value.find((t) => t.id === previewTakeIds.value.image) ??
    imageTakes.value.find((t) => t.id === props.shot.activeImageTakeId) ??
    imageTakes.value[0] ??
    null,
);

const activeVideoTake = computed(
  () =>
    videoTakes.value.find((t) => t.id === previewTakeIds.value.video) ??
    videoTakes.value.find((t) => t.id === props.shot.activeVideoTakeId) ??
    videoTakes.value[0] ??
    null,
);

const activeAudioTake = computed(
  () =>
    audioTakes.value.find((t) => t.id === previewTakeIds.value.tts) ??
    audioTakes.value.find((t) => t.id === props.shot.activeAudioTakeId) ??
    audioTakes.value[0] ??
    null,
);

const focusedTakeId = computed(() =>
  takeTab.value === 'image'
    ? (activeImageTake.value?.id ?? null)
    : takeTab.value === 'tts'
      ? (activeAudioTake.value?.id ?? null)
      : (activeVideoTake.value?.id ?? activeImageTake.value?.id ?? null),
);
watch(focusedTakeId, (id) => { telemetry.activeTakeId = id; }, { immediate: true });
onUnmounted(() => { telemetry.activeTakeId = null; });

const posterThumbUrl = computed(() =>
  activeImageTake.value ? graph.getMediaUrl(activeImageTake.value.mediaFileId, 'thumb') : null,
);
const stageImageUrl = computed(() =>
  activeImageTake.value ? graph.getMediaUrl(activeImageTake.value.mediaFileId, 'preview') : null,
);
const stageVideoUrl = computed(() =>
  activeVideoTake.value ? graph.getMediaUrl(activeVideoTake.value.mediaFileId, 'original') : null,
);
const stageAudioUrl = computed(() =>
  activeAudioTake.value ? graph.getMediaUrl(activeAudioTake.value.mediaFileId, 'original') : null,
);

/** 优先播放当前选中/定版视频，切到首帧 Tab 或暂无视频时展示首帧大图 */
const showVideoInStage = computed(() => Boolean(stageVideoUrl.value && takeTab.value !== 'image'));

const stageVersionBadge = computed(() => {
  if (showVideoInStage.value && activeVideoTake.value) {
    const isMain = activeVideoTake.value.id === props.shot.activeVideoTakeId;
    return `视频 v${activeVideoTake.value.versionNo}${isMain ? ' · 主定版' : ' · 预览'}`;
  }
  if (stageImageUrl.value && activeImageTake.value) {
    const isMain = activeImageTake.value.id === props.shot.activeImageTakeId;
    return `首帧 v${activeImageTake.value.versionNo}${isMain ? ' · 主定版' : ' · 预览'}`;
  }
  return '待生成';
});

const statusMeta = computed(() => {
  if (props.shot.continuityStatus === 'stale_upstream') {
    return { cls: 'cd-pill-warn', text: '上游尾帧已变' };
  }
  if (props.shot.activeVideoTakeId) return { cls: 'cd-pill-ok', text: '视频已定版' };
  if (props.shot.activeImageTakeId) return { cls: 'cd-pill-accent', text: '首帧就绪' };
  return { cls: '', text: '待生成' };
});

function handlePreviewTake(modality: 'video' | 'image' | 'tts', take: Take): void {
  previewTakeIds.value[modality] = take.id;
  takeTab.value = modality;
}

function handleFirstFrameAdopted(payload: { takeId: string }): void {
  previewTakeIds.value.image = payload.takeId;
  takeTab.value = 'image';
  editFirstFrameOpen.value = false;
}
</script>

<template>
  <aside class="cd-card flex min-h-0 flex-1 flex-col overflow-hidden">
    <!-- 顶部场记标 + 状态胶囊 + 尾帧接戏快控 -->
    <div class="shrink-0 space-y-2.5 border-b border-[var(--cd-border)] px-4 py-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <span class="rounded-lg bg-[var(--cd-accent)] px-2.5 py-0.5 font-mono text-[12.5px] font-bold tracking-wider text-white">
            SHOT {{ String(shot.shotNo).padStart(2, '0') }}
          </span>
          <span class="cd-pill" :class="statusMeta.cls">
            <AlertTriangle v-if="shot.continuityStatus === 'stale_upstream'" class="h-3.5 w-3.5" />
            <span>{{ statusMeta.text }}</span>
          </span>
        </div>

        <div class="flex items-center gap-2">
          <select
            :value="continuityMode"
            class="cd-select !h-8 !w-auto !py-0 !text-[12.5px]"
            @change="emit('change-continuity-mode', ($event.target as HTMLSelectElement).value as 'independent' | 'chain_prev_tail')"
          >
            <option value="independent">独立起镜</option>
            <option value="chain_prev_tail">尾帧接首帧</option>
          </select>
          <button
            v-if="continuityMode === 'chain_prev_tail' && tailFrameFromShotId"
            type="button"
            class="cd-btn cd-btn-sm !border-[var(--cd-warn)]/40 !text-[var(--cd-warn)]"
            :disabled="extractingTail"
            @click="emit('extract-tail')"
          >
            <Link2 class="h-3.5 w-3.5" /><span>{{ extractingTail ? '抽帧中...' : '抽上游尾帧' }}</span>
          </button>
        </div>
      </div>

      <select
        v-if="continuityMode === 'chain_prev_tail'"
        :value="tailFrameFromShotId ?? ''"
        class="cd-select !h-8 !border-[var(--cd-warn)]/40 !text-[12.5px]"
        @change="emit('change-tail-source', ($event.target as HTMLSelectElement).value || null)"
      >
        <option value="">选择尾帧承接的上游分镜...</option>
        <option v-for="cand in upstreamCandidates" :key="cand.id" :value="cand.id">
          第 {{ cand.shotNo }} 镜 · {{ cand.shotSize }} · {{ cand.visualPrompt.slice(0, 26) }}
        </option>
      </select>
    </div>

    <!-- 黑底 Cinema 主监视器舞台 -->
    <div class="relative flex min-h-[210px] flex-1 items-center justify-center overflow-hidden bg-[var(--cd-bg-media)]">
      <video
        v-if="showVideoInStage && stageVideoUrl"
        :key="stageVideoUrl"
        :src="stageVideoUrl"
        :poster="stageImageUrl ?? undefined"
        controls
        playsinline
        class="h-full w-full object-contain"
      />
      <img
        v-else-if="stageImageUrl"
        :src="stageImageUrl"
        :alt="`第 ${shot.shotNo} 镜首帧`"
        class="h-full w-full object-contain"
      />
      <div v-else class="flex flex-col items-center gap-2.5 px-6 text-center text-white/50">
        <Film class="h-9 w-9 opacity-65" />
        <span class="text-[13px] leading-relaxed">当前镜头暂无可播视频或首帧，请点击下方一键生成</span>
      </div>

      <!-- 监视器顶角版本标识 -->
      <span class="pointer-events-none absolute left-3 top-3 rounded-lg bg-black/75 px-2.5 py-1 font-mono text-[12px] text-white/95 ring-1 ring-white/15">
        {{ stageVersionBadge }}
      </span>

      <!-- 上一镜 / 下一镜导航悬浮条 -->
      <div class="absolute right-3 top-3 flex items-center gap-1">
        <button
          type="button"
          class="flex h-8 w-8 items-center justify-center rounded-lg bg-black/65 text-white/85 ring-1 ring-white/15 transition hover:bg-black/85 disabled:opacity-30"
          :disabled="shotIndex <= 0"
          title="上一镜"
          @click="emit('navigate', -1)"
        >
          <ChevronLeft class="h-4 w-4" />
        </button>
        <span class="rounded-lg bg-black/65 px-2 py-1 font-mono text-[12px] tabular-nums text-white/85">
          {{ shotIndex + 1 }}/{{ totalShots }}
        </span>
        <button
          type="button"
          class="flex h-8 w-8 items-center justify-center rounded-lg bg-black/65 text-white/85 ring-1 ring-white/15 transition hover:bg-black/85 disabled:opacity-30"
          :disabled="shotIndex >= totalShots - 1"
          title="下一镜"
          @click="emit('navigate', 1)"
        >
          <ChevronRight class="h-4 w-4" />
        </button>
      </div>
    </div>

    <!-- 配音音轨试听条（有配音时展示） -->
    <div v-if="stageAudioUrl" class="flex shrink-0 items-center gap-2.5 border-t border-[var(--cd-border)] bg-[var(--cd-bg-surface)] px-3.5 py-2">
      <Volume2 class="h-4 w-4 shrink-0 text-[var(--cd-warn)]" />
      <audio :key="stageAudioUrl" :src="stageAudioUrl" controls class="h-8 flex-1" />
    </div>

    <!-- Colab 未预热琥珀色提示条（仅当默认视频/图像渠道为未预热 colab-bridge 时展示，不误阻云端渠道） -->
    <div
      v-if="colabWarmLabels.length > 0"
      class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-amber-500/35 bg-amber-500/12 px-4 py-2.5 text-[12px] leading-snug text-[var(--cd-warn)]"
    >
      <div class="flex min-w-0 flex-1 items-start gap-2">
        <AlertTriangle class="mt-0.5 h-4 w-4 shrink-0" />
        <span>
          当前选定的 Colab 模型（{{ colabWarmLabels.join(' / ') }}）尚未在 GPU 预热，请先在顶栏 Colab 控制台开机预热后再生成。
        </span>
      </div>
      <button
        type="button"
        class="shrink-0 rounded-lg border border-amber-500/45 bg-amber-500/15 px-2.5 py-1 text-[12px] font-semibold text-[var(--cd-warn)] transition hover:bg-amber-500/25"
        @click="system.openColabModal()"
      >
        去预热 →
      </button>
    </div>

    <!-- 紧凑生成脚栏 -->
    <div class="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-t border-[var(--cd-border)] bg-[var(--cd-bg-surface)] px-4 py-3">
      <div class="flex items-center gap-2 font-mono text-[12px] text-[var(--cd-text-secondary)]">
        <span class="cd-pill">{{ shot.durationSec }}s</span>
        <span class="max-w-[132px] truncate" :title="defaultVideoModelLabel">{{ defaultVideoModelLabel }}</span>
      </div>
      <div class="flex flex-wrap items-center gap-1.5">
        <button type="button" class="cd-btn cd-btn-sm" @click="emit('generate-single', 'image')">
          <ImagePlus class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" /><span>生成首帧</span>
        </button>
        <button
          v-if="activeImageTake"
          type="button"
          class="cd-btn cd-btn-sm !border-[var(--cd-accent-border)] !bg-[var(--cd-accent-muted)] !text-[var(--cd-accent-text)]"
          @click="editFirstFrameOpen = true"
        >
          <Wand2 class="h-3.5 w-3.5" /><span>AI 编辑首帧</span>
        </button>
        <button type="button" class="cd-btn cd-btn-sm" @click="emit('generate-single', 'tts')">
          <Volume2 class="h-3.5 w-3.5 text-[var(--cd-warn)]" /><span>合成配音</span>
        </button>
        <button type="button" class="cd-btn cd-btn-primary cd-btn-sm" @click="emit('generate-single', 'video')">
          <Sparkles class="h-3.5 w-3.5" /><span>生成视频</span>
        </button>
      </div>
    </div>

    <!-- 底部升级版 Take 胶片条 -->
    <div class="shrink-0 space-y-2.5 border-t border-[var(--cd-border)] bg-[var(--cd-bg-card)] p-3.5">
      <div class="flex items-center justify-between gap-2">
        <div class="cd-seg">
          <button type="button" class="cd-seg-btn !h-7 !px-2.5 !text-[12px]" :class="{ 'cd-seg-btn-active': takeTab === 'video' }" @click="takeTab = 'video'">
            视频 ({{ videoTakes.length }})
          </button>
          <button type="button" class="cd-seg-btn !h-7 !px-2.5 !text-[12px]" :class="{ 'cd-seg-btn-active': takeTab === 'image' }" @click="takeTab = 'image'">
            首帧 ({{ imageTakes.length }})
          </button>
          <button type="button" class="cd-seg-btn !h-7 !px-2.5 !text-[12px]" :class="{ 'cd-seg-btn-active': takeTab === 'tts' }" @click="takeTab = 'tts'">
            配音 ({{ audioTakes.length }})
          </button>
        </div>
        <span class="text-[12px] text-[var(--cd-text-muted)]">点击缩略图原位预览</span>
      </div>

      <TakeFilmstrip
        v-if="takeTab === 'video'"
        :shot-id="shot.id"
        modality="video"
        :takes="videoTakes"
        :active-take-id="shot.activeVideoTakeId"
        :preview-take-id="activeVideoTake?.id ?? null"
        :poster-url="posterThumbUrl"
        @preview="(t) => handlePreviewTake('video', t)"
      />
      <TakeFilmstrip
        v-else-if="takeTab === 'image'"
        :shot-id="shot.id"
        modality="image"
        :takes="imageTakes"
        :active-take-id="shot.activeImageTakeId"
        :preview-take-id="activeImageTake?.id ?? null"
        @preview="(t) => handlePreviewTake('image', t)"
      />
      <TakeFilmstrip
        v-else
        :shot-id="shot.id"
        modality="tts"
        :takes="audioTakes"
        :active-take-id="shot.activeAudioTakeId"
        :preview-take-id="activeAudioTake?.id ?? null"
        @preview="(t) => handlePreviewTake('tts', t)"
      />
    </div>
    <ImageEditStudioModal
      v-if="editFirstFrameOpen && graph.project && activeImageTake"
      :open="true"
      :project-id="graph.project.id"
      edit-slot="shot_first_frame"
      :target-entity-id="shot.id"
      :source-media-id="activeImageTake.mediaFileId"
      :title="`SHOT ${String(shot.shotNo).padStart(2, '0')} · 首帧精修`"
      :subtitle="shot.visualPrompt.slice(0, 80)"
      :aspect-ratio="graph.project.aspectRatio"
      @close="editFirstFrameOpen = false"
      @adopted="handleFirstFrameAdopted"
    />
  </aside>
</template>
