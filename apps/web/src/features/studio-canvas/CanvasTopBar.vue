<script setup lang="ts">
import type { Episode } from '@cutdesk/shared';
import { ArrowLeft, Columns2, Layers, LayoutGrid, Network } from 'lucide-vue-next';

export type StudioCanvasViewMode = 'canvas' | 'split_dual' | 'relations';

const props = defineProps<{
  projectId: string | null;
  projectTitle: string;
  episodes: Episode[];
  activeEpisodeId: string | null;
  viewMode: StudioCanvasViewMode;
  sidebarCollapsed: boolean;
  nodeCount: number;
  edgeCount: number;
}>();

const emit = defineEmits<{
  (e: 'back-studio'): void;
  (e: 'toggle-sidebar'): void;
  (e: 'select-episode', episodeId: string): void;
  (e: 'switch-mode', mode: StudioCanvasViewMode): void;
}>();
</script>

<template>
  <header class="cd-glass flex h-11 shrink-0 items-center justify-between gap-3 border-b border-[var(--cd-border)] px-3 shadow-[var(--cd-inset-highlight)]">
    <div class="flex min-w-0 items-center gap-2">
      <button
        v-if="props.projectId"
        type="button"
        class="cd-btn cd-btn-sm cd-btn-ghost !h-7 !px-2"
        title="返回剧目制片台"
        @click="emit('back-studio')"
      >
        <ArrowLeft class="h-3.5 w-3.5" /><span class="hidden sm:inline">返回</span>
      </button>

      <button
        v-if="props.viewMode !== 'relations'"
        type="button"
        class="cd-btn cd-btn-sm !h-7 !px-2.5 !text-[12.5px]"
        :class="!props.sidebarCollapsed ? 'border-[var(--cd-accent-border)] text-[var(--cd-accent-text)]' : ''"
        @click="emit('toggle-sidebar')"
      >
        <Layers class="h-3.5 w-3.5" /><span class="hidden md:inline">资产锚点</span>
      </button>

      <span class="truncate text-[14px] font-semibold tracking-tight text-[var(--cd-text-primary)]">
        {{ props.projectTitle }}
      </span>

      <select
        v-if="props.episodes.length > 0"
        :value="props.activeEpisodeId ?? ''"
        class="cd-select !h-7 !w-44 !px-2 !text-[12.5px]"
        @change="emit('select-episode', ($event.target as HTMLSelectElement).value)"
      >
        <option v-for="ep in props.episodes" :key="ep.id" :value="ep.id">
          第 {{ ep.episodeNo }} 集 · {{ ep.title }}
        </option>
      </select>
    </div>

    <div class="cd-seg !p-0.5">
      <button
        type="button"
        class="cd-seg-btn !h-7 !px-2.5 !text-[12.5px]"
        :class="props.viewMode === 'canvas' ? 'cd-seg-btn-active' : ''"
        @click="emit('switch-mode', 'canvas')"
      >
        <LayoutGrid class="h-3.5 w-3.5" />画布
      </button>
      <button
        type="button"
        class="cd-seg-btn !h-7 !px-2.5 !text-[12.5px]"
        :class="props.viewMode === 'split_dual' ? 'cd-seg-btn-active' : ''"
        @click="emit('switch-mode', 'split_dual')"
      >
        <Columns2 class="h-3.5 w-3.5" />双屏
      </button>
      <button
        type="button"
        class="cd-seg-btn !h-7 !px-2.5 !text-[12.5px]"
        :class="props.viewMode === 'relations' ? 'cd-seg-btn-active' : ''"
        @click="emit('switch-mode', 'relations')"
      >
        <Network class="h-3.5 w-3.5" />关系星图
      </button>
    </div>

    <span class="hidden shrink-0 font-mono text-[12px] text-[var(--cd-text-muted)] lg:inline">
      {{ props.nodeCount }} 节点 · {{ props.edgeCount }} 连线
    </span>
  </header>
</template>
