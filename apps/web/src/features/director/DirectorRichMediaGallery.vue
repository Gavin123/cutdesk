<script setup lang="ts">
import type { DirectorRichMediaItem } from '@cutdesk/shared';
import {
  AlertCircle, Check, ChevronDown, ChevronUp, Clapperboard, Copy, Crosshair,
  Download, Film, Image as ImageIcon, LayoutGrid, Loader2, Maximize2, Play,
  RotateCcw, Sparkles, Square, UserCheck, Volume2, ZoomIn,
} from 'lucide-vue-next';
import { computed, onUnmounted, ref } from 'vue';
import { downloadAuthorizedFile, withMediaAuthToken } from '../../api/http.js';

type AdoptTarget = 'canvas' | 'asset_portrait' | 'shot_first_frame';

const props = defineProps<{
  items: DirectorRichMediaItem[];
  elapsedSec?: string;
}>();
const emit = defineEmits<{
  (e: 'open-lightbox', payload: { items: DirectorRichMediaItem[]; index: number }): void;
  (e: 'focus-entity', payload: { entityType: 'asset' | 'shot' | 'take' | 'canvas_node' | 'episode'; entityId: string }): void;
  (e: 'use-as-ref', item: DirectorRichMediaItem): void;
  (e: 'adopt-media', payload: { item: DirectorRichMediaItem; target: AdoptTarget }): void;
  (e: 'retry-media', item: DirectorRichMediaItem): void;
}>();

const visualItems = computed(() => props.items.filter((m) => m.kind === 'image' || m.kind === 'video'));
const audioItems = computed(() => props.items.filter((m) => m.kind === 'audio'));
/** 仅记录用户点击「就地播放」的视频 ID，严格懒挂载 <video> 保障 60fps */
const playingVideoIds = ref<Record<string, boolean>>({});
const expandedPrompts = ref<Record<string, boolean>>({});
const openAdoptMenuId = ref<string | null>(null);
const copiedId = ref<string | null>(null);
let copyTimer: number | null = null;

function isPortraitAspect(ratio?: string): boolean {
  if (!ratio) return false;
  const [w, h] = ratio.split(':').map(Number);
  return Number.isFinite(w) && Number.isFinite(h) && h! > w!;
}

/** 严格按 aspectRatio 返回等比骨架容器样式，确保处理中到完成态 0 跳动 */
function getAspectClass(ratio?: string): string {
  if (ratio === '9:16') return 'aspect-[9/16]';
  if (ratio === '3:4') return 'aspect-[3/4]';
  if (ratio === '4:3') return 'aspect-[4/3]';
  if (ratio === '1:1') return 'aspect-square';
  return 'aspect-video';
}

function getCardSpanClass(item: DirectorRichMediaItem, idx: number): string {
  const count = visualItems.value.length;
  if (count === 1) return isPortraitAspect(item.aspectRatio) ? 'max-w-[260px]' : 'max-w-full';
  return count === 3 && idx === 0 ? 'col-span-2' : '';
}

function formatDuration(sec?: number): string {
  if (sec === undefined || !Number.isFinite(sec)) return '';
  const total = Math.max(0, Math.round(sec));
  const mins = Math.floor(total / 60);
  return mins > 0 ? `${mins}:${String(total % 60).padStart(2, '0')}` : `${total}s`;
}

function openVisualLightbox(index: number): void {
  const completed = visualItems.value.filter((m) => m.status === 'completed');
  const target = visualItems.value[index];
  if (!target || target.status !== 'completed') return;
  emit('open-lightbox', { items: completed, index: Math.max(0, completed.findIndex((m) => m.id === target.id)) });
}

function startInlineVideo(id: string): void { playingVideoIds.value = { ...playingVideoIds.value, [id]: true }; }
function stopInlineVideo(id: string): void {
  const next = { ...playingVideoIds.value };
  delete next[id];
  playingVideoIds.value = next;
}
function togglePrompt(id: string): void { expandedPrompts.value = { ...expandedPrompts.value, [id]: !expandedPrompts.value[id] }; }
function toggleAdoptMenu(id: string): void { openAdoptMenuId.value = openAdoptMenuId.value === id ? null : id; }
function emitFocusEntity(item: DirectorRichMediaItem): void {
  if (item.entityType && item.entityId) emit('focus-entity', { entityType: item.entityType, entityId: item.entityId });
}
function emitUseAsRef(item: DirectorRichMediaItem): void { emit('use-as-ref', item); }
function emitAdopt(item: DirectorRichMediaItem, target: AdoptTarget): void {
  openAdoptMenuId.value = null;
  emit('adopt-media', { item, target });
}
function emitRetry(item: DirectorRichMediaItem): void { emit('retry-media', item); }

async function copyPrompt(item: DirectorRichMediaItem): Promise<void> {
  if (!item.prompt) return;
  try { await navigator.clipboard.writeText(item.prompt); } catch { return; }
  copiedId.value = item.id;
  if (copyTimer !== null) window.clearTimeout(copyTimer);
  copyTimer = window.setTimeout(() => { copiedId.value = null; copyTimer = null; }, 1600);
}

async function downloadItem(item: DirectorRichMediaItem): Promise<void> {
  const ext = item.kind === 'video' ? 'mp4' : item.kind === 'audio' ? 'mp3' : 'png';
  const safeName = item.label.replace(/[^\w\u4e00-\u9fa5-]+/g, '_').slice(0, 40) || 'cutdesk_media';
  try {
    await downloadAuthorizedFile(item.url, `${safeName}.${ext}`);
  } catch (err) {
    console.warn('[director-media-download]', err);
  }
}

onUnmounted(() => { if (copyTimer !== null) window.clearTimeout(copyTimer); });
</script>

<template>
  <div class="space-y-2.5">
    <!-- 视觉媒体画廊（等比流光骨架 + 图片/视频反哺闭环） -->
    <div v-if="visualItems.length > 0" class="grid gap-2" :class="visualItems.length <= 1 ? 'grid-cols-1' : 'grid-cols-2'">
      <div
        v-for="(item, idx) in visualItems"
        :key="item.id"
        class="group relative overflow-visible rounded-xl border bg-[var(--cd-bg-card)] shadow-[var(--cd-shadow-card)] transition-colors duration-200"
        :class="[getCardSpanClass(item, idx), item.status === 'failed' ? 'border-[var(--cd-danger)]/50' : 'border-[var(--cd-border)]']"
      >
        <!-- 0 延迟等比流光骨架预占态（紧凑防裁切，单行永不折行） -->
        <div
          v-if="item.status === 'processing'"
          class="cd-shimmer-skeleton relative flex w-full flex-col items-center justify-center gap-1.5 overflow-hidden rounded-xl px-2.5 py-2 text-center"
          :class="getAspectClass(item.aspectRatio)"
        >
          <span
            v-if="item.aspectRatio"
            class="cd-tabular absolute right-1.5 top-1.5 rounded bg-black/40 px-1.5 py-0.5 text-[10px] leading-none text-white/75 backdrop-blur-xs"
          >{{ item.aspectRatio }}</span>
          <span class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-white/15 bg-black/30 text-[var(--cd-accent-text)] backdrop-blur-xs">
            <Film v-if="item.kind === 'video'" class="h-3.5 w-3.5 animate-pulse" />
            <ImageIcon v-else class="h-3.5 w-3.5 animate-pulse" />
          </span>
          <div class="w-full min-w-0 px-1">
            <div class="truncate text-[11.5px] font-medium leading-tight text-[var(--cd-text-primary)]">{{ item.label }}</div>
          </div>
          <div class="inline-flex max-w-full items-center gap-1 whitespace-nowrap rounded-full border border-[var(--cd-accent-border)] bg-black/40 px-2 py-0.5 text-[10.5px] leading-tight text-[var(--cd-accent-text)] backdrop-blur-xs">
            <Loader2 class="h-2.5 w-2.5 shrink-0 animate-spin" />
            <span>{{ item.kind === 'video' ? '渲染中' : '生成中' }}</span>
            <span v-if="props.elapsedSec" class="cd-tabular opacity-90">· {{ props.elapsedSec }}s</span>
          </div>
        </div>

        <!-- 失败态：清晰报错 + 一键重试生成 -->
        <div v-else-if="item.status === 'failed'" class="space-y-2 rounded-xl bg-[var(--cd-danger-bg)] p-3 text-[12px]">
          <div class="flex items-center gap-1.5 font-medium text-[var(--cd-danger)]">
            <AlertCircle class="h-4 w-4 shrink-0" />
            <span class="truncate">{{ item.label }}</span>
          </div>
          <p class="line-clamp-3 text-[11.5px] leading-snug text-[var(--cd-text-secondary)]">{{ item.error || '媒体生成失败，请检查模型渠道后重试' }}</p>
          <button type="button" class="cd-btn cd-btn-sm !h-7 !px-2.5 !text-[11.5px]" @click="emitRetry(item)">
            <RotateCcw class="h-3 w-3" />
            <span>重试生成</span>
          </button>
        </div>

        <!-- 图片完成态 -->
        <div v-else-if="item.kind === 'image'" class="relative overflow-hidden rounded-t-xl bg-[var(--cd-bg-media)]">
          <img
            :src="withMediaAuthToken(visualItems.length === 1 ? item.url : item.thumbUrl || item.url)"
            :alt="item.label"
            loading="lazy"
            class="w-full cursor-zoom-in transition duration-300"
            :class="visualItems.length === 1 ? 'max-h-[340px] object-contain' : [getAspectClass(item.aspectRatio), 'object-cover object-top group-hover:scale-[1.03]']"
            @click="openVisualLightbox(idx)"
          />
          <div class="absolute right-2 top-2 flex items-center gap-1 rounded-lg border border-white/15 bg-black/55 p-1 opacity-0 backdrop-blur-md transition group-hover:opacity-100">
            <button type="button" class="rounded p-1 text-white hover:bg-white/15" title="灯箱放大" @click="openVisualLightbox(idx)"><ZoomIn class="h-3.5 w-3.5" /></button>
            <button v-if="item.entityType && item.entityId" type="button" class="rounded p-1 text-white hover:bg-white/15" title="定位查看" @click="emitFocusEntity(item)"><Crosshair class="h-3.5 w-3.5" /></button>
            <button type="button" class="rounded p-1 text-white hover:bg-white/15" title="下载原图" @click="downloadItem(item)"><Download class="h-3.5 w-3.5" /></button>
          </div>
        </div>

        <!-- 视频完成态：默认轻量封面，点击就地播放才按需挂载 <video> -->
        <div v-else class="relative overflow-hidden rounded-t-xl bg-[var(--cd-bg-media)]">
          <template v-if="playingVideoIds[item.id]">
            <video :src="withMediaAuthToken(item.url)" controls autoplay playsinline class="w-full bg-black" :class="getAspectClass(item.aspectRatio)" />
            <div class="flex items-center justify-end gap-2 border-t border-[var(--cd-border-subtle)] bg-[var(--cd-bg-elevated)] px-2.5 py-1 text-[11.5px]">
              <button type="button" class="flex items-center gap-1 text-[var(--cd-text-secondary)] hover:text-[var(--cd-text-primary)]" @click="stopInlineVideo(item.id)">
                <Square class="h-3 w-3" /><span>收起播放器</span>
              </button>
              <button type="button" class="flex items-center gap-1 text-[var(--cd-accent-text)] hover:underline" @click="openVisualLightbox(idx)">
                <Maximize2 class="h-3 w-3" /><span>灯箱播放</span>
              </button>
            </div>
          </template>
          <div v-else class="relative w-full overflow-hidden" :class="getAspectClass(item.aspectRatio)">
            <img v-if="item.thumbUrl" :src="withMediaAuthToken(item.thumbUrl)" :alt="item.label" loading="lazy" class="h-full w-full object-cover" />
            <div v-else class="flex h-full w-full items-center justify-center bg-gradient-to-br from-[#15192d] via-[#0d1020] to-[#06070d]">
              <Film class="h-8 w-8 text-[var(--cd-accent-text)]/45" />
            </div>
            <div class="absolute left-2 top-2 flex items-center gap-1">
              <span class="rounded-md bg-black/65 px-1.5 py-0.5 text-[11px] font-medium text-white backdrop-blur">视频</span>
              <span v-if="item.durationSec !== undefined" class="cd-tabular rounded-md bg-black/65 px-1.5 py-0.5 text-[11px] text-white/90 backdrop-blur">{{ formatDuration(item.durationSec) }}</span>
            </div>
            <button type="button" class="absolute inset-0 flex items-center justify-center bg-black/25 transition hover:bg-black/40" title="就地播放视频" @click="startInlineVideo(item.id)">
              <span class="flex h-11 w-11 items-center justify-center rounded-full border border-white/25 bg-[var(--cd-accent)]/90 text-white shadow-lg transition group-hover:scale-105">
                <Play class="ml-0.5 h-5 w-5 fill-current" />
              </span>
            </button>
            <div class="absolute right-2 top-2 flex items-center gap-1 rounded-lg border border-white/15 bg-black/55 p-1 opacity-0 backdrop-blur-md transition group-hover:opacity-100">
              <button type="button" class="rounded p-1 text-white hover:bg-white/15" title="灯箱播放" @click="openVisualLightbox(idx)"><Maximize2 class="h-3.5 w-3.5" /></button>
              <button v-if="item.entityType && item.entityId" type="button" class="rounded p-1 text-white hover:bg-white/15" title="定位查看" @click="emitFocusEntity(item)"><Crosshair class="h-3.5 w-3.5" /></button>
              <button type="button" class="rounded p-1 text-white hover:bg-white/15" title="下载视频" @click="downloadItem(item)"><Download class="h-3.5 w-3.5" /></button>
            </div>
          </div>
        </div>

        <!-- 完成态底栏：标题、反哺闭环操作条与可折叠提示词 -->
        <div v-if="item.status === 'completed'" class="space-y-1.5 border-t border-[var(--cd-border-subtle)] px-2.5 py-2">
          <div class="flex items-center justify-between gap-1.5">
            <span class="truncate text-[12px] font-medium text-[var(--cd-text-primary)]">{{ item.label }}</span>
            <span v-if="item.model" class="shrink-0 rounded bg-[var(--cd-bg-elevated)] px-1.5 py-0.5 text-[10.5px] text-[var(--cd-text-muted)]">{{ item.model }}</span>
          </div>

          <!-- 产物反哺闭环微工具条 -->
          <div class="flex flex-wrap items-center gap-1 text-[11px]">
            <template v-if="item.kind === 'image'">
              <button type="button" class="inline-flex items-center gap-1 rounded-md border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-2 py-0.5 text-[var(--cd-text-secondary)] transition hover:border-[var(--cd-accent-border)] hover:text-[var(--cd-accent-text)]" @click="emitUseAsRef(item)">
                <Sparkles class="h-3 w-3" /><span>垫图</span>
              </button>
              <button type="button" class="inline-flex items-center gap-1 rounded-md border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-2 py-0.5 text-[var(--cd-text-secondary)] transition hover:border-[var(--cd-accent-border)] hover:text-[var(--cd-accent-text)]" @click="emitAdopt(item, 'canvas')">
                <LayoutGrid class="h-3 w-3" /><span>投画布</span>
              </button>
              <div class="relative">
                <button type="button" class="inline-flex items-center gap-0.5 rounded-md border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-2 py-0.5 text-[var(--cd-text-secondary)] transition hover:border-[var(--cd-accent-border)] hover:text-[var(--cd-accent-text)]" @click="toggleAdoptMenu(item.id)">
                  <span>采纳</span><ChevronDown class="h-3 w-3" />
                </button>
                <div v-if="openAdoptMenuId === item.id" class="cd-glass-popover absolute bottom-full left-0 z-20 mb-1.5 w-36 rounded-xl border border-[var(--cd-border-strong)] bg-[var(--cd-bg-surface)]/95 p-1 shadow-xl">
                  <button type="button" class="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-[11.5px] text-[var(--cd-text-primary)] hover:bg-[var(--cd-bg-hover)]" @click="emitAdopt(item, 'asset_portrait')">
                    <UserCheck class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" /><span>采纳为主定妆</span>
                  </button>
                  <button type="button" class="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-[11.5px] text-[var(--cd-text-primary)] hover:bg-[var(--cd-bg-hover)]" @click="emitAdopt(item, 'shot_first_frame')">
                    <Clapperboard class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" /><span>设为当前镜首帧</span>
                  </button>
                </div>
              </div>
            </template>
            <template v-else>
              <button type="button" class="inline-flex items-center gap-1 rounded-md border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-2 py-0.5 text-[var(--cd-text-secondary)] transition hover:border-[var(--cd-accent-border)] hover:text-[var(--cd-accent-text)]" @click="emitAdopt(item, 'canvas')">
                <LayoutGrid class="h-3 w-3" /><span>投画布</span>
              </button>
              <button type="button" class="inline-flex items-center gap-1 rounded-md border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-2 py-0.5 text-[var(--cd-text-secondary)] transition hover:border-[var(--cd-accent-border)] hover:text-[var(--cd-accent-text)]" @click="openVisualLightbox(idx)">
                <Maximize2 class="h-3 w-3" /><span>灯箱</span>
              </button>
              <button type="button" class="inline-flex items-center gap-1 rounded-md border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-2 py-0.5 text-[var(--cd-text-secondary)] transition hover:border-[var(--cd-accent-border)] hover:text-[var(--cd-accent-text)]" @click="downloadItem(item)">
                <Download class="h-3 w-3" /><span>下载</span>
              </button>
            </template>
            <button v-if="item.entityType && item.entityId" type="button" class="ml-auto rounded px-1.5 py-0.5 text-[11px] text-[var(--cd-accent-text)] hover:bg-[var(--cd-accent-muted)]" @click="emitFocusEntity(item)">定位</button>
          </div>

          <div v-if="item.prompt" class="text-[11.5px]">
            <div class="flex items-center justify-between gap-2">
              <button type="button" class="flex items-center gap-0.5 text-[var(--cd-text-muted)] hover:text-[var(--cd-text-secondary)]" @click="togglePrompt(item.id)">
                <ChevronUp v-if="expandedPrompts[item.id]" class="h-3 w-3" /><ChevronDown v-else class="h-3 w-3" /><span>提示词</span>
              </button>
              <button type="button" class="flex items-center gap-0.5 text-[var(--cd-accent-text)] hover:underline" @click="copyPrompt(item)">
                <Check v-if="copiedId === item.id" class="h-3 w-3 text-[var(--cd-ok)]" /><Copy v-else class="h-3 w-3" />
                <span>{{ copiedId === item.id ? '已复制' : '复制' }}</span>
              </button>
            </div>
            <p v-if="expandedPrompts[item.id]" class="mt-1 whitespace-pre-wrap break-words rounded-lg bg-[var(--cd-bg-elevated)] px-2 py-1.5 leading-snug text-[var(--cd-text-secondary)]">{{ item.prompt }}</p>
          </div>
        </div>
      </div>
    </div>

    <!-- 音频媒体条带（TTS 试听与成片音轨） -->
    <div v-if="audioItems.length > 0" class="space-y-1.5">
      <div v-for="item in audioItems" :key="item.id" class="space-y-1.5 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-card)] px-3 py-2 shadow-[var(--cd-shadow-card)]">
        <div class="flex items-center justify-between gap-2">
          <div class="flex min-w-0 items-center gap-1.5">
            <Volume2 class="h-4 w-4 shrink-0 text-[var(--cd-accent-text)]" />
            <span class="truncate text-[12.5px] font-medium text-[var(--cd-text-primary)]">{{ item.label }}</span>
            <span v-if="item.voiceName" class="cd-pill shrink-0 text-[11px]">{{ item.voiceName }}</span>
            <span v-if="item.durationSec !== undefined" class="cd-pill cd-tabular shrink-0 text-[11px]">{{ formatDuration(item.durationSec) }}</span>
          </div>
          <div class="flex shrink-0 items-center gap-1">
            <button v-if="item.entityType && item.entityId" type="button" class="rounded px-1.5 py-0.5 text-[11.5px] text-[var(--cd-accent-text)] hover:bg-[var(--cd-accent-muted)]" @click="emitFocusEntity(item)">定位</button>
            <button type="button" class="rounded p-1 text-[var(--cd-text-muted)] hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]" title="下载音频" @click="downloadItem(item)"><Download class="h-3.5 w-3.5" /></button>
          </div>
        </div>
        <audio v-if="item.status === 'completed'" controls preload="metadata" :src="withMediaAuthToken(item.url)" class="h-8 w-full" />
        <div v-else-if="item.status === 'failed'" class="flex items-center justify-between gap-2 text-[11.5px]">
          <span class="text-[var(--cd-danger)]">{{ item.error || '音频生成失败' }}</span>
          <button type="button" class="cd-btn cd-btn-sm !h-6 !px-2 !text-[11px]" @click="emitRetry(item)"><RotateCcw class="h-3 w-3" /><span>重试</span></button>
        </div>
        <div v-else class="cd-shimmer-skeleton flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11.5px] text-[var(--cd-text-secondary)]">
          <Loader2 class="h-3.5 w-3.5 animate-spin text-[var(--cd-accent-text)]" />
          <span>正在合成配音</span>
          <span v-if="props.elapsedSec" class="cd-tabular text-[var(--cd-accent-text)]">· {{ props.elapsedSec }}s</span>
        </div>
      </div>
    </div>
  </div>
</template>
