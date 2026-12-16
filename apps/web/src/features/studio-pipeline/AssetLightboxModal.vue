<script setup lang="ts">
import type { AssetType } from '@cutdesk/shared';
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  ImageOff,
  PanelRightClose,
  PanelRightOpen,
  Sparkles,
  Wand2,
  X,
} from 'lucide-vue-next';
import { computed, onUnmounted, ref, watch } from 'vue';
import { useSystemStore } from '../../stores/system.store.js';

export interface AssetLightboxItem {
  key: string;
  title: string;
  subtitle: string;
  badge?: string;
  assetType: AssetType;
  semanticTag: string;
  prompt: string;
  aspectRatio: string;
  thumbUrl: string | null;
  originalUrl: string | null;
  mediaId?: string | null;
  slot: 'asset_portrait' | 'wardrobe';
  wardrobeId?: string;
}

const props = defineProps<{
  open: boolean;
  items: AssetLightboxItem[];
  activeIndex: number;
  regenerating?: boolean;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'update:activeIndex', index: number): void;
  (e: 'regenerate', item: AssetLightboxItem): void;
  (e: 'edit', item: AssetLightboxItem): void;
}>();

const system = useSystemStore();
const inspectorOpen = ref(true);

const safeIndex = computed(() =>
  props.items.length === 0 ? 0 : Math.max(0, Math.min(props.activeIndex, props.items.length - 1)),
);
const currentItem = computed(() => props.items[safeIndex.value] ?? null);
const canPrev = computed(() => safeIndex.value > 0);
const canNext = computed(() => safeIndex.value < props.items.length - 1);

function step(delta: -1 | 1): void {
  const next = safeIndex.value + delta;
  if (next >= 0 && next < props.items.length) emit('update:activeIndex', next);
}

async function copyPrompt(): Promise<void> {
  const text = currentItem.value?.prompt.trim();
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    system.pushToast('已复制设定提示词', 'success', 1600);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '复制提示词失败', 'error', 2400);
  }
}

function handleKeydown(e: KeyboardEvent): void {
  if (!props.open) return;
  if (e.key === 'Escape') emit('close');
  else if (e.key === 'ArrowLeft') step(-1);
  else if (e.key === 'ArrowRight') step(1);
}

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) window.addEventListener('keydown', handleKeydown);
    else window.removeEventListener('keydown', handleKeydown);
  },
  { immediate: true },
);

onUnmounted(() => {
  window.removeEventListener('keydown', handleKeydown);
});
</script>

<template>
  <Teleport to="body">
    <Transition name="cd-modal">
      <div
        v-if="open && currentItem"
        class="fixed inset-0 z-50 flex flex-col bg-black/88 text-white backdrop-blur-xl"
        @click.self="emit('close')"
      >
        <!-- 顶部毛玻璃信息条 -->
        <header class="cd-glass-popover flex h-14 shrink-0 items-center justify-between gap-3 border-b border-white/10 bg-black/45 px-5">
          <div class="flex min-w-0 items-center gap-2.5">
            <span v-if="currentItem.badge" class="rounded-full bg-[var(--cd-accent)]/90 px-2.5 py-0.5 text-[12px] font-semibold text-white">
              {{ currentItem.badge }}
            </span>
            <span class="truncate text-[15px] font-semibold tracking-tight">{{ currentItem.title }}</span>
            <span class="rounded-md bg-white/10 px-2 py-0.5 font-mono text-[12px] text-white/80">
              {{ currentItem.assetType === 'character' ? '@' : '#' }}{{ currentItem.semanticTag }}
            </span>
            <span class="font-mono text-[12px] tabular-nums text-white/55">{{ safeIndex + 1 }} / {{ items.length }}</span>
          </div>

          <div class="flex items-center gap-2">
            <button type="button" class="inline-flex h-9 items-center gap-1.5 rounded-xl border border-white/15 bg-white/8 px-3 text-[12.5px] font-medium text-white/90 transition hover:bg-white/16" @click="inspectorOpen = !inspectorOpen">
              <PanelRightClose v-if="inspectorOpen" class="h-4 w-4" />
              <PanelRightOpen v-else class="h-4 w-4" />
              <span>{{ inspectorOpen ? '收起设定' : '查看设定' }}</span>
            </button>
            <button type="button" class="flex h-9 w-9 items-center justify-center rounded-xl border border-white/15 bg-white/8 text-white/90 transition hover:bg-white/18" title="关闭灯箱 (Esc)" @click="emit('close')">
              <X class="h-4 w-4" />
            </button>
          </div>
        </header>

        <!-- 中央审图画布 + 右侧可展开设定面板 -->
        <div class="flex min-h-0 flex-1 overflow-hidden">
          <div class="relative flex min-w-0 flex-1 items-center justify-center p-6" @click.self="emit('close')">
            <button
              v-if="items.length > 1"
              type="button"
              class="cd-glass-popover absolute left-5 z-10 flex h-11 w-11 items-center justify-center rounded-full border border-white/15 bg-black/50 text-white transition hover:border-white/35 hover:bg-black/75 disabled:opacity-25"
              :disabled="!canPrev"
              title="上一张 (←)"
              @click="step(-1)"
            >
              <ChevronLeft class="h-5 w-5" />
            </button>

            <div class="relative flex max-h-full max-w-full items-center justify-center overflow-hidden rounded-2xl border border-white/15 shadow-2xl" :class="currentItem.assetType === 'scene' ? 'bg-black/70' : 'cd-portrait-stage p-3'">
              <img v-if="currentItem.originalUrl" :src="currentItem.originalUrl" :alt="currentItem.title" class="max-h-[72vh] max-w-[78vw] rounded-xl object-contain" />
              <div v-else class="flex h-72 w-96 flex-col items-center justify-center gap-2 text-slate-500">
                <ImageOff class="h-9 w-9 opacity-60" /><span class="text-[13.5px]">当前槽位尚未出图</span>
              </div>
            </div>

            <button
              v-if="items.length > 1"
              type="button"
              class="cd-glass-popover absolute right-5 z-10 flex h-11 w-11 items-center justify-center rounded-full border border-white/15 bg-black/50 text-white transition hover:border-white/35 hover:bg-black/75 disabled:opacity-25"
              :disabled="!canNext"
              title="下一张 (→)"
              @click="step(1)"
            >
              <ChevronRight class="h-5 w-5" />
            </button>
          </div>

          <aside v-if="inspectorOpen" class="cd-glass-popover flex w-80 shrink-0 flex-col justify-between gap-4 border-l border-white/10 bg-[#0d1019]/85 p-5">
            <div class="min-h-0 space-y-4 overflow-y-auto">
              <div>
                <p class="text-[12px] font-medium text-white/50">当前审图槽位</p>
                <p class="mt-1 text-[15px] font-semibold text-white">{{ currentItem.title }}</p>
                <p class="mt-1 text-[12.5px] leading-relaxed text-white/65">{{ currentItem.subtitle }}</p>
              </div>

              <div class="grid grid-cols-2 gap-2.5">
                <div class="rounded-xl border border-white/10 bg-white/5 px-3 py-2">
                  <div class="text-[11.5px] text-white/50">语义标签</div>
                  <div class="mt-0.5 truncate font-mono text-[13px] font-medium text-indigo-300">
                    {{ currentItem.assetType === 'character' ? '@' : '#' }}{{ currentItem.semanticTag }}
                  </div>
                </div>
                <div class="rounded-xl border border-white/10 bg-white/5 px-3 py-2">
                  <div class="text-[11.5px] text-white/50">目标画幅</div>
                  <div class="mt-0.5 font-mono text-[13px] font-medium text-white/90">{{ currentItem.aspectRatio }}</div>
                </div>
              </div>

              <div class="space-y-1.5">
                <div class="flex items-center justify-between">
                  <span class="text-[12px] font-medium text-white/55">生成提示词（Prompt）</span>
                  <button v-if="currentItem.prompt" type="button" class="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[12px] text-indigo-300 transition hover:bg-white/10" @click="copyPrompt">
                    <Copy class="h-3 w-3" /><span>复制</span>
                  </button>
                </div>
                <div class="max-h-56 overflow-y-auto rounded-xl border border-white/10 bg-black/35 p-3 text-[13px] leading-relaxed text-white/85">
                  {{ currentItem.prompt || '暂无详细提示词，将按资产基础设定生成。' }}
                </div>
              </div>
            </div>

            <div class="space-y-2">
              <button
                v-if="currentItem.originalUrl"
                type="button"
                class="cd-btn !h-10 w-full justify-center !border-indigo-400/45 !bg-indigo-500/20 !text-indigo-200 hover:!bg-indigo-500/30"
                @click="emit('edit', currentItem)"
              >
                <Wand2 class="h-4 w-4" /><span>AI 精修此图</span>
              </button>
              <button type="button" class="cd-btn cd-btn-primary !h-10 w-full justify-center" :disabled="regenerating" @click="emit('regenerate', currentItem)">
                <Sparkles class="h-4 w-4" /><span>{{ regenerating ? '派发重绘中...' : '以此设定重新生成' }}</span>
              </button>
            </div>
          </aside>
        </div>

        <!-- 底部居中胶片缩略图条 -->
        <footer v-if="items.length > 0" class="flex shrink-0 justify-center px-6 pb-4 pt-2">
          <div class="cd-glass-popover flex max-w-full items-center gap-2.5 overflow-x-auto rounded-2xl border border-white/15 bg-black/55 px-3.5 py-2.5">
            <button
              v-for="(item, idx) in items"
              :key="item.key"
              type="button"
              class="group relative flex h-14 w-12 shrink-0 flex-col overflow-hidden rounded-xl border transition-all duration-200"
              :class="[
                item.assetType === 'scene' ? '!w-20 bg-black/70' : 'cd-portrait-stage',
                idx === safeIndex ? 'scale-105 border-indigo-400 ring-2 ring-[var(--cd-accent)] shadow-[var(--cd-accent-glow)]' : 'border-white/15 opacity-70 hover:opacity-100',
              ]"
              :title="item.title"
              @click="emit('update:activeIndex', idx)"
            >
              <img v-if="item.thumbUrl" :src="item.thumbUrl" :alt="item.title" class="h-full w-full" :class="item.assetType === 'scene' ? 'object-cover' : 'object-contain'" />
              <div v-else class="flex h-full w-full items-center justify-center text-[11px] text-slate-500">待图</div>
              <span class="absolute inset-x-0 bottom-0 truncate bg-black/65 px-1 py-0.5 text-center text-[10px] text-white/90">
                {{ item.badge ?? item.title }}
              </span>
            </button>
          </div>
        </footer>
      </div>
    </Transition>
  </Teleport>
</template>
