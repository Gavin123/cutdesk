<script setup lang="ts">
import type { StylePreset, StylePresetCategory } from '@cutdesk/shared';
import {
  Clapperboard,
  Film,
  Image,
  Loader2,
  Palette,
  Pencil,
  Plus,
  Power,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
} from 'lucide-vue-next';
import { computed, onMounted, ref } from 'vue';
import { useStylesStore } from '../../stores/styles.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import StylePresetEditModal from './StylePresetEditModal.vue';

type FilterTab = 'all' | StylePresetCategory;

const stylesStore = useStylesStore();
const system = useSystemStore();

const activeTab = ref<FilterTab>('all');
const keyword = ref('');
const modalOpen = ref(false);
const editingPreset = ref<StylePreset | null>(null);
const busyId = ref<string | null>(null);
const confirmDeleteId = ref<string | null>(null);

const TABS: ReadonlyArray<{ id: FilterTab; label: string }> = [
  { id: 'all', label: '全部画风' },
  { id: 'live_action', label: '真人实拍' },
  { id: 'animation', label: '动漫 3D' },
  { id: 'stylized', label: '风格化' },
  { id: 'custom', label: '自定义' },
];

const tabCounts = computed<Record<FilterTab, number>>(() => {
  const counts: Record<FilterTab, number> = {
    all: stylesStore.presets.length,
    live_action: 0,
    animation: 0,
    stylized: 0,
    custom: 0,
  };
  for (const item of stylesStore.presets) {
    counts[item.category] += 1;
  }
  return counts;
});

const activeCount = computed(() => stylesStore.presets.filter((item) => item.isActive).length);

const filteredList = computed(() => {
  const kw = keyword.value.trim().toLowerCase();
  return stylesStore.presets.filter((item) => {
    if (activeTab.value !== 'all' && item.category !== activeTab.value) return false;
    if (!kw) return true;
    return (
      item.name.toLowerCase().includes(kw) ||
      item.slug.toLowerCase().includes(kw) ||
      item.description.toLowerCase().includes(kw) ||
      item.videoStylePhrase.toLowerCase().includes(kw)
    );
  });
});

function gradientBg(colors: readonly string[]): string {
  const c0 = colors[0] ?? '#0F172A';
  const c1 = colors[1] ?? '#6366F1';
  const c2 = colors[2] ?? c1;
  return `linear-gradient(120deg, ${c0} 0%, ${c1} 54%, ${c2} 100%)`;
}

function categoryName(cat: StylePresetCategory): string {
  if (cat === 'live_action') return '真人实拍';
  if (cat === 'animation') return '动漫 3D';
  if (cat === 'stylized') return '风格化';
  return '自定义';
}

function openCreate(): void {
  editingPreset.value = null;
  modalOpen.value = true;
}

function openEdit(preset: StylePreset): void {
  editingPreset.value = preset;
  modalOpen.value = true;
}

async function handleToggleActive(preset: StylePreset): Promise<void> {
  if (busyId.value) return;
  busyId.value = preset.id;
  try {
    const updated = await stylesStore.updatePreset(preset.id, { isActive: !preset.isActive });
    system.pushToast(
      updated.isActive ? `已启用画风「${updated.name}」` : `已停用画风「${updated.name}」`,
      'success',
      2000,
    );
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '切换画风状态失败', 'error', 3000);
  } finally {
    busyId.value = null;
  }
}

async function handleResetBuiltin(preset: StylePreset): Promise<void> {
  if (busyId.value) return;
  busyId.value = preset.id;
  try {
    const restored = await stylesStore.resetBuiltinPreset(preset.id);
    system.pushToast(`已将「${restored.name}」还原为官方默认双通道词`, 'success', 2400);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '还原官方默认失败', 'error', 3000);
  } finally {
    busyId.value = null;
  }
}

async function handleDeleteCustom(preset: StylePreset): Promise<void> {
  if (confirmDeleteId.value !== preset.id) {
    confirmDeleteId.value = preset.id;
    return;
  }
  if (busyId.value) return;
  busyId.value = preset.id;
  try {
    await stylesStore.deletePreset(preset.id);
    confirmDeleteId.value = null;
    system.pushToast(`已删除自定义画风「${preset.name}」`, 'success', 2200);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '删除画风失败', 'error', 3000);
  } finally {
    busyId.value = null;
  }
}

async function loadAll(): Promise<void> {
  try {
    await stylesStore.fetchPresets({ includeInactive: true, force: true });
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '加载画风库失败', 'error', 3200);
  }
}

onMounted(() => {
  void loadAll();
});
</script>

<template>
  <section class="space-y-4">
    <header class="cd-card flex flex-wrap items-center justify-between gap-4 p-5">
      <div class="space-y-1">
        <div class="flex items-center gap-2">
          <Sparkles class="h-4 w-4 text-[var(--cd-accent-text)]" />
          <h2 class="text-[16.5px] font-semibold text-[var(--cd-text-primary)]">影视画风双轨引擎</h2>
          <span class="cd-pill cd-pill-accent">共 {{ stylesStore.presets.length }} 套 · 已启用 {{ activeCount }} 套</span>
        </div>
        <p class="text-[13px] text-[var(--cd-text-secondary)]">
          生图通道注入多维镜头介质词，角色定妆自动启用三轨棚拍防 CG 漂移，视频通道直出 15~28 字纯正向中文光影短语。
        </p>
      </div>
      <div class="flex flex-wrap items-center gap-2.5">
        <div class="relative">
          <Search class="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--cd-text-muted)]" />
          <input
            v-model="keyword"
            type="text"
            placeholder="搜索画风名称 / slug / 短语..."
            class="cd-input !h-9 w-[220px] !pl-8 !text-[13px]"
          />
        </div>
        <button type="button" class="cd-btn cd-btn-primary" @click="openCreate">
          <Plus class="h-4 w-4" />
          <span>新建自定义画风</span>
        </button>
      </div>
    </header>

    <div class="flex flex-wrap items-center gap-2">
      <button
        v-for="tab in TABS"
        :key="tab.id"
        type="button"
        class="inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-[12.5px] font-medium transition"
        :class="
          activeTab === tab.id
            ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]'
            : 'border-[var(--cd-border)] bg-[var(--cd-bg-card)] text-[var(--cd-text-secondary)] hover:border-[var(--cd-border-strong)] hover:text-[var(--cd-text-primary)]'
        "
        @click="activeTab = tab.id"
      >
        <span>{{ tab.label }}</span>
        <span class="tabular-nums text-[11.5px] opacity-75">{{ tabCounts[tab.id] }}</span>
      </button>
    </div>

    <div v-if="stylesStore.loading && stylesStore.presets.length === 0" class="cd-card flex items-center justify-center gap-2 py-12 text-[13.5px] text-[var(--cd-text-muted)]">
      <Loader2 class="h-4 w-4 animate-spin" />
      <span>正在加载影视画风配置...</span>
    </div>

    <div v-else-if="filteredList.length === 0" class="cd-card py-12 text-center text-[13.5px] text-[var(--cd-text-muted)]">
      未找到匹配的画风预设，可调整筛选条件或点击右上角「新建自定义画风」。
    </div>

    <div v-else class="grid grid-cols-1 gap-3.5 md:grid-cols-2 xl:grid-cols-3">
      <article
        v-for="preset in filteredList"
        :key="preset.id"
        class="cd-card flex flex-col overflow-hidden transition"
        :class="preset.isActive ? '' : 'opacity-65'"
      >
        <div class="relative h-5 w-full" :style="{ background: gradientBg(preset.paletteColors) }">
          <div class="absolute right-2.5 top-1/2 flex -translate-y-1/2 items-center gap-1.5">
            <span
              v-for="(hex, idx) in preset.paletteColors"
              :key="`${preset.id}-dot-${idx}`"
              class="h-2.5 w-2.5 rounded-full border border-white/60 shadow-sm"
              :style="{ backgroundColor: hex }"
              :title="hex"
            />
          </div>
        </div>

        <div class="flex flex-1 flex-col gap-3 p-4">
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0 space-y-1">
              <div class="flex flex-wrap items-center gap-1.5">
                <h3 class="truncate text-[14.5px] font-semibold text-[var(--cd-text-primary)]">{{ preset.name }}</h3>
                <span
                  class="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium"
                  :class="
                    preset.isLiveAction
                      ? 'border-[var(--cd-warn)]/35 bg-[var(--cd-warn-bg)] text-[var(--cd-warn)]'
                      : 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]'
                  "
                >
                  <Clapperboard v-if="preset.isLiveAction" class="h-3 w-3" />
                  <Palette v-else class="h-3 w-3" />
                  {{ categoryName(preset.category) }}
                </span>
                <span class="cd-pill !py-0 !text-[10.5px]">{{ preset.isBuiltin ? '官方内置' : '自定义' }}</span>
              </div>
              <div class="font-mono text-[11.5px] text-[var(--cd-text-muted)]">{{ preset.slug }}</div>
            </div>

            <button
              type="button"
              class="inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-1 text-[11.5px] font-medium transition"
              :class="
                preset.isActive
                  ? 'border-[var(--cd-ok)]/40 bg-[var(--cd-ok-bg)] text-[var(--cd-ok)]'
                  : 'border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] text-[var(--cd-text-muted)]'
              "
              :disabled="busyId === preset.id"
              :title="preset.isActive ? '点击停用' : '点击启用'"
              @click="handleToggleActive(preset)"
            >
              <Power class="h-3 w-3" />
              <span>{{ preset.isActive ? '启用' : '已停用' }}</span>
            </button>
          </div>

          <p class="line-clamp-2 text-[12.5px] leading-relaxed text-[var(--cd-text-secondary)]">
            {{ preset.description || '自定义多维视觉画风预设' }}
          </p>

          <div class="space-y-1.5 rounded-xl border border-[var(--cd-border-subtle)] bg-[var(--cd-bg-base)]/60 p-2.5 text-[12px]">
            <div class="flex items-start gap-1.5">
              <Film class="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--cd-ok)]" />
              <div class="min-w-0">
                <span class="text-[11px] text-[var(--cd-text-muted)]">视频短语（{{ preset.videoStylePhrase.length }}字）：</span>
                <span class="text-[var(--cd-text-primary)]">{{ preset.videoStylePhrase }}</span>
              </div>
            </div>
            <div class="flex items-start gap-1.5">
              <Image class="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--cd-accent-text)]" />
              <p class="line-clamp-2 text-[11.5px] text-[var(--cd-text-muted)]" :title="preset.imagePrompt">
                {{ preset.imagePrompt }}
              </p>
            </div>
          </div>

          <div class="mt-auto flex items-center justify-between gap-2 border-t border-[var(--cd-border-subtle)] pt-2.5">
            <button type="button" class="cd-btn cd-btn-sm" @click="openEdit(preset)">
              <Pencil class="h-3.5 w-3.5" />
              <span>编辑 / 预览</span>
            </button>

            <button
              v-if="preset.isBuiltin"
              type="button"
              class="cd-btn cd-btn-sm cd-btn-ghost"
              :disabled="busyId === preset.id"
              @click="handleResetBuiltin(preset)"
            >
              <RotateCcw class="h-3.5 w-3.5" />
              <span>还原官方默认</span>
            </button>

            <button
              v-else
              type="button"
              class="cd-btn cd-btn-sm"
              :class="confirmDeleteId === preset.id ? 'cd-btn-danger' : 'cd-btn-ghost'"
              :disabled="busyId === preset.id"
              @click="handleDeleteCustom(preset)"
              @blur="confirmDeleteId = null"
            >
              <Trash2 class="h-3.5 w-3.5" />
              <span>{{ confirmDeleteId === preset.id ? '再次点击确认删除' : '删除' }}</span>
            </button>
          </div>
        </div>
      </article>
    </div>

    <StylePresetEditModal v-model:open="modalOpen" :editing="editingPreset" @saved="loadAll" />
  </section>
</template>
