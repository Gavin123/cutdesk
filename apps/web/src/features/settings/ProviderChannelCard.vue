<script setup lang="ts">
import { isSubscriptionProviderId, type ProviderConfigPublic } from '@cutdesk/shared';
import {
  Brain, CheckCircle2, Edit3, Layers, ChevronRight, MessageSquare, Image, Video, AudioLines, Radar, SlidersHorizontal, Sparkles, Star, Trash2,
} from 'lucide-vue-next';
import { computed, ref } from 'vue';
import { useProvidersStore, type DiscoveredModelItem } from '../../stores/providers.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import {
  extractChannelModels,
  isProviderCuratedMode,
  resolveProviderEnabledModels,
} from '../../utils/colab-warm-filter.js';
import {
  getReasoningEffortMeta,
  parseReasoningEffort,
  resolveEffectiveReasoningEffort,
} from '../../utils/reasoning-effort.js';
import { PROVIDER_BADGE_MAP } from './provider-presets.js';
import ProviderModelCuratorPanel from './ProviderModelCuratorPanel.vue';

const props = defineProps<{
  config: ProviderConfigPublic;
  isDefault: boolean;
  showName: boolean;
}>();

const emit = defineEmits<{
  (e: 'edit', config: ProviderConfigPublic): void;
  (e: 'select-video-channel', config: ProviderConfigPublic): void;
}>();

const providers = useProvidersStore();
const system = useSystemStore();

const probeResult = ref<{ ok: boolean; text: string } | null>(null);
const expanded = ref(false);
const toggling = ref(false);
const icons = { text: MessageSquare, image: Image, video: Video, tts: AudioLines };
const probing = ref(false);
const discovering = ref(false);
const applyingModelId = ref<string | null>(null);
const discoveredModels = ref<DiscoveredModelItem[]>([]);
const curatorOpen = ref(false);
const chipsExpanded = ref(false);
const COMPACT_CHIP_LIMIT = 6;

const MODALITY_LABELS: Readonly<Record<string, string>> = {
  text: '文本',
  image: '图像',
  video: '视频',
  tts: '语音',
};

const adapterBadge = computed(() =>
  PROVIDER_BADGE_MAP[props.config.providerId] ?? {
    label: props.config.providerId,
    cls: 'border-[var(--cd-border-strong)] bg-[var(--cd-bg-elevated)] text-[var(--cd-text-secondary)]',
  },
);

const isCurated = computed(() => isProviderCuratedMode(props.config));
const enabledModels = computed(() => resolveProviderEnabledModels(props.config));
const catalogTotalCount = computed(() =>
  Math.max(extractChannelModels(props.config).length, enabledModels.value.length, discoveredModels.value.length),
);

/** 有效默认模型（用于芯片星标高亮并置顶排序） */
const highlightedDefaultModel = computed(() => {
  if (props.config.defaultModel && enabledModels.value.includes(props.config.defaultModel)) {
    return props.config.defaultModel;
  }
  return enabledModels.value[0] ?? props.config.defaultModel;
});

/** 默认模型置顶的排序列表：默认仅展示前 6 个芯片防满屏拥挤，可一键就地展开 */
const orderedEnabledModels = computed(() => {
  const def = highlightedDefaultModel.value;
  if (!def || !enabledModels.value.includes(def)) return enabledModels.value;
  return [def, ...enabledModels.value.filter((id) => id !== def)];
});
const visibleEnabledModels = computed(() =>
  chipsExpanded.value ? orderedEnabledModels.value : orderedEnabledModels.value.slice(0, COMPACT_CHIP_LIMIT),
);
const hiddenChipCount = computed(() =>
  Math.max(0, orderedEnabledModels.value.length - COMPACT_CHIP_LIMIT),
);

/** 文本渠道当前展示的推理等级徽标（默认渠道优先显示全局生效档位） */
const textEffortMeta = computed(() => {
  if (props.config.modality !== 'text') return null;
  const globalParams = props.isDefault ? providers.defaultByModality.text?.defaultParams : undefined;
  return getReasoningEffortMeta(resolveEffectiveReasoningEffort(globalParams, props.config.extraConfig));
});

async function handleToggleEnabled(): Promise<void> {
  toggling.value = true;
  try {
    const next = !props.config.enabled;
    await providers.updateProvider(props.config.id, { enabled: next });
    system.pushToast(next ? `已启用渠道「${props.config.name}」` : `已停用渠道「${props.config.name}」`, 'info');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '更新渠道状态失败', 'error', 3500);
  } finally {
    toggling.value = false;
  }
}

async function handleBindDefault(): Promise<void> {
  const targetModel = highlightedDefaultModel.value;
  if (isCurated.value && enabledModels.value.length === 0) {
    system.pushToast('该渠道未勾选任何精选模型，请先点击「搭配模型」勾选后再设为默认', 'warn', 3400);
    return;
  }
  if (!targetModel) {
    system.pushToast('该渠道暂无可用模型，请先配置或搭配模型', 'warn', 3200);
    return;
  }
  try {
    const prevParams = { ...(providers.defaultByModality[props.config.modality]?.defaultParams ?? {}) };
    if (props.config.modality === 'text') {
      const explicitPrev = parseReasoningEffort(prevParams['reasoningEffort']);
      const channelEffort = parseReasoningEffort(props.config.extraConfig['reasoningEffort']);
      if (explicitPrev) prevParams['reasoningEffort'] = explicitPrev;
      else if (channelEffort) prevParams['reasoningEffort'] = channelEffort;
    }
    await providers.setModalityDefault(props.config.modality, props.config.id, targetModel, prevParams);
    system.pushToast(`已将「${props.config.name}」(${targetModel}) 设为 ${props.config.modality.toUpperCase()} 默认路由`, 'success');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '绑定默认路由失败', 'error', 3500);
  }
}

async function handleProbe(): Promise<void> {
  probing.value = true;
  try {
    const res = await providers.probeProvider(props.config.id);
    probeResult.value = { ok: res.ok, text: `${res.ok ? '连通正常' : '连通异常'} (${res.latencyMs}ms)：${res.message}` };
  } catch (err) {
    probeResult.value = { ok: false, text: err instanceof Error ? err.message : '探活失败' };
  } finally {
    probing.value = false;
  }
}

/** 实网拉取该渠道最新可用模型列表，供精选搭配面板筛选勾选 */
async function handleDiscover(): Promise<void> {
  discovering.value = true;
  try {
    const list = await providers.discoverModels(props.config.id);
    discoveredModels.value = list;
    system.pushToast(`已从实网拉取 ${list.length} 个可用模型，请勾选并保存精选搭配`, 'success', 2800);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '拉取模型列表失败', 'error', 3400);
  } finally {
    discovering.value = false;
  }
}

function handleToggleCurator(): void {
  curatorOpen.value = !curatorOpen.value;
  if (
    curatorOpen.value
    && discoveredModels.value.length === 0
    && catalogTotalCount.value <= 1
    && props.config.providerId !== 'mock-studio'
    && props.config.providerId !== 'colab-bridge'
  ) {
    void handleDiscover();
  }
}

/** 单击已启用模型芯片：一键设为本渠道默认模型并同步全局路由 */
async function handleQuickSwitchDefault(modelId: string): Promise<void> {
  if (applyingModelId.value) return;
  applyingModelId.value = modelId;
  try {
    await providers.updateProvider(props.config.id, { defaultModel: modelId });
    if (props.config.enabled) {
      const currentGlobal = providers.defaultByModality[props.config.modality];
      const nextParams = { ...(currentGlobal?.defaultParams ?? {}) };
      if (props.config.modality === 'text') {
        const explicitPrev = parseReasoningEffort(nextParams['reasoningEffort']);
        const channelEffort = parseReasoningEffort(props.config.extraConfig['reasoningEffort']);
        if (explicitPrev) nextParams['reasoningEffort'] = explicitPrev;
        else if (channelEffort) nextParams['reasoningEffort'] = channelEffort;
      }
      await providers.setModalityDefault(props.config.modality, props.config.id, modelId, nextParams);
    }
    await providers.loadAll();
    system.pushToast(
      props.config.enabled
        ? `已将「${props.config.name}」默认模型设为 ${modelId} 并同步至全局 ${props.config.modality.toUpperCase()} 路由`
        : `已将「${props.config.name}」默认模型切换为 ${modelId}`,
      'success',
      2800,
    );
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '切换默认模型失败', 'error', 3400);
  } finally {
    applyingModelId.value = null;
  }
}

async function handleDelete(): Promise<void> {
  try {
    await providers.deleteProvider(props.config.id);
    system.pushToast(`渠道「${props.config.name}」已删除`, 'info');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '删除渠道失败', 'error', 3500);
  }
}
</script>

<template>
  <article class="border-t border-[var(--cd-border)] last:border-b">
    <div class="flex min-h-[64px] flex-wrap items-center gap-2 py-3 sm:gap-5 xl:gap-10">
      <div class="flex min-w-0 flex-1 items-center gap-2.5">
        <component :is="icons[config.modality]" class="size-4.5 shrink-0 text-[var(--cd-text-secondary)]" />
        <div class="min-w-0">
          <div class="whitespace-nowrap text-[14px] font-medium">{{ MODALITY_LABELS[config.modality] }}模型</div>
          <div v-if="showName" class="truncate text-xs text-[var(--cd-text-secondary)]" :title="config.name">{{ config.name }}</div>
        </div>
      </div>
      <span class="text-[13px] tabular-nums text-[var(--cd-text-secondary)]" title="已选模型 / 模型总数">{{ enabledModels.length }} / {{ catalogTotalCount }}</span>
      <button
        type="button" role="switch" :aria-checked="config.enabled" :aria-label="config.name"
        :disabled="toggling" :title="config.enabled ? '停用渠道' : '启用渠道'"
        class="h-5 w-9 cursor-pointer rounded-full p-0.5 transition disabled:opacity-50"
        :class="config.enabled ? 'bg-[var(--cd-accent)]' : 'bg-[var(--cd-text-muted)]'" @click="handleToggleEnabled"
      >
        <span class="block size-4 rounded-full bg-white shadow-sm transition-transform" :class="{ 'translate-x-4': config.enabled }" />
      </button>
      <button
        type="button" class="flex cursor-pointer items-center gap-1 py-1 hover:text-[var(--cd-accent-text)]"
        :aria-expanded="expanded" @click="expanded = !expanded"
      >
        {{ expanded ? '收起' : '管理' }} <ChevronRight class="size-4 transition-transform" :class="{ 'rotate-90': expanded }" />
      </button>
    </div>
    <div v-if="expanded" class="mb-4 wrap-anywhere rounded-xl bg-[var(--cd-bg-elevated)] p-4">
      <div class="flex flex-wrap items-start justify-between gap-3">
        <div class="space-y-1.5">
          <div class="flex flex-wrap items-center gap-2">
            <span class="text-[15px] font-semibold text-[var(--cd-text-primary)]">{{ config.name }}</span>
            <span class="cd-pill font-medium" :class="adapterBadge.cls">{{ adapterBadge.label }}</span>
            <span class="cd-pill font-mono uppercase">
              {{ MODALITY_LABELS[config.modality] ?? config.modality }} · {{ config.modality }}
            </span>
            <span v-if="isCurated" class="cd-pill cd-tabular" :class="enabledModels.length > 0 ? 'cd-pill-accent' : 'cd-pill-warn'">
              <Sparkles class="h-3 w-3" />
              <span>精选模式 · {{ enabledModels.length }}/{{ catalogTotalCount }}</span>
            </span>
            <span v-else class="cd-pill cd-tabular">兼容全量 · {{ enabledModels.length }} 个</span>
            <span v-if="isDefault" class="cd-pill cd-pill-ok">当前默认</span>
            <span
              v-if="textEffortMeta"
              class="cd-pill"
              :class="textEffortMeta.value === 'off' ? '' : 'cd-pill-accent'"
              :title="`默认推理等级：${textEffortMeta.label}（${textEffortMeta.hint}）`"
            >
              <Brain class="h-3 w-3" />
              <span>推理: {{ textEffortMeta.label }}</span>
            </span>
            <span v-if="!config.enabled" class="cd-pill cd-pill-warn">已停用</span>
          </div>

          <div class="flex flex-wrap items-center gap-3 text-[13px] text-[var(--cd-text-secondary)]">
            <span v-if="config.defaultModel" class="font-mono text-[var(--cd-text-primary)]">
              默认模型：<strong class="font-semibold text-[var(--cd-accent-text)]">{{ config.defaultModel }}</strong>
            </span>
            <span v-if="config.maskedApiKey" class="font-mono text-[12.5px] text-[var(--cd-ok)]">
              密钥：{{ config.maskedApiKey }}
            </span>
            <span v-else-if="isSubscriptionProviderId(config.providerId)" class="text-[12.5px] text-violet-300">
              OAuth 订阅自动续期鉴权（托管免 Key）
            </span>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-1.5">
          <button type="button" class="cd-btn cd-btn-sm" @click="emit('edit', config)">
            <Edit3 class="h-3.5 w-3.5" />
            <span>编辑</span>
          </button>
          <button type="button" class="cd-btn cd-btn-sm" :disabled="probing" @click="handleProbe">
            <Radar class="h-3.5 w-3.5" :class="probing ? 'animate-spin' : ''" />
            <span>{{ probing ? '探活中...' : '测试连通' }}</span>
          </button>
          <button
            type="button"
            class="cd-btn cd-btn-sm"
            :class="curatorOpen ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]' : ''"
            @click="handleToggleCurator"
          >
            <SlidersHorizontal class="h-3.5 w-3.5" />
            <span>{{ curatorOpen ? '收起搭配' : '搭配模型' }}</span>
          </button>
          <button type="button" class="cd-btn cd-btn-sm" :disabled="!config.enabled" @click="handleBindDefault">
            <CheckCircle2 class="h-3.5 w-3.5 text-[var(--cd-ok)]" />
            <span>设为默认</span>
          </button>
          <button v-if="config.modality === 'video'" type="button" class="cd-btn cd-btn-sm" @click="emit('select-video-channel', config)">
            <Layers class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" />
            <span>5 层中转</span>
          </button>
          <button type="button" class="cd-btn cd-btn-sm cd-btn-danger" title="删除渠道" @click="handleDelete">
            <Trash2 class="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <!-- 已启用精选模型紧凑芯片栏 -->
      <div class="mt-3 rounded-xl border border-[var(--cd-border-subtle)] bg-[var(--cd-bg-surface)] px-3 py-2.5">
        <div class="mb-2 flex flex-wrap items-center justify-between gap-2 text-[12px]">
          <span class="font-medium text-[var(--cd-text-secondary)]">
            已启用 <strong class="cd-tabular text-[var(--cd-text-primary)]">{{ enabledModels.length }}</strong> 个{{ isCurated ? '精选' : '可用' }}模型
            <span class="ml-1.5 font-normal text-[var(--cd-text-muted)]">· 单击芯片一键设为默认并同步全局路由</span>
          </span>
          <button
            type="button"
            class="cursor-pointer font-medium text-[var(--cd-accent-text)] hover:underline"
            @click="handleToggleCurator"
          >
            {{ curatorOpen ? '收起搭配工作台' : '拉取与搭配模型 →' }}
          </button>
        </div>

        <div
          v-if="enabledModels.length === 0"
          class="flex items-center justify-between rounded-lg border border-dashed border-[var(--cd-border)] px-3 py-2 text-[12.5px] text-[var(--cd-warn)]"
        >
          <span>当前未勾选任何模型，此渠道已从使用侧下拉隐藏</span>
          <button type="button" class="cursor-pointer font-semibold text-[var(--cd-accent-text)] hover:underline" @click="curatorOpen = true">
            立即勾选
          </button>
        </div>

        <div v-else class="flex flex-wrap items-center gap-1.5" :class="chipsExpanded && orderedEnabledModels.length > 12 ? 'max-h-36 overflow-y-auto pr-1' : ''">
          <button
            v-for="modelId in visibleEnabledModels"
            :key="modelId"
            type="button"
            class="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 font-mono text-[12px] transition"
            :class="
              highlightedDefaultModel === modelId
                ? 'border-[var(--cd-accent)] bg-[var(--cd-accent-muted)] font-semibold text-[var(--cd-accent-text)] shadow-xs'
                : 'border-[var(--cd-border)] bg-[var(--cd-bg-card)] text-[var(--cd-text-primary)] hover:border-[var(--cd-accent-border)] hover:bg-[var(--cd-bg-hover)]'
            "
            :disabled="applyingModelId !== null"
            :title="highlightedDefaultModel === modelId ? '当前默认模型（点击同步全局路由）' : '单击设为默认模型并同步全局路由'"
            @click="handleQuickSwitchDefault(modelId)"
          >
            <Star
              v-if="highlightedDefaultModel === modelId"
              class="h-3 w-3 shrink-0 fill-current text-[var(--cd-warn)]"
            />
            <span>{{ modelId }}</span>
          </button>

          <button
            v-if="hiddenChipCount > 0"
            type="button"
            class="inline-flex cursor-pointer items-center rounded-lg border border-dashed border-[var(--cd-accent-border)] px-2.5 py-1 text-[12px] font-medium text-[var(--cd-accent-text)] transition hover:bg-[var(--cd-accent-muted)]"
            @click="chipsExpanded = !chipsExpanded"
          >
            {{ chipsExpanded ? '收起多余模型' : `+${hiddenChipCount} 个 · 展开全部` }}
          </button>
        </div>
      </div>

      <div
        v-if="probeResult"
        class="mt-3 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-3.5 py-2 text-[13px]"
        :class="probeResult.ok ? 'text-[var(--cd-ok)]' : 'text-[var(--cd-danger)]'"
      >
        {{ probeResult.text }}
      </div>

      <ProviderModelCuratorPanel
        v-if="curatorOpen"
        :config="config"
        :discovered-models="discoveredModels"
        :discovering="discovering"
        @close="curatorOpen = false"
        @discover="handleDiscover"
      />
    </div>
  </article>
</template>
