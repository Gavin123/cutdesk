<script setup lang="ts">
import type { ProviderConfigPublic } from '@cutdesk/shared';
import {
  Check, CheckCheck, Plus, RefreshCw, Save, Search, Sparkles, Star, Trash2, X,
} from 'lucide-vue-next';
import { computed, ref, watch } from 'vue';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useProvidersStore, type DiscoveredModelItem } from '../../stores/providers.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import {
  extractChannelModels,
  parseCustomModelIds,
  resolveProviderEnabledModels,
} from '../../utils/colab-warm-filter.js';
import { GCP_RECOMMENDED_MODELS, GROK_RECOMMENDED_MODELS } from './provider-presets.js';

interface CandidateModelItem {
  modelId: string;
  displayName: string;
  unitPriceUsd?: number;
}

const props = defineProps<{
  config: ProviderConfigPublic;
  discoveredModels: DiscoveredModelItem[];
  discovering: boolean;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'discover'): void;
  (e: 'saved'): void;
}>();

const providers = useProvidersStore();
const system = useSystemStore();

const searchQuery = ref('');
const statusFilter = ref<'all' | 'selected' | 'unselected'>('all');
const visibleLimit = ref(18);
const customInput = ref('');
const customAddedIds = ref<string[]>([]);
const selectedIds = ref<string[]>([]);
const draftDefaultModel = ref<string | null>(null);
const saving = ref(false);

watch(
  () => props.config.id,
  () => {
    selectedIds.value = [...resolveProviderEnabledModels(props.config)];
    draftDefaultModel.value = props.config.defaultModel;
    customAddedIds.value = [];
    searchQuery.value = '';
    statusFilter.value = 'all';
    visibleLimit.value = 18;
    customInput.value = '';
  },
  { immediate: true },
);

/** 合并实网拉取、历史可用池、当前勾选、推荐模型与手填模型的候选全集 */
const candidateModels = computed<CandidateModelItem[]>(() => {
  const byId = new Map<string, CandidateModelItem>();
  const add = (modelId: string, displayName?: string, unitPriceUsd?: number): void => {
    const trimmed = modelId.trim();
    if (!trimmed) return;
    const prev = byId.get(trimmed);
    if (!prev) {
      byId.set(trimmed, {
        modelId: trimmed,
        displayName: displayName?.trim() ? displayName.trim() : trimmed,
        ...(unitPriceUsd !== undefined ? { unitPriceUsd } : {}),
      });
    } else if (prev.unitPriceUsd === undefined && unitPriceUsd !== undefined) {
      byId.set(trimmed, { ...prev, displayName: displayName ?? prev.displayName, unitPriceUsd });
    }
  };
  for (const item of props.discoveredModels) add(item.modelId, item.displayName, item.unitPriceUsd);
  for (const id of selectedIds.value) add(id);
  for (const id of extractChannelModels(props.config)) add(id);
  for (const id of customAddedIds.value) add(id);
  if (props.config.providerId === 'gemini-vertex') {
    for (const id of GCP_RECOMMENDED_MODELS[props.config.modality]) add(id);
  } else if (props.config.providerId === 'grok-build' && props.config.modality !== 'tts') {
    for (const id of GROK_RECOMMENDED_MODELS[props.config.modality]) add(id);
  }
  return Array.from(byId.values());
});

const selectedSet = computed(() => new Set(selectedIds.value));

const filteredCandidates = computed(() => {
  const kw = searchQuery.value.trim().toLowerCase();
  const defId = draftDefaultModel.value;
  return candidateModels.value
    .filter((item) => {
      if (statusFilter.value === 'selected' && !selectedSet.value.has(item.modelId)) return false;
      if (statusFilter.value === 'unselected' && selectedSet.value.has(item.modelId)) return false;
      if (!kw) return true;
      return item.modelId.toLowerCase().includes(kw) || item.displayName.toLowerCase().includes(kw);
    })
    .sort((a, b) => {
      if (a.modelId === defId) return -1;
      if (b.modelId === defId) return 1;
      const aSel = selectedSet.value.has(a.modelId) ? 0 : 1;
      const bSel = selectedSet.value.has(b.modelId) ? 0 : 1;
      return aSel - bSel;
    });
});

/** 有搜索词时全量匹配；否则按渐进上限分页展示避免一次渲染过多造成视觉压力 */
const displayedCandidates = computed(() =>
  searchQuery.value.trim() ? filteredCandidates.value : filteredCandidates.value.slice(0, visibleLimit.value),
);
const remainingCandidateCount = computed(() =>
  Math.max(0, filteredCandidates.value.length - displayedCandidates.value.length),
);
const unselectedCount = computed(() =>
  Math.max(0, candidateModels.value.length - selectedIds.value.length),
);

const effectiveDefaultModel = computed<string | null>(() => {
  if (selectedIds.value.length === 0) return null;
  if (draftDefaultModel.value && selectedSet.value.has(draftDefaultModel.value)) return draftDefaultModel.value;
  return selectedIds.value[0] ?? null;
});

function toggleModel(modelId: string): void {
  if (selectedSet.value.has(modelId)) {
    selectedIds.value = selectedIds.value.filter((id) => id !== modelId);
    if (draftDefaultModel.value === modelId) draftDefaultModel.value = selectedIds.value[0] ?? null;
  } else {
    selectedIds.value = [...selectedIds.value, modelId];
    if (!draftDefaultModel.value) draftDefaultModel.value = modelId;
  }
}

function setDraftDefault(modelId: string): void {
  if (!selectedSet.value.has(modelId)) selectedIds.value = [...selectedIds.value, modelId];
  draftDefaultModel.value = modelId;
}

function handleSelectAllFiltered(): void {
  const merged = new Set(selectedIds.value);
  for (const item of filteredCandidates.value) merged.add(item.modelId);
  selectedIds.value = Array.from(merged);
  if (!draftDefaultModel.value && selectedIds.value.length > 0) draftDefaultModel.value = selectedIds.value[0]!;
}

function handleKeepOnlyDefault(): void {
  const anchor = effectiveDefaultModel.value ?? props.config.defaultModel ?? filteredCandidates.value[0]?.modelId;
  selectedIds.value = anchor ? [anchor] : [];
  draftDefaultModel.value = anchor ?? null;
}

function handleClearAll(): void {
  selectedIds.value = [];
  draftDefaultModel.value = null;
}

function handleAddCustomModels(): void {
  const parsed = parseCustomModelIds(customInput.value);
  if (parsed.length === 0) return;
  customAddedIds.value = Array.from(new Set([...customAddedIds.value, ...parsed]));
  selectedIds.value = Array.from(new Set([...selectedIds.value, ...parsed]));
  if (!draftDefaultModel.value) draftDefaultModel.value = parsed[0]!;
  customInput.value = '';
  system.pushToast(`已添加并勾选 ${parsed.length} 个自定义模型`, 'info', 2200);
}

const { onKeydown: onCustomEnter } = useImeSafeEnter({ onSubmit: handleAddCustomModels });

async function handleSaveCurated(): Promise<void> {
  saving.value = true;
  try {
    const selected = [...selectedIds.value];
    const mergedAll = Array.from(new Set([...candidateModels.value.map((m) => m.modelId), ...selected]));
    const nextDefault = selected.length === 0 ? props.config.defaultModel : (effectiveDefaultModel.value ?? selected[0]!);
    await providers.updateProvider(props.config.id, {
      defaultModel: nextDefault,
      extraConfig: { ...props.config.extraConfig, enabledModels: selected, availableModels: mergedAll },
    });
    const currentGlobal = providers.defaultByModality[props.config.modality];
    if (
      currentGlobal
      && currentGlobal.providerConfigId === props.config.id
      && selected.length > 0
      && nextDefault
      && (!selected.includes(currentGlobal.modelId) || currentGlobal.modelId !== nextDefault)
    ) {
      await providers.setModalityDefault(props.config.modality, props.config.id, nextDefault, currentGlobal.defaultParams);
    }
    await providers.loadAll();
    system.pushToast(
      selected.length > 0
        ? `已保存「${props.config.name}」的 ${selected.length} 个精选模型（默认：${nextDefault}）`
        : `已清空「${props.config.name}」的启用模型，该渠道已从使用侧隐藏`,
      selected.length > 0 ? 'success' : 'info',
      3200,
    );
    emit('saved');
    emit('close');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '保存精选搭配失败', 'error', 3500);
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="mt-3 space-y-3 rounded-xl border border-[var(--cd-accent-border)] bg-[var(--cd-bg-elevated)] p-3.5">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex flex-wrap items-center gap-2 text-[13px]">
        <Sparkles class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" />
        <span class="font-semibold text-[var(--cd-text-primary)]">模型精选搭配工作台</span>
        <span class="cd-pill cd-pill-accent cd-tabular">已选 {{ selectedIds.length }} / {{ candidateModels.length }}</span>
        <span class="text-[12px] text-[var(--cd-text-muted)]">仅勾选的模型会出现在顶部模型中枢与默认路由下拉</span>
      </div>
      <button type="button" class="cd-btn cd-btn-sm cd-btn-ghost" title="收起搭配面板" @click="emit('close')">
        <X class="h-3.5 w-3.5" />
      </button>
    </div>

    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="cd-seg">
        <button type="button" class="cd-seg-btn !h-7 !text-[12px]" :class="statusFilter === 'all' ? 'cd-seg-btn-active' : ''" @click="statusFilter = 'all'; visibleLimit = 18">全部 ({{ candidateModels.length }})</button>
        <button type="button" class="cd-seg-btn !h-7 !text-[12px]" :class="statusFilter === 'selected' ? 'cd-seg-btn-active' : ''" @click="statusFilter = 'selected'; visibleLimit = 18">已启用 ({{ selectedIds.length }})</button>
        <button type="button" class="cd-seg-btn !h-7 !text-[12px]" :class="statusFilter === 'unselected' ? 'cd-seg-btn-active' : ''" @click="statusFilter = 'unselected'; visibleLimit = 18">未启用 ({{ unselectedCount }})</button>
      </div>
      <div class="flex flex-wrap items-center gap-1.5">
        <button type="button" class="cd-btn cd-btn-sm" :disabled="discovering" @click="emit('discover')">
          <RefreshCw class="h-3.5 w-3.5" :class="discovering ? 'animate-spin' : ''" />
          <span>{{ discovering ? '拉取中...' : '实网拉取' }}</span>
        </button>
        <button type="button" class="cd-btn cd-btn-sm" :disabled="filteredCandidates.length === 0" @click="handleSelectAllFiltered">
          <CheckCheck class="h-3.5 w-3.5" />
          <span>全选当前</span>
        </button>
        <button type="button" class="cd-btn cd-btn-sm" @click="handleKeepOnlyDefault">
          <Star class="h-3.5 w-3.5 text-[var(--cd-warn)]" />
          <span>仅留默认</span>
        </button>
        <button type="button" class="cd-btn cd-btn-sm cd-btn-ghost text-[var(--cd-danger)]" :disabled="selectedIds.length === 0" @click="handleClearAll">
          <Trash2 class="h-3.5 w-3.5" />
          <span>清空</span>
        </button>
      </div>
    </div>

    <div class="relative">
      <Search class="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--cd-text-muted)]" />
      <input v-model="searchQuery" type="text" placeholder="搜索模型 ID（如 gemini / gpt / claude / grok）..." class="cd-input !h-[34px] !pl-9 !pr-7 font-mono text-[12.5px]" />
      <button v-if="searchQuery" type="button" class="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--cd-text-muted)] hover:text-[var(--cd-text-primary)]" @click="searchQuery = ''">
        <X class="h-3.5 w-3.5" />
      </button>
    </div>

    <div v-if="filteredCandidates.length === 0" class="rounded-lg border border-dashed border-[var(--cd-border)] px-3 py-5 text-center text-[12.5px] text-[var(--cd-text-muted)]">
      {{ searchQuery ? `未匹配到包含「${searchQuery}」的模型` : '当前筛选下暂无候选模型，可切换筛选、点击「实网拉取」或在下方手动添加' }}
    </div>

    <div v-else class="space-y-2">
      <div class="grid max-h-[260px] grid-cols-1 gap-1.5 overflow-y-auto pr-1 sm:grid-cols-2 lg:grid-cols-3">
        <div
          v-for="m in displayedCandidates"
          :key="m.modelId"
          role="checkbox"
          :aria-checked="selectedSet.has(m.modelId)"
          tabindex="0"
          class="group flex cursor-pointer items-center justify-between gap-1.5 rounded-lg border px-2.5 py-1.5 text-[12.5px] transition select-none"
          :class="selectedSet.has(m.modelId) ? 'border-[var(--cd-accent)] bg-[var(--cd-accent-muted)] text-[var(--cd-text-primary)] shadow-xs' : 'border-[var(--cd-border)] bg-[var(--cd-bg-card)] text-[var(--cd-text-secondary)] hover:border-[var(--cd-accent-border)] hover:text-[var(--cd-text-primary)]'"
          :title="m.displayName !== m.modelId ? m.displayName : m.modelId"
          @click="toggleModel(m.modelId)"
          @keydown.space.prevent="toggleModel(m.modelId)"
        >
          <div class="flex min-w-0 items-center gap-2">
            <span class="flex h-4 w-4 shrink-0 items-center justify-center rounded border transition" :class="selectedSet.has(m.modelId) ? 'border-[var(--cd-accent)] bg-[var(--cd-accent)] text-white' : 'border-[var(--cd-border-strong)] bg-[var(--cd-bg-input)]'">
              <Check v-if="selectedSet.has(m.modelId)" class="h-3 w-3 stroke-[2.6]" />
            </span>
            <span class="truncate font-mono" :class="selectedSet.has(m.modelId) ? 'font-semibold' : ''">{{ m.modelId }}</span>
            <span v-if="m.unitPriceUsd !== undefined" class="cd-tabular shrink-0 text-[11px] opacity-70">${{ m.unitPriceUsd }}</span>
          </div>
          <button
            v-if="selectedSet.has(m.modelId)"
            type="button"
            class="shrink-0 rounded p-0.5 transition"
            :class="effectiveDefaultModel === m.modelId ? 'text-[var(--cd-warn)]' : 'text-[var(--cd-text-muted)] opacity-55 hover:text-[var(--cd-warn)] hover:opacity-100'"
            :title="effectiveDefaultModel === m.modelId ? '该渠道默认模型' : '设为该渠道默认模型'"
            @click.stop="setDraftDefault(m.modelId)"
          >
            <Star class="h-3.5 w-3.5" :class="effectiveDefaultModel === m.modelId ? 'fill-current' : ''" />
          </button>
        </div>
      </div>

      <div v-if="remainingCandidateCount > 0" class="flex flex-wrap items-center justify-center gap-2 pt-1">
        <button type="button" class="cd-btn cd-btn-sm" @click="visibleLimit += 24">
          显示更多（剩余 {{ remainingCandidateCount }} 个）
        </button>
        <button type="button" class="cd-btn cd-btn-ghost cd-btn-sm" @click="visibleLimit = filteredCandidates.length">
          全部展开
        </button>
      </div>
    </div>

    <div class="flex flex-wrap items-center gap-2 border-t border-[var(--cd-border-subtle)] pt-2.5">
      <input v-model="customInput" type="text" placeholder="手填自定义模型 ID 补充勾选（支持逗号/换行批量添加，回车即加）" class="cd-input !h-[32px] min-w-[240px] flex-1 font-mono text-[12.5px]" @keydown="onCustomEnter" />
      <button type="button" class="cd-btn cd-btn-sm" :disabled="!customInput.trim()" @click="handleAddCustomModels">
        <Plus class="h-3.5 w-3.5" />
        <span>添加并勾选</span>
      </button>
    </div>

    <div class="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--cd-border)] pt-2.5">
      <div class="text-[12.5px] text-[var(--cd-text-secondary)]">
        <span v-if="selectedIds.length === 0" class="text-[var(--cd-warn)]">当前已清空：保存后该渠道将隐藏，不出现在使用侧下拉中。</span>
        <template v-else>
          <span>保存后默认模型：</span>
          <strong class="font-mono text-[var(--cd-accent-text)]">{{ effectiveDefaultModel }}</strong>
          <span v-if="config.defaultModel && effectiveDefaultModel !== config.defaultModel" class="ml-1.5 text-[var(--cd-warn)]">（原默认未勾选，将自动切换）</span>
        </template>
      </div>
      <div class="flex items-center gap-2">
        <button type="button" class="cd-btn cd-btn-sm cd-btn-ghost" @click="emit('close')">取消</button>
        <button type="button" class="cd-btn cd-btn-sm cd-btn-primary" :disabled="saving" @click="handleSaveCurated">
          <Save class="h-3.5 w-3.5" />
          <span>{{ saving ? '保存中...' : `保存精选搭配 (已选 ${selectedIds.length} 个)` }}</span>
        </button>
      </div>
    </div>
  </div>
</template>
