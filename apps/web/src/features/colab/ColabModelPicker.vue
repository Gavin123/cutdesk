<script setup lang="ts">
import { Search, X } from 'lucide-vue-next';
import { computed, ref } from 'vue';
import { useColabStore, type ColabCatalogSnapshot } from '../../stores/colab.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import { changeModel } from './colab-plan.js';
import ColabDriveToolbar from './ColabDriveToolbar.vue';
import ColabModelCard from './ColabModelCard.vue';

const props = defineProps<{ catalog: ColabCatalogSnapshot; compact: boolean; warmed: string[] }>();
const modes = defineModel<string[]>({ required: true });
const system = useSystemStore();
const colab = useColabStore();
const query = ref('');
const media = ref<'all' | 'video' | 'image'>('all');
const categories = { all: '全部类型', general: '通用创作', nsfw: '支持 18+', custom: '自定义', warmed: '已预热' };
const filter = ref<keyof typeof categories>('all');
const models = computed(() => new Map(props.catalog.models.map((m) => [m.id, m])));
const filtered = computed(() => {
  const term = query.value.trim().toLowerCase();
  return props.catalog.models.filter((m) => {
    if (media.value !== 'all' && m.mediaType !== media.value) return false;
    if (term && ![m.name, m.id, m.family, ...m.tags].some((s) => s.toLowerCase().includes(term))) return false;
    switch (filter.value) {
      case 'general': return m.adultLevel === 'general';
      case 'nsfw': return m.adultLevel === 'nsfw' || m.adultLevel === 'capable';
      case 'custom': return m.source !== 'builtin';
      case 'warmed': return props.warmed.includes(m.id);
      case 'all': return true;
    }
  });
});

function select(id: string, primary = false) {
  try {
    modes.value = changeModel(modes.value, id, primary);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    system.pushToast(error.message, 'warn');
  }
}
</script>

<template>
  <div class="space-y-3">
    <div class="flex flex-wrap items-center gap-2">
      <span class="text-xs text-[var(--cd-text-secondary)]">点击名称设为主模型</span>
      <span v-for="(id, index) in modes" :key="id" class="cd-pill max-w-full" :class="{ 'cd-pill-accent': !index }">
        <button class="truncate" :disabled="!index" @click="select(id, true)">
          {{ index ? '' : '主 · ' }}{{ models.get(id)?.name ?? '已失效 · ' + id }}
        </button>
        <button v-if="modes.length > 1" class="p-1" :aria-label="'移除 ' + id" @click="select(id)"><X :size="13" /></button>
      </span>
    </div>
    <ColabDriveToolbar :selected-modes="modes" :compact="compact" @apply-combo="modes = [...$event.modes]" />
    <div v-if="compact" class="flex flex-wrap items-center gap-2">
      <label for="quick-model">添加模型</label>
      <select
        id="quick-model" class="cd-select min-w-0 flex-1" value=""
        @change="select(($event.target as HTMLSelectElement).value); ($event.target as HTMLSelectElement).value = ''"
      >
        <option disabled value="">选择一个模型加入预热</option>
        <option v-for="item in catalog.models.filter(m => !modes.includes(m.id))" :key="item.id" :value="item.id">{{ item.name }}</option>
      </select>
    </div>
    <template v-else>
      <div class="flex flex-wrap items-center gap-2">
        <div class="cd-seg">
          <button
            v-for="(title, key) in { all: '全部', video: '视频', image: '图像' }" :key="key"
            class="cd-seg-btn" :class="{ 'cd-seg-btn-active': media === key }" @click="media = key"
          >
            {{ title }}
          </button>
        </div>
        <select v-model="filter" aria-label="筛选类型" class="cd-select !w-auto">
          <option v-for="(title, key) in categories" :key="key" :value="key">{{ title }}</option>
        </select>
        <label class="relative min-w-40 flex-1">
          <Search class="absolute top-1/2 left-3 -translate-y-1/2 text-[var(--cd-text-muted)]" :size="14" />
          <input v-model="query" type="search" class="cd-input !pl-9" placeholder="搜索模型、系列或标签" />
        </label>
        <span class="text-xs text-[var(--cd-text-muted)]">{{ filtered.length }} 个模型</span>
      </div>
      <div class="grid gap-3 md:grid-cols-2">
        <ColabModelCard
          v-for="item in filtered" :id="'colab-model-' + item.id" :key="item.id" :item="item"
          :selected="modes.includes(item.id)" :select-order="modes.indexOf(item.id) + 1"
          :warmed="warmed.includes(item.id)" :readiness="colab.driveModelScan?.workflowReadiness[item.id]" @toggle="select"
        />
      </div>
      <p v-if="!filtered.length" class="py-6 text-center text-[var(--cd-text-secondary)]">没有匹配的模型，请调整筛选条件。</p>
    </template>
  </div>
</template>
