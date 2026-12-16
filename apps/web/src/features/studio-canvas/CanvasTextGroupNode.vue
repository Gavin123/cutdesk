<script setup lang="ts">
import type { CanvasNode } from '@cutdesk/shared';
import { Handle, Position } from '@vue-flow/core';
import {
  Check,
  Film,
  FolderKanban,
  FolderOutput,
  Image as ImageIcon,
  Loader2,
  StickyNote,
  Trash2,
} from 'lucide-vue-next';
import { computed, ref, watch } from 'vue';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useCanvasStore } from '../../stores/canvas.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import { CANVAS_GROUP_PALETTE, readFreeformPayload } from './canvas-graph-builder.js';

const props = defineProps<{
  data: { canvasNode: CanvasNode };
  selected?: boolean;
  highlighted?: boolean;
}>();

const emit = defineEmits<{
  (e: 'spawn-downstream', payload: { sourceNodeId: string; targetRole: 'image' | 'video'; prompt: string }): void;
  (e: 'ungroup', groupId: string): void;
  (e: 'delete-node', nodeId: string): void;
  (e: 'resize-group', payload: { nodeId: string; width: number; height: number }): void;
}>();

const canvas = useCanvasStore();
const system = useSystemStore();

const payload = computed(() => readFreeformPayload(props.data.canvasNode));
const isGroup = computed(() => payload.value.nodeRole === 'group');

const draftTitle = ref(payload.value.title);
const draftPrompt = ref(payload.value.prompt || payload.value.notes);
const saving = ref(false);

const liveWidth = ref(payload.value.width ?? Math.max(props.data.canvasNode.width, 540));
const liveHeight = ref(payload.value.height ?? 360);
const resizing = ref<{ startX: number; startY: number; startW: number; startH: number } | null>(null);

watch(
  payload,
  (next) => {
    if (next.title !== draftTitle.value) draftTitle.value = next.title;
    const textVal = next.prompt || next.notes;
    if (textVal !== draftPrompt.value) draftPrompt.value = textVal;
    if (!resizing.value) {
      if (next.width !== undefined) liveWidth.value = next.width;
      if (next.height !== undefined) liveHeight.value = next.height;
    }
  },
  { deep: true },
);

async function persistPayload(patch: Record<string, unknown>, silent = true): Promise<void> {
  saving.value = true;
  try {
    const base = props.data.canvasNode.nodeKind === 'freeform' ? props.data.canvasNode.freeformPayload : {};
    await canvas.updateFreeformNode(props.data.canvasNode.id, {
      ...base,
      nodeRole: payload.value.nodeRole,
      modality: 'text',
      ...patch,
    });
    if (!silent) system.pushToast('已保存节点内容', 'success', 1500);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '保存节点失败', 'error', 2800);
  } finally {
    saving.value = false;
  }
}

function handleSaveTitle(): void {
  const clean = draftTitle.value.trim() || (isGroup.value ? '场次分组' : '文本提示词卡');
  draftTitle.value = clean;
  if (clean !== payload.value.title) {
    void persistPayload({ title: clean });
  }
}

function handleSaveText(showToast = false): void {
  void persistPayload(
    {
      title: draftTitle.value.trim() || '文本提示词卡',
      prompt: draftPrompt.value,
      notes: draftPrompt.value,
    },
    !showToast,
  );
}

function handlePickColor(color: string): void {
  if (color === payload.value.groupColor) return;
  void persistPayload({ groupColor: color });
}

function startResize(event: PointerEvent): void {
  if (event.button !== 0) return;
  const el = event.currentTarget as HTMLElement;
  el.setPointerCapture(event.pointerId);
  resizing.value = {
    startX: event.clientX,
    startY: event.clientY,
    startW: liveWidth.value,
    startH: liveHeight.value,
  };
}

function moveResize(event: PointerEvent): void {
  if (!resizing.value) return;
  const zoom = Math.max(0.2, canvas.zoomLevel);
  const dx = (event.clientX - resizing.value.startX) / zoom;
  const dy = (event.clientY - resizing.value.startY) / zoom;
  liveWidth.value = Math.max(300, Math.min(3600, Math.round(resizing.value.startW + dx)));
  liveHeight.value = Math.max(200, Math.min(3600, Math.round(resizing.value.startH + dy)));
}

function endResize(event: PointerEvent): void {
  if (!resizing.value) return;
  const el = event.currentTarget as HTMLElement;
  if (el.hasPointerCapture(event.pointerId)) {
    el.releasePointerCapture(event.pointerId);
  }
  const finalW = liveWidth.value;
  const finalH = liveHeight.value;
  resizing.value = null;
  emit('resize-group', { nodeId: props.data.canvasNode.id, width: finalW, height: finalH });
}

const { onKeydown } = useImeSafeEnter({
  requireModifier: true,
  onSubmit: () => handleSaveText(true),
});
</script>

<template>
  <!-- 8 色场次分组容器 -->
  <div
    v-if="isGroup"
    class="cd-group-frame relative rounded-2xl border-2 transition"
    :class="[
      props.selected ? 'ring-2 ring-[var(--cd-accent)]' : '',
      props.highlighted ? 'cd-spotlight-pulse' : '',
    ]"
    :style="{
      width: `${liveWidth}px`,
      height: `${liveHeight}px`,
      borderColor: `${payload.groupColor}99`,
      backgroundColor: `${payload.groupColor}14`,
    }"
  >
    <div
      class="flex items-center justify-between gap-2 rounded-t-[14px] border-b px-3 py-2"
      :style="{
        borderColor: `${payload.groupColor}45`,
        backgroundColor: `${payload.groupColor}22`,
      }"
    >
      <div class="flex min-w-0 flex-1 items-center gap-2">
        <span class="h-3 w-3 shrink-0 rounded-full ring-2 ring-white/40" :style="{ backgroundColor: payload.groupColor }" />
        <FolderKanban class="h-3.5 w-3.5 shrink-0 text-[var(--cd-text-primary)]/85" />
        <input
          v-model="draftTitle"
          type="text"
          placeholder="场次分组名称…"
          class="nodrag nopan min-w-0 flex-1 bg-transparent text-[13.5px] font-semibold text-[var(--cd-text-primary)] focus:outline-none"
          @pointerdown.stop
          @blur="handleSaveTitle"
          @keydown.enter.prevent="($event.target as HTMLInputElement).blur()"
        />
      </div>

      <!-- 快捷 8 色圆点（选中时便捷切换） -->
      <div v-if="props.selected" class="nodrag nopan hidden items-center gap-1 sm:flex" @pointerdown.stop>
        <button
          v-for="color in CANVAS_GROUP_PALETTE"
          :key="color.value"
          type="button"
          class="h-3.5 w-3.5 rounded-full border border-white/40 transition hover:scale-125"
          :class="payload.groupColor === color.value ? 'ring-2 ring-white' : ''"
          :style="{ backgroundColor: color.value }"
          :title="`分组主题色：${color.label}`"
          @click.stop="handlePickColor(color.value)"
        />
      </div>

      <div class="nodrag nopan flex items-center gap-1" @pointerdown.stop>
        <button
          type="button"
          class="rounded-lg p-1 text-[var(--cd-text-secondary)] transition hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]"
          title="解散分组（保留内部节点）"
          @click.stop="emit('ungroup', props.data.canvasNode.id)"
        >
          <FolderOutput class="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          class="rounded-lg p-1 text-[var(--cd-text-secondary)] transition hover:bg-[var(--cd-danger-bg)] hover:text-[var(--cd-danger)]"
          title="删除分组"
          @click.stop="emit('delete-node', props.data.canvasNode.id)"
        >
          <Trash2 class="h-3.5 w-3.5" />
        </button>
      </div>
    </div>

    <!-- 右下角尺寸缩放手柄 -->
    <button
      type="button"
      class="nodrag nopan absolute bottom-1.5 right-1.5 flex h-5 w-5 cursor-nwse-resize items-end justify-end rounded p-0.5 opacity-60 transition hover:opacity-100"
      title="拖拽调整分组框宽高"
      @pointerdown.stop.prevent="startResize"
      @pointermove.stop="moveResize"
      @pointerup.stop="endResize"
      @pointercancel="endResize"
    >
      <span
        class="block h-3 w-3 rounded-br border-b-2 border-r-2"
        :style="{ borderColor: payload.groupColor }"
      />
    </button>
  </div>

  <!-- 文本提示词卡 -->
  <div
    v-else
    class="overflow-hidden rounded-2xl border border-amber-500/45 bg-[var(--cd-bg-card)] shadow-[var(--cd-shadow-card)] transition"
    :class="[
      props.selected ? 'ring-2 ring-[var(--cd-accent)] shadow-[var(--cd-accent-glow)]' : '',
      props.highlighted ? 'cd-spotlight-pulse' : '',
    ]"
    :style="{ width: `${Math.max(280, props.data.canvasNode.width)}px` }"
  >
    <Handle type="target" :position="Position.Left" class="!h-3 !w-3 !border-2 !border-[var(--cd-bg-card)] !bg-amber-500" />
    <Handle type="source" :position="Position.Right" class="!h-3 !w-3 !border-2 !border-[var(--cd-bg-card)] !bg-amber-500" />

    <div class="flex items-center justify-between gap-2 border-b border-[var(--cd-border)] bg-[var(--cd-bg-elevated)]/75 px-3 py-2">
      <div class="flex min-w-0 flex-1 items-center gap-2">
        <span class="inline-flex shrink-0 items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[12px] font-semibold text-amber-400">
          <StickyNote class="h-3 w-3" />文本
        </span>
        <input
          v-model="draftTitle"
          type="text"
          class="nodrag nopan min-w-0 flex-1 truncate bg-transparent text-[14px] font-semibold text-[var(--cd-text-primary)] focus:outline-none"
          @pointerdown.stop
          @blur="handleSaveTitle"
        />
      </div>
      <button
        type="button"
        class="nodrag nopan rounded-lg p-1 text-[var(--cd-text-muted)] transition hover:bg-[var(--cd-danger-bg)] hover:text-[var(--cd-danger)]"
        title="删除文本卡"
        @pointerdown.stop
        @click.stop="emit('delete-node', props.data.canvasNode.id)"
      >
        <Trash2 class="h-3.5 w-3.5" />
      </button>
    </div>

    <div class="nodrag nopan space-y-2.5 p-3" @pointerdown.stop>
      <textarea
        v-model="draftPrompt"
        rows="4"
        placeholder="输入画面描述、镜头节奏或台词创意，拖线至右侧节点可自动透传（⌘Enter 保存）…"
        class="cd-textarea !p-2.5 !text-[13.5px] !leading-relaxed"
        @keydown="onKeydown"
        @blur="handleSaveText(false)"
      />

      <div class="flex items-center justify-between gap-1.5">
        <div class="flex items-center gap-1.5">
          <button
            type="button"
            class="cd-btn cd-btn-sm !h-7 !px-2.5 !text-[12px]"
            title="在右侧派生 AI 生图节点并自动连线"
            @click.stop="emit('spawn-downstream', { sourceNodeId: props.data.canvasNode.id, targetRole: 'image', prompt: draftPrompt.trim() })"
          >
            <ImageIcon class="h-3.5 w-3.5 text-sky-400" />派生生图
          </button>
          <button
            type="button"
            class="cd-btn cd-btn-sm !h-7 !px-2.5 !text-[12px]"
            title="在右侧派生 AI 视频节点并自动连线"
            @click.stop="emit('spawn-downstream', { sourceNodeId: props.data.canvasNode.id, targetRole: 'video', prompt: draftPrompt.trim() })"
          >
            <Film class="h-3.5 w-3.5 text-violet-400" />派生视频
          </button>
        </div>

        <button
          type="button"
          class="cd-btn cd-btn-sm cd-btn-ghost !h-7 !px-2"
          :disabled="saving"
          title="保存文本内容"
          @click.stop="handleSaveText(true)"
        >
          <Loader2 v-if="saving" class="h-3.5 w-3.5 animate-spin" />
          <Check v-else class="h-3.5 w-3.5 text-[var(--cd-ok)]" />
        </button>
      </div>
    </div>
  </div>
</template>
