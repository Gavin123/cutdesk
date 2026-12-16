<script setup lang="ts">
import type { DirectorRichMediaItem } from '@cutdesk/shared';
import {
  AlertCircle, Brain, ChevronDown, ChevronRight, Clapperboard,
  Loader2, RotateCcw, Sparkles, X,
} from 'lucide-vue-next';
import { computed, onUnmounted, ref, watch } from 'vue';
import { useDirectorStore } from '../../stores/director.store.js';
import { getDirectorToolLabel } from './director-feed-utils.js';
import { stripDuplicateMarkdownImages } from './director-markdown.js';
import DirectorMarkdownBlock from './DirectorMarkdownBlock.vue';
import DirectorNextActionsBar from './DirectorNextActionsBar.vue';
import DirectorQuestionCard from './DirectorQuestionCard.vue';
import DirectorRichMediaGallery from './DirectorRichMediaGallery.vue';

const emit = defineEmits<{
  (e: 'retry', text: string): void;
  (e: 'open-lightbox', payload: { items: DirectorRichMediaItem[]; index: number }): void;
  (e: 'open-image', payload: { src: string; alt: string }): void;
  (e: 'focus-entity', payload: { entityType: 'asset' | 'shot' | 'take' | 'canvas_node' | 'episode'; entityId: string }): void;
  (e: 'use-as-ref', item: DirectorRichMediaItem): void;
  (e: 'adopt-media', payload: { item: DirectorRichMediaItem; target: 'canvas' | 'asset_portrait' | 'shot_first_frame' }): void;
  (e: 'retry-media', item: DirectorRichMediaItem): void;
  (e: 'send-prompt', text: string): void;
}>();

const director = useDirectorStore();
const liveThinkingExpanded = ref(true);
const activeTraceExpanded = ref(true);
const elapsedSec = ref('0.0');
let elapsedTimer: number | null = null;

function stopElapsedTimer(): void {
  if (elapsedTimer !== null) { window.clearInterval(elapsedTimer); elapsedTimer = null; }
}
function updateElapsed(): void {
  const start = director.turnStartedAtMs;
  elapsedSec.value = start ? Math.max(0, (Date.now() - start) / 1000).toFixed(1) : '0.0';
}

watch(
  () => [director.isRunning, director.turnStartedAtMs] as const,
  ([running]) => {
    stopElapsedTimer();
    if (running) { updateElapsed(); elapsedTimer = window.setInterval(updateElapsed, 100); }
    else elapsedSec.value = '0.0';
  },
  { immediate: true },
);

const latestRunningTool = computed(() => {
  for (let i = director.activeTools.length - 1; i >= 0; i -= 1) {
    if (director.activeTools[i]?.status === 'running') return director.activeTools[i]!;
  }
  return null;
});

const cleanedStreamingText = computed(() => stripDuplicateMarkdownImages(director.streamingText, director.liveRichMedia));

/** 结果优先极简模式下的单行精致流光状态胶囊文案 */
const compactStatusLabel = computed(() => {
  const tool = latestRunningTool.value;
  if (tool) {
    const pct = tool.progressPct !== undefined ? ` (${tool.progressPct}%)` : '';
    return `正在${getDirectorToolLabel(tool.toolName)}${pct} · ${elapsedSec.value}s`;
  }
  return director.streamingThinking ? `正在整理方案 · ${elapsedSec.value}s` : `AI 总导演思考中 · ${elapsedSec.value}s`;
});

const hasPendingMedia = computed(() => director.liveRichMedia.some((m) => m.status === 'processing'));

/** 仅在真正流式吐字且未进入工具/出图等待期时，展示气泡行尾柔光呼吸点 */
const isTextActivelyStreaming = computed(
  () => director.isRunning && latestRunningTool.value === null && !hasPendingMedia.value,
);

const showCompactCapsule = computed(
  () =>
    !director.showProcessDetails &&
    director.isRunning &&
    !hasPendingMedia.value &&
    (!cleanedStreamingText.value || latestRunningTool.value !== null),
);
const showDetailedPlaceholder = computed(
  () => director.showProcessDetails && director.isRunning && !director.streamingText && !director.streamingThinking && director.activeTools.length === 0 && director.liveRichMedia.length === 0,
);
const hasLiveReplyContent = computed(
  () => cleanedStreamingText.value.length > 0 || director.liveRichMedia.length > 0 || director.liveQuestionCard !== null || director.liveNextActions.length > 0,
);

function toggleLiveThinking(): void { liveThinkingExpanded.value = !liveThinkingExpanded.value; }
function toggleActiveTrace(): void { activeTraceExpanded.value = !activeTraceExpanded.value; }

onUnmounted(() => stopElapsedTimer());
</script>

<template>
  <!-- 结果优先模式：单行精致流光状态胶囊（出结果即自动收敛） -->
  <div v-if="showCompactCapsule" class="cd-stagger-in flex items-center gap-2">
    <div class="cd-shimmer-skeleton inline-flex max-w-full items-center gap-2 rounded-full border border-[var(--cd-accent-border)] px-3 py-1.5 text-[12px] font-medium text-[var(--cd-text-primary)] shadow-[var(--cd-shadow-card)]">
      <Loader2 class="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--cd-accent-text)]" />
      <span class="cd-tabular truncate">{{ compactStatusLabel }}</span>
    </div>
  </div>

  <!-- 深度排查模式：完整 0ms 思考占位 + 流式深度思考 + 多步工具轨迹 -->
  <template v-if="director.showProcessDetails">
    <div v-if="showDetailedPlaceholder" class="cd-stagger-in flex items-start gap-2.5">
      <div class="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-xl border border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]">
        <Sparkles class="h-4 w-4 animate-pulse" />
      </div>
      <div class="flex flex-1 items-center justify-between gap-3 rounded-2xl rounded-tl-md border border-[var(--cd-accent-border)] bg-[var(--cd-bg-card)] px-3.5 py-3 shadow-[var(--cd-shadow-card)]">
        <div class="flex items-center gap-2.5 text-[13px] font-medium text-[var(--cd-text-primary)]">
          <span class="inline-flex items-center gap-1"><span class="cd-think-dot" /><span class="cd-think-dot" /><span class="cd-think-dot" /></span>
          <span>AI 总导演正在思考</span>
        </div>
        <span class="cd-pill cd-tabular text-[11.5px]">已耗时 {{ elapsedSec }}s</span>
      </div>
    </div>

    <div v-if="director.streamingThinking" class="overflow-hidden rounded-xl border border-[var(--cd-accent-border)]/70 bg-[var(--cd-bg-elevated)]/75">
      <button type="button" class="flex w-full items-center justify-between gap-2 px-3 py-2 text-[12.5px]" @click="toggleLiveThinking">
        <div class="flex items-center gap-2 font-medium text-[var(--cd-accent-text)]">
          <Brain class="h-3.5 w-3.5" :class="director.isRunning && !director.streamingText ? 'animate-pulse' : ''" />
          <span>深度思考过程</span>
          <span v-if="director.isRunning && !director.streamingText" class="cd-tabular text-[11.5px] text-[var(--cd-text-muted)]">· {{ elapsedSec }}s</span>
        </div>
        <ChevronDown v-if="liveThinkingExpanded" class="h-3.5 w-3.5 text-[var(--cd-text-muted)]" />
        <ChevronRight v-else class="h-3.5 w-3.5 text-[var(--cd-text-muted)]" />
      </button>
      <div v-if="liveThinkingExpanded" class="max-h-44 overflow-y-auto whitespace-pre-wrap break-words border-t border-[var(--cd-border)] px-3 py-2 text-[12px] leading-relaxed text-[var(--cd-text-secondary)]">
        {{ director.streamingThinking }}<span v-if="director.isRunning && !director.streamingText" class="cd-stream-orb" />
      </div>
    </div>

    <div v-if="director.activeTools.length > 0" class="overflow-hidden rounded-xl border border-[var(--cd-accent-border)] bg-[var(--cd-bg-elevated)]">
      <button type="button" class="flex w-full items-center justify-between px-3 py-2 text-[12.5px]" @click="toggleActiveTrace">
        <div class="flex items-center gap-2 font-medium text-[var(--cd-accent-text)]">
          <Loader2 class="h-3.5 w-3.5 animate-spin" />
          <span>正在协同调度 · {{ director.activeTools.length }} 步</span>
          <span v-if="director.isRunning" class="cd-tabular text-[11.5px] text-[var(--cd-text-muted)]">{{ elapsedSec }}s</span>
        </div>
        <ChevronDown v-if="activeTraceExpanded" class="h-3.5 w-3.5 text-[var(--cd-text-muted)]" />
        <ChevronRight v-else class="h-3.5 w-3.5 text-[var(--cd-text-muted)]" />
      </button>
      <div v-if="activeTraceExpanded" class="space-y-1.5 border-t border-[var(--cd-border)] p-2.5">
        <div v-for="t in director.activeTools" :key="t.toolCallId" class="rounded-lg bg-[var(--cd-bg-card)] px-2.5 py-1.5 text-[12px]">
          <div class="flex items-center justify-between gap-2">
            <span class="truncate font-medium text-[var(--cd-text-primary)]">{{ getDirectorToolLabel(t.toolName) }}</span>
            <span class="shrink-0 cd-tabular" :class="t.status === 'error' ? 'text-[var(--cd-danger)]' : t.status === 'done' ? 'text-[var(--cd-ok)]' : 'text-[var(--cd-accent-text)]'">
              {{ t.status === 'running' ? (t.progressPct !== undefined ? `${t.progressPct}%` : '执行中') : t.status === 'done' ? '完成' : '异常' }}
            </span>
          </div>
          <p v-if="t.summary" class="mt-0.5 line-clamp-2 text-[11.5px] text-[var(--cd-text-muted)]">{{ t.summary }}</p>
        </div>
      </div>
    </div>
  </template>

  <!-- 实时结果区：正文、0 延迟等比骨架富媒体、实时决策卡与跟进建议（始终实时呈现） -->
  <div v-if="hasLiveReplyContent" class="flex items-start gap-2.5">
    <div class="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-xl border border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]">
      <Clapperboard class="h-4 w-4" />
    </div>
    <div class="min-w-0 flex-1 space-y-2.5">
      <div
        v-if="cleanedStreamingText"
        class="rounded-2xl rounded-tl-md border bg-[var(--cd-bg-card)] px-3.5 py-3 shadow-[var(--cd-shadow-card)] transition-colors duration-200"
        :class="isTextActivelyStreaming ? 'cd-bubble-streaming border-[var(--cd-accent-border)]' : 'border-[var(--cd-border)]'"
      >
        <DirectorMarkdownBlock :content="cleanedStreamingText" :streaming="isTextActivelyStreaming" @open-image="emit('open-image', $event)" />
      </div>
      <DirectorRichMediaGallery
        v-if="director.liveRichMedia.length > 0"
        :items="director.liveRichMedia"
        :elapsed-sec="hasPendingMedia ? elapsedSec : undefined"
        @open-lightbox="emit('open-lightbox', $event)"
        @focus-entity="emit('focus-entity', $event)"
        @use-as-ref="emit('use-as-ref', $event)"
        @adopt-media="emit('adopt-media', $event)"
        @retry-media="emit('retry-media', $event)"
      />
      <DirectorQuestionCard v-if="director.liveQuestionCard" :card="director.liveQuestionCard" :disabled="director.sending" @send-prompt="emit('send-prompt', $event)" />
      <DirectorNextActionsBar v-if="director.liveNextActions.length > 0" :actions="director.liveNextActions" :disabled="director.sending" @send-prompt="emit('send-prompt', $event)" />
    </div>
  </div>

  <!-- 批次后台制作与自动审片监控横幅（watching_batch 态清晰告知进度） -->
  <div v-if="director.status === 'watching_batch' && !director.isRunning" class="cd-stagger-in flex items-start gap-2.5">
    <div class="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-xl border border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]">
      <Loader2 class="h-4 w-4 animate-spin" />
    </div>
    <div class="min-w-0 flex-1 rounded-2xl rounded-tl-md border border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)]/45 px-3.5 py-2.5 text-[12.5px] leading-relaxed text-[var(--cd-text-primary)] shadow-[var(--cd-shadow-card)]">
      <div class="font-semibold text-[var(--cd-accent-text)]">后台批量制作与自动审片监制中</div>
      <p class="mt-0.5 text-[12px] text-[var(--cd-text-secondary)]">
        全部镜头制作并完成视觉验收后，总导演会自动推送《批次验收报告》；期间可正常查看画布或分镜进度。
      </p>
    </div>
  </div>

  <!-- 醒目红色错误气泡（支持一键重试） -->
  <div v-if="director.lastError" class="flex items-start gap-2.5">
    <div class="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-xl border border-[var(--cd-danger)]/40 bg-[var(--cd-danger-bg)] text-[var(--cd-danger)]">
      <AlertCircle class="h-4 w-4" />
    </div>
    <div class="min-w-0 flex-1 space-y-2 rounded-2xl rounded-tl-md border border-[var(--cd-danger)]/45 bg-[var(--cd-danger-bg)] px-3.5 py-3 text-[13px] text-[var(--cd-text-primary)]">
      <div class="flex items-center justify-between gap-2">
        <span class="font-semibold text-[var(--cd-danger)]">总导演执行中断</span>
        <button type="button" class="rounded p-0.5 text-[var(--cd-text-muted)] hover:text-[var(--cd-text-primary)]" title="关闭提示" @click="director.clearError()"><X class="h-3.5 w-3.5" /></button>
      </div>
      <p class="whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-[var(--cd-text-secondary)]">{{ director.lastError }}</p>
      <div class="flex items-center gap-2">
        <button v-if="director.lastFailedPrompt" type="button" class="cd-btn cd-btn-sm !h-7 !px-2.5 !text-[12px]" @click="emit('retry', director.lastFailedPrompt)"><RotateCcw class="h-3 w-3" /><span>重试发送</span></button>
        <span class="text-[11.5px] text-[var(--cd-text-muted)]">可检查「设置中心」默认文本模型渠道与密钥配置</span>
      </div>
    </div>
  </div>
</template>
