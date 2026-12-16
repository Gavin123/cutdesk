<script setup lang="ts">
import type { DirectorRichMediaItem } from '@cutdesk/shared';
import {
  Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp,
  Copy, Crosshair, Download, Film, X, ZoomIn, ZoomOut,
} from 'lucide-vue-next';
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { downloadAuthorizedFile, withMediaAuthToken } from '../../api/http.js';

const props = defineProps<{
  open: boolean;
  items: DirectorRichMediaItem[];
  initialIndex: number;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'focus-entity', payload: { entityType: 'asset' | 'shot' | 'take' | 'canvas_node' | 'episode'; entityId: string }): void;
}>();

const currentIndex = ref(0);
const zoomed = ref(false);
const promptExpanded = ref(false);
const copiedPrompt = ref(false);
let copyTimer: number | null = null;

const current = computed<DirectorRichMediaItem | null>(() => props.items[currentIndex.value] ?? null);
const hasMultiple = computed(() => props.items.length > 1);

watch(
  () => [props.open, props.initialIndex, props.items.length] as const,
  ([isOpen, idx]) => {
    if (!isOpen) return;
    currentIndex.value = Math.min(Math.max(0, idx), Math.max(0, props.items.length - 1));
    zoomed.value = false;
    promptExpanded.value = false;
  },
  { immediate: true },
);

function selectIndex(idx: number): void {
  if (props.items.length === 0) return;
  currentIndex.value = (idx + props.items.length) % props.items.length;
  zoomed.value = false;
}
function toggleZoom(): void { zoomed.value = !zoomed.value; }
function togglePrompt(): void { promptExpanded.value = !promptExpanded.value; }

function focusCurrentEntity(): void {
  const item = current.value;
  if (!item?.entityType || !item.entityId) return;
  emit('focus-entity', { entityType: item.entityType, entityId: item.entityId });
  emit('close');
}

async function copyPrompt(): Promise<void> {
  const text = current.value?.prompt;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    return;
  }
  copiedPrompt.value = true;
  if (copyTimer !== null) window.clearTimeout(copyTimer);
  copyTimer = window.setTimeout(() => {
    copiedPrompt.value = false;
    copyTimer = null;
  }, 1600);
}

async function downloadCurrent(): Promise<void> {
  const item = current.value;
  if (!item) return;
  const ext = item.kind === 'video' ? 'mp4' : item.kind === 'audio' ? 'mp3' : 'png';
  const safeName = item.label.replace(/[^\w\u4e00-\u9fa5-]+/g, '_').slice(0, 40) || 'cutdesk_media';
  try {
    await downloadAuthorizedFile(item.url, `${safeName}.${ext}`);
  } catch (err) {
    console.warn('[director-lightbox-download]', err);
  }
}

function handleKeydown(e: KeyboardEvent): void {
  if (!props.open) return;
  if (e.key === 'Escape') emit('close');
  else if (e.key === 'ArrowLeft' && hasMultiple.value) selectIndex(currentIndex.value - 1);
  else if (e.key === 'ArrowRight' && hasMultiple.value) selectIndex(currentIndex.value + 1);
}

onMounted(() => window.addEventListener('keydown', handleKeydown));
onUnmounted(() => {
  window.removeEventListener('keydown', handleKeydown);
  if (copyTimer !== null) window.clearTimeout(copyTimer);
});
</script>

<template>
  <Teleport to="body">
    <div v-if="props.open && current" class="fixed inset-0 z-[95] flex flex-col bg-black/82 p-4 backdrop-blur-md" @click.self="emit('close')">
      <!-- 顶栏：标题、元信息、缩放/定位/下载/关闭 -->
      <div class="mx-auto flex w-full max-w-5xl items-center justify-between gap-3 rounded-t-2xl border border-b-0 border-[var(--cd-border-strong)] bg-[var(--cd-bg-surface)]/95 px-4 py-3">
        <div class="flex min-w-0 items-center gap-2">
          <span class="truncate text-[14px] font-semibold text-[var(--cd-text-primary)]">{{ current.label }}</span>
          <span v-if="hasMultiple" class="cd-pill cd-tabular shrink-0 text-[11.5px]">{{ currentIndex + 1 }} / {{ props.items.length }}</span>
          <span v-if="current.model" class="cd-pill shrink-0 text-[11.5px]">{{ current.model }}</span>
          <span v-if="current.aspectRatio" class="cd-pill shrink-0 text-[11.5px]">{{ current.aspectRatio }}</span>
        </div>
        <div class="flex shrink-0 items-center gap-1.5">
          <button v-if="current.kind === 'image'" type="button" class="cd-btn cd-btn-sm !h-7 !px-2" :title="zoomed ? '适应窗口' : '放大查看'" @click="toggleZoom">
            <ZoomOut v-if="zoomed" class="h-3.5 w-3.5" /><ZoomIn v-else class="h-3.5 w-3.5" />
          </button>
          <button v-if="current.entityType && current.entityId" type="button" class="cd-btn cd-btn-sm !h-7 !px-2.5" @click="focusCurrentEntity">
            <Crosshair class="h-3.5 w-3.5" /><span>定位实体</span>
          </button>
          <button type="button" class="cd-btn cd-btn-sm !h-7 !px-2.5" @click="downloadCurrent">
            <Download class="h-3.5 w-3.5" /><span>下载</span>
          </button>
          <button type="button" class="rounded-lg p-1.5 text-[var(--cd-text-muted)] hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]" title="关闭 (Esc)" @click="emit('close')">
            <X class="h-4 w-4" />
          </button>
        </div>
      </div>

      <!-- 主舞台：图片缩放或视频全屏播放 -->
      <div class="relative mx-auto flex min-h-0 w-full max-w-5xl flex-1 items-center justify-center overflow-auto border-x border-[var(--cd-border-strong)] bg-[var(--cd-bg-media)] p-4">
        <button v-if="hasMultiple" type="button" class="absolute left-3 top-1/2 z-10 -translate-y-1/2 rounded-full border border-white/15 bg-black/55 p-2 text-white backdrop-blur hover:bg-black/80" title="上一项 (←)" @click="selectIndex(currentIndex - 1)">
          <ChevronLeft class="h-5 w-5" />
        </button>
        <video v-if="current.kind === 'video'" :key="current.id" :src="withMediaAuthToken(current.url)" controls autoplay playsinline class="max-h-[72vh] max-w-full rounded-xl bg-black shadow-2xl" />
        <img v-else :key="current.id" :src="withMediaAuthToken(current.url)" :alt="current.label" class="rounded-xl transition-transform duration-200" :class="zoomed ? 'max-h-none max-w-none cursor-zoom-out scale-125' : 'max-h-[72vh] max-w-full cursor-zoom-in object-contain'" @click="toggleZoom" />
        <button v-if="hasMultiple" type="button" class="absolute right-3 top-1/2 z-10 -translate-y-1/2 rounded-full border border-white/15 bg-black/55 p-2 text-white backdrop-blur hover:bg-black/80" title="下一项 (→)" @click="selectIndex(currentIndex + 1)">
          <ChevronRight class="h-5 w-5" />
        </button>
      </div>

      <!-- 底栏：提示词折叠复制 + 胶片缩略图条 -->
      <div class="mx-auto w-full max-w-5xl space-y-2 rounded-b-2xl border border-t border-[var(--cd-border-strong)] bg-[var(--cd-bg-surface)]/95 px-4 py-2.5">
        <div v-if="current.prompt" class="rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)]/80 px-3 py-2">
          <div class="flex items-center justify-between gap-2 text-[12px]">
            <button type="button" class="flex items-center gap-1 font-medium text-[var(--cd-text-secondary)] hover:text-[var(--cd-text-primary)]" @click="togglePrompt">
              <ChevronUp v-if="promptExpanded" class="h-3.5 w-3.5" /><ChevronDown v-else class="h-3.5 w-3.5" />
              <span>生成提示词</span>
            </button>
            <button type="button" class="flex items-center gap-1 text-[11.5px] text-[var(--cd-accent-text)] hover:underline" @click="copyPrompt">
              <Check v-if="copiedPrompt" class="h-3 w-3 text-[var(--cd-ok)]" /><Copy v-else class="h-3 w-3" />
              <span>{{ copiedPrompt ? '已复制' : '复制提示词' }}</span>
            </button>
          </div>
          <p class="mt-1 whitespace-pre-wrap break-words text-[12px] leading-relaxed text-[var(--cd-text-secondary)]" :class="promptExpanded ? 'max-h-36 overflow-y-auto' : 'line-clamp-2'">
            {{ current.prompt }}
          </p>
        </div>

        <div v-if="hasMultiple" class="flex items-center gap-2 overflow-x-auto pb-0.5">
          <button
            v-for="(item, idx) in props.items"
            :key="item.id"
            type="button"
            class="relative h-12 w-18 shrink-0 overflow-hidden rounded-lg border transition"
            :class="idx === currentIndex ? 'border-[var(--cd-accent)] ring-2 ring-[var(--cd-accent)]/40' : 'border-[var(--cd-border)] opacity-65 hover:opacity-100'"
            @click="selectIndex(idx)"
          >
            <img v-if="item.thumbUrl || item.kind === 'image'" :src="withMediaAuthToken(item.thumbUrl || item.url)" :alt="item.label" class="h-full w-full object-cover" />
            <div v-else class="flex h-full w-full items-center justify-center bg-[var(--cd-bg-media)] text-violet-300">
              <Film class="h-4 w-4" />
            </div>
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>
