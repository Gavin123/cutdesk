<script setup lang="ts">
import type { MarketPartnerItem, Modality, ProviderConfigPublic } from '@cutdesk/shared';
import {
  ArrowRight, Flame, Plus,
} from 'lucide-vue-next';
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useColabStore } from '../../stores/colab.store.js';
import { useProvidersStore } from '../../stores/providers.store.js';
import { useSubscriptionStore } from '../../stores/subscription.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import { buildModalitySelectableModels, type ModelHubSelectableItem } from '../../utils/colab-warm-filter.js';
import {
  getReasoningEffortMeta, parseReasoningEffort, REASONING_EFFORT_OPTIONS,
  resolveEffectiveReasoningEffort, type ReasoningEffortLevel,
} from '../../utils/reasoning-effort.js';
import { MODALITY_CONSOLE_CARDS } from './provider-presets.js';
import ProviderDirectory from './ProviderDirectory.vue';
import ProviderEditModal from './ProviderEditModal.vue';

defineProps<{ title: string }>();
const emit = defineEmits<{ (e: 'select-video-channel', config: ProviderConfigPublic): void }>();

const providers = useProvidersStore();
const colab = useColabStore();
const subs = useSubscriptionStore();
const system = useSystemStore();

const tabs = [{ label: '服务商管理', manage: true }, { label: '默认模型', manage: false }];
const managing = ref(true);
const directory = ref<InstanceType<typeof ProviderDirectory> | null>(null);

interface ModalitySelectorState {
  selectable: ModelHubSelectableItem[];
  hasHiddenColdColab: boolean;
  selectedKey: string;
  boundToColdColab: boolean;
  outOfCuratedWarning: string | null;
}

const modalOpen = ref(false);
const editingConfig = ref<ProviderConfigPublic | null>(null);
const pendingPreset = ref<MarketPartnerItem | null>(null);
const pulsingMap = ref<Record<Modality, boolean>>({ text: false, image: false, video: false, tts: false });
const pulseTimers = new Map<Modality, number>();
const lastSnapshotByModality = new Map<Modality, string>();
let snapshotReady = false;

function triggerSwitchPulse(modality: Modality): void {
  const prevTimer = pulseTimers.get(modality);
  if (prevTimer !== undefined) window.clearTimeout(prevTimer);
  pulsingMap.value[modality] = false;
  window.requestAnimationFrame(() => {
    pulsingMap.value[modality] = true;
    const timer = window.setTimeout(() => {
      pulsingMap.value[modality] = false;
      pulseTimers.delete(modality);
    }, 1250);
    pulseTimers.set(modality, timer);
  });
}

watch(() => providers.defaultByModality, (map) => {
  for (const card of MODALITY_CONSOLE_CARDS) {
    const def = map[card.key];
    const effort = card.key === 'text' ? String(def?.defaultParams['reasoningEffort'] ?? '') : '';
    const sig = def ? `${def.providerConfigId}:${def.modelId}:${effort}` : '';
    const prev = lastSnapshotByModality.get(card.key);
    if (snapshotReady && prev !== undefined && prev !== sig && sig !== '') triggerSwitchPulse(card.key);
    lastSnapshotByModality.set(card.key, sig);
  }
  snapshotReady = true;
}, { immediate: true, deep: true });

const currentEffort = computed<ReasoningEffortLevel>(() => {
  const def = providers.defaultByModality.text;
  const cfg = def ? providers.configs.find((c) => c.id === def.providerConfigId) : undefined;
  return resolveEffectiveReasoningEffort(def?.defaultParams, cfg?.extraConfig);
});

/** 按「精选模型 + Colab 所热即所得」规则计算四模态严格可选模型清单 */
const selectorByModality = computed<Record<Modality, ModalitySelectorState>>(() => {
  const colabModels = colab.catalog?.models ?? [];
  const gpuTag = colab.status?.runningGpu ?? colab.status?.activeRuntime?.accelerator ?? 'GPU';
  const buildOne = (modality: Modality): ModalitySelectorState => {
    const raw = buildModalitySelectableModels({ modality, configs: providers.configs, colabStatus: colab.status, colabModels });
    const hasHiddenColdColab = raw.some((item) => item.actionType === 'open-colab-modal');
    const selectable = raw
      .filter((item) => item.actionType !== 'open-colab-modal')
      .map((item) => (item.providerId === 'colab-bridge' ? { ...item, badge: `🔥 已预热 · ${gpuTag}` } : item));
    const current = providers.defaultByModality[modality];
    const currentKey = current ? `${current.providerConfigId}:${current.modelId}` : '';
    const matched = selectable.some((item) => item.key === currentKey);
    const boundCfg = current ? providers.configs.find((c) => c.id === current.providerConfigId) : undefined;
    const boundToColdColab = Boolean(current && boundCfg?.providerId === 'colab-bridge' && !matched);
    const outOfCuratedWarning = current && !matched && !boundToColdColab ? `${boundCfg ? `${boundCfg.name} · ` : ''}${current.modelId}` : null;
    return { selectable, hasHiddenColdColab, selectedKey: matched ? currentKey : '', boundToColdColab, outOfCuratedWarning };
  };
  return { text: buildOne('text'), image: buildOne('image'), video: buildOne('video'), tts: buildOne('tts') };
});

function formatOptionLabel(item: ModelHubSelectableItem): string {
  if (item.providerId === 'colab-bridge') return `${item.badge ?? '🔥 已预热'} · ${item.displayLabel} (${item.channelName})`;
  return item.badge ? `${item.channelName} · ${item.displayLabel} [${item.badge}]` : `${item.channelName} · ${item.displayLabel}`;
}

async function handleSelectModelOption(modality: Modality, key: string): Promise<void> {
  const item = selectorByModality.value[modality].selectable.find((entry) => entry.key === key);
  if (!item) return;
  const prevParams = { ...(providers.defaultByModality[modality]?.defaultParams ?? {}) };
  if (modality === 'text') {
    const explicitPrev = parseReasoningEffort(prevParams['reasoningEffort']);
    const targetCfg = providers.configs.find((c) => c.id === item.providerConfigId);
    const channelEffort = parseReasoningEffort(targetCfg?.extraConfig['reasoningEffort']);
    if (explicitPrev) prevParams['reasoningEffort'] = explicitPrev;
    else if (channelEffort) prevParams['reasoningEffort'] = channelEffort;
  }
  try {
    await providers.setModalityDefault(modality, item.providerConfigId, item.modelId, prevParams);
    triggerSwitchPulse(modality);
    system.pushToast(`已将 ${modality.toUpperCase()} 默认模型设为「${item.displayLabel}」`, 'success');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '切换默认模型失败', 'error', 3500);
  }
}

async function handleSelectEffort(effort: ReasoningEffortLevel): Promise<void> {
  const current = providers.defaultByModality.text;
  if (!current) {
    system.pushToast('请先绑定一个默认文本渠道后再设置思考强度', 'warn');
    return;
  }
  try {
    await providers.setModalityDefault('text', current.providerConfigId, current.modelId, { ...current.defaultParams, reasoningEffort: effort });
    triggerSwitchPulse('text');
    system.pushToast(`推理等级已同步为「${getReasoningEffortMeta(effort).label}」`, 'success');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '更新思考强度失败', 'error', 3200);
  }
}

function handleSaved(config: ProviderConfigPublic): void {
  managing.value = true;
  directory.value?.selectConfig(config);
}

function openCreateModal(): void {
  editingConfig.value = null; pendingPreset.value = null; modalOpen.value = true;
}
function openEditModal(cfg: ProviderConfigPublic): void {
  editingConfig.value = cfg; pendingPreset.value = null; modalOpen.value = true;
}

onMounted(() => {
  void Promise.all([
    colab.loadConfig(),
    colab.loadStatus(false),
    subs.loadAll(),
    ...(providers.configs.length === 0 ? [providers.loadAll()] : []),
  ]).catch((err: unknown) => {
    system.pushToast(err instanceof Error ? err.message : '加载算力与模型配置失败', 'warn', 3200);
  });
  const preset = providers.consumeMarketPreset();
  if (preset) { editingConfig.value = null; pendingPreset.value = preset; modalOpen.value = true; }
});
onUnmounted(() => {
  for (const timer of pulseTimers.values()) window.clearTimeout(timer);
  pulseTimers.clear();
});
</script>

<template>
  <div class="min-w-0 space-y-5">
    <header class="flex items-center justify-between gap-2">
      <h1 class="text-[22px] font-semibold tracking-tight">{{ title }}</h1>
      <button type="button" class="cd-btn cd-btn-primary cd-btn-sm" @click="openCreateModal">
        <Plus class="size-4" /> 添加服务商
      </button>
    </header>
    <div class="flex gap-7 border-b border-[var(--cd-border)] text-[14px] font-medium">
      <button
        v-for="tab in tabs" :key="tab.label" type="button"
        class="cursor-pointer border-b-2 px-1 pb-3 transition hover:text-[var(--cd-text-primary)]"
        :class="managing === tab.manage ? 'border-[var(--cd-accent-text)] text-[var(--cd-accent-text)]' : 'border-transparent text-[var(--cd-text-secondary)]'"
        :aria-pressed="managing === tab.manage" @click="managing = tab.manage"
      >
        {{ tab.label }}
      </button>
    </div>
    <ProviderDirectory v-show="managing" ref="directory" @edit="openEditModal" @select-video-channel="emit('select-video-channel', $event)" />
    <section v-if="!managing" class="rounded-2xl border border-[var(--cd-border)] bg-[var(--cd-bg-surface)] px-5">
      <div
        v-for="card in MODALITY_CONSOLE_CARDS" :key="card.key"
        class="grid items-start gap-3 border-b border-[var(--cd-border)] py-5 last:border-0 sm:grid-cols-[120px_minmax(0,1fr)]"
        :class="{ 'cd-switch-pulse': pulsingMap[card.key] }"
      >
        <h2 class="text-sm font-semibold sm:pt-2">{{ card.title }}</h2>
        <div class="min-w-0 space-y-3">
          <label class="flex flex-col gap-1.5">
            <div class="flex items-center justify-between gap-2 text-[12px]">
              <span class="font-medium text-[var(--cd-text-secondary)]">默认渠道与模型</span>
              <span class="cd-tabular text-[11.5px] text-[var(--cd-text-muted)]">可选 {{ selectorByModality[card.key].selectable.length }} 个</span>
            </div>
            <select
              class="cd-select w-full min-w-0 text-[13px]"
              :value="selectorByModality[card.key].selectedKey"
              @change="handleSelectModelOption(card.key, ($event.target as HTMLSelectElement).value)"
            >
              <option value="" disabled>
                {{
                  selectorByModality[card.key].boundToColdColab
                    ? '当前绑定 Colab 尚未预热 · 请切换渠道或先开机'
                    : selectorByModality[card.key].outOfCuratedWarning
                      ? `原绑定「${selectorByModality[card.key].outOfCuratedWarning}」已移出精选 · 请重新选择`
                      : selectorByModality[card.key].selectable.length === 0
                        ? '暂无可选模型，请在服务商管理中搭配模型'
                        : '选择已启用的精选模型...'
                }}
              </option>
              <option v-for="item in selectorByModality[card.key].selectable" :key="item.key" :value="item.key">{{ formatOptionLabel(item) }}</option>
            </select>
          </label>

          <div v-if="card.key === 'text'" class="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--cd-border-subtle)] pt-2.5">
            <span class="text-[12.5px] font-medium text-[var(--cd-text-secondary)]">推理等级</span>
            <div class="cd-seg">
              <button v-for="opt in REASONING_EFFORT_OPTIONS" :key="opt.value" type="button" class="cd-seg-btn" :class="currentEffort === opt.value ? 'cd-seg-btn-active' : ''" :title="opt.hint" @click="handleSelectEffort(opt.value)">{{ opt.label }}</button>
            </div>
          </div>
        </div>
      </div>
      <div
        v-if="Object.values(selectorByModality).some(state => state.hasHiddenColdColab)"
        class="flex flex-wrap items-center justify-between gap-2 py-4 text-[13px]"
      >
        <span class="flex items-center gap-2 text-[var(--cd-warn)]"><Flame class="size-4" />Colab 模型预热后才可选用</span>
        <button type="button" class="cd-btn cd-btn-sm" @click="system.openColabModal()">去开机预热 <ArrowRight class="size-4" /></button>
      </div>
    </section>
    <ProviderEditModal :open="modalOpen" :editing="editingConfig" :market-preset="pendingPreset" @saved="handleSaved" @close="modalOpen = false" />
  </div>
</template>
