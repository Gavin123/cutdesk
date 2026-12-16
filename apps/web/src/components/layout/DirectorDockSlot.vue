<script setup lang="ts">
import StudioSplitter from '../shared/StudioSplitter.vue';
import DirectorPanel from '../../features/director/DirectorPanel.vue';
import { useSystemStore } from '../../stores/system.store.js';

const system = useSystemStore();

/** 右侧停靠面板向左拖增大宽度、向右拖缩小宽度，范围锁定 320~680px */
function handleResizeDelta(deltaPx: number): void {
  system.setDirectorWidth(system.directorWidth - deltaPx);
}
</script>

<template>
  <div
    data-director-panel="true"
    :class="
      system.directorMode === 'docked'
        ? 'relative flex h-full shrink-0'
        : 'fixed bottom-5 right-5 z-40 flex h-[min(80vh,680px)] w-[min(92vw,420px)] overflow-hidden rounded-2xl border border-[var(--cd-border-strong)] cd-glass shadow-[var(--cd-shadow-panel)] transition-shadow duration-200'
    "
  >
    <StudioSplitter
      v-if="system.directorMode === 'docked'"
      orientation="vertical"
      :hud-text="`${system.directorWidth}px`"
      @drag-delta="handleResizeDelta"
    />
    <aside
      class="flex h-full min-h-0 flex-1 flex-col overflow-hidden"
      :class="
        system.directorMode === 'docked'
          ? 'border-l border-[var(--cd-border)] bg-[var(--cd-bg-surface)]'
          : 'bg-transparent'
      "
      :style="system.directorMode === 'docked' ? { width: `${system.directorWidth}px` } : undefined"
    >
      <DirectorPanel />
    </aside>
  </div>
</template>
