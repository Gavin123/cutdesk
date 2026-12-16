<script setup lang="ts">
import { Brush, Eraser, Eye, EyeOff, Hand, Trash2, Undo2 } from 'lucide-vue-next';
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import {
  exportBinaryMaskPng,
  renderMaskOverlay,
  type MaskStroke,
  type NormalizedPoint,
} from './mask-canvas-renderer.js';

type ToolMode = 'view' | 'brush' | 'eraser';

const props = defineProps<{
  imageUrl: string;
  alt?: string;
  disabled?: boolean;
}>();

const emit = defineEmits<{ (e: 'mask-change', hasMask: boolean): void }>();

const stageRef = ref<HTMLElement | null>(null);
const canvasRef = ref<HTMLCanvasElement | null>(null);

const tool = ref<ToolMode>('brush');
const brushSize = ref(34);
const showMask = ref(true);
const strokes = ref<MaskStroke[]>([]);
const naturalSize = ref({ width: 0, height: 0 });
const displayRect = ref({ width: 0, height: 0 });
const cursorPos = ref({ x: 0, y: 0, visible: false });

let activeStroke: MaskStroke | null = null;
let drawingPointerId: number | null = null;
let resizeObserver: ResizeObserver | null = null;

const hasMask = computed(() => strokes.value.some((s) => s.mode === 'brush' && s.points.length > 0));
const canDraw = computed(() => !props.disabled && tool.value !== 'view' && displayRect.value.width > 0);

watch(hasMask, (val) => emit('mask-change', val));

function redraw(): void {
  if (canvasRef.value) renderMaskOverlay(canvasRef.value, strokes.value, showMask.value);
}

/** 按 object-contain 计算图像实际渲染尺寸并同步覆盖层画布分辨率 */
function syncCanvasGeometry(): void {
  const stage = stageRef.value;
  const { width: nw, height: nh } = naturalSize.value;
  if (!stage || nw <= 0 || nh <= 0) return;

  const availW = Math.max(1, stage.clientWidth - 24);
  const availH = Math.max(1, stage.clientHeight - 24);
  const scale = Math.min(availW / nw, availH / nh);
  const width = Math.max(1, Math.round(nw * scale));
  const height = Math.max(1, Math.round(nh * scale));
  displayRect.value = { width, height };

  const canvas = canvasRef.value;
  if (!canvas) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  redraw();
}

watch(showMask, redraw);
watch(() => props.imageUrl, () => {
  naturalSize.value = { width: 0, height: 0 };
  displayRect.value = { width: 0, height: 0 };
});

function handleImageLoad(evt: Event): void {
  const img = evt.target as HTMLImageElement;
  naturalSize.value = { width: img.naturalWidth, height: img.naturalHeight };
  syncCanvasGeometry();
}

function readPoint(evt: PointerEvent): NormalizedPoint | null {
  const canvas = canvasRef.value;
  if (!canvas) return null;
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  return {
    x: Math.max(0, Math.min(1, (evt.clientX - rect.left) / rect.width)),
    y: Math.max(0, Math.min(1, (evt.clientY - rect.top) / rect.height)),
  };
}

function handlePointerDown(evt: PointerEvent): void {
  if (!canDraw.value || evt.button !== 0 || !canvasRef.value) return;
  const pt = readPoint(evt);
  if (!pt) return;
  canvasRef.value.setPointerCapture(evt.pointerId);
  drawingPointerId = evt.pointerId;
  activeStroke = {
    mode: tool.value === 'eraser' ? 'eraser' : 'brush',
    diameterRatio: brushSize.value / Math.max(1, displayRect.value.width),
    points: [pt],
  };
  strokes.value = [...strokes.value, activeStroke];
  if (!showMask.value) showMask.value = true;
  redraw();
}

function handlePointerMove(evt: PointerEvent): void {
  if (canvasRef.value) {
    const rect = canvasRef.value.getBoundingClientRect();
    cursorPos.value = { x: evt.clientX - rect.left, y: evt.clientY - rect.top, visible: canDraw.value };
  }
  if (!activeStroke || drawingPointerId !== evt.pointerId) return;
  const pt = readPoint(evt);
  if (!pt) return;
  activeStroke.points.push(pt);
  redraw();
}

function finishStroke(evt: PointerEvent): void {
  if (drawingPointerId !== evt.pointerId) return;
  if (canvasRef.value?.hasPointerCapture(evt.pointerId)) {
    canvasRef.value.releasePointerCapture(evt.pointerId);
  }
  drawingPointerId = null;
  activeStroke = null;
}

function undoStroke(): void {
  if (strokes.value.length === 0) return;
  strokes.value = strokes.value.slice(0, -1);
  redraw();
}

function clearMask(): void {
  strokes.value = [];
  activeStroke = null;
  drawingPointerId = null;
  redraw();
}

function exportMaskBase64(): string | null {
  if (!hasMask.value) return null;
  return exportBinaryMaskPng(strokes.value, naturalSize.value.width, naturalSize.value.height);
}

onMounted(() => {
  if (stageRef.value && typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(syncCanvasGeometry);
    resizeObserver.observe(stageRef.value);
  }
});

onUnmounted(() => {
  resizeObserver?.disconnect();
  resizeObserver = null;
});

defineExpose({ hasMask, clearMask, undoStroke, exportMaskBase64 });
</script>

<template>
  <div class="relative flex h-full w-full flex-col overflow-hidden bg-[#06080f]">
    <div class="pointer-events-none absolute inset-x-3 top-3 z-20 flex flex-wrap items-center justify-center gap-2">
      <div class="cd-glass-popover pointer-events-auto flex flex-wrap items-center gap-1.5 rounded-2xl border border-white/15 bg-black/65 px-2.5 py-1.5 text-white shadow-xl">
        <div class="flex items-center gap-0.5 rounded-xl bg-white/8 p-0.5">
          <button type="button" class="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[12px] font-medium transition" :class="tool === 'view' ? 'bg-indigo-500 text-white shadow' : 'text-white/75 hover:text-white'" @click="tool = 'view'">
            <Hand class="h-3.5 w-3.5" /><span>浏览</span>
          </button>
          <button type="button" class="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[12px] font-medium transition" :class="tool === 'brush' ? 'bg-fuchsia-600 text-white shadow' : 'text-white/75 hover:text-white'" @click="tool = 'brush'">
            <Brush class="h-3.5 w-3.5" /><span>局部画笔</span>
          </button>
          <button type="button" class="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[12px] font-medium transition" :class="tool === 'eraser' ? 'bg-white/25 text-white shadow' : 'text-white/75 hover:text-white'" @click="tool = 'eraser'">
            <Eraser class="h-3.5 w-3.5" /><span>橡皮</span>
          </button>
        </div>

        <label v-if="tool !== 'view'" class="flex items-center gap-2 px-1.5 text-[12px] text-white/80">
          <span class="hidden sm:inline">笔刷</span>
          <input v-model.number="brushSize" type="range" min="12" max="72" step="2" class="h-1.5 w-20 accent-fuchsia-500" />
          <span class="w-8 font-mono text-[11.5px] tabular-nums text-white/70">{{ brushSize }}px</span>
        </label>

        <span class="h-4 w-px bg-white/15" />

        <button type="button" class="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[12px] text-white/80 transition hover:bg-white/10 disabled:opacity-30" :disabled="strokes.length === 0 || disabled" title="撤销上一笔" @click="undoStroke">
          <Undo2 class="h-3.5 w-3.5" /><span class="hidden md:inline">撤销</span>
        </button>
        <button type="button" class="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[12px] text-white/80 transition hover:bg-white/10 disabled:opacity-30" :disabled="strokes.length === 0 || disabled" title="清空遮罩" @click="clearMask">
          <Trash2 class="h-3.5 w-3.5" /><span class="hidden md:inline">清空</span>
        </button>
        <button type="button" class="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[12px] transition hover:bg-white/10" :class="showMask ? 'text-fuchsia-300' : 'text-white/55'" :title="showMask ? '隐藏遮罩预览' : '显示遮罩预览'" @click="showMask = !showMask">
          <Eye v-if="showMask" class="h-3.5 w-3.5" />
          <EyeOff v-else class="h-3.5 w-3.5" />
        </button>
      </div>
    </div>

    <div ref="stageRef" class="relative flex min-h-0 flex-1 items-center justify-center p-3 pt-14">
      <div class="relative select-none overflow-hidden rounded-xl border border-white/12 bg-[#0b0e17] shadow-2xl" :style="displayRect.width > 0 ? { width: `${displayRect.width}px`, height: `${displayRect.height}px` } : undefined">
        <img :src="imageUrl" :alt="alt ?? '待编辑图像'" draggable="false" class="block h-full w-full object-contain" :class="displayRect.width === 0 ? 'max-h-[62vh] max-w-full' : ''" @load="handleImageLoad" />
        <canvas ref="canvasRef" class="absolute inset-0 h-full w-full touch-none opacity-55" :class="canDraw ? 'cursor-none' : 'pointer-events-none'" @pointerdown="handlePointerDown" @pointermove="handlePointerMove" @pointerup="finishStroke" @pointercancel="finishStroke" @pointerleave="cursorPos.visible = false" />
        <div v-if="cursorPos.visible && canDraw" class="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 rounded-full border-2 shadow" :class="tool === 'eraser' ? 'border-white/90 bg-white/15' : 'border-fuchsia-300 bg-fuchsia-500/25'" :style="{ left: `${cursorPos.x}px`, top: `${cursorPos.y}px`, width: `${brushSize}px`, height: `${brushSize}px` }" />
      </div>
    </div>
  </div>
</template>
