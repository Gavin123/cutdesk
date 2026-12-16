<script setup lang="ts">
import type { JobRecord, Take } from '@cutdesk/shared';
import { CheckCircle2, Download, Film, Play } from 'lucide-vue-next';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';

defineProps<{
  playerLabel: string;
  videoUrl: string | null;
  rawDownloadPath: string | null;
  latestJob: JobRecord | null;
  archivedExports: Take[];
  selectedTakeId: string | null;
  episodeId: string;
}>();

const emit = defineEmits<{
  (e: 'select-take', takeId: string): void;
  (e: 'download', url: string, fallbackName: string): void;
}>();

const graph = useProjectGraphStore();
</script>

<template>
  <aside class="cd-card flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
    <div class="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-b border-[var(--cd-border)] px-5 py-3.5">
      <div class="flex items-center gap-2.5">
        <Play class="h-4 w-4 text-[var(--cd-ok)]" />
        <span class="text-[15px] font-semibold tracking-tight text-[var(--cd-text-primary)]">成片影院监视器</span>
        <span class="cd-pill cd-pill-ok font-mono">{{ playerLabel }}</span>
      </div>
      <button
        v-if="rawDownloadPath"
        type="button"
        class="cd-btn cd-btn-primary cd-btn-sm"
        @click="emit('download', rawDownloadPath, `${episodeId}-master.mp4`)"
      >
        <Download class="h-3.5 w-3.5" />
        <span>下载当前 MP4</span>
      </button>
    </div>

    <!-- 实时合成进度条 -->
    <div
      v-if="latestJob && latestJob.status !== 'succeeded'"
      class="shrink-0 space-y-2 border-b border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-5 py-3"
    >
      <div class="flex items-center justify-between text-[13px]">
        <span class="font-medium text-[var(--cd-text-primary)]">{{ latestJob.progressMsg || latestJob.status }}</span>
        <span class="font-mono font-semibold tabular-nums text-[var(--cd-accent-text)]">{{ latestJob.progressPct }}%</span>
      </div>
      <div class="h-2 w-full overflow-hidden rounded-full bg-[var(--cd-seg-track)]">
        <div class="h-full rounded-full bg-[var(--cd-accent)] transition-all duration-200" :style="{ width: `${latestJob.progressPct}%` }" />
      </div>
    </div>

    <!-- 黑底大视窗成片播放器 -->
    <div class="relative flex min-h-[260px] flex-1 items-center justify-center bg-[var(--cd-bg-media)]">
      <video v-if="videoUrl" :key="videoUrl" :src="videoUrl" controls playsinline class="h-full w-full object-contain" />
      <div v-else class="flex flex-col items-center gap-2.5 px-8 text-center text-white/50">
        <Film class="h-11 w-11 opacity-55" />
        <p class="text-[13.5px] leading-relaxed">尚无已合成的成片，请在左侧确认参数后点击「导出 MP4 成片」</p>
      </div>
    </div>

    <!-- 历史导出成片版本列表 -->
    <div class="max-h-56 shrink-0 space-y-2.5 overflow-y-auto border-t border-[var(--cd-border)] bg-[var(--cd-bg-surface)] p-4">
      <div class="flex items-center justify-between">
        <span class="text-[14px] font-semibold text-[var(--cd-text-primary)]">历史成片版本 ({{ archivedExports.length }})</span>
        <span class="text-[12px] text-[var(--cd-text-muted)]">点击版本切换上方影院预览</span>
      </div>
      <div
        v-if="archivedExports.length === 0"
        class="rounded-xl border border-dashed border-[var(--cd-border)] py-3.5 text-center text-[13px] text-[var(--cd-text-muted)]"
      >
        暂无历史归档成片版本。
      </div>
      <div v-else class="space-y-2">
        <div
          v-for="item in archivedExports"
          :key="item.id"
          class="flex cursor-pointer items-center justify-between gap-2.5 rounded-xl border px-3.5 py-2.5 transition"
          :class="selectedTakeId === item.id ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)]' : 'border-[var(--cd-border)] bg-[var(--cd-bg-card)] hover:border-[var(--cd-border-strong)]'"
          @click="emit('select-take', item.id)"
        >
          <div class="flex min-w-0 items-center gap-2.5 text-[13px]">
            <CheckCircle2 class="h-4 w-4 shrink-0 text-[var(--cd-ok)]" />
            <span class="font-mono font-semibold text-[var(--cd-text-primary)]">v{{ item.versionNo }}</span>
            <span class="truncate font-mono text-[12px] text-[var(--cd-text-muted)]">
              {{ new Date(item.createdAt).toLocaleString() }}
            </span>
          </div>
          <button
            v-if="graph.getMedia(item.mediaFileId)?.originalUrl"
            type="button"
            class="cd-btn cd-btn-sm"
            @click.stop="emit('download', graph.getMedia(item.mediaFileId)!.originalUrl, `${episodeId}-v${item.versionNo}.mp4`)"
          >
            <Download class="h-3.5 w-3.5" />
            <span>下载</span>
          </button>
        </div>
      </div>
    </div>
  </aside>
</template>
