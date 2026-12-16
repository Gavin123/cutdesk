<script setup lang="ts">
import { onUnmounted, ref } from 'vue';

const props = withDefaults(
  defineProps<{
    orientation?: 'vertical' | 'horizontal';
    hudText?: string;
  }>(),
  { orientation: 'vertical', hudText: '' },
);

const emit = defineEmits<{
  (e: 'drag-delta', deltaPx: number): void;
  (e: 'drag-end'): void;
}>();

const dragging = ref(false);
let lastPos = 0;

function onPointerMove(e: PointerEvent): void {
  if (!dragging.value) return;
  const current = props.orientation === 'vertical' ? e.clientX : e.clientY;
  const delta = current - lastPos;
  if (delta !== 0) {
    lastPos = current;
    emit('drag-delta', delta);
  }
}

function stopDrag(): void {
  if (!dragging.value) return;
  dragging.value = false;
  window.removeEventListener('pointermove', onPointerMove);
  window.removeEventListener('pointerup', stopDrag);
  window.removeEventListener('pointercancel', stopDrag);
  document.body.style.userSelect = '';
  document.body.style.cursor = '';
  emit('drag-end');
}

function onPointerDown(e: PointerEvent): void {
  e.preventDefault();
  dragging.value = true;
  lastPos = props.orientation === 'vertical' ? e.clientX : e.clientY;
  document.body.style.userSelect = 'none';
  document.body.style.cursor = props.orientation === 'vertical' ? 'col-resize' : 'row-resize';
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', stopDrag);
  window.addEventListener('pointercancel', stopDrag);
}

onUnmounted(() => {
  stopDrag();
});
</script>

<template>
  <div
    class="group relative shrink-0 select-none"
    :class="orientation === 'vertical' ? 'w-2 cursor-col-resize' : 'h-2 cursor-row-resize'"
    @pointerdown="onPointerDown"
  >
    <div
      class="absolute rounded-full transition-all duration-150"
      :class="[
        orientation === 'vertical'
          ? 'left-1/2 top-1/2 h-10 w-[3px] -translate-x-1/2 -translate-y-1/2 group-hover:h-16'
          : 'left-1/2 top-1/2 h-[3px] w-10 -translate-x-1/2 -translate-y-1/2 group-hover:w-16',
        dragging
          ? 'bg-[var(--cd-accent)] shadow-[0_0_10px_rgba(99,102,241,0.7)]'
          : 'bg-[var(--cd-border-strong)] group-hover:bg-[var(--cd-accent)]',
      ]"
    />
    <div
      v-if="dragging && hudText"
      class="pointer-events-none absolute left-1/2 top-3 z-50 -translate-x-1/2 rounded-md border border-[var(--cd-accent-border)] bg-[var(--cd-bg-surface)] px-2 py-0.5 font-mono text-[10px] text-[var(--cd-accent-text)] shadow-lg"
    >
      {{ hudText }}
    </div>
  </div>
</template>
