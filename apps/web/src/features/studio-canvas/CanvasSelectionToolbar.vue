<script setup lang="ts">
import {
  Columns3,
  CopyPlus,
  FolderOutput,
  FolderPlus,
  LayoutGrid,
  Rows3,
  Sparkles,
  Trash2,
} from 'lucide-vue-next';
import { computed } from 'vue';
import { CANVAS_GROUP_PALETTE } from './canvas-graph-builder.js';
import type { CanvasRect, SelectionAlignMode } from './canvas-layout.js';

const props = defineProps<{
  visible: boolean;
  selectedCount: number;
  canAlign: boolean;
  hasGroup: boolean;
  activeGroupColor: string;
  bounds: CanvasRect | null;
  viewport: { x: number; y: number; zoom: number };
  canvasSize: { width: number; height: number };
}>();

const emit = defineEmits<{
  (e: 'set-group-color', color: string): void;
  (e: 'align-selection', mode: SelectionAlignMode): void;
  (e: 'duplicate'): void;
  (e: 'group'): void;
  (e: 'ungroup'): void;
  (e: 'ask-director'): void;
  (e: 'delete'): void;
}>();

const barStyle = computed(() => {
  if (!props.bounds) return {};
  const { x, y, zoom } = props.viewport;
  const rawLeft = x + (props.bounds.x + props.bounds.width / 2) * zoom;
  const rawTop = y + props.bounds.y * zoom - 14;
  const maxW = props.canvasSize.width > 0 ? props.canvasSize.width : 1000;
  const clampedLeft = Math.max(210, Math.min(maxW - 210, rawLeft));
  const clampedTop = Math.max(58, rawTop);
  return {
    left: `${Math.round(clampedLeft)}px`,
    top: `${Math.round(clampedTop)}px`,
  };
});
</script>

<template>
  <div
    v-if="props.visible && props.bounds"
    class="cd-glass-popover absolute z-20 inline-flex -translate-x-1/2 -translate-y-full items-center gap-1 whitespace-nowrap rounded-xl border border-[var(--cd-accent-border)] bg-[var(--cd-overlay-bg)] px-2 py-1.5 shadow-[var(--cd-shadow-panel)]"
    :style="barStyle"
    @pointerdown.stop
    @mousedown.stop
    @click.stop
    @dblclick.stop
    @contextmenu.stop
  >
    <span class="rounded-full bg-[var(--cd-accent-muted)] px-2 py-0.5 text-[11.5px] font-semibold text-[var(--cd-accent-text)]">
      已选 {{ props.selectedCount }}
    </span>

    <!-- 选中分组时展示 8 色换色圆点 -->
    <template v-if="props.hasGroup">
      <div class="flex items-center gap-1 px-1">
        <button
          v-for="c in CANVAS_GROUP_PALETTE"
          :key="c.value"
          type="button"
          class="h-3.5 w-3.5 rounded-full border border-white/35 transition hover:scale-125"
          :class="props.activeGroupColor === c.value ? 'ring-2 ring-[var(--cd-text-primary)] ring-offset-1 ring-offset-[var(--cd-bg-card)]' : ''"
          :style="{ backgroundColor: c.value }"
          :title="`分组主题色：${c.label}`"
          @click="emit('set-group-color', c.value)"
        />
      </div>
      <span class="mx-0.5 h-4 w-px bg-[var(--cd-border-strong)]" />
    </template>

    <!-- 多节点对齐 -->
    <template v-if="props.canAlign">
      <button
        type="button"
        class="cd-btn cd-btn-ghost !h-7 !rounded-lg !px-2 !text-[12px]"
        title="水平整齐排列"
        @click="emit('align-selection', 'horizontal')"
      >
        <Columns3 class="h-3.5 w-3.5" />水平
      </button>
      <button
        type="button"
        class="cd-btn cd-btn-ghost !h-7 !rounded-lg !px-2 !text-[12px]"
        title="垂直整齐排列"
        @click="emit('align-selection', 'vertical')"
      >
        <Rows3 class="h-3.5 w-3.5" />垂直
      </button>
      <button
        type="button"
        class="cd-btn cd-btn-ghost !h-7 !rounded-lg !px-2 !text-[12px]"
        title="宫格均衡排列"
        @click="emit('align-selection', 'grid')"
      >
        <LayoutGrid class="h-3.5 w-3.5" />宫格
      </button>
      <span class="mx-0.5 h-4 w-px bg-[var(--cd-border-strong)]" />
    </template>

    <button
      type="button"
      class="cd-btn cd-btn-ghost !h-7 !rounded-lg !px-2 !text-[12px]"
      title="创建副本 (⌘D)"
      @click="emit('duplicate')"
    >
      <CopyPlus class="h-3.5 w-3.5" />副本
    </button>

    <button
      type="button"
      class="cd-btn cd-btn-ghost !h-7 !rounded-lg !px-2 !text-[12px]"
      title="将选中节点打为一个场次分组"
      @click="emit('group')"
    >
      <FolderPlus class="h-3.5 w-3.5" />打组
    </button>

    <button
      v-if="props.hasGroup"
      type="button"
      class="cd-btn cd-btn-ghost !h-7 !rounded-lg !px-2 !text-[12px]"
      title="解散分组（保留内部节点）"
      @click="emit('ungroup')"
    >
      <FolderOutput class="h-3.5 w-3.5" />解组
    </button>

    <span class="mx-0.5 h-4 w-px bg-[var(--cd-border-strong)]" />

    <!-- 紫色渐变「问总导演」核心入口 -->
    <button
      type="button"
      class="inline-flex h-7 items-center gap-1 rounded-lg border border-violet-400/50 bg-gradient-to-br from-indigo-600 via-violet-600 to-purple-500 px-2.5 text-[12px] font-semibold text-white shadow-[0_2px_12px_rgba(124,58,237,0.4)] transition hover:-translate-y-0.5 hover:brightness-110"
      title="把选中节点名称与提示词带入 AI 总导演对话并自动展开抽屉"
      @click="emit('ask-director')"
    >
      <Sparkles class="h-3.5 w-3.5" />问总导演
    </button>

    <button
      type="button"
      class="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[12px] font-medium text-[var(--cd-text-secondary)] transition hover:bg-[var(--cd-danger-bg)] hover:text-[var(--cd-danger)]"
      title="删除选中节点 (Delete)"
      @click="emit('delete')"
    >
      <Trash2 class="h-3.5 w-3.5" />删除
    </button>
  </div>
</template>
