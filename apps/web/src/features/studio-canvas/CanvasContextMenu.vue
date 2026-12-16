<script setup lang="ts">
import {
  FileText,
  Film,
  FolderKanban,
  Image as ImageIcon,
  LayoutGrid,
  Maximize2,
  Redo2,
  Sparkles,
  Undo2,
} from 'lucide-vue-next';
import { computed } from 'vue';
import type { CanvasFreeformRole } from '../../stores/canvas.store.js';

export interface CanvasContextMenuState {
  screenX: number;
  screenY: number;
  flowPos: { x: number; y: number };
}

export type CanvasContextAction =
  | { type: 'add'; role: CanvasFreeformRole; flowPos: { x: number; y: number } }
  | { type: 'undo' | 'redo' | 'arrange' | 'fit' | 'ask_director'; flowPos: { x: number; y: number } };

const props = defineProps<{
  menu: CanvasContextMenuState | null;
  canUndo: boolean;
  canRedo: boolean;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'action', payload: CanvasContextAction): void;
}>();

const menuStyle = computed(() => {
  if (!props.menu) return {};
  const maxX = window.innerWidth - 224;
  const maxY = window.innerHeight - 360;
  return {
    left: `${Math.max(8, Math.min(maxX, props.menu.screenX))}px`,
    top: `${Math.max(8, Math.min(maxY, props.menu.screenY))}px`,
  };
});

function runAdd(role: CanvasFreeformRole): void {
  if (!props.menu) return;
  emit('action', { type: 'add', role, flowPos: props.menu.flowPos });
  emit('close');
}

function runCommand(type: 'undo' | 'redo' | 'arrange' | 'fit' | 'ask_director'): void {
  if (!props.menu) return;
  emit('action', { type, flowPos: props.menu.flowPos });
  emit('close');
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="props.menu"
      class="cd-glass-popover fixed z-[210] flex min-w-[208px] flex-col gap-0.5 rounded-xl border border-[var(--cd-border-strong)] bg-[var(--cd-overlay-bg)] p-1.5 shadow-[var(--cd-shadow-panel)]"
      :style="menuStyle"
      @pointerdown.stop
      @mousedown.stop
      @click.stop
      @contextmenu.prevent
    >
      <div class="px-2 py-1 text-[11.5px] font-semibold tracking-wide text-[var(--cd-text-muted)]">
        在此处新建节点
      </div>

      <button
        type="button"
        class="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-[var(--cd-text-primary)] transition hover:bg-[var(--cd-bg-hover)]"
        @click="runAdd('text')"
      >
        <FileText class="h-3.5 w-3.5 text-amber-400" />文本提示词卡
      </button>
      <button
        type="button"
        class="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-[var(--cd-text-primary)] transition hover:bg-[var(--cd-bg-hover)]"
        @click="runAdd('image')"
      >
        <ImageIcon class="h-3.5 w-3.5 text-sky-400" />AI 生图节点
      </button>
      <button
        type="button"
        class="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-[var(--cd-text-primary)] transition hover:bg-[var(--cd-bg-hover)]"
        @click="runAdd('video')"
      >
        <Film class="h-3.5 w-3.5 text-violet-400" />AI 视频节点
      </button>
      <button
        type="button"
        class="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-[var(--cd-text-primary)] transition hover:bg-[var(--cd-bg-hover)]"
        @click="runAdd('group')"
      >
        <FolderKanban class="h-3.5 w-3.5 text-slate-400" />场次分组框
      </button>

      <div class="my-1 h-px bg-[var(--cd-border)]" />

      <button
        type="button"
        class="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-[var(--cd-text-primary)] transition hover:bg-[var(--cd-bg-hover)] disabled:cursor-not-allowed disabled:opacity-40"
        :disabled="!props.canUndo"
        @click="runCommand('undo')"
      >
        <Undo2 class="h-3.5 w-3.5" />
        <span>撤销</span>
        <span class="ml-auto font-mono text-[11.5px] text-[var(--cd-text-muted)]">⌘Z</span>
      </button>
      <button
        type="button"
        class="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-[var(--cd-text-primary)] transition hover:bg-[var(--cd-bg-hover)] disabled:cursor-not-allowed disabled:opacity-40"
        :disabled="!props.canRedo"
        @click="runCommand('redo')"
      >
        <Redo2 class="h-3.5 w-3.5" />
        <span>重做</span>
        <span class="ml-auto font-mono text-[11.5px] text-[var(--cd-text-muted)]">⇧⌘Z</span>
      </button>
      <button
        type="button"
        class="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-[var(--cd-text-primary)] transition hover:bg-[var(--cd-bg-hover)]"
        @click="runCommand('arrange')"
      >
        <LayoutGrid class="h-3.5 w-3.5" />智能整理画布
      </button>
      <button
        type="button"
        class="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-[var(--cd-text-primary)] transition hover:bg-[var(--cd-bg-hover)]"
        @click="runCommand('fit')"
      >
        <Maximize2 class="h-3.5 w-3.5" />适应画布视口
      </button>

      <div class="my-1 h-px bg-[var(--cd-border)]" />

      <button
        type="button"
        class="flex w-full items-center gap-2 rounded-lg bg-violet-500/15 px-2.5 py-1.5 text-left text-[13px] font-semibold text-violet-300 transition hover:bg-violet-500/25"
        @click="runCommand('ask_director')"
      >
        <Sparkles class="h-3.5 w-3.5 text-violet-400" />召唤 AI 总导演协同
      </button>
    </div>
  </Teleport>
</template>
