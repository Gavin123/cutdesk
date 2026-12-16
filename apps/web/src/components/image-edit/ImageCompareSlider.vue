<script setup lang="ts">
import { ArrowLeftRight, Columns2, SlidersHorizontal } from 'lucide-vue-next';
import { ref } from 'vue';

const props = withDefaults(
  defineProps<{
    beforeUrl: string;
    afterUrl: string;
    beforeLabel?: string;
    afterLabel?: string;
  }>(),
  {
    beforeLabel: '原图',
    afterLabel: '新图结果',
  },
);

type CompareMode = 'slider' | 'side_by_side';
const mode = ref<CompareMode>('slider');
const splitPct = ref(50);
const containerRef = ref<HTMLElement | null>(null);
const dragging = ref(false);
let activePointerId: number | null = null;

function updateSplitFromClientX(clientX: number): void {
  const el = containerRef.value;
  if (!el) return;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0) return;
  const pct = ((clientX - rect.left) / rect.width) * 100;
  splitPct.value = Math.max(2, Math.min(98, pct));
}

function handlePointerDown(evt: PointerEvent): void {
  const el = containerRef.value;
  if (!el) return;
  el.setPointerCapture(evt.pointerId);
  activePointerId = evt.pointerId;
  dragging.value = true;
  updateSplitFromClientX(evt.clientX);
}

function handlePointerMove(evt: PointerEvent): void {
  if (!dragging.value || activePointerId !== evt.pointerId) return;
  updateSplitFromClientX(evt.clientX);
}

function handlePointerUp(evt: PointerEvent): void {
  if (activePointerId !== evt.pointerId) return;
  const el = containerRef.value;
  if (el && el.hasPointerCapture(evt.pointerId)) {
    el.releasePointerCapture(evt.pointerId);
  }
  dragging.value = false;
  activePointerId = null;
}
</script>

<template>
  <div class="relative flex h-full w-full flex-col overflow-hidden bg-[#06080f]">
    <!-- 顶部对比视图切换条 -->
    <div class="pointer-events-none absolute inset-x-3 top-3 z-20 flex items-center justify-center">
      <div class="cd-glass-popover pointer-events-auto flex items-center gap-1 rounded-2xl border border-white/15 bg-black/65 p-1 text-white shadow-xl">
        <button
          type="button"
          class="inline-flex h-7 items-center gap-1.5 rounded-xl px-2.5 text-[12px] font-medium transition"
          :class="mode === 'slider' ? 'bg-indigo-500 text-white shadow' : 'text-white/75 hover:text-white'"
          @click="mode = 'slider'"
        >
          <SlidersHorizontal class="h-3.5 w-3.5" /><span>滑块对比</span>
        </button>
        <button
          type="button"
          class="inline-flex h-7 items-center gap-1.5 rounded-xl px-2.5 text-[12px] font-medium transition"
          :class="mode === 'side_by_side' ? 'bg-indigo-500 text-white shadow' : 'text-white/75 hover:text-white'"
          @click="mode = 'side_by_side'"
        >
          <Columns2 class="h-3.5 w-3.5" /><span>并排双图</span>
        </button>
      </div>
    </div>

    <!-- 左右滑块对比模式 -->
    <div v-if="mode === 'slider'" class="flex min-h-0 flex-1 items-center justify-center p-4 pt-14">
      <div
        ref="containerRef"
        class="relative h-full w-full max-w-5xl cursor-ew-resize touch-none select-none overflow-hidden rounded-2xl border border-white/15 bg-[#0a0d16] shadow-2xl"
        @pointerdown="handlePointerDown"
        @pointermove="handlePointerMove"
        @pointerup="handlePointerUp"
        @pointercancel="handlePointerUp"
      >
        <!-- 右侧底图：新图结果 -->
        <img :src="props.afterUrl" :alt="props.afterLabel" draggable="false" class="pointer-events-none absolute inset-0 h-full w-full object-contain" />

        <!-- 左侧裁切层：原图 -->
        <img
          :src="props.beforeUrl"
          :alt="props.beforeLabel"
          draggable="false"
          class="pointer-events-none absolute inset-0 h-full w-full object-contain"
          :style="{ clipPath: `inset(0 ${100 - splitPct}% 0 0)` }"
        />

        <!-- 居中发光分割线与圆形 ⇄ 手柄 -->
        <div
          class="pointer-events-none absolute inset-y-0 z-10 w-0.5 -translate-x-1/2 bg-gradient-to-b from-indigo-300 via-white to-indigo-300 shadow-[0_0_16px_rgba(129,140,248,0.95)]"
          :style="{ left: `${splitPct}%` }"
        >
          <div
            class="absolute left-1/2 top-1/2 flex h-10 w-10 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-2 border-white/90 bg-indigo-600/90 text-white shadow-[0_0_24px_rgba(99,102,241,0.8)] backdrop-blur-md transition-transform"
            :class="dragging ? 'scale-110' : ''"
          >
            <ArrowLeftRight class="h-4 w-4" />
          </div>
        </div>

        <!-- 四角毛玻璃版本角标 -->
        <span class="cd-glass-popover pointer-events-none absolute left-3 top-3 z-10 rounded-full border border-white/18 bg-black/60 px-3 py-1 text-[12px] font-medium text-white/90">
          {{ props.beforeLabel }}
        </span>
        <span class="cd-glass-popover pointer-events-none absolute right-3 top-3 z-10 max-w-[55%] truncate rounded-full border border-indigo-400/45 bg-indigo-950/75 px-3 py-1 text-[12px] font-semibold text-indigo-200">
          {{ props.afterLabel }}
        </span>
        <span class="cd-glass-popover pointer-events-none absolute bottom-3 left-3 z-10 rounded-full border border-white/12 bg-black/50 px-2.5 py-0.5 font-mono text-[11px] text-white/65">
          BEFORE · 拖动分割线对比
        </span>
        <span class="cd-glass-popover pointer-events-none absolute bottom-3 right-3 z-10 rounded-full border border-indigo-400/25 bg-black/50 px-2.5 py-0.5 font-mono text-[11px] text-indigo-200/85">
          AFTER · {{ Math.round(100 - splitPct) }}%
        </span>
      </div>
    </div>

    <!-- 并排双图模式 -->
    <div v-else class="grid min-h-0 flex-1 grid-cols-1 gap-3 p-4 pt-14 md:grid-cols-2">
      <div class="relative flex min-h-0 items-center justify-center overflow-hidden rounded-2xl border border-white/15 bg-[#0a0d16] p-2">
        <img :src="props.beforeUrl" :alt="props.beforeLabel" class="max-h-full max-w-full object-contain" />
        <span class="cd-glass-popover absolute left-3 top-3 rounded-full border border-white/18 bg-black/65 px-3 py-1 text-[12px] font-medium text-white/90">
          {{ props.beforeLabel }}
        </span>
      </div>
      <div class="relative flex min-h-0 items-center justify-center overflow-hidden rounded-2xl border border-indigo-400/35 bg-[#0a0d16] p-2">
        <img :src="props.afterUrl" :alt="props.afterLabel" class="max-h-full max-w-full object-contain" />
        <span class="cd-glass-popover absolute left-3 top-3 max-w-[85%] truncate rounded-full border border-indigo-400/45 bg-indigo-950/75 px-3 py-1 text-[12px] font-semibold text-indigo-200">
          {{ props.afterLabel }}
        </span>
      </div>
    </div>
  </div>
</template>
