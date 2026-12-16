<script setup lang="ts">
import { Monitor, Moon, Sun } from 'lucide-vue-next';
import { computed } from 'vue';
import { useSystemStore } from '../../stores/system.store.js';

const system = useSystemStore();

const titleText = computed(() => {
  if (system.themeMode === 'dark') return '外观：暗色影院（点击切亮色）';
  if (system.themeMode === 'light') return '外观：亮色编辑（点击切跟随系统）';
  return '外观：跟随系统（点击切暗色影院）';
});
</script>

<template>
  <button
    type="button"
    class="flex h-8 w-8 items-center justify-center rounded-full border border-transparent text-[var(--cd-text-secondary)] transition hover:border-[var(--cd-border)] hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]"
    :title="titleText"
    @click="system.cycleThemeMode()"
  >
    <Moon v-if="system.themeMode === 'dark'" class="h-3.5 w-3.5" />
    <Sun v-else-if="system.themeMode === 'light'" class="h-3.5 w-3.5" />
    <Monitor v-else class="h-3.5 w-3.5" />
  </button>
</template>
