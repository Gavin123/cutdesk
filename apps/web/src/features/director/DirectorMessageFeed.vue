<script setup lang="ts">
import type { AutoHealGrant, DirectorAttachmentRef, DirectorRichMediaItem } from '@cutdesk/shared';
import {
  AlertCircle, Bot, Brain, CheckCircle2, ChevronDown, ChevronRight,
  Sparkles, Wand2, Wrench,
} from 'lucide-vue-next';
import { computed, nextTick, ref, watch } from 'vue';
import { withMediaAuthToken } from '../../api/http.js';
import { useDirectorStore } from '../../stores/director.store.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { useTelemetryStore } from '../../stores/telemetry.store.js';
import { buildDynamicEmptyPrompts, buildFeedBlocks, type FeedBlock } from './director-feed-utils.js';
import { stripDuplicateMarkdownImages } from './director-markdown.js';
import DirectorApprovalCard from './DirectorApprovalCard.vue';
import DirectorDiffCard from './DirectorDiffCard.vue';
import DirectorLiveStreamArea from './DirectorLiveStreamArea.vue';
import DirectorMarkdownBlock from './DirectorMarkdownBlock.vue';
import DirectorMediaLightbox from './DirectorMediaLightbox.vue';
import DirectorNextActionsBar from './DirectorNextActionsBar.vue';
import DirectorQuestionCard from './DirectorQuestionCard.vue';
import DirectorRichMediaGallery from './DirectorRichMediaGallery.vue';

const props = defineProps<{ diffBusy: boolean }>();

const emit = defineEmits<{
  (e: 'prefill', text: string): void;
  (e: 'retry', text: string): void;
  (e: 'approve', payload: { selectedItemIds: string[]; allowAutoHealOnce: Partial<AutoHealGrant> }): void;
  (e: 'reject'): void;
  (e: 'accept-diff', diffId: string): void;
  (e: 'reject-diff', diffId: string): void;
  (e: 'focus-entity', payload: { entityType: 'asset' | 'shot' | 'take' | 'canvas_node' | 'episode'; entityId: string }): void;
  (e: 'use-as-ref', item: DirectorRichMediaItem): void;
  (e: 'adopt-media', payload: { item: DirectorRichMediaItem; target: 'canvas' | 'asset_portrait' | 'shot_first_frame' }): void;
  (e: 'send-prompt', text: string): void;
}>();

const director = useDirectorStore();
const graph = useProjectGraphStore();
const telemetry = useTelemetryStore();

const scrollRef = ref<HTMLElement | null>(null);
const expandedTraces = ref<Record<string, boolean>>({});
const expandedThinking = ref<Record<string, boolean>>({});
const lightboxOpen = ref(false);
const lightboxItems = ref<DirectorRichMediaItem[]>([]);
const lightboxIndex = ref(0);

const quickPrompts = computed(() =>
  buildDynamicEmptyPrompts({
    surface: telemetry.surface,
    projectTitle: graph.project?.title ?? null,
    characterAssets: graph.characterAssets,
    allAssetsCount: graph.assetList.length,
    shotsCount: graph.activeEpisodeShots.length,
    episodesCount: graph.episodeList.length,
  }),
);

const feedBlocks = computed(() =>
  buildFeedBlocks(
    director.activeSession?.transcript.turns ?? [],
    (id) => graph.getMedia(id),
    (id, variant) => graph.getMediaUrl(id, variant),
  ),
);

function getBlockMarkdown(block: FeedBlock): string {
  return stripDuplicateMarkdownImages(block.texts.join('\n\n'), block.richMedia);
}

/** 结果优先模式下过滤仅包含思考或工具轨迹的空壳助手块 */
function isAssistantBlockVisible(block: FeedBlock): boolean {
  if (director.showProcessDetails) return true;
  return getBlockMarkdown(block).length > 0 || block.richMedia.length > 0 || block.questionCards.length > 0 || block.nextActions.length > 0;
}

/** 判定历史决策卡是否已被后续对话确认（避免旧卡误触重发） */
function isQuestionAnswered(blockIdx: number): boolean {
  if (director.isRunning) return true;
  for (let i = blockIdx + 1; i < feedBlocks.value.length; i += 1) {
    if (feedBlocks.value[i]?.role === 'user') return true;
  }
  return false;
}

const lastAssistantBlockKey = computed(() => {
  for (let i = feedBlocks.value.length - 1; i >= 0; i -= 1) {
    const b = feedBlocks.value[i]!;
    if (b.role === 'assistant' && isAssistantBlockVisible(b)) return b.key;
  }
  return null;
});

function shouldShowHistoryNextActions(block: FeedBlock): boolean {
  return (
    block.nextActions.length > 0 &&
    block.key === lastAssistantBlockKey.value &&
    !director.isRunning &&
    director.liveNextActions.length === 0 &&
    director.liveQuestionCard === null
  );
}

function toggleTrace(key: string): void { expandedTraces.value = { ...expandedTraces.value, [key]: !expandedTraces.value[key] }; }
function toggleHistoryThinking(key: string): void { expandedThinking.value = { ...expandedThinking.value, [key]: !expandedThinking.value[key] }; }
function closeLightbox(): void { lightboxOpen.value = false; }

function openGalleryLightbox(payload: { items: DirectorRichMediaItem[]; index: number }): void {
  if (payload.items.length === 0) return;
  lightboxItems.value = payload.items;
  lightboxIndex.value = payload.index;
  lightboxOpen.value = true;
}

function openSingleImageLightbox(payload: { src: string; alt: string }): void {
  lightboxItems.value = [{ id: `inline_${payload.src}`, kind: 'image', url: payload.src, label: payload.alt || '图片预览', status: 'completed' }];
  lightboxIndex.value = 0;
  lightboxOpen.value = true;
}

function openAttachmentLightbox(attachments: DirectorAttachmentRef[], idx: number): void {
  lightboxItems.value = attachments.map((att) => ({
    id: att.id, kind: 'image', url: att.url, thumbUrl: att.thumbUrl, mediaFileId: att.mediaFileId, label: att.label, status: 'completed',
  }));
  lightboxIndex.value = idx;
  lightboxOpen.value = true;
}

function handleRetryMedia(item: DirectorRichMediaItem): void {
  const promptHint = item.prompt ? `，沿用提示词：${item.prompt.slice(0, 180)}` : '';
  emit('send-prompt', `请重新生成「${item.label}」${promptHint}`);
}

async function scrollToBottom(force = false): Promise<void> {
  await nextTick();
  const el = scrollRef.value;
  if (!el) return;
  if (force || el.scrollHeight - el.scrollTop - el.clientHeight < 140) el.scrollTop = el.scrollHeight;
}

watch(
  () => [feedBlocks.value.length, director.isRunning, Boolean(director.lastError), Boolean(director.liveQuestionCard), director.liveNextActions.length],
  () => { void scrollToBottom(true); },
);
watch(
  () => [director.streamingText.length, director.streamingThinking.length, director.activeTools.length, director.liveRichMedia.length],
  () => { void scrollToBottom(false); },
);
</script>

<template>
  <div ref="scrollRef" class="min-h-0 flex-1 space-y-3.5 overflow-y-auto px-3.5 py-4">
    <!-- 真实项目缺口驱动的动态空态欢迎卡 + 3 条导演级开场建议 -->
    <div v-if="feedBlocks.length === 0 && !director.isRunning && !director.streamingText && director.liveRichMedia.length === 0 && !director.liveQuestionCard && !director.lastError" class="space-y-3.5 py-1.5">
      <div class="rounded-2xl border border-[var(--cd-accent-border)] bg-gradient-to-b from-[var(--cd-accent-muted)] to-[var(--cd-bg-card)] p-5 text-center shadow-[var(--cd-shadow-card)]">
        <div class="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-2xl text-white" style="background: var(--cd-accent-gradient); box-shadow: var(--cd-accent-glow)">
          <Sparkles class="h-5 w-5" />
        </div>
        <div class="text-[15px] font-semibold tracking-tight text-[var(--cd-text-primary)]">你好，我是你的 AI 制片总导演</div>
        <p class="mt-1.5 text-[12.5px] leading-relaxed text-[var(--cd-text-secondary)]">
          {{ graph.project ? `已实时感知「${graph.project.title}」的资产、配音与分镜进度，点选下方建议或直接发参考图开拍。` : '从创意立项、概念出图到分镜制片一站协作，涉及批量计费动作前先由您拍板确认。' }}
        </p>
      </div>

      <div class="space-y-2">
        <button
          v-for="item in quickPrompts"
          :key="item.title"
          type="button"
          class="group flex w-full flex-col items-start rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-card)] px-3.5 py-2.5 text-left shadow-[var(--cd-shadow-card)] transition hover:border-[var(--cd-accent-border)] hover:bg-[var(--cd-bg-elevated)]"
          @click="emit('send-prompt', item.prompt)"
        >
          <div class="flex w-full items-center gap-2 text-[13px] font-semibold text-[var(--cd-text-primary)]">
            <Wand2 class="h-3.5 w-3.5 shrink-0 text-[var(--cd-accent-text)] transition group-hover:scale-110" />
            <span class="truncate">{{ item.title }}</span>
          </div>
          <span class="mt-0.5 line-clamp-2 pl-5.5 text-[12px] leading-snug text-[var(--cd-text-muted)]">{{ item.desc }}</span>
        </button>
      </div>
    </div>

    <!-- 丝滑入场历史消息气泡流 -->
    <TransitionGroup name="cd-msg" tag="div" class="space-y-3.5">
      <template v-for="(block, blockIdx) in feedBlocks" :key="block.key">
        <div v-if="block.role === 'checkpoint'" class="my-2.5 flex items-center gap-2 text-[12px] text-[var(--cd-text-muted)]">
          <span class="h-px flex-1 bg-[var(--cd-border)]" /><span class="cd-pill">上下文已自动精简归档</span><span class="h-px flex-1 bg-[var(--cd-border)]" />
        </div>

        <div v-else-if="block.role === 'user'" class="flex justify-end">
          <div class="max-w-[88%] space-y-2 rounded-2xl rounded-br-md border border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] px-3.5 py-2.5 text-[13.5px] leading-relaxed text-[var(--cd-text-primary)] shadow-[var(--cd-shadow-card)]">
            <div v-if="block.attachments.length > 0" class="flex flex-wrap gap-1.5">
              <button
                v-for="(att, attIdx) in block.attachments"
                :key="att.id"
                type="button"
                class="group relative h-14 w-14 overflow-hidden rounded-lg border border-white/20 bg-black/30 transition hover:scale-[1.03]"
                :title="att.label"
                @click="openAttachmentLightbox(block.attachments, attIdx)"
              >
                <img :src="withMediaAuthToken(att.thumbUrl || att.url)" :alt="att.label" loading="lazy" class="h-full w-full object-cover" />
              </button>
            </div>
            <p v-for="(txt, idx) in block.texts" :key="idx" class="whitespace-pre-wrap break-words">{{ txt }}</p>
          </div>
        </div>

        <div v-else-if="isAssistantBlockVisible(block)" class="flex items-start gap-2.5">
          <div class="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-xl border border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]">
            <Bot class="h-4 w-4" />
          </div>
          <div class="min-w-0 flex-1 space-y-2.5">
            <!-- 深度排查模式：可折叠历史深度思考与执行轨迹 -->
            <template v-if="director.showProcessDetails">
              <div v-if="block.thinking.length > 0" class="overflow-hidden rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)]/60">
                <button type="button" class="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-[12px] text-[var(--cd-text-secondary)] hover:bg-[var(--cd-bg-hover)]" @click="toggleHistoryThinking(block.key)">
                  <div class="flex items-center gap-1.5">
                    <ChevronDown v-if="expandedThinking[block.key]" class="h-3.5 w-3.5" /><ChevronRight v-else class="h-3.5 w-3.5" />
                    <Brain class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" /><span>深度思考过程</span>
                  </div>
                  <span class="text-[11px] text-[var(--cd-text-muted)]">{{ expandedThinking[block.key] ? '收起' : '展开' }}</span>
                </button>
                <div v-if="expandedThinking[block.key]" class="max-h-48 overflow-y-auto whitespace-pre-wrap break-words border-t border-[var(--cd-border)] px-3 py-2 text-[12px] leading-relaxed text-[var(--cd-text-secondary)]">{{ block.thinking.join('\n\n') }}</div>
              </div>

              <div v-if="block.tools.length > 0" class="overflow-hidden rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)]/75">
                <button type="button" class="flex w-full items-center justify-between gap-2 px-3 py-2 text-[12.5px] text-[var(--cd-text-secondary)] hover:bg-[var(--cd-bg-hover)]" @click="toggleTrace(block.key)">
                  <div class="flex items-center gap-1.5">
                    <ChevronDown v-if="expandedTraces[block.key]" class="h-3.5 w-3.5" /><ChevronRight v-else class="h-3.5 w-3.5" />
                    <Wrench class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" />
                    <span class="font-medium text-[var(--cd-text-primary)]">执行轨迹 · {{ block.tools.length }} 步</span>
                  </div>
                  <span class="cd-pill" :class="block.tools.some((t) => t.status === 'error') ? 'cd-pill-danger' : 'cd-pill-ok'">
                    {{ block.tools.some((t) => t.status === 'error') ? '含异常' : '已完成' }}
                  </span>
                </button>
                <div v-if="expandedTraces[block.key]" class="space-y-1.5 border-t border-[var(--cd-border)] bg-[var(--cd-bg-base)]/60 p-2.5">
                  <div v-for="tool in block.tools" :key="tool.id" class="rounded-lg border border-[var(--cd-border-subtle)] bg-[var(--cd-bg-card)] px-2.5 py-2">
                    <div class="flex items-center justify-between gap-2">
                      <span class="truncate text-[12px] font-medium text-[var(--cd-text-primary)]">{{ tool.label }}</span>
                      <AlertCircle v-if="tool.status === 'error'" class="h-3.5 w-3.5 shrink-0 text-[var(--cd-danger)]" />
                      <CheckCircle2 v-else class="h-3.5 w-3.5 shrink-0 text-[var(--cd-ok)]" />
                    </div>
                    <p v-if="tool.summary" class="mt-1 line-clamp-2 text-[12px] leading-snug text-[var(--cd-text-muted)]">{{ tool.summary }}</p>
                  </div>
                </div>
              </div>
            </template>

            <div v-if="getBlockMarkdown(block)" class="rounded-2xl rounded-tl-md border border-[var(--cd-border)] bg-[var(--cd-bg-card)] px-3.5 py-3 shadow-[var(--cd-shadow-card)]">
              <DirectorMarkdownBlock :content="getBlockMarkdown(block)" @open-image="openSingleImageLightbox" />
            </div>

            <DirectorRichMediaGallery v-if="block.richMedia.length > 0" :items="block.richMedia" @open-lightbox="openGalleryLightbox" @focus-entity="emit('focus-entity', $event)" @use-as-ref="emit('use-as-ref', $event)" @adopt-media="emit('adopt-media', $event)" @retry-media="handleRetryMedia" />

            <DirectorQuestionCard v-for="qCard in block.questionCards" :key="qCard.questionId" :card="qCard" :answered="isQuestionAnswered(blockIdx)" :disabled="director.sending" @send-prompt="emit('send-prompt', $event)" />

            <DirectorNextActionsBar v-if="shouldShowHistoryNextActions(block)" :actions="block.nextActions" :disabled="director.sending" @send-prompt="emit('send-prompt', $event)" />
          </div>
        </div>
      </template>
    </TransitionGroup>

    <!-- 实时流式区（结果优先胶囊 / 等比骨架 / 实时决策卡 / 跟进建议） -->
    <DirectorLiveStreamArea
      @retry="emit('retry', $event)"
      @open-lightbox="openGalleryLightbox"
      @open-image="openSingleImageLightbox"
      @focus-entity="emit('focus-entity', $event)"
      @use-as-ref="emit('use-as-ref', $event)"
      @adopt-media="emit('adopt-media', $event)"
      @retry-media="handleRetryMedia"
      @send-prompt="emit('send-prompt', $event)"
    />

    <DirectorApprovalCard v-if="director.pendingApproval" :card="director.pendingApproval" :busy="director.sending" @approve="emit('approve', $event)" @reject="emit('reject')" />
    <DirectorDiffCard v-for="diff in director.pendingDiffs" :key="diff.id" :diff="diff" :busy="props.diffBusy" @accept="emit('accept-diff', $event)" @reject="emit('reject-diff', $event)" />

    <DirectorMediaLightbox :open="lightboxOpen" :items="lightboxItems" :initial-index="lightboxIndex" @close="closeLightbox" @focus-entity="emit('focus-entity', $event)" />
  </div>
</template>
