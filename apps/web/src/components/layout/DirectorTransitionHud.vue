<script setup lang="ts">
import { Clock3, Sparkles, X } from 'lucide-vue-next';
import { onUnmounted } from 'vue';
import { useDirectorBridgeStore } from '../../stores/director-bridge.store.js';
import { useDirectorStore } from '../../stores/director.store.js';

const bridge = useDirectorBridgeStore();
const director = useDirectorStore();

function handleApplyQueued(): void {
  director.deferredChoreography = null;
  bridge.applyQueuedNow();
}

function handleDismiss(): void {
  director.deferredChoreography = null;
  bridge.dismissQueued();
}

onUnmounted(() => {
  bridge.clearHudTimer();
});
</script>

<template>
  <Transition name="cd-popover">
    <div
      v-if="bridge.hud.visible"
      role="status"
      aria-live="polite"
      class="pointer-events-none fixed left-1/2 top-[64px] z-[75] flex -translate-x-1/2 justify-center px-4"
    >
      <div
        v-if="bridge.hud.mode === 'executing'"
        class="cd-glass-popover pointer-events-auto flex items-center gap-2.5 rounded-full border border-[var(--cd-accent-border)] px-4 py-2 text-[13px] font-medium text-[var(--cd-text-primary)] shadow-[var(--cd-shadow-panel)]"
        style="background: var(--cd-overlay-bg)"
      >
        <span class="relative flex h-2.5 w-2.5 shrink-0 items-center justify-center">
          <span class="absolute inline-flex h-full w-full animate-ping rounded-full bg-[var(--cd-accent)] opacity-75" />
          <span class="relative inline-flex h-2 w-2 rounded-full bg-[var(--cd-accent)]" />
        </span>
        <Sparkles class="h-3.5 w-3.5 shrink-0 text-[var(--cd-accent-text)]" />
        <span class="max-w-[360px] truncate">{{ bridge.hud.label }}</span>
        <button
          type="button"
          class="ml-0.5 rounded-full p-0.5 text-[var(--cd-text-muted)] transition hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]"
          title="关闭提示"
          @click="handleDismiss"
        >
          <X class="h-3.5 w-3.5" />
        </button>
      </div>

      <div
        v-else
        class="cd-glass-popover pointer-events-auto flex flex-wrap items-center gap-2.5 rounded-2xl border border-[var(--cd-warn)]/50 px-4 py-2 text-[13px] text-[var(--cd-text-primary)] shadow-[var(--cd-shadow-panel)]"
        style="background: var(--cd-overlay-bg)"
      >
        <Clock3 class="h-4 w-4 shrink-0 text-[var(--cd-warn)]" />
        <div class="flex items-center gap-1.5">
          <span class="font-semibold text-[var(--cd-warn)]">{{ bridge.hud.label }}</span>
          <span v-if="bridge.hud.detail" class="max-w-[260px] truncate text-[12.5px] text-[var(--cd-text-secondary)]">
            · {{ bridge.hud.detail }}
          </span>
        </div>
        <div class="flex items-center gap-1.5 pl-1">
          <button
            type="button"
            class="cd-btn cd-btn-primary cd-btn-sm !h-7 !px-2.5 !text-[12px]"
            @click="handleApplyQueued"
          >
            立即应用
          </button>
          <button
            type="button"
            class="cd-btn cd-btn-ghost cd-btn-sm !h-7 !px-2 !text-[12px]"
            @click="handleDismiss"
          >
            忽略
          </button>
        </div>
      </div>
    </div>
  </Transition>
</template>
