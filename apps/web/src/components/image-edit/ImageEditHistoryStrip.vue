<script setup lang="ts">
import type { Take } from '@cutdesk/shared';
import { History, Loader2 } from 'lucide-vue-next';

defineProps<{
  takes: Take[];
  loading: boolean;
  workingSourceMediaId: string;
  activeCompareTakeId: string | null;
  resolveThumbUrl: (mediaFileId: string) => string;
}>();

const emit = defineEmits<{
  (e: 'select-compare', take: Take): void;
  (e: 'use-as-base', take: Take): void;
}>();
</script>

<template>
  <div class="flex shrink-0 items-center gap-3 border-t border-white/10 bg-[#090c14] px-4 py-2.5">
    <div class="flex shrink-0 items-center gap-1.5 text-[12px] font-medium text-white/65">
      <History class="h-3.5 w-3.5 text-indigo-300" />
      <span>历史版本 ({{ takes.length }})</span>
    </div>
    <div v-if="loading" class="flex items-center gap-1.5 text-[12px] text-white/50">
      <Loader2 class="h-3.5 w-3.5 animate-spin" /><span>加载历史胶片...</span>
    </div>
    <div v-else-if="takes.length === 0" class="text-[12px] text-white/45">
      完成精修后，全部不可变版本将在此保留以便随时对比与回溯
    </div>
    <div v-else class="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto pb-0.5">
      <div
        v-for="t in takes"
        :key="t.id"
        class="group relative flex h-14 w-20 shrink-0 cursor-pointer overflow-hidden rounded-xl border bg-black/60 transition"
        :class="
          activeCompareTakeId === t.id
            ? 'border-indigo-400 ring-2 ring-indigo-400/70'
            : t.mediaFileId === workingSourceMediaId
              ? 'border-emerald-400/80'
              : 'border-white/15 opacity-80 hover:opacity-100'
        "
        :title="`v${t.versionNo} · ${t.modelId ?? 'take'}（点击对比）`"
        @click="emit('select-compare', t)"
      >
        <img :src="resolveThumbUrl(t.mediaFileId)" :alt="`v${t.versionNo}`" class="h-full w-full object-cover" />
        <span class="absolute left-1 top-1 rounded bg-black/75 px-1 font-mono text-[10px] text-white">v{{ t.versionNo }}</span>
        <span v-if="t.mediaFileId === workingSourceMediaId" class="absolute right-1 top-1 rounded bg-emerald-600/90 px-1 text-[9.5px] font-semibold text-white">底图</span>
        <button
          v-else
          type="button"
          class="absolute inset-x-0 bottom-0 bg-black/75 py-0.5 text-[10px] font-medium text-indigo-200 opacity-0 transition group-hover:opacity-100"
          @click.stop="emit('use-as-base', t)"
        >
          设为底图
        </button>
      </div>
    </div>
  </div>
</template>
