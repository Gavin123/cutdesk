<script setup lang="ts">
import type { StylePreset, StylePresetCategory } from '@cutdesk/shared';
import { Check, Clapperboard, Film, Loader2, Palette, Sparkles } from 'lucide-vue-next';
import { computed, onMounted, ref } from 'vue';
import { useStylesStore } from '../../stores/styles.store.js';

type FilterTab = 'all' | StylePresetCategory;

const props = withDefaults(
  defineProps<{
    modelValue: string;
    compact?: boolean;
    presets?: StylePreset[];
    maxHeight?: string;
  }>(),
  {
    compact: false,
    presets: undefined,
    maxHeight: '',
  },
);

const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void;
  (e: 'select', preset: StylePreset): void;
}>();

const stylesStore = useStylesStore();
const activeTab = ref<FilterTab>('all');

const CATEGORY_TABS: ReadonlyArray<{ id: FilterTab; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'live_action', label: '真人实拍' },
  { id: 'animation', label: '动漫 3D' },
  { id: 'stylized', label: '风格化' },
  { id: 'custom', label: '自定义' },
];

const sourceList = computed<StylePreset[]>(() => props.presets ?? stylesStore.activePresets);

const tabCounts = computed<Record<FilterTab, number>>(() => {
  const counts: Record<FilterTab, number> = {
    all: sourceList.value.length,
    live_action: 0,
    animation: 0,
    stylized: 0,
    custom: 0,
  };
  for (const item of sourceList.value) {
    counts[item.category] += 1;
  }
  return counts;
});

const visibleTabs = computed(() =>
  CATEGORY_TABS.filter((tab) => tab.id !== 'custom' || tabCounts.value.custom > 0),
);

const filteredPresets = computed(() =>
  activeTab.value === 'all'
    ? sourceList.value
    : sourceList.value.filter((item) => item.category === activeTab.value),
);

const selectedPreset = computed<StylePreset | undefined>(() => {
  const raw = props.modelValue.trim();
  if (!raw) return undefined;
  const fromLocal = sourceList.value.find(
    (item) => item.slug === raw || item.id === raw || item.name === raw,
  );
  return fromLocal ?? stylesStore.findPreset(raw);
});

function buildPaletteGradient(colors: readonly string[]): string {
  const c0 = colors[0] ?? '#1E293B';
  const c1 = colors[1] ?? '#6366F1';
  const c2 = colors[2] ?? c1;
  return `linear-gradient(120deg, ${c0} 0%, ${c1} 54%, ${c2} 100%)`;
}

function categoryBadge(preset: StylePreset): string {
  if (preset.isLiveAction) return '真人实拍';
  if (preset.category === 'animation') return '动漫 · 3D';
  if (preset.category === 'stylized') return '艺术风格';
  return '自定义';
}

function handlePick(preset: StylePreset): void {
  emit('update:modelValue', preset.slug);
  emit('select', preset);
}

onMounted(() => {
  if (!props.presets) {
    void stylesStore.fetchPresets();
  }
});
</script>

<template>
  <div class="space-y-2.5">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex flex-wrap items-center gap-1.5">
        <button
          v-for="tab in visibleTabs"
          :key="tab.id"
          type="button"
          class="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] font-medium transition"
          :class="
            activeTab === tab.id
              ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]'
              : 'border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] text-[var(--cd-text-secondary)] hover:border-[var(--cd-border-strong)] hover:text-[var(--cd-text-primary)]'
          "
          @click="activeTab = tab.id"
        >
          <span>{{ tab.label }}</span>
          <span class="tabular-nums text-[11px] opacity-75">{{ tabCounts[tab.id] }}</span>
        </button>
      </div>
      <span v-if="!compact && selectedPreset" class="inline-flex items-center gap-1.5 text-[12px] text-[var(--cd-accent-text)]">
        <Sparkles class="h-3.5 w-3.5" />
        <span>已选：{{ selectedPreset.name }}</span>
      </span>
    </div>

    <div v-if="stylesStore.loading && sourceList.length === 0" class="flex items-center justify-center gap-2 py-8 text-[13px] text-[var(--cd-text-muted)]">
      <Loader2 class="h-4 w-4 animate-spin" />
      <span>正在加载影视画风库...</span>
    </div>

    <div v-else-if="filteredPresets.length === 0" class="rounded-xl border border-dashed border-[var(--cd-border)] py-6 text-center text-[13px] text-[var(--cd-text-muted)]">
      当前分类暂无已启用画风
    </div>

    <div
      v-else
      class="grid gap-2.5 overflow-y-auto pr-1"
      :class="compact ? 'grid-cols-1 sm:grid-cols-2' : 'grid-cols-1 sm:grid-cols-2'"
      :style="{ maxHeight: maxHeight || (compact ? '300px' : '276px') }"
    >
      <button
        v-for="preset in filteredPresets"
        :key="preset.id"
        type="button"
        class="group relative overflow-hidden rounded-xl border text-left transition"
        :class="
          selectedPreset?.id === preset.id
            ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] shadow-[0_6px_18px_rgba(99,102,241,0.18)]'
            : 'border-[var(--cd-border)] bg-[var(--cd-bg-card)] hover:border-[var(--cd-border-strong)] hover:bg-[var(--cd-bg-elevated)]'
        "
        @click="handlePick(preset)"
      >
        <div
          class="relative w-full"
          :class="compact ? 'h-2.5' : 'h-3.5'"
          :style="{ background: buildPaletteGradient(preset.paletteColors) }"
        >
          <div class="absolute right-2 top-1/2 flex -translate-y-1/2 items-center gap-1">
            <span
              v-for="(hex, idx) in preset.paletteColors"
              :key="`${preset.id}-c-${idx}`"
              class="h-2 w-2 rounded-full border border-white/50 shadow-sm"
              :style="{ backgroundColor: hex }"
            />
          </div>
        </div>

        <div :class="compact ? 'p-2.5' : 'p-3'">
          <div class="flex items-center justify-between gap-2">
            <div class="flex min-w-0 items-center gap-1.5">
              <span class="truncate text-[13.5px] font-semibold text-[var(--cd-text-primary)]">
                {{ preset.name }}
              </span>
              <span
                class="inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10.5px] font-medium"
                :class="
                  preset.isLiveAction
                    ? 'border-[var(--cd-warn)]/35 bg-[var(--cd-warn-bg)] text-[var(--cd-warn)]'
                    : 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]'
                "
              >
                <Clapperboard v-if="preset.isLiveAction" class="h-2.5 w-2.5" />
                <Palette v-else class="h-2.5 w-2.5" />
                {{ categoryBadge(preset) }}
              </span>
            </div>
            <span
              v-if="selectedPreset?.id === preset.id"
              class="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--cd-accent)] text-white"
            >
              <Check class="h-3 w-3" />
            </span>
          </div>

          <p
            class="mt-1 text-[12px] leading-snug text-[var(--cd-text-secondary)]"
            :class="compact ? 'line-clamp-1' : 'line-clamp-2'"
          >
            {{ preset.description || preset.imagePrompt }}
          </p>

          <div class="mt-2 flex items-center gap-1.5 rounded-lg border border-[var(--cd-border-subtle)] bg-[var(--cd-bg-base)]/60 px-2 py-1 text-[11.5px] text-[var(--cd-text-muted)]">
            <Film class="h-3 w-3 shrink-0 text-[var(--cd-accent-text)]" />
            <span class="truncate" :title="preset.videoStylePhrase">{{ preset.videoStylePhrase }}</span>
          </div>
        </div>
      </button>
    </div>
  </div>
</template>
