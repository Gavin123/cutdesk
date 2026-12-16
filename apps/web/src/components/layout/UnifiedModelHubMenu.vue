<script setup lang="ts">
import type { Modality } from '@cutdesk/shared';
import {
  ArrowRight, Brain, Check, ChevronDown, Compass, Cpu, ExternalLink, Film,
  Flame, Image as ImageIcon, MessageSquare, RefreshCw, Sparkles, Volume2,
} from 'lucide-vue-next';
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { RouterLink } from 'vue-router';
import { useColabStore } from '../../stores/colab.store.js';
import { useProvidersStore } from '../../stores/providers.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import { buildModalitySelectableModels, type ModelHubSelectableItem } from '../../utils/colab-warm-filter.js';
import {
  getReasoningEffortMeta,
  parseReasoningEffort,
  REASONING_EFFORT_OPTIONS,
  resolveEffectiveReasoningEffort,
  type ReasoningEffortLevel,
} from '../../utils/reasoning-effort.js';

interface ModalityViewModel {
  options: ModelHubSelectableItem[];
  coldColabItem: ModelHubSelectableItem | null;
  colabHint: string;
}

const MODALITY_SECTIONS: ReadonlyArray<{ key: Modality; title: string; short: string }> = [
  { key: 'text', title: 'LLM 对话与推理', short: 'LLM' },
  { key: 'image', title: '图像生成', short: 'IMG' },
  { key: 'video', title: '视频生成', short: 'VID' },
  { key: 'tts', title: '语音合成 TTS', short: 'TTS' },
];

const providers = useProvidersStore();
const system = useSystemStore();
const colab = useColabStore();

const open = ref(false);
const refreshing = ref(false);
const switchingKey = ref<string | null>(null);
const rootRef = ref<HTMLElement | null>(null);

const textDefault = computed(() => providers.defaultByModality.text);
const currentTextLabel = computed(() => textDefault.value?.modelId ?? '未配置 LLM');

const currentEffort = computed<ReasoningEffortLevel>(() => {
  const def = textDefault.value;
  const cfg = def ? providers.configs.find((c) => c.id === def.providerConfigId) : undefined;
  return resolveEffectiveReasoningEffort(def?.defaultParams, cfg?.extraConfig);
});
const currentEffortMeta = computed(() => getReasoningEffortMeta(currentEffort.value));

const dotModalities = computed(() =>
  (['image', 'video', 'tts'] as const).map((key) => {
    const def = providers.defaultByModality[key];
    return {
      key,
      short: key === 'image' ? 'IMG' : key === 'video' ? 'VID' : 'TTS',
      ready: Boolean(def),
      tip: def ? `${key.toUpperCase()}：${def.modelId}` : `${key.toUpperCase()}：尚未配置默认路由`,
    };
  }),
);

/** 按模态构建「精选启用 + 所热即所得」可选模型与未预热 Colab 引导状态 */
const modalityViewMap = computed<Record<Modality, ModalityViewModel>>(() => {
  const colabModels = colab.catalog?.models ?? [];
  const st = colab.status;
  const buildFor = (modality: Modality): ModalityViewModel => {
    const allItems = buildModalitySelectableModels({
      modality,
      configs: providers.configs,
      colabStatus: st,
      colabModels,
    });
    const options = allItems.filter((item) => item.actionType !== 'open-colab-modal');
    const coldColabItem = allItems.find((item) => item.actionType === 'open-colab-modal') ?? null;
    const colabHint = st?.runtimeState === 'starting'
      ? `启动中 · ${st.bootProgress.stageLabel}`
      : st?.comfyReady
        ? `当前显卡尚未预热${modality === 'image' ? '图像' : '视频'}工作流`
        : '云端 GPU 未连接';
    return { options, coldColabItem, colabHint };
  };
  return { text: buildFor('text'), image: buildFor('image'), video: buildFor('video'), tts: buildFor('tts') };
});

const colabSummary = computed(() => {
  const st = colab.status;
  if (!st || st.runtimeState === 'offline') return { dot: 'bg-[var(--cd-text-muted)]', label: 'Colab 云端 GPU · 未连接' };
  if (st.comfyReady) {
    const gpu = st.runningGpu ?? st.activeRuntime?.accelerator ?? 'GPU';
    const warmed = new Set([...st.warmedImageModes, ...st.warmedVideoModes]).size;
    return { dot: 'bg-[var(--cd-ok)] shadow-[0_0_8px_rgba(16,185,129,0.8)] animate-pulse', label: `Colab ${gpu} 运行中 · 已预热 ${warmed} 个模型` };
  }
  if (st.runtimeState === 'starting') return { dot: 'bg-[var(--cd-warn)] animate-pulse', label: `Colab 算力启动中 · ${st.bootProgress.stageLabel}` };
  if (st.runtimeState === 'running_warming') return { dot: 'bg-[var(--cd-warn)] animate-pulse', label: `Colab ${st.runningGpu ?? 'GPU'} 已在线 · 点击重新预热 ComfyUI` };
  return { dot: 'bg-[var(--cd-warn)]', label: 'Colab 算力待机 · 点击一键开机预热' };
});

function isOptionSelected(modality: Modality, item: ModelHubSelectableItem): boolean {
  const def = providers.defaultByModality[modality];
  return Boolean(def && def.providerConfigId === item.providerConfigId && def.modelId === item.modelId);
}

function providerTagMeta(providerId: string): { label: string; cls: string } | null {
  if (providerId === 'grok-build') return { label: 'SuperGrok', cls: 'hub-tag-grok' };
  if (providerId === 'gemini-vertex') return { label: 'Vertex', cls: 'hub-tag-vertex' };
  if (providerId === 'colab-bridge') return { label: 'Colab GPU', cls: 'hub-tag-colab' };
  return null;
}

async function handleSelectOption(modality: Modality, item: ModelHubSelectableItem): Promise<void> {
  if (item.actionType === 'open-colab-modal') {
    handleOpenColab();
    return;
  }
  if (switchingKey.value) return;
  switchingKey.value = `${modality}:${item.key}`;
  try {
    const existingParams = modality === 'text' && textDefault.value ? { ...textDefault.value.defaultParams } : {};
    if (modality === 'text') {
      const explicitPrev = parseReasoningEffort(existingParams['reasoningEffort']);
      const targetCfg = providers.configs.find((c) => c.id === item.providerConfigId);
      const channelEffort = parseReasoningEffort(targetCfg?.extraConfig['reasoningEffort']);
      if (explicitPrev) existingParams['reasoningEffort'] = explicitPrev;
      else if (channelEffort) existingParams['reasoningEffort'] = channelEffort;
    }
    await providers.setModalityDefault(modality, item.providerConfigId, item.modelId, existingParams);
    system.pushToast(`已将 ${modality.toUpperCase()} 切换为「${item.displayLabel}」`, 'success', 2200);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '切换默认模型失败', 'error', 3200);
  } finally {
    switchingKey.value = null;
  }
}

async function handleSetEffort(effort: ReasoningEffortLevel): Promise<void> {
  const def = textDefault.value;
  if (!def) {
    system.pushToast('请先选择默认 LLM 渠道后再调整思考强度', 'warn', 2600);
    return;
  }
  if (currentEffort.value === effort || switchingKey.value) return;
  switchingKey.value = `effort:${effort}`;
  try {
    await providers.setModalityDefault('text', def.providerConfigId, def.modelId, { ...def.defaultParams, reasoningEffort: effort });
    system.pushToast(`LLM 推理等级已切换为「${getReasoningEffortMeta(effort).label}」`, 'success', 2000);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '更新思考强度失败', 'error', 3000);
  } finally {
    switchingKey.value = null;
  }
}

async function handleRefresh(): Promise<void> {
  if (refreshing.value) return;
  refreshing.value = true;
  try {
    await providers.loadAll();
    await Promise.all([
      colab.loadConfig().catch((err) => { console.debug('[colab:config]', err); }),
      colab.loadStatus(false).catch((err) => { console.debug('[colab:status]', err); }),
    ]);
    system.pushToast('模型中枢与算力状态已同步', 'info', 1800);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '刷新模型中枢失败', 'error', 3000);
  } finally {
    refreshing.value = false;
  }
}

function handleOpenColab(): void {
  open.value = false;
  system.openColabModal();
}

function handleDocumentPointerDown(event: PointerEvent): void {
  if (open.value && rootRef.value && event.target instanceof Node && !rootRef.value.contains(event.target)) open.value = false;
}

function handleDocumentKeydown(event: KeyboardEvent): void {
  if (open.value && event.key === 'Escape') open.value = false;
}

onMounted(() => {
  document.addEventListener('pointerdown', handleDocumentPointerDown);
  document.addEventListener('keydown', handleDocumentKeydown);
});

onUnmounted(() => {
  document.removeEventListener('pointerdown', handleDocumentPointerDown);
  document.removeEventListener('keydown', handleDocumentKeydown);
});
</script>

<template>
  <div ref="rootRef" class="relative">
    <button
      type="button"
      class="flex h-9 items-center gap-2 rounded-full border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-3 text-[13px] transition hover:border-[var(--cd-accent-border)] hover:bg-[var(--cd-bg-hover)]"
      :class="open ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)]' : ''"
      title="统一模型中枢（LLM / 图像 / 视频 / TTS）"
      @click="open = !open"
    >
      <span class="h-2 w-2 shrink-0 rounded-full" :class="textDefault ? 'bg-[var(--cd-ok)]' : 'bg-[var(--cd-warn)]'" />
      <span class="max-w-[136px] truncate font-medium text-[var(--cd-text-primary)]">{{ currentTextLabel }}</span>
      <span
        v-if="textDefault"
        class="inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[11px] font-semibold leading-none"
        :class="
          currentEffort === 'off'
            ? 'bg-[var(--cd-bg-surface)] text-[var(--cd-text-muted)]'
            : 'bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]'
        "
        :title="`全局 LLM 推理级别：${currentEffortMeta.label}（${currentEffortMeta.hint}）`"
      >
        <Brain class="h-3 w-3 shrink-0" />
        <span>{{ currentEffortMeta.shortLabel }}</span>
      </span>
      <span class="h-3.5 w-px bg-[var(--cd-border-strong)]" />
      <span class="flex items-center gap-2">
        <span v-for="dot in dotModalities" :key="dot.key" class="flex items-center gap-1 font-mono text-[11.5px] text-[var(--cd-text-muted)]" :title="dot.tip">
          <span class="h-1.5 w-1.5 rounded-full" :class="dot.ready ? 'bg-[var(--cd-ok)]' : 'bg-[var(--cd-warn)]'" />
          <span class="hidden xl:inline">{{ dot.short }}</span>
        </span>
      </span>
      <ChevronDown class="h-4 w-4 text-[var(--cd-text-muted)] transition-transform duration-150" :class="open ? 'rotate-180' : ''" />
    </button>

    <Transition name="cd-popover">
      <section
        v-if="open"
        class="cd-glass-popover absolute right-0 top-11 z-50 flex max-h-[620px] w-[448px] flex-col overflow-hidden rounded-2xl border border-[var(--cd-border-strong)] shadow-[var(--cd-shadow-panel)]"
        style="background: var(--cd-overlay-bg)"
      >
        <header class="border-b border-[var(--cd-border)] px-4 py-3">
          <div class="flex items-center justify-between">
            <div class="flex items-center gap-2">
              <span class="h-2 w-2 rounded-full bg-[var(--cd-accent)]" />
              <span class="text-[14px] font-semibold text-[var(--cd-text-primary)]">模型中枢 · 全站实时同步</span>
            </div>
            <div class="flex items-center gap-1">
              <button type="button" class="cd-btn cd-btn-sm cd-btn-ghost !px-2" :disabled="refreshing" title="刷新模型列表" @click="handleRefresh">
                <RefreshCw class="h-3.5 w-3.5" :class="refreshing ? 'animate-spin' : ''" />
              </button>
              <RouterLink to="/marketplace" class="cd-btn cd-btn-sm cd-btn-ghost !px-2 text-[var(--cd-ok)]" @click="open = false">
                <Compass class="h-3.5 w-3.5" />
                <span>模型广场</span>
              </RouterLink>
              <RouterLink to="/settings" class="cd-btn cd-btn-sm cd-btn-ghost !px-2 text-[var(--cd-accent-text)]" @click="open = false">
                <span>管理渠道</span>
                <ExternalLink class="h-3.5 w-3.5" />
              </RouterLink>
            </div>
          </div>
          <div class="mt-1.5 flex items-center gap-1.5 text-[11.5px] text-[var(--cd-text-muted)]">
            <Sparkles class="h-3 w-3 shrink-0 text-[var(--cd-accent-text)]" />
            <span>仅展示各渠道已勾选启用的精选模型</span>
          </div>
          <div class="mt-2.5 flex items-center justify-between gap-2 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-card)] px-3 py-2">
            <div class="min-w-0">
              <div class="flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--cd-text-primary)]">
                <Brain class="h-3.5 w-3.5 shrink-0 text-[var(--cd-accent-text)]" />
                <span>全局 LLM 推理级别</span>
              </div>
              <div class="mt-0.5 truncate text-[11px] text-[var(--cd-text-muted)]">
                {{ currentEffortMeta.hint }} · 全局同步生效
              </div>
            </div>
            <div class="cd-seg shrink-0">
              <button
                v-for="opt in REASONING_EFFORT_OPTIONS"
                :key="opt.value"
                type="button"
                class="cd-seg-btn !h-7 !px-2 !text-[12px]"
                :class="currentEffort === opt.value ? 'cd-seg-btn-active' : ''"
                :disabled="!textDefault || switchingKey !== null"
                :title="`${opt.label}：${opt.hint}`"
                @click="handleSetEffort(opt.value)"
              >
                {{ opt.label }}
              </button>
            </div>
          </div>
        </header>

        <div class="flex-1 space-y-3.5 overflow-y-auto p-3.5">
          <div v-for="sec in MODALITY_SECTIONS" :key="sec.key" class="rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-card)] p-3">
            <div class="mb-2.5 flex items-center justify-between gap-2">
              <div class="flex items-center gap-2 text-[13.5px] font-semibold text-[var(--cd-text-primary)]">
                <MessageSquare v-if="sec.key === 'text'" class="h-4 w-4 text-[var(--cd-accent-text)]" />
                <ImageIcon v-else-if="sec.key === 'image'" class="h-4 w-4 text-[var(--cd-ok)]" />
                <Film v-else-if="sec.key === 'video'" class="h-4 w-4 text-[var(--cd-warn)]" />
                <Volume2 v-else class="h-4 w-4 text-[var(--cd-spotlight)]" />
                <span>{{ sec.title }}</span>
              </div>
              <span class="cd-pill max-w-[190px] truncate font-mono text-[12px]" :class="providers.defaultByModality[sec.key] ? 'cd-pill-ok' : 'cd-pill-warn'">
                {{ providers.defaultByModality[sec.key]?.modelId ?? '未绑定' }}
              </span>
            </div>

            <div
              v-if="modalityViewMap[sec.key].options.length === 0 && !modalityViewMap[sec.key].coldColabItem"
              class="flex items-center justify-between rounded-lg border border-dashed border-[var(--cd-border)] px-3 py-2.5 text-[13px] text-[var(--cd-text-muted)]"
            >
              <span>暂无已勾选的 {{ sec.short }} 精选模型</span>
              <RouterLink to="/settings" class="font-medium text-[var(--cd-accent-text)] hover:underline" @click="open = false">前往搭配</RouterLink>
            </div>

            <div v-if="modalityViewMap[sec.key].options.length > 0" class="space-y-1.5">
              <button
                v-for="item in modalityViewMap[sec.key].options"
                :key="item.key"
                type="button"
                class="flex w-full items-center justify-between gap-2.5 rounded-lg border px-3 py-2.5 text-left transition"
                :class="isOptionSelected(sec.key, item) ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-text-primary)]' : 'border-transparent bg-[var(--cd-bg-elevated)] text-[var(--cd-text-secondary)] hover:border-[var(--cd-border-strong)] hover:text-[var(--cd-text-primary)]'"
                :disabled="switchingKey !== null"
                @click="handleSelectOption(sec.key, item)"
              >
                <div class="min-w-0 flex-1 space-y-1">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span class="truncate text-[13.5px] font-semibold leading-snug text-[var(--cd-text-primary)]">{{ item.displayLabel }}</span>
                    <span v-if="providerTagMeta(item.providerId)" class="hub-tag" :class="providerTagMeta(item.providerId)!.cls">
                      {{ providerTagMeta(item.providerId)!.label }}
                    </span>
                    <span v-if="item.providerId === 'colab-bridge' && item.badge" class="cd-pill cd-pill-ok !py-0.5 !text-[11.5px]">
                      <Flame class="h-3 w-3" />
                      <span>{{ item.badge }}</span>
                    </span>
                    <span v-if="item.providerId === 'colab-bridge' && item.adultLevel === 'nsfw'" class="hub-tag hub-tag-nsfw">18+</span>
                    <span v-else-if="item.providerId === 'colab-bridge' && item.adultLevel === 'capable'" class="hub-tag hub-tag-capable">可成人向</span>
                  </div>
                  <div class="truncate text-[12px] text-[var(--cd-text-muted)]">
                    {{ item.channelName }}<span class="mx-1 opacity-50">·</span><span class="font-mono">{{ item.modelId }}</span>
                  </div>
                </div>
                <Check v-if="isOptionSelected(sec.key, item)" class="h-4 w-4 shrink-0 text-[var(--cd-accent-text)]" />
              </button>
            </div>

            <!-- Colab 已配置但未预热引导条 -->
            <button
              v-if="modalityViewMap[sec.key].coldColabItem"
              type="button"
              class="mt-2 flex w-full items-center justify-between gap-2 rounded-lg border border-[var(--cd-warn)]/35 bg-[var(--cd-warn-bg)] px-3 py-2.5 text-left text-[13px] font-medium text-[var(--cd-warn)] transition hover:border-[var(--cd-warn)]/60 hover:brightness-105"
              @click="handleOpenColab"
            >
              <span class="flex min-w-0 items-center gap-2">
                <Cpu class="h-4 w-4 shrink-0" />
                <span class="truncate">Colab 算力未预热（{{ modalityViewMap[sec.key].colabHint }}）</span>
              </span>
              <span class="flex shrink-0 items-center gap-1 font-semibold">
                <span>去开机预热</span>
                <ArrowRight class="h-3.5 w-3.5" />
              </span>
            </button>
          </div>
        </div>

        <footer class="border-t border-[var(--cd-border)] bg-[var(--cd-bg-surface)] px-3.5 py-2.5">
          <button
            type="button"
            class="flex w-full items-center justify-between rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-3 py-2 text-[13px] transition hover:border-[var(--cd-accent-border)] hover:bg-[var(--cd-bg-hover)]"
            @click="handleOpenColab"
          >
            <span class="flex min-w-0 items-center gap-2">
              <Cpu class="h-4 w-4 shrink-0 text-[var(--cd-accent-text)]" />
              <span class="h-2 w-2 shrink-0 rounded-full" :class="colabSummary.dot" />
              <span class="truncate font-medium text-[var(--cd-text-primary)]">{{ colabSummary.label }}</span>
            </span>
            <span class="shrink-0 text-[12.5px] font-semibold text-[var(--cd-accent-text)]">算力台 →</span>
          </button>
        </footer>
      </section>
    </Transition>
  </div>
</template>

<style scoped>
.hub-tag { display: inline-flex; align-items: center; padding: 1px 7px; border-radius: 999px; font-size: 11.5px; font-weight: 600; line-height: 1.45; border: 1px solid transparent; }
.hub-tag-grok { border-color: rgba(168, 85, 247, 0.4); background: rgba(168, 85, 247, 0.16); color: #c084fc; }
.hub-tag-vertex { border-color: rgba(59, 130, 246, 0.4); background: rgba(59, 130, 246, 0.16); color: #60a5fa; }
.hub-tag-colab { border-color: rgba(16, 185, 129, 0.4); background: rgba(16, 185, 129, 0.16); color: #34d399; }
.hub-tag-nsfw { border-color: rgba(244, 63, 94, 0.45); background: rgba(244, 63, 94, 0.16); color: #fda4af; }
.hub-tag-capable { border-color: rgba(168, 85, 247, 0.45); background: rgba(168, 85, 247, 0.16); color: #d8b4fe; }
:global([data-theme='light']) .hub-tag-grok { color: #7e22ce; background: rgba(147, 51, 234, 0.11); }
:global([data-theme='light']) .hub-tag-vertex { color: #1d4ed8; background: rgba(37, 99, 235, 0.11); }
:global([data-theme='light']) .hub-tag-colab { color: #047857; background: rgba(5, 150, 105, 0.11); }
:global([data-theme='light']) .hub-tag-nsfw { color: #be123c; background: rgba(225, 29, 72, 0.11); }
:global([data-theme='light']) .hub-tag-capable { color: #7e22ce; background: rgba(147, 51, 234, 0.11); }
</style>
