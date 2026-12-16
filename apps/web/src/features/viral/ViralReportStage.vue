<script setup lang="ts">
import type { ViralFormulaReport } from '@cutdesk/shared';
import { Clock, MessageSquareQuote, Play, Sparkles } from 'lucide-vue-next';
import { ref } from 'vue';
import ViralCinemaMonitor from './ViralCinemaMonitor.vue';
import { CAMERA_MOVE_LABELS, SHOT_SIZE_LABELS } from './viral-recipe-storage.js';

const props = defineProps<{
  report: ViralFormulaReport;
  previewVideoUrl: string | null;
  sourceBadge?: string;
  activeSegmentIndex: number | null;
}>();

const emit = defineEmits<{
  (e: 'select-segment', index: number): void;
}>();

const monitorRef = ref<InstanceType<typeof ViralCinemaMonitor> | null>(null);

function seekToSegment(index: number, startSec: number): void {
  emit('select-segment', index);
  monitorRef.value?.seekAndPlay(startSec, index);
}

function getCurrentTimeMs(): number | null {
  return monitorRef.value?.getCurrentTimeMs() ?? null;
}

defineExpose({ seekToSegment, getCurrentTimeMs });
</script>

<template>
  <div class="mx-auto max-w-6xl space-y-5">
    <div class="grid gap-4 xl:grid-cols-12">
      <div class="xl:col-span-7">
        <ViralCinemaMonitor
          ref="monitorRef"
          :video-url="props.previewVideoUrl"
          :title="props.report.sourceLabel"
          :source-badge="props.sourceBadge"
          :segments="props.report.segments"
          :total-duration-sec="props.report.totalDurationSec"
          :active-segment-index="props.activeSegmentIndex"
          empty-hint="该历史配方未绑定原片视频（已隔离新上传视频以防混源）"
          @select-segment="emit('select-segment', $event)"
        />
      </div>

      <div class="cd-card-hero flex flex-col justify-between gap-4 p-5 xl:col-span-5">
        <div class="space-y-3.5">
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-2 text-[15px] font-semibold tracking-tight text-[var(--cd-text-primary)]">
              <Sparkles class="h-4 w-4 text-[var(--cd-accent-text)]" /><span>AI 爆款基因诊断</span>
            </div>
            <span class="cd-pill cd-pill-accent font-mono">{{ props.report.segments.length }} 镜</span>
          </div>

          <div class="grid grid-cols-3 gap-2.5">
            <div class="rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-surface)] px-3 py-2.5">
              <div class="text-[11.5px] text-[var(--cd-text-muted)]">全片总长</div>
              <div class="cd-tabular mt-0.5 font-mono text-[17px] font-bold">{{ props.report.totalDurationSec }}s</div>
            </div>
            <div class="rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-surface)] px-3 py-2.5">
              <div class="text-[11.5px] text-[var(--cd-text-muted)]">拆解镜头</div>
              <div class="cd-tabular mt-0.5 font-mono text-[17px] font-bold">{{ props.report.segments.length }} 镜</div>
            </div>
            <div class="rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-surface)] px-3 py-2.5">
              <div class="text-[11.5px] text-[var(--cd-text-muted)]">平均单镜</div>
              <div class="cd-tabular mt-0.5 font-mono text-[17px] font-bold text-[var(--cd-accent-text)]">{{ props.report.avgShotDurationSec }}s</div>
            </div>
          </div>

          <div class="space-y-2.5 text-[13px]">
            <div class="rounded-xl border border-[var(--cd-accent-border)]/60 bg-[var(--cd-accent-muted)]/35 p-3">
              <div class="text-[12px] font-semibold text-[var(--cd-accent-text)]">黄金钩子解析</div>
              <p class="mt-1 leading-relaxed text-[var(--cd-text-primary)]">{{ props.report.hookSummary }}</p>
            </div>
            <div class="rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-surface)]/85 p-3">
              <div class="text-[12px] font-semibold text-[var(--cd-ok)]">剪辑节奏范式</div>
              <p class="mt-1 leading-relaxed text-[var(--cd-text-secondary)]">{{ props.report.rhythmPattern }}</p>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div class="space-y-3">
      <div class="flex items-center justify-between">
        <h3 class="text-[15px] font-semibold tracking-tight text-[var(--cd-text-primary)]">逐镜拉片拆解卡片（{{ props.report.segments.length }} 镜）</h3>
        <span v-if="props.previewVideoUrl" class="text-[12px] text-[var(--cd-text-muted)]">点击任意镜卡定位原片时间点并自动播放</span>
      </div>
      <div class="grid gap-3.5 md:grid-cols-2 xl:grid-cols-3">
        <div
          v-for="seg in props.report.segments" :key="seg.index"
          class="cd-card cd-card-hover group relative flex cursor-pointer flex-col justify-between gap-3 overflow-hidden p-4"
          :class="props.activeSegmentIndex === seg.index ? '!border-[var(--cd-accent)] ring-1 ring-[var(--cd-accent)] shadow-[var(--cd-accent-glow)]' : ''"
          @click="seekToSegment(seg.index, seg.startSec)"
        >
          <div
            class="absolute inset-x-0 top-0 h-0.5 bg-gradient-to-r from-[var(--cd-accent)] to-[var(--cd-warn)] transition-opacity"
            :class="props.activeSegmentIndex === seg.index ? 'opacity-100' : 'opacity-35 group-hover:opacity-80'"
            :style="{ width: `${Math.min(100, Math.max(12, Math.round((seg.durationSec / Math.max(0.1, props.report.totalDurationSec)) * 100 * 1.8)))}%` }"
          />
          <div class="space-y-2.5">
            <div class="flex items-center justify-between gap-2">
              <span class="cd-pill cd-pill-accent font-mono font-semibold">
                <Play v-if="props.previewVideoUrl" class="h-3 w-3 fill-current" />镜头 #{{ String(seg.index).padStart(2, '0') }}
              </span>
              <span class="cd-tabular inline-flex items-center gap-1 font-mono text-[12px] text-[var(--cd-text-muted)]">
                <Clock class="h-3.5 w-3.5" />{{ seg.startSec }}s → {{ seg.endSec }}s ({{ seg.durationSec }}s)
              </span>
            </div>
            <div class="flex flex-wrap gap-1.5">
              <span class="cd-pill">{{ SHOT_SIZE_LABELS[seg.shotSize] ?? seg.shotSize }}</span>
              <span class="cd-pill">{{ CAMERA_MOVE_LABELS[seg.cameraMove] ?? seg.cameraMove }}</span>
              <span class="cd-pill cd-pill-ok">{{ seg.pacingNote }}</span>
            </div>
            <p class="text-[13px] leading-relaxed text-[var(--cd-text-primary)]">{{ seg.visualTemplate }}</p>
          </div>
          <div v-if="seg.dialogueBeat" class="flex items-start gap-2 rounded-xl border border-[var(--cd-warn)]/25 bg-[var(--cd-warn-bg)] px-3 py-2 text-[12px] leading-relaxed text-[var(--cd-warn)]">
            <MessageSquareQuote class="mt-0.5 h-3.5 w-3.5 shrink-0" /><span>{{ seg.dialogueBeat }}</span>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
