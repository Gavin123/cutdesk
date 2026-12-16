<script setup lang="ts">
import type { Shot } from '@cutdesk/shared';
import { ArrowUpRight, Wand2 } from 'lucide-vue-next';
import { computed } from 'vue';
import type { CanvasFreeformTakeItem } from '../../stores/canvas.store.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';

const props = defineProps<{
  takes: CanvasFreeformTakeItem[];
  selectedTakeId: string | null;
  targetShotId: string;
  episodeShots: Shot[];
}>();

const emit = defineEmits<{
  (e: 'select-take', takeId: string): void;
  (e: 'update:targetShotId', shotId: string): void;
  (e: 'promote', takeId: string): void;
  (e: 'preview-image', url: string): void;
  (e: 'edit-take', take: CanvasFreeformTakeItem): void;
}>();

const graph = useProjectGraphStore();

const activeTake = computed(
  () =>
    props.takes.find((t) => t.id === props.selectedTakeId) ??
    props.takes[props.takes.length - 1] ??
    null,
);

function handlePreviewActive(): void {
  if (!activeTake.value) return;
  const preview = graph.getMediaUrl(activeTake.value.mediaFileId, 'preview');
  if (preview) emit('preview-image', preview);
}
</script>

<template>
  <template v-if="activeTake">
    <div class="relative aspect-video overflow-hidden rounded-xl bg-[var(--cd-bg-media)]">
      <img
        :src="graph.getMediaUrl(activeTake.mediaFileId, 'thumb') ?? undefined"
        alt="试验预览"
        class="h-full w-full cursor-zoom-in object-cover"
        @click.stop="handlePreviewActive"
      />
      <button
        type="button"
        class="cd-glass-popover absolute right-2 top-2 inline-flex items-center gap-1 rounded-lg border border-indigo-400/45 bg-black/70 px-2 py-1 text-[11.5px] font-medium text-indigo-200 shadow transition hover:bg-indigo-600 hover:text-white"
        title="进入 AI 图片精修工作台"
        @click.stop="emit('edit-take', activeTake)"
      >
        <Wand2 class="h-3 w-3" /><span>AI 编辑</span>
      </button>
      <span class="absolute bottom-2 left-2 rounded-md bg-black/75 px-2 py-0.5 font-mono text-[11.5px] text-white">
        v{{ activeTake.versionNo }} · {{ activeTake.modelId ?? 'take' }}
      </span>
    </div>

    <div v-if="props.takes.length > 1" class="flex gap-1.5 overflow-x-auto pb-0.5">
      <button
        v-for="t in props.takes"
        :key="t.id"
        type="button"
        class="relative h-11 w-16 shrink-0 overflow-hidden rounded-lg border bg-[var(--cd-bg-media)] transition"
        :class="
          activeTake.id === t.id
            ? 'border-[var(--cd-accent)] ring-1 ring-[var(--cd-accent)]'
            : 'border-[var(--cd-border)] opacity-75 hover:opacity-100'
        "
        @click="emit('select-take', t.id)"
      >
        <img :src="graph.getMediaUrl(t.mediaFileId, 'thumb') ?? undefined" :alt="`v${t.versionNo}`" class="h-full w-full object-cover" />
        <span class="absolute bottom-0 right-0 rounded-tl bg-black/75 px-1 font-mono text-[10.5px] text-white">v{{ t.versionNo }}</span>
      </button>
    </div>

    <div v-if="props.episodeShots.length > 0" class="flex items-center gap-2 border-t border-[var(--cd-border)] pt-2.5">
      <select
        :value="props.targetShotId"
        class="cd-select !h-8 min-w-0 flex-1 !px-2.5 !text-[12.5px]"
        @change="emit('update:targetShotId', ($event.target as HTMLSelectElement).value)"
      >
        <option v-for="s in props.episodeShots" :key="s.id" :value="s.id">晋升至 镜头 #{{ s.shotNo }}</option>
      </select>
      <button
        type="button"
        class="cd-btn cd-btn-sm !h-8 shrink-0 border-[var(--cd-ok)]/40 bg-[var(--cd-ok-bg)] !px-2.5 text-[var(--cd-ok)]"
        @click="emit('promote', activeTake.id)"
      >
        <ArrowUpRight class="h-3.5 w-3.5" />晋升 v{{ activeTake.versionNo }}
      </button>
    </div>
  </template>
</template>
