<script setup lang="ts">
import {
  BoxSelect,
  FileText,
  Film,
  FolderKanban,
  GitBranch,
  Hand,
  Image as ImageIcon,
  LayoutGrid,
  Magnet,
  Map as MapIcon,
  Maximize2,
  MousePointer2,
  Redo2,
  Search,
  Undo2,
} from 'lucide-vue-next';
import { onMounted, onUnmounted, ref } from 'vue';
import type { CanvasFreeformRole } from '../../stores/canvas.store.js';

export type CanvasPointerTool = 'move' | 'hand' | 'select';

const ZOOM_PRESETS = [0.5, 0.75, 1, 1.25, 1.5] as const;

const props = defineProps<{
  pointerTool: CanvasPointerTool;
  zoomPercent: number;
  showMinimap: boolean;
  snapToGrid: boolean;
  showEdges: boolean;
  hasNodes: boolean;
  canUndoArrange: boolean;
  canUndo: boolean;
  canRedo: boolean;
}>();

const emit = defineEmits<{
  (e: 'add-node', role: CanvasFreeformRole): void;
  (e: 'update:pointerTool', tool: CanvasPointerTool): void;
  (e: 'undo'): void;
  (e: 'redo'): void;
  (e: 'open-search'): void;
  (e: 'arrange'): void;
  (e: 'undo-arrange'): void;
  (e: 'toggle-minimap'): void;
  (e: 'toggle-snap'): void;
  (e: 'toggle-edges'): void;
  (e: 'fit-view'): void;
  (e: 'zoom-to', zoom: number): void;
}>();

const zoomMenuOpen = ref(false);

function applyZoomPreset(zoom: number): void {
  zoomMenuOpen.value = false;
  emit('zoom-to', zoom);
}

/** 悬停缩放百分比滚轮按 5% 精细步进微调 */
function onZoomWheel(event: WheelEvent): void {
  if (!event.deltaY) return;
  const step = event.deltaY < 0 ? 5 : -5;
  const next = Math.min(2, Math.max(0.2, (props.zoomPercent + step) / 100));
  emit('zoom-to', Number(next.toFixed(2)));
}

function handleDocumentClick(): void {
  if (zoomMenuOpen.value) zoomMenuOpen.value = false;
}

onMounted(() => {
  document.addEventListener('click', handleDocumentClick);
});

onUnmounted(() => {
  document.removeEventListener('click', handleDocumentClick);
});
</script>

<template>
  <div
    class="pointer-events-none absolute bottom-4 left-1/2 z-20 -translate-x-1/2"
    @pointerdown.stop
    @mousedown.stop
    @click.stop
    @dblclick.stop
  >
    <div
      class="cd-glass-popover pointer-events-auto flex items-center gap-1 rounded-2xl border border-[var(--cd-border-strong)] bg-[var(--cd-header-bg)] px-2 py-1.5 shadow-[var(--cd-shadow-panel),var(--cd-inset-highlight)]"
    >
      <!-- 节点创作快捷组 -->
      <div class="flex items-center gap-0.5">
        <button
          type="button"
          class="cd-btn cd-btn-ghost !h-8 !rounded-xl !px-2.5 !text-[12.5px]"
          title="新建文本提示词卡"
          @click="emit('add-node', 'text')"
        >
          <FileText class="h-3.5 w-3.5 text-amber-400" />
          <span>文本</span>
        </button>
        <button
          type="button"
          class="cd-btn cd-btn-ghost !h-8 !rounded-xl !px-2.5 !text-[12.5px]"
          title="新建 AI 生图节点"
          @click="emit('add-node', 'image')"
        >
          <ImageIcon class="h-3.5 w-3.5 text-sky-400" />
          <span>生图</span>
        </button>
        <button
          type="button"
          class="cd-btn cd-btn-ghost !h-8 !rounded-xl !px-2.5 !text-[12.5px]"
          title="新建 AI 视频节点"
          @click="emit('add-node', 'video')"
        >
          <Film class="h-3.5 w-3.5 text-violet-400" />
          <span>视频</span>
        </button>
        <button
          type="button"
          class="flex h-8 w-8 items-center justify-center rounded-xl text-[var(--cd-text-secondary)] transition hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]"
          title="新建 8 色场次分组"
          @click="emit('add-node', 'group')"
        >
          <FolderKanban class="h-4 w-4 text-slate-400" />
        </button>
      </div>

      <span class="mx-0.5 h-5 w-px bg-[var(--cd-border-strong)]" />

      <!-- 撤销 / 重做 -->
      <div class="flex items-center gap-0.5">
        <button
          type="button"
          class="flex h-8 w-8 items-center justify-center rounded-xl text-[var(--cd-text-secondary)] transition hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)] disabled:cursor-not-allowed disabled:opacity-35"
          :disabled="!props.canUndo"
          title="撤销 (⌘Z)"
          @click="emit('undo')"
        >
          <Undo2 class="h-4 w-4" />
        </button>
        <button
          type="button"
          class="flex h-8 w-8 items-center justify-center rounded-xl text-[var(--cd-text-secondary)] transition hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)] disabled:cursor-not-allowed disabled:opacity-35"
          :disabled="!props.canRedo"
          title="重做 (⇧⌘Z)"
          @click="emit('redo')"
        >
          <Redo2 class="h-4 w-4" />
        </button>
      </div>

      <span class="mx-0.5 h-5 w-px bg-[var(--cd-border-strong)]" />

      <!-- 指针三模切换：移动 / 抓手 / 框选 -->
      <div class="flex items-center gap-0.5">
        <button
          type="button"
          class="flex h-8 w-8 items-center justify-center rounded-xl border transition"
          :class="
            props.pointerTool === 'move'
              ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]'
              : 'border-transparent text-[var(--cd-text-secondary)] hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]'
          "
          title="选择 / 移动模式 (V)"
          @click="emit('update:pointerTool', 'move')"
        >
          <MousePointer2 class="h-4 w-4" />
        </button>
        <button
          type="button"
          class="flex h-8 w-8 items-center justify-center rounded-xl border transition"
          :class="
            props.pointerTool === 'hand'
              ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]'
              : 'border-transparent text-[var(--cd-text-secondary)] hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]'
          "
          title="抓手平移模式 (H 或按住 Space)"
          @click="emit('update:pointerTool', 'hand')"
        >
          <Hand class="h-4 w-4" />
        </button>
        <button
          type="button"
          class="flex h-8 w-8 items-center justify-center rounded-xl border transition"
          :class="
            props.pointerTool === 'select'
              ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]'
              : 'border-transparent text-[var(--cd-text-secondary)] hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]'
          "
          title="框选多节点模式 (S)"
          @click="emit('update:pointerTool', 'select')"
        >
          <BoxSelect class="h-4 w-4" />
        </button>
      </div>

      <span class="mx-0.5 h-5 w-px bg-[var(--cd-border-strong)]" />

      <!-- 搜索 / 智能整理 + 撤销整理胶囊 / 小地图 / 吸附 / 连线 / 适应视口 -->
      <div class="flex items-center gap-0.5">
        <button
          type="button"
          class="flex h-8 w-8 items-center justify-center rounded-xl text-[var(--cd-text-secondary)] transition hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]"
          title="搜索并聚焦节点 (⌘K / ⌘F)"
          @click="emit('open-search')"
        >
          <Search class="h-4 w-4" />
        </button>

        <div class="relative flex items-center">
          <button
            type="button"
            class="flex h-8 w-8 items-center justify-center rounded-xl text-[var(--cd-text-secondary)] transition hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)] disabled:cursor-not-allowed disabled:opacity-35"
            :disabled="!props.hasNodes"
            title="智能整理画布（按尺寸与拓扑连通分量排布）"
            @click="emit('arrange')"
          >
            <LayoutGrid class="h-4 w-4" />
          </button>

          <button
            v-if="props.canUndoArrange"
            type="button"
            class="cd-glass-popover absolute bottom-11 left-1/2 flex -translate-x-1/2 items-center gap-1 whitespace-nowrap rounded-full border border-[var(--cd-accent-border)] bg-[var(--cd-overlay-bg)] px-2.5 py-1 text-[11.5px] font-semibold text-[var(--cd-accent-text)] shadow-[var(--cd-shadow-card)] transition hover:bg-[var(--cd-accent-muted)]"
            title="恢复智能整理前的节点位置"
            @click="emit('undo-arrange')"
          >
            <Undo2 class="h-3 w-3" />撤销整理
          </button>
        </div>

        <button
          type="button"
          class="flex h-8 w-8 items-center justify-center rounded-xl border transition"
          :class="
            props.showMinimap
              ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]'
              : 'border-transparent text-[var(--cd-text-secondary)] hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]'
          "
          :title="props.showMinimap ? '隐藏小地图' : '显示画布小地图'"
          @click="emit('toggle-minimap')"
        >
          <MapIcon class="h-4 w-4" />
        </button>

        <button
          type="button"
          class="flex h-8 w-8 items-center justify-center rounded-xl border transition"
          :class="
            props.snapToGrid
              ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]'
              : 'border-transparent text-[var(--cd-text-secondary)] hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]'
          "
          :title="props.snapToGrid ? '关闭 16px 网格吸附' : '开启 16px 网格吸附'"
          @click="emit('toggle-snap')"
        >
          <Magnet class="h-4 w-4" />
        </button>

        <button
          type="button"
          class="flex h-8 w-8 items-center justify-center rounded-xl border transition"
          :class="
            !props.showEdges
              ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]'
              : 'border-transparent text-[var(--cd-text-secondary)] hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]'
          "
          :title="props.showEdges ? '临时隐藏连线' : '恢复显示连线'"
          @click="emit('toggle-edges')"
        >
          <GitBranch class="h-4 w-4" />
        </button>

        <button
          type="button"
          class="flex h-8 w-8 items-center justify-center rounded-xl text-[var(--cd-text-secondary)] transition hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]"
          title="适应画布视口"
          @click="emit('fit-view')"
        >
          <Maximize2 class="h-4 w-4" />
        </button>
      </div>

      <span class="mx-0.5 h-5 w-px bg-[var(--cd-border-strong)]" />

      <!-- 缩放百分比直选（悬停滚轮 5% 精细微调） -->
      <div class="relative">
        <button
          type="button"
          class="cd-tabular flex h-8 min-w-[52px] items-center justify-center rounded-xl px-2 font-mono text-[12.5px] font-semibold text-[var(--cd-text-primary)] transition hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-accent-text)]"
          title="点击选择缩放比例，悬停滚轮可 5% 精细微调"
          @click="zoomMenuOpen = !zoomMenuOpen"
          @wheel.stop.prevent="onZoomWheel"
        >
          {{ props.zoomPercent }}%
        </button>

        <div
          v-if="zoomMenuOpen"
          class="cd-glass-popover absolute bottom-11 right-0 flex min-w-[104px] flex-col gap-0.5 rounded-xl border border-[var(--cd-border-strong)] bg-[var(--cd-overlay-bg)] p-1 shadow-[var(--cd-shadow-panel)]"
        >
          <button
            v-for="preset in ZOOM_PRESETS"
            :key="preset"
            type="button"
            class="rounded-lg px-2.5 py-1.5 text-left font-mono text-[12.5px] text-[var(--cd-text-secondary)] transition hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]"
            @click="applyZoomPreset(preset)"
          >
            {{ Math.round(preset * 100) }}%
          </button>
          <div class="my-0.5 h-px bg-[var(--cd-border)]" />
          <button
            type="button"
            class="rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-[var(--cd-text-secondary)] transition hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]"
            @click="zoomMenuOpen = false; emit('fit-view')"
          >
            适合屏幕
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
