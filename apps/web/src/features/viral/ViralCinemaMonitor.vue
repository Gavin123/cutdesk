<script setup lang="ts">
import type { ViralCutSegment } from '@cutdesk/shared';
import {
  Film,
  Maximize2,
  Pause,
  Play,
  Repeat,
  Volume2,
  VolumeX,
} from 'lucide-vue-next';
import { computed, ref, watch } from 'vue';
import { CAMERA_MOVE_LABELS, SHOT_SIZE_LABELS } from './viral-recipe-storage.js';

const props = defineProps<{
  videoUrl: string | null;
  title?: string;
  sourceBadge?: string;
  segments?: ViralCutSegment[];
  totalDurationSec?: number;
  activeSegmentIndex?: number | null;
  emptyHint?: string;
}>();

const emit = defineEmits<{
  (e: 'select-segment', index: number): void;
  (e: 'time-update', currentTimeSec: number): void;
}>();

const RATES = [0.75, 1, 1.25, 1.5] as const;
const TRACK_COLORS = [
  'from-indigo-500/85 to-indigo-400/75',
  'from-amber-500/85 to-orange-400/75',
  'from-emerald-500/85 to-teal-400/75',
  'from-sky-500/85 to-cyan-400/75',
  'from-fuchsia-500/85 to-purple-400/75',
  'from-rose-500/85 to-pink-400/75',
] as const;

const videoEl = ref<HTMLVideoElement | null>(null);
const isPlaying = ref(false);
const isMuted = ref(false);
const loopSegment = ref(false);
const playbackRate = ref<number>(1);
const currentTime = ref(0);
const duration = ref(0);

const effectiveDuration = computed(() => {
  if (duration.value > 0 && Number.isFinite(duration.value)) return duration.value;
  if (props.totalDurationSec && props.totalDurationSec > 0) return props.totalDurationSec;
  const segs = props.segments ?? [];
  return segs.length > 0 ? segs[segs.length - 1]!.endSec : 0;
});

const progressPct = computed(() => {
  if (effectiveDuration.value <= 0) return 0;
  return Math.max(0, Math.min(100, (currentTime.value / effectiveDuration.value) * 100));
});

const activeSegment = computed(() => {
  const segs = props.segments ?? [];
  if (segs.length === 0) return null;
  if (props.activeSegmentIndex) {
    const byProp = segs.find((s) => s.index === props.activeSegmentIndex);
    if (byProp) return byProp;
  }
  return segs.find((s) => currentTime.value >= s.startSec && currentTime.value < s.endSec) ?? segs[0] ?? null;
});

function formatTimecode(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00.0';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const tenth = Math.floor((sec - Math.floor(sec)) * 10);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${tenth}`;
}

function togglePlay(): void {
  const el = videoEl.value;
  if (!el || !props.videoUrl) return;
  if (el.paused) {
    void el.play().catch(() => {});
  } else {
    el.pause();
  }
}

function toggleMute(): void {
  const el = videoEl.value;
  if (!el) return;
  el.muted = !el.muted;
  isMuted.value = el.muted;
}

function cyclePlaybackRate(): void {
  const el = videoEl.value;
  const idx = RATES.indexOf(playbackRate.value as (typeof RATES)[number]);
  const next = RATES[(idx + 1) % RATES.length]!;
  playbackRate.value = next;
  if (el) el.playbackRate = next;
}

function toggleFullscreen(): void {
  const el = videoEl.value;
  if (!el || typeof el.requestFullscreen !== 'function') return;
  void el.requestFullscreen().catch(() => {});
}

function handleSeekBarClick(evt: MouseEvent): void {
  const el = videoEl.value;
  const track = evt.currentTarget as HTMLElement | null;
  if (!el || !track || effectiveDuration.value <= 0) return;
  const rect = track.getBoundingClientRect();
  const ratio = Math.max(0, Math.min(1, (evt.clientX - rect.left) / rect.width));
  el.currentTime = ratio * effectiveDuration.value;
  currentTime.value = el.currentTime;
}

function handleLoadedMetadata(): void {
  const el = videoEl.value;
  if (!el) return;
  duration.value = Number.isFinite(el.duration) ? el.duration : 0;
  el.playbackRate = playbackRate.value;
}

function handleTimeUpdate(): void {
  const el = videoEl.value;
  if (!el) return;
  const t = el.currentTime;
  currentTime.value = t;
  emit('time-update', t);

  const segs = props.segments ?? [];
  if (loopSegment.value && activeSegment.value && t >= activeSegment.value.endSec - 0.04) {
    el.currentTime = activeSegment.value.startSec;
    return;
  }
  if (segs.length > 0 && !loopSegment.value) {
    const hit = segs.find((s) => t >= s.startSec && t < s.endSec);
    if (hit && hit.index !== props.activeSegmentIndex) {
      emit('select-segment', hit.index);
    }
  }
}

/** 供父组件（如点击逐镜卡片）精准定位并自动播放指定时间点 */
function seekAndPlay(startSec: number, segmentIndex?: number): void {
  const el = videoEl.value;
  if (segmentIndex !== undefined) emit('select-segment', segmentIndex);
  if (!el) return;
  el.currentTime = Math.max(0, startSec);
  currentTime.value = el.currentTime;
  void el.play().catch(() => {});
}

function getCurrentTimeMs(): number | null {
  return videoEl.value ? Math.round(videoEl.value.currentTime * 1000) : null;
}

watch(() => props.videoUrl, () => {
  isPlaying.value = false;
  currentTime.value = 0;
  duration.value = 0;
  loopSegment.value = false;
});

defineExpose({ seekAndPlay, togglePlay, getCurrentTimeMs });
</script>

<template>
  <div class="overflow-hidden rounded-2xl border border-[var(--cd-border-strong)] bg-[#08090d] shadow-[var(--cd-shadow-panel)]">
    <!-- 16:9 影院级视频画布（直接点击画面即可播放/暂停） -->
    <div class="group relative aspect-video w-full select-none overflow-hidden bg-black">
      <template v-if="props.videoUrl">
        <video
          ref="videoEl"
          :src="props.videoUrl"
          preload="metadata"
          playsinline
          class="h-full w-full cursor-pointer object-contain"
          @click="togglePlay"
          @play="isPlaying = true"
          @pause="isPlaying = false"
          @ended="isPlaying = false"
          @loadedmetadata="handleLoadedMetadata"
          @timeupdate="handleTimeUpdate"
        />

        <!-- 顶部影院状态 HUD 浮标 -->
        <div class="pointer-events-none absolute inset-x-3.5 top-3 flex items-center justify-between gap-2">
          <div class="cd-glass-popover inline-flex max-w-[75%] items-center gap-2 rounded-full border border-white/15 bg-black/60 px-3 py-1 text-[11.5px] font-medium text-white/95">
            <span class="h-1.5 w-1.5 shrink-0 rounded-full" :class="isPlaying ? 'animate-pulse bg-emerald-400' : 'bg-amber-400'" />
            <span v-if="activeSegment" class="truncate">
              镜头 #{{ String(activeSegment.index).padStart(2, '0') }} · {{ SHOT_SIZE_LABELS[activeSegment.shotSize] ?? activeSegment.shotSize }} · {{ CAMERA_MOVE_LABELS[activeSegment.cameraMove] ?? activeSegment.cameraMove }}
            </span>
            <span v-else class="truncate">{{ props.title || '原片预览监视器' }}</span>
          </div>
          <span
            v-if="props.sourceBadge"
            class="cd-glass-popover shrink-0 rounded-full border border-white/15 bg-black/55 px-2.5 py-0.5 font-mono text-[11px] text-white/80"
          >
            {{ props.sourceBadge }}
          </span>
        </div>

        <!-- 居中大号毛玻璃播放键（暂停时显示，点击即播，播放中自动淡隐） -->
        <button
          type="button"
          class="absolute inset-0 m-auto flex h-16 w-16 items-center justify-center rounded-full border border-white/25 bg-black/45 text-white shadow-[0_12px_36px_rgba(0,0,0,0.55)] backdrop-blur-md transition duration-200 hover:scale-105 hover:border-indigo-400/70 hover:bg-indigo-600/75"
          :class="isPlaying ? 'pointer-events-none scale-90 opacity-0' : 'opacity-100'"
          aria-label="播放原视频"
          @click="togglePlay"
        >
          <Play class="ml-0.5 h-7 w-7 fill-current" />
        </button>

        <!-- 底部剪辑台操控坞 -->
        <div class="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 via-black/55 to-transparent px-3.5 pb-2.5 pt-8">
          <div
            class="group/bar mb-2 flex h-2.5 cursor-pointer items-center"
            @click="handleSeekBarClick"
          >
            <div class="relative h-1 w-full overflow-hidden rounded-full bg-white/20 transition-all group-hover/bar:h-1.5">
              <div
                class="h-full rounded-full bg-gradient-to-r from-indigo-400 via-violet-400 to-amber-300"
                :style="{ width: `${progressPct}%` }"
              />
            </div>
          </div>

          <div class="flex items-center justify-between gap-2 text-[12px] text-white/90">
            <div class="flex items-center gap-2">
              <button
                type="button"
                class="flex h-7 w-7 items-center justify-center rounded-lg bg-white/10 transition hover:bg-white/20"
                :title="isPlaying ? '暂停' : '播放'"
                @click="togglePlay"
              >
                <Pause v-if="isPlaying" class="h-3.5 w-3.5 fill-current" />
                <Play v-else class="ml-0.5 h-3.5 w-3.5 fill-current" />
              </button>
              <span class="cd-tabular font-mono text-[11.5px] text-white/85">
                {{ formatTimecode(currentTime) }} <span class="text-white/45">/ {{ formatTimecode(effectiveDuration) }}</span>
              </span>
            </div>

            <div class="flex items-center gap-1.5">
              <button
                v-if="(props.segments?.length ?? 0) > 0"
                type="button"
                class="inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-[11px] font-medium transition"
                :class="loopSegment ? 'border-indigo-400/70 bg-indigo-500/30 text-indigo-200' : 'border-white/15 bg-white/5 text-white/75 hover:bg-white/15'"
                title="循环播放当前选中镜头片段"
                @click="loopSegment = !loopSegment"
              >
                <Repeat class="h-3 w-3" /><span>单镜循环</span>
              </button>
              <button
                type="button"
                class="h-7 rounded-lg border border-white/15 bg-white/5 px-2 font-mono text-[11px] text-white/85 transition hover:bg-white/15"
                title="切换播放倍速"
                @click="cyclePlaybackRate"
              >
                {{ playbackRate }}x
              </button>
              <button
                type="button"
                class="flex h-7 w-7 items-center justify-center rounded-lg bg-white/10 text-white/85 transition hover:bg-white/20"
                :title="isMuted ? '取消静音' : '静音'"
                @click="toggleMute"
              >
                <VolumeX v-if="isMuted" class="h-3.5 w-3.5" />
                <Volume2 v-else class="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                class="flex h-7 w-7 items-center justify-center rounded-lg bg-white/10 text-white/85 transition hover:bg-white/20"
                title="全屏观看"
                @click="toggleFullscreen"
              >
                <Maximize2 class="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </div>
      </template>

      <div v-else class="flex h-full w-full flex-col items-center justify-center gap-2.5 p-6 text-center text-[13px] text-white/55">
        <Film class="h-8 w-8 opacity-45" />
        <span>{{ props.emptyHint || '暂无可播原片视频' }}</span>
      </div>
    </div>

    <!-- 可视化镜头节拍时间轨（拆解后呈现，点击任意色块精准跳转原片对应镜头） -->
    <div v-if="(props.segments?.length ?? 0) > 0 && effectiveDuration > 0" class="border-t border-white/10 bg-[#0d1017] px-3.5 py-2.5">
      <div class="mb-1.5 flex items-center justify-between text-[11px] text-white/60">
        <span class="font-medium text-white/80">镜头节拍时间轨 · 点击色块跳看对应镜</span>
        <span class="cd-tabular font-mono">{{ props.segments!.length }} 镜 · {{ effectiveDuration.toFixed(2) }}s</span>
      </div>
      <div class="relative flex h-8 w-full gap-0.5 overflow-hidden rounded-lg bg-white/5 p-0.5">
        <button
          v-for="(seg, idx) in props.segments"
          :key="seg.index"
          type="button"
          class="relative flex h-full min-w-[20px] items-center justify-center overflow-hidden rounded-[6px] bg-gradient-to-r px-1 text-[10.5px] font-semibold text-white shadow-sm transition hover:brightness-110"
          :class="[
            TRACK_COLORS[idx % TRACK_COLORS.length],
            props.activeSegmentIndex === seg.index ? 'ring-2 ring-white brightness-115' : 'opacity-80',
          ]"
          :style="{ flexGrow: Math.max(0.4, seg.durationSec) }"
          :title="`#${seg.index} · ${SHOT_SIZE_LABELS[seg.shotSize] ?? seg.shotSize} (${seg.startSec}s~${seg.endSec}s)`"
          @click="seekAndPlay(seg.startSec, seg.index)"
        >
          <span class="truncate font-mono">#{{ String(seg.index).padStart(2, '0') }}</span>
        </button>

        <!-- 实时播放头游标 -->
        <div
          class="pointer-events-none absolute inset-y-0 w-0.5 bg-white shadow-[0_0_8px_rgba(255,255,255,0.95)]"
          :style="{ left: `${progressPct}%` }"
        />
      </div>
    </div>
  </div>
</template>
