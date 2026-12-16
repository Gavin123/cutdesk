<script setup lang="ts">
import type { Asset } from '@cutdesk/shared';
import {
  Box,
  ChevronLeft,
  Crosshair,
  Image as ImageIcon,
  Layers,
  MapPin,
  Plus,
  Search,
  User,
} from 'lucide-vue-next';
import { computed, ref } from 'vue';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';

const props = defineProps<{
  collapsed: boolean;
  projectedAssetIds: Set<string>;
}>();

const emit = defineEmits<{
  (e: 'toggle-collapse'): void;
  (e: 'drop-asset', asset: Asset): void;
  (e: 'focus-asset', assetId: string): void;
}>();

const graph = useProjectGraphStore();
const activeTab = ref<'character' | 'scene' | 'prop'>('character');
const keyword = ref('');

const TAB_ITEMS = [
  { key: 'character', label: '角色' },
  { key: 'scene', label: '场景' },
  { key: 'prop', label: '道具' },
] as const;

const counts = computed(() => ({
  character: graph.characterAssets.length,
  scene: graph.sceneAssets.length,
  prop: graph.propAssets.length,
}));

const filteredAssets = computed(() => {
  const source =
    activeTab.value === 'character'
      ? graph.characterAssets
      : activeTab.value === 'scene'
        ? graph.sceneAssets
        : graph.propAssets;
  const kw = keyword.value.trim().toLowerCase();
  if (!kw) return source;
  return source.filter(
    (a) => a.name.toLowerCase().includes(kw) || a.semanticTag.toLowerCase().includes(kw),
  );
});

function getTypeStyle(assetType: Asset['assetType']): { label: string; pillClass: string } {
  if (assetType === 'character') {
    return {
      label: '角色',
      pillClass: 'border-emerald-500/35 bg-emerald-500/15 text-emerald-500',
    };
  }
  if (assetType === 'scene') {
    return {
      label: '场景',
      pillClass: 'border-sky-500/35 bg-sky-500/15 text-sky-500',
    };
  }
  return {
    label: '道具',
    pillClass: 'border-amber-500/35 bg-amber-500/15 text-amber-500',
  };
}
</script>

<template>
  <aside
    v-if="!props.collapsed"
    class="flex h-full w-[288px] shrink-0 flex-col border-r border-[var(--cd-border)] bg-[var(--cd-bg-surface)]"
  >
    <!-- 抽屉头 -->
    <div class="flex items-center justify-between border-b border-[var(--cd-border)] px-4 py-3">
      <div class="flex items-center gap-2 text-[14.5px] font-semibold text-[var(--cd-text-primary)]">
        <Layers class="h-4 w-4 text-[var(--cd-accent-text)]" />
        <span>资产锚点库</span>
      </div>
      <button
        type="button"
        class="rounded-lg p-1 text-[var(--cd-text-muted)] transition hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]"
        title="收起资产锚点抽屉"
        @click="emit('toggle-collapse')"
      >
        <ChevronLeft class="h-4 w-4" />
      </button>
    </div>

    <!-- 角色 / 场景 / 道具 Segmented 切换 + 轻检索 -->
    <div class="space-y-2.5 border-b border-[var(--cd-border)] p-3">
      <div class="cd-seg grid w-full grid-cols-3">
        <button
          v-for="tab in TAB_ITEMS"
          :key="tab.key"
          type="button"
          class="cd-seg-btn justify-center !px-1.5 !text-[12.5px]"
          :class="activeTab === tab.key ? 'cd-seg-btn-active' : ''"
          @click="activeTab = tab.key"
        >
          <span>{{ tab.label }}</span>
          <span class="font-mono text-[12px] opacity-75">{{ counts[tab.key] }}</span>
        </button>
      </div>

      <div class="relative">
        <Search
          class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--cd-text-muted)]"
        />
        <input
          v-model="keyword"
          type="text"
          placeholder="筛选资产名称或标签..."
          class="cd-input !h-9 !pl-9 !text-[13px]"
        />
      </div>
    </div>

    <!-- 资产卡片列表 -->
    <div class="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-3">
      <div
        v-if="filteredAssets.length === 0"
        class="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-[var(--cd-border-strong)] py-8 text-center text-[13px] text-[var(--cd-text-muted)]"
      >
        <ImageIcon class="h-6 w-6 opacity-50" />
        <span>暂无符合条件的{{ TAB_ITEMS.find((t) => t.key === activeTab)?.label }}资产</span>
      </div>

      <div
        v-for="asset in filteredAssets"
        :key="asset.id"
        class="cd-card cd-card-hover flex items-center gap-3 p-2.5"
      >
        <div
          class="relative flex h-14 w-14 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-[var(--cd-border)]"
          :class="asset.assetType === 'character' ? 'cd-portrait-stage' : 'bg-[var(--cd-bg-media)]'"
        >
          <img
            v-if="
              asset.identityPortraitMediaId &&
                graph.getMedia(asset.identityPortraitMediaId)?.mediaKind !== 'video' &&
                graph.getMediaUrl(asset.identityPortraitMediaId, 'thumb')
            "
            :src="graph.getMediaUrl(asset.identityPortraitMediaId, 'thumb') ?? undefined"
            :alt="asset.name"
            class="h-full w-full"
            :class="asset.assetType === 'character' ? 'object-contain object-top' : 'object-cover'"
            loading="lazy"
          />
          <User v-else-if="asset.assetType === 'character'" class="h-5 w-5 text-emerald-400/75" />
          <MapPin v-else-if="asset.assetType === 'scene'" class="h-5 w-5 text-sky-400/75" />
          <Box v-else class="h-5 w-5 text-amber-400/75" />
        </div>

        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-1.5">
            <span class="truncate text-[14px] font-semibold text-[var(--cd-text-primary)]">
              {{ asset.name }}
            </span>
            <span
              class="shrink-0 rounded-full border px-1.5 py-0.5 text-[11.5px] font-medium"
              :class="getTypeStyle(asset.assetType).pillClass"
            >
              {{ getTypeStyle(asset.assetType).label }}
            </span>
          </div>
          <div class="mt-0.5 truncate font-mono text-[12px] text-[var(--cd-text-muted)]">
            {{ asset.assetType === 'scene' ? '#' : '@' }}{{ asset.semanticTag }}
          </div>
          <div class="mt-2 flex items-center gap-1.5">
            <button
              v-if="props.projectedAssetIds.has(asset.id)"
              type="button"
              class="cd-btn cd-btn-sm flex-1"
              @click="emit('focus-asset', asset.id)"
            >
              <Crosshair class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" />
              <span>定位到画布</span>
            </button>
            <button
              v-else
              type="button"
              class="cd-btn cd-btn-sm cd-btn-primary flex-1"
              @click="emit('drop-asset', asset)"
            >
              <Plus class="h-3.5 w-3.5" />
              <span>投放到画布</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  </aside>
</template>
