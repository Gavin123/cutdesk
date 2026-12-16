<script setup lang="ts">
import type { Modality } from '@cutdesk/shared';
import { Check, CheckCheck, Plus, RefreshCw, Search, Sparkles, Star, Trash2, X } from 'lucide-vue-next';
import { computed, ref } from 'vue';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useProvidersStore } from '../../stores/providers.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import { parseCustomModelIds } from '../../utils/colab-warm-filter.js';
import { GCP_RECOMMENDED_MODELS, GROK_RECOMMENDED_MODELS } from './provider-presets.js';

const props = defineProps<{
  providerId: string;
  modality: Modality;
  editingId: string | null;
  defaultModel: string;
  enabledModels: string[];
  availableModels: string[];
}>();

const emit = defineEmits<{
  (e: 'update:defaultModel', value: string): void;
  (e: 'update:enabledModels', value: string[]): void;
  (e: 'update:availableModels', value: string[]): void;
}>();

const providers = useProvidersStore();
const system = useSystemStore();

const searchQuery = ref('');
const customInput = ref('');
const discovering = ref(false);

const selectedSet = computed(() => new Set(props.enabledModels));

/** 候选模型全集（推荐模型 + 历史/实网可用池 + 已勾选模型 + 当前默认） */
const candidateIds = computed<string[]>(() => {
  const out: string[] = [];
  const push = (id: string): void => {
    const trimmed = id.trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  };
  if (props.providerId === 'gemini-vertex') {
    for (const id of GCP_RECOMMENDED_MODELS[props.modality]) push(id);
  } else if (props.providerId === 'grok-build' && props.modality !== 'tts') {
    for (const id of GROK_RECOMMENDED_MODELS[props.modality]) push(id);
  }
  for (const id of props.availableModels) push(id);
  for (const id of props.enabledModels) push(id);
  if (props.defaultModel.trim()) push(props.defaultModel);
  return out;
});

const filteredIds = computed(() => {
  const kw = searchQuery.value.trim().toLowerCase();
  if (!kw) return candidateIds.value;
  return candidateIds.value.filter((id) => id.toLowerCase().includes(kw));
});

const effectiveDefault = computed(() => {
  const trimmed = props.defaultModel.trim();
  if (trimmed && selectedSet.value.has(trimmed)) return trimmed;
  return props.enabledModels[0] ?? '';
});

function toggleModel(modelId: string): void {
  if (selectedSet.value.has(modelId)) {
    const next = props.enabledModels.filter((id) => id !== modelId);
    emit('update:enabledModels', next);
    if (props.defaultModel.trim() === modelId) {
      emit('update:defaultModel', next[0] ?? '');
    }
  } else {
    const next = [...props.enabledModels, modelId];
    emit('update:enabledModels', next);
    if (!props.defaultModel.trim() || !selectedSet.value.has(props.defaultModel.trim())) {
      emit('update:defaultModel', modelId);
    }
  }
}

function setAsDefault(modelId: string): void {
  if (!selectedSet.value.has(modelId)) {
    emit('update:enabledModels', [...props.enabledModels, modelId]);
  }
  emit('update:defaultModel', modelId);
}

function handleSelectFiltered(): void {
  const next = Array.from(new Set([...props.enabledModels, ...filteredIds.value]));
  emit('update:enabledModels', next);
  if ((!props.defaultModel.trim() || !next.includes(props.defaultModel.trim())) && next.length > 0) {
    emit('update:defaultModel', next[0]!);
  }
}

function handleKeepOnlyDefault(): void {
  const anchor = effectiveDefault.value || props.defaultModel.trim() || filteredIds.value[0];
  if (!anchor) {
    emit('update:enabledModels', []);
    return;
  }
  emit('update:enabledModels', [anchor]);
  emit('update:defaultModel', anchor);
}

function handleClearAll(): void {
  emit('update:enabledModels', []);
}

function handleAddCustom(): void {
  const parsed = parseCustomModelIds(customInput.value);
  if (parsed.length === 0) return;
  const mergedAvail = Array.from(new Set([...props.availableModels, ...parsed]));
  const mergedEnabled = Array.from(new Set([...props.enabledModels, ...parsed]));
  emit('update:availableModels', mergedAvail);
  emit('update:enabledModels', mergedEnabled);
  if (!props.defaultModel.trim()) emit('update:defaultModel', parsed[0]!);
  customInput.value = '';
}

async function handleDiscover(): Promise<void> {
  if (!props.editingId) return;
  discovering.value = true;
  try {
    const list = await providers.discoverModels(props.editingId);
    const ids = list.map((item) => item.modelId);
    emit('update:availableModels', Array.from(new Set([...ids, ...props.availableModels])));
    system.pushToast(`已拉取 ${ids.length} 个实网模型，请勾选需要启用的模型`, 'success', 2600);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '拉取实网模型失败', 'error', 3200);
  } finally {
    discovering.value = false;
  }
}

const { onKeydown: onCustomEnter } = useImeSafeEnter({ onSubmit: handleAddCustom });
</script>

<template>
  <div class="space-y-2.5 rounded-xl border border-[var(--cd-border-strong)] bg-[var(--cd-bg-elevated)] p-3.5">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex flex-wrap items-center gap-2">
        <Sparkles class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" />
        <span class="text-[13.5px] font-semibold text-[var(--cd-text-primary)]">精选启用模型搭配</span>
        <span class="cd-pill cd-pill-accent cd-tabular">已勾选 {{ enabledModels.length }} / {{ candidateIds.length }}</span>
      </div>
      <div class="flex flex-wrap items-center gap-1">
        <button
          v-if="editingId && providerId !== 'mock-studio'"
          type="button"
          class="cd-btn cd-btn-sm"
          :disabled="discovering"
          @click="handleDiscover"
        >
          <RefreshCw class="h-3.5 w-3.5" :class="discovering ? 'animate-spin' : ''" />
          <span>{{ discovering ? '拉取中...' : '实网拉取' }}</span>
        </button>
        <button type="button" class="cd-btn cd-btn-sm" :disabled="filteredIds.length === 0" @click="handleSelectFiltered">
          <CheckCheck class="h-3.5 w-3.5" />
          <span>全选</span>
        </button>
        <button type="button" class="cd-btn cd-btn-sm" @click="handleKeepOnlyDefault">
          <Star class="h-3.5 w-3.5 text-[var(--cd-warn)]" />
          <span>仅默认</span>
        </button>
        <button type="button" class="cd-btn cd-btn-sm cd-btn-ghost text-[var(--cd-danger)]" :disabled="enabledModels.length === 0" @click="handleClearAll">
          <Trash2 class="h-3.5 w-3.5" />
          <span>清空</span>
        </button>
      </div>
    </div>

    <p class="text-[12px] text-[var(--cd-text-muted)]">
      仅被勾选的模型会出现在顶部模型中枢与默认路由下拉；点击已选芯片右侧星标可设为默认模型。
    </p>

    <div v-if="candidateIds.length > 10" class="relative">
      <Search class="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--cd-text-muted)]" />
      <input
        v-model="searchQuery"
        type="text"
        placeholder="筛选候选模型 ID..."
        class="cd-input !h-[32px] pl-8 pr-7 font-mono text-[12.5px]"
      />
      <button
        v-if="searchQuery"
        type="button"
        class="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--cd-text-muted)] hover:text-[var(--cd-text-primary)]"
        @click="searchQuery = ''"
      >
        <X class="h-3.5 w-3.5" />
      </button>
    </div>

    <div v-if="filteredIds.length > 0" class="flex max-h-[168px] flex-wrap gap-1.5 overflow-y-auto pr-0.5">
      <div
        v-for="modelId in filteredIds"
        :key="modelId"
        role="checkbox"
        :aria-checked="selectedSet.has(modelId)"
        tabindex="0"
        class="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 font-mono text-[12px] transition select-none"
        :class="
          selectedSet.has(modelId)
            ? 'border-[var(--cd-accent)] bg-[var(--cd-accent-muted)] font-semibold text-[var(--cd-accent-text)]'
            : 'border-[var(--cd-border)] bg-[var(--cd-bg-card)] text-[var(--cd-text-secondary)] hover:border-[var(--cd-accent-border)] hover:text-[var(--cd-text-primary)]'
        "
        @click="toggleModel(modelId)"
        @keydown.space.prevent="toggleModel(modelId)"
      >
        <Check v-if="selectedSet.has(modelId)" class="h-3 w-3 shrink-0 stroke-[2.6]" />
        <span>{{ modelId }}</span>
        <button
          v-if="selectedSet.has(modelId)"
          type="button"
          class="ml-0.5 rounded p-0.5 transition"
          :class="effectiveDefault === modelId ? 'text-[var(--cd-warn)]' : 'text-[var(--cd-text-muted)] opacity-60 hover:text-[var(--cd-warn)] hover:opacity-100'"
          :title="effectiveDefault === modelId ? '当前默认模型' : '设为默认模型'"
          @click.stop="setAsDefault(modelId)"
        >
          <Star class="h-3 w-3" :class="effectiveDefault === modelId ? 'fill-current' : ''" />
        </button>
      </div>
    </div>

    <div class="flex items-center gap-2">
      <input
        v-model="customInput"
        type="text"
        placeholder="批量手填模型 ID（逗号/换行分隔，回车添加并勾选）"
        class="cd-input !h-[32px] flex-1 font-mono text-[12.5px]"
        @keydown="onCustomEnter"
      />
      <button type="button" class="cd-btn cd-btn-sm" :disabled="!customInput.trim()" @click="handleAddCustom">
        <Plus class="h-3.5 w-3.5" />
        <span>添加</span>
      </button>
    </div>
  </div>
</template>
