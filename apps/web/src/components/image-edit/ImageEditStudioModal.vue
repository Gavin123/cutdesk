<script setup lang="ts">
import type { AspectRatio, JobRecord, MediaAssetRef, Take } from '@cutdesk/shared';
import { Check, Layers, Loader2, RotateCcw, Sparkles, Wand2, X } from 'lucide-vue-next';
import { computed, onUnmounted, ref, watch } from 'vue';
import { useColabStore } from '../../stores/colab.store.js';
import { useHistoryStore } from '../../stores/history.store.js';
import { useJobsStore } from '../../stores/jobs.store.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { useProvidersStore } from '../../stores/providers.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import { buildModalitySelectableModels } from '../../utils/colab-warm-filter.js';
import {
  adoptImageEditTake,
  defaultEditSizeForModel,
  fetchImageEditHistory,
  IMAGE_EDIT_SLOT_OWNER_MAP,
  parseEditAspectRatio,
  resolveEditMediaUrl,
  submitImageEdit,
  type ImageEditSlot,
} from './image-edit-api.js';
import ImageCompareSlider from './ImageCompareSlider.vue';
import ImageEditControlPanel from './ImageEditControlPanel.vue';
import ImageEditHistoryStrip from './ImageEditHistoryStrip.vue';
import ImageMaskCanvas from './ImageMaskCanvas.vue';

interface CompareCandidate {
  takeId: string;
  mediaFileId: string;
  versionNo: number;
  modelId: string | null;
}

const props = defineProps<{
  open: boolean; projectId: string; editSlot: ImageEditSlot; targetEntityId: string; sourceMediaId: string;
  title: string; subtitle?: string; aspectRatio?: string; defaultPrompt?: string;
}>();
const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'adopted', payload: { takeId: string; mediaFileId: string }): void;
  (e: 'edited', payload: { takeId: string; mediaFileId: string; versionNo: number }): void;
}>();

const colab = useColabStore();
const graph = useProjectGraphStore();
const history = useHistoryStore();
const jobs = useJobsStore();
const providers = useProvidersStore();
const system = useSystemStore();

const maskCanvasRef = ref<InstanceType<typeof ImageMaskCanvas> | null>(null);
const workingSourceMediaId = ref(props.sourceMediaId);
const promptText = ref('');
const negativePrompt = ref('');
const referenceMediaIds = ref<string[]>([]);
const selectedModelKey = ref('');
const selectedAspect = ref<AspectRatio>('16:9');
const selectedSize = ref<'1K' | '2K' | '4K'>('2K');
const userTouchedSize = ref(false);
const maskPainted = ref(false);
const historyTakes = ref<Take[]>([]);
const historyMediaById = ref<Record<string, MediaAssetRef>>({});
const loadingHistory = ref(false);
const submitting = ref(false);
const adopting = ref(false);
const activeJobId = ref<string | null>(null);
const fallbackJob = ref<JobRecord | null>(null);
const handledJobId = ref<string | null>(null);
const compareCandidate = ref<CompareCandidate | null>(null);
const adoptedTakeId = ref<string | null>(null);

const selectableModels = computed(() =>
  buildModalitySelectableModels({
    modality: 'image',
    configs: providers.configs,
    colabStatus: colab.status,
    colabModels: colab.catalog?.models ?? [],
  }),
);
const selectedModelItem = computed(() => selectableModels.value.find((m) => m.key === selectedModelKey.value) ?? null);
const activeJob = computed<JobRecord | null>(() => (activeJobId.value ? (jobs.byId[activeJobId.value] ?? fallbackJob.value) : null));
const isRunning = computed(() => {
  if (submitting.value) return true;
  const st = activeJob.value?.status;
  return st === 'queued' || st === 'running' || st === 'polling';
});

const resolveThumb = (mediaId: string): string =>
  resolveEditMediaUrl(mediaId, 'thumb', historyMediaById.value, graph.getMediaUrl);
const workingSourceUrl = computed(() =>
  resolveEditMediaUrl(workingSourceMediaId.value, 'original', historyMediaById.value, graph.getMediaUrl),
);
const compareAfterUrl = computed(() =>
  compareCandidate.value ? resolveEditMediaUrl(compareCandidate.value.mediaFileId, 'original', historyMediaById.value, graph.getMediaUrl) : '',
);
const compareAfterLabel = computed(() =>
  compareCandidate.value ? `新图 v${compareCandidate.value.versionNo} · ${compareCandidate.value.modelId ?? 'AI'}` : '新图结果',
);

async function loadEditHistory(): Promise<void> {
  if (!props.targetEntityId) return;
  loadingHistory.value = true;
  try {
    const res = await fetchImageEditHistory(IMAGE_EDIT_SLOT_OWNER_MAP[props.editSlot], props.targetEntityId);
    historyTakes.value = res.takes;
    historyMediaById.value = Object.fromEntries(res.media.map((m) => [m.id, m]));
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '加载图像历史版本失败', 'error', 3000);
  } finally {
    loadingHistory.value = false;
  }
}

function initDefaultModelSelection(): void {
  const list = selectableModels.value;
  if (list.length === 0) {
    selectedModelKey.value = '';
    return;
  }
  const defRoute = providers.defaultByModality.image;
  const defKey = defRoute ? `${defRoute.providerConfigId}:${defRoute.modelId}` : '';
  const picked =
    list.find((m) => m.key === defKey && m.actionType !== 'open-colab-modal') ??
    list.find((m) => m.actionType !== 'open-colab-modal') ??
    list[0]!;
  selectedModelKey.value = picked.key;
  if (!userTouchedSize.value) selectedSize.value = defaultEditSizeForModel(picked.modelId);
}

watch(selectableModels, () => {
  if (!selectedModelKey.value || !selectableModels.value.some((m) => m.key === selectedModelKey.value)) {
    initDefaultModelSelection();
  }
});

watch(
  () => [props.open, props.targetEntityId, props.sourceMediaId] as const,
  ([isOpen, _entityId, srcId]) => {
    if (!isOpen) return;
    workingSourceMediaId.value = srcId;
    promptText.value = props.defaultPrompt ?? '';
    negativePrompt.value = '';
    referenceMediaIds.value = [];
    selectedAspect.value = parseEditAspectRatio(props.aspectRatio, graph.project?.aspectRatio ?? '16:9');
    userTouchedSize.value = false;
    maskPainted.value = false;
    activeJobId.value = null;
    fallbackJob.value = null;
    handledJobId.value = null;
    compareCandidate.value = null;
    adoptedTakeId.value = null;
    maskCanvasRef.value?.clearMask();
    if (providers.configs.length === 0) void providers.loadAll();
    initDefaultModelSelection();
    void loadEditHistory();
  },
  { immediate: true },
);

watch(
  activeJob,
  async (job) => {
    if (!job || job.id === handledJobId.value) return;
    if (job.status === 'succeeded') {
      handledJobId.value = job.id;
      activeJobId.value = null;
      fallbackJob.value = null;
      const r = job.result;
      const takeId = typeof r?.['takeId'] === 'string' ? r['takeId'] : '';
      const mediaFileId = typeof r?.['mediaFileId'] === 'string' ? r['mediaFileId'] : '';
      const versionNo = typeof r?.['versionNo'] === 'number' ? r['versionNo'] : historyTakes.value.length + 1;
      const modelId = typeof r?.['modelId'] === 'string' ? r['modelId'] : job.modelId;
      await loadEditHistory();
      if (takeId && mediaFileId) {
        compareCandidate.value = { takeId, mediaFileId, versionNo, modelId };
        emit('edited', { takeId, mediaFileId, versionNo });
        system.pushToast(`AI 精修完成（v${versionNo}），请拖动对比后决定是否采纳`, 'success', 3000);
      }
    } else if (job.status === 'failed' || job.status === 'cancelled') {
      handledJobId.value = job.id;
      activeJobId.value = null;
      fallbackJob.value = null;
      system.pushToast(job.errorMessage ?? 'AI 图片精修失败', 'error', 4200);
    }
  },
  { deep: true },
);

function handleModelChange(key: string): void {
  const hit = selectableModels.value.find((m) => m.key === key);
  if (hit?.actionType === 'open-colab-modal') {
    system.openColabModal();
    return;
  }
  selectedModelKey.value = key;
  if (!userTouchedSize.value && hit) selectedSize.value = defaultEditSizeForModel(hit.modelId);
}

function handleSizeChange(sz: '1K' | '2K' | '4K'): void {
  selectedSize.value = sz;
  userTouchedSize.value = true;
}

async function handleSubmitEdit(): Promise<void> {
  const prompt = promptText.value.trim();
  if (!prompt || isRunning.value) {
    if (!prompt) system.pushToast('请先输入自然语言精修指令', 'warn', 2200);
    return;
  }
  const modelItem = selectedModelItem.value;
  if (modelItem?.actionType === 'open-colab-modal') {
    system.openColabModal();
    return;
  }

  submitting.value = true;
  try {
    const maskDataBase64 = compareCandidate.value ? null : (maskCanvasRef.value?.exportMaskBase64() ?? null);
    const res = await submitImageEdit({
      projectId: props.projectId,
      slot: props.editSlot,
      targetEntityId: props.targetEntityId,
      sourceMediaId: workingSourceMediaId.value,
      prompt,
      ...(negativePrompt.value.trim() ? { negativePrompt: negativePrompt.value.trim() } : {}),
      ...(maskDataBase64 ? { maskDataBase64 } : {}),
      ...(referenceMediaIds.value.length > 0 ? { referenceMediaIds: referenceMediaIds.value } : {}),
      aspectRatio: selectedAspect.value,
      size: selectedSize.value,
      ...(modelItem ? { providerConfigId: modelItem.providerConfigId, modelId: modelItem.modelId } : {}),
      autoAdopt: false,
    });
    compareCandidate.value = null;
    handledJobId.value = null;
    fallbackJob.value = res.job;
    activeJobId.value = res.job.id;
    void jobs.fetchJobs(props.projectId);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '提交 AI 精修任务失败', 'error', 4000);
  } finally {
    submitting.value = false;
  }
}

async function handleAdoptCompare(): Promise<void> {
  const target = compareCandidate.value;
  if (!target || adopting.value) return;
  adopting.value = true;
  try {
    const res = await adoptImageEditTake({ projectId: props.projectId, slot: props.editSlot, targetEntityId: props.targetEntityId, takeId: target.takeId });
    adoptedTakeId.value = res.takeId;
    await Promise.all([graph.refreshCurrent(), history.loadHistory(props.projectId)]);
    emit('adopted', { takeId: res.takeId, mediaFileId: res.mediaFileId });
    system.pushToast(`已采纳 v${target.versionNo} 为当前主图`, 'success', 2600);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '采纳主图失败', 'error', 3500);
  } finally {
    adopting.value = false;
  }
}

function handleContinueRefineFromResult(): void {
  if (!compareCandidate.value) return;
  workingSourceMediaId.value = compareCandidate.value.mediaFileId;
  compareCandidate.value = null;
  maskPainted.value = false;
  maskCanvasRef.value?.clearMask();
  system.pushToast('已切换为新图底图，可继续绘制遮罩或微调', 'info', 2200);
}

function handleSelectHistoryTake(take: Take): void {
  if (isRunning.value) return;
  compareCandidate.value =
    take.mediaFileId === workingSourceMediaId.value
      ? null
      : { takeId: take.id, mediaFileId: take.mediaFileId, versionNo: take.versionNo, modelId: take.modelId };
}
function handleUseHistoryAsBase(take: Take): void {
  if (isRunning.value) return;
  workingSourceMediaId.value = take.mediaFileId;
  compareCandidate.value = null;
  maskPainted.value = false;
  maskCanvasRef.value?.clearMask();
}
function handleEscKey(evt: KeyboardEvent): void {
  if (props.open && evt.key === 'Escape' && !isRunning.value) emit('close');
}
watch(() => props.open, (isOpen) => {
  if (isOpen) window.addEventListener('keydown', handleEscKey);
  else window.removeEventListener('keydown', handleEscKey);
}, { immediate: true });
onUnmounted(() => window.removeEventListener('keydown', handleEscKey));
</script>

<template>
  <Teleport to="body">
    <Transition name="cd-modal">
      <div v-if="open" class="fixed inset-0 z-[240] flex flex-col bg-[#05070e]/95 text-white backdrop-blur-xl">
        <header class="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-white/10 bg-[#0b0e18]/90 px-5">
          <div class="flex min-w-0 items-center gap-2.5">
            <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-indigo-500/20 text-indigo-300 ring-1 ring-indigo-400/35"><Wand2 class="h-4 w-4" /></span>
            <div class="min-w-0">
              <div class="flex items-center gap-2">
                <h2 class="truncate text-[15px] font-semibold text-white">{{ title }}</h2>
                <span class="rounded-full border border-indigo-400/35 bg-indigo-500/15 px-2 py-0.5 text-[11px] font-medium text-indigo-200">AI 精修暗房</span>
              </div>
              <p v-if="subtitle" class="truncate text-[12px] text-white/55">{{ subtitle }}</p>
            </div>
          </div>
          <button type="button" class="flex h-9 w-9 items-center justify-center rounded-xl border border-white/15 bg-white/8 text-white/85 transition hover:bg-white/18" title="关闭工作台 (Esc)" @click="emit('close')"><X class="h-4 w-4" /></button>
        </header>

        <div class="flex min-h-0 flex-1 overflow-hidden">
          <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            <div class="relative min-h-0 flex-1 overflow-hidden">
              <ImageCompareSlider v-if="compareCandidate && !isRunning" :before-url="workingSourceUrl" :after-url="compareAfterUrl" before-label="原图底图" :after-label="compareAfterLabel" />
              <ImageMaskCanvas v-else ref="maskCanvasRef" :image-url="workingSourceUrl" :alt="title" :disabled="isRunning" @mask-change="(v) => (maskPainted = v)" />

              <div v-if="isRunning" class="cd-shimmer-skeleton absolute inset-0 z-30 flex flex-col items-center justify-center gap-3.5 bg-black/68 backdrop-blur-md">
                <div class="flex h-16 w-16 items-center justify-center rounded-full border border-indigo-400/50 bg-indigo-950/75 shadow-[var(--cd-accent-glow)]"><Loader2 class="h-7 w-7 animate-spin text-indigo-300" /></div>
                <div class="text-center">
                  <p class="text-[15px] font-semibold text-white">
                    正在执行 AI 精修绘制
                    <span v-if="activeJob" class="ml-1.5 font-mono tabular-nums text-indigo-300">{{ activeJob.progressPct }}%</span>
                  </p>
                  <p class="mt-1 text-[12.5px] text-white/70">{{ activeJob?.progressMsg || '任务已入队，SSE 实时推进中...' }}</p>
                </div>
              </div>
            </div>

            <div v-if="compareCandidate && !isRunning" class="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-t border-indigo-400/25 bg-indigo-950/35 px-4 py-2.5">
              <div class="flex items-center gap-2 text-[12.5px] text-indigo-200"><Sparkles class="h-4 w-4 shrink-0 text-indigo-300" /><span>正在对比 {{ compareAfterLabel }}（不会自动覆盖原主图）</span></div>
              <div class="flex flex-wrap items-center gap-2">
                <button type="button" class="cd-btn cd-btn-sm !border-white/20 !bg-white/10 !text-white" @click="compareCandidate = null"><RotateCcw class="h-3.5 w-3.5" /><span>返回原图重调</span></button>
                <button type="button" class="cd-btn cd-btn-sm !border-indigo-400/45 !bg-indigo-500/20 !text-indigo-200" @click="handleContinueRefineFromResult"><Layers class="h-3.5 w-3.5" /><span>基于此结果继续微调</span></button>
                <button type="button" class="cd-btn cd-btn-primary cd-btn-sm" :disabled="adopting" @click="handleAdoptCompare">
                  <Loader2 v-if="adopting" class="h-3.5 w-3.5 animate-spin" /><Check v-else class="h-3.5 w-3.5" />
                  <span>{{ adopting ? '采纳中...' : adoptedTakeId === compareCandidate.takeId ? '已采纳为主图' : '采纳为主图' }}</span>
                </button>
              </div>
            </div>

            <ImageEditHistoryStrip :takes="historyTakes" :loading="loadingHistory" :working-source-media-id="workingSourceMediaId" :active-compare-take-id="compareCandidate?.takeId ?? null" :resolve-thumb-url="resolveThumb" @select-compare="handleSelectHistoryTake" @use-as-base="handleUseHistoryAsBase" />
          </div>

          <ImageEditControlPanel v-model:prompt="promptText" v-model:negative-prompt="negativePrompt" v-model:reference-media-ids="referenceMediaIds" v-model:aspect-ratio="selectedAspect" :project-id="projectId" :exclude-media-id="workingSourceMediaId" :selectable-models="selectableModels" :selected-model-key="selectedModelKey" :size="selectedSize" :has-mask="maskPainted && !compareCandidate" :running="isRunning" @change-model="handleModelChange" @change-size="handleSizeChange" @submit="handleSubmitEdit" />
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
