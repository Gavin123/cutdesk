<script setup lang="ts">
import type { CanvasNode } from '@cutdesk/shared';
import { Handle, Position } from '@vue-flow/core';
import { AlertTriangle, Film, GitFork, Link2, Loader2, Sparkles, Trash2 } from 'lucide-vue-next';
import { computed, ref, watch } from 'vue';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useCanvasStore, type CanvasFreeformTakeItem } from '../../stores/canvas.store.js';
import { useColabStore } from '../../stores/colab.store.js';
import { useHistoryStore } from '../../stores/history.store.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { useProvidersStore } from '../../stores/providers.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import { buildModalitySelectableModels } from '../../utils/colab-warm-filter.js';
import { collectUpstreamSummary, readFreeformPayload } from './canvas-graph-builder.js';
import CanvasFreeformTakesBar from './CanvasFreeformTakesBar.vue';

const ASPECT_OPTIONS = ['16:9', '9:16', '1:1'] as const;
const DURATION_OPTIONS = [5, 8, 10] as const;

const props = defineProps<{
  data: { canvasNode: CanvasNode };
  selected?: boolean;
  highlighted?: boolean;
}>();

const emit = defineEmits<{
  (e: 'fork-node', nodeId: string): void;
  (e: 'delete-node', nodeId: string): void;
  (e: 'ask-director-node', nodeId: string): void;
  (e: 'preview-image', url: string): void;
  (
    e: 'edit-take',
    payload: { nodeId: string; take: CanvasFreeformTakeItem; title: string; prompt: string; aspectRatio: string },
  ): void;
}>();

const canvas = useCanvasStore();
const colab = useColabStore();
const graph = useProjectGraphStore();
const history = useHistoryStore();
const providers = useProvidersStore();
const system = useSystemStore();

const payload = computed(() => readFreeformPayload(props.data.canvasNode));
const isVideo = computed(() => payload.value.nodeRole === 'video');
const nodeTakes = computed(() => canvas.freeformTakesByNodeId[props.data.canvasNode.id] ?? []);

const upstream = computed(() =>
  collectUpstreamSummary(props.data.canvasNode.id, canvas.nodes, canvas.edges, graph.shotsById, graph.assetsById),
);

const selectableModels = computed(() =>
  buildModalitySelectableModels({
    modality: isVideo.value ? 'video' : 'image',
    configs: providers.configs,
    colabStatus: colab.status,
    colabModels: colab.catalog?.models ?? [],
  }),
);

const draftTitle = ref(payload.value.title);
const draftPrompt = ref(payload.value.prompt);
const draftAspect = ref(payload.value.aspectRatio);
const draftDuration = ref(payload.value.durationSec);
const selectedModelKey = ref('');
const fanoutProviderIds = ref<string[]>([]);
const targetShotId = ref(payload.value.targetShotId ?? graph.activeEpisodeShots[0]?.id ?? '');
const selectedTakeId = ref<string | null>(null);
const busy = ref(false);

const selectedModelItem = computed(
  () => selectableModels.value.find((m) => m.key === selectedModelKey.value) ?? null,
);
const colabNeedsWarmup = computed(() => selectedModelItem.value?.actionType === 'open-colab-modal');

const fanoutChannels = computed(() => {
  const seen = new Set<string>();
  return selectableModels.value.filter((item) => {
    if (item.actionType === 'open-colab-modal' || seen.has(item.providerConfigId)) return false;
    seen.add(item.providerConfigId);
    return true;
  });
});

watch(payload, (next) => {
  if (next.title !== draftTitle.value) draftTitle.value = next.title;
  if (next.prompt !== draftPrompt.value) draftPrompt.value = next.prompt;
  if (next.aspectRatio !== draftAspect.value) draftAspect.value = next.aspectRatio;
  if (next.durationSec !== draftDuration.value) draftDuration.value = next.durationSec;
}, { deep: true });

watch(selectableModels, (list) => {
  const savedKey = payload.value.providerConfigId && payload.value.modelId
    ? `${payload.value.providerConfigId}:${payload.value.modelId}`
    : '';
  if (savedKey && list.some((m) => m.key === savedKey)) {
    selectedModelKey.value = savedKey;
  } else if (!list.some((m) => m.key === selectedModelKey.value)) {
    const defRoute = providers.defaultByModality[isVideo.value ? 'video' : 'image'];
    const defKey = defRoute ? `${defRoute.providerConfigId}:${defRoute.modelId}` : '';
    const hitDef = list.find((m) => m.key === defKey);
    const firstReady = list.find((m) => m.actionType !== 'open-colab-modal');
    selectedModelKey.value = hitDef?.key ?? firstReady?.key ?? list[0]?.key ?? '';
  }
  const validIds = new Set(fanoutChannels.value.map((c) => c.providerConfigId));
  fanoutProviderIds.value = fanoutProviderIds.value.filter((id) => validIds.has(id));
}, { immediate: true });

watch(() => [payload.value.targetShotId, graph.activeEpisodeShots.map((s) => s.id).join(',')], () => {
  const preferred = payload.value.targetShotId;
  if (preferred && graph.activeEpisodeShots.some((s) => s.id === preferred)) targetShotId.value = preferred;
  else if (!graph.activeEpisodeShots.some((s) => s.id === targetShotId.value)) targetShotId.value = graph.activeEpisodeShots[0]?.id ?? '';
}, { immediate: true });

watch(nodeTakes, (list) => {
  if (list.length === 0) selectedTakeId.value = null;
  else if (!selectedTakeId.value || !list.some((t) => t.id === selectedTakeId.value)) {
    selectedTakeId.value = list[list.length - 1]!.id;
  }
}, { immediate: true });

function buildNextPayload(): Record<string, unknown> {
  const base = props.data.canvasNode.nodeKind === 'freeform' ? props.data.canvasNode.freeformPayload : {};
  const item = selectedModelItem.value;
  return {
    ...base,
    title: draftTitle.value.trim() || (isVideo.value ? 'AI 视频试验' : 'AI 生图试验'),
    prompt: draftPrompt.value,
    modality: isVideo.value ? 'video' : 'image',
    nodeRole: isVideo.value ? 'video' : 'image',
    aspectRatio: draftAspect.value,
    durationSec: draftDuration.value,
    targetShotId: targetShotId.value || null,
    providerConfigId: item && item.actionType !== 'open-colab-modal' ? item.providerConfigId : null,
    modelId: item && item.actionType !== 'open-colab-modal' ? item.modelId : null,
  };
}

function handleModelChange(key: string): void {
  const hit = selectableModels.value.find((m) => m.key === key);
  if (hit?.actionType === 'open-colab-modal') {
    system.openColabModal();
    return;
  }
  selectedModelKey.value = key;
  void saveConfigQuietly();
}

function toggleFanoutChannel(providerConfigId: string): void {
  if (fanoutProviderIds.value.includes(providerConfigId)) {
    fanoutProviderIds.value = fanoutProviderIds.value.filter((id) => id !== providerConfigId);
  } else if (fanoutProviderIds.value.length < 4) {
    fanoutProviderIds.value = [...fanoutProviderIds.value, providerConfigId];
  }
}

async function saveConfigQuietly(): Promise<void> {
  try {
    await canvas.updateFreeformNode(props.data.canvasNode.id, buildNextPayload());
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '保存节点配置失败', 'error', 2600);
  }
}

async function handleRunGeneration(): Promise<void> {
  if (colabNeedsWarmup.value) {
    system.openColabModal();
    return;
  }
  const mergedPrompt = [draftPrompt.value.trim(), ...upstream.value.mergedPrompts].filter(Boolean).join('\n');
  if (!mergedPrompt) {
    system.pushToast('请先填写提示词或连入上游参考节点', 'warn', 2200);
    return;
  }
  busy.value = true;
  try {
    await canvas.updateFreeformNode(props.data.canvasNode.id, buildNextPayload());
    if (isVideo.value) {
      system.pushToast('已保存视频试验配置，正在移交总导演协同生成', 'info', 2400);
      emit('ask-director-node', props.data.canvasNode.id);
      return;
    }
    const item = selectedModelItem.value;
    const providerIds = fanoutProviderIds.value.length > 0
      ? fanoutProviderIds.value
      : item && item.actionType !== 'open-colab-modal' ? [item.providerConfigId] : undefined;
    const modelId = fanoutProviderIds.value.length <= 1 && item && item.actionType !== 'open-colab-modal'
      ? item.modelId
      : undefined;
    await canvas.generateFreeform(props.data.canvasNode.id, mergedPrompt, providerIds, modelId);
    system.pushToast(`已提交 ${providerIds?.length ?? 1} 路出图任务`, 'success', 2000);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '提交生成任务失败', 'error', 3000);
  } finally {
    busy.value = false;
  }
}

async function handlePromote(takeId: string): Promise<void> {
  const shotId = targetShotId.value || graph.activeEpisodeShots[0]?.id;
  if (!shotId) {
    system.pushToast('当前集暂无可晋升的目标分镜', 'warn', 2200);
    return;
  }
  try {
    await canvas.promoteTakeToShot(takeId, shotId);
    await graph.refreshCurrent();
    if (graph.project?.id) await history.loadHistory(graph.project.id);
    system.pushToast('已晋升为正式分镜定版（支持 ⌘Z 撤销）', 'success', 2500);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '晋升失败', 'error', 3000);
  }
}

const { onKeydown } = useImeSafeEnter({
  requireModifier: true,
  onSubmit: () => { void handleRunGeneration(); },
});
</script>

<template>
  <div
    class="overflow-hidden rounded-2xl border bg-[var(--cd-bg-card)] shadow-[var(--cd-shadow-card)] transition"
    :class="[
      isVideo ? 'border-violet-500/45' : 'border-indigo-500/45',
      props.selected ? 'ring-2 ring-[var(--cd-accent)] shadow-[var(--cd-accent-glow)]' : '',
      props.highlighted ? 'cd-spotlight-pulse' : '',
    ]"
    :style="{ width: `${Math.max(320, props.data.canvasNode.width)}px` }"
  >
    <Handle type="target" :position="Position.Left" class="!h-3 !w-3 !border-2 !border-[var(--cd-bg-card)]" :class="isVideo ? '!bg-violet-500' : '!bg-indigo-500'" />
    <Handle type="source" :position="Position.Right" class="!h-3 !w-3 !border-2 !border-[var(--cd-bg-card)]" :class="isVideo ? '!bg-violet-500' : '!bg-indigo-500'" />

    <div class="flex items-center justify-between gap-2 border-b border-[var(--cd-border)] bg-[var(--cd-bg-elevated)]/75 px-3 py-2">
      <div class="flex min-w-0 flex-1 items-center gap-2">
        <span
          class="inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[12px] font-semibold"
          :class="isVideo ? 'border-violet-500/40 bg-violet-500/15 text-violet-400' : 'border-indigo-500/40 bg-indigo-500/15 text-indigo-400'"
        >
          <Film v-if="isVideo" class="h-3 w-3" />
          <Sparkles v-else class="h-3 w-3" />
          <span>{{ isVideo ? '视频' : '生图' }}</span>
        </span>
        <input v-model="draftTitle" type="text" class="nodrag nopan min-w-0 flex-1 truncate bg-transparent text-[14px] font-semibold text-[var(--cd-text-primary)] focus:outline-none" @pointerdown.stop @blur="saveConfigQuietly" />
      </div>

      <div class="nodrag nopan flex shrink-0 items-center gap-1" @pointerdown.stop>
        <button
          type="button"
          class="inline-flex items-center gap-1 rounded-lg border border-[var(--cd-border)] bg-[var(--cd-bg-card)] px-2 py-1 text-[11.5px] font-medium text-[var(--cd-text-secondary)] transition hover:border-[var(--cd-accent-border)] hover:text-[var(--cd-accent-text)]"
          title="扇出对比：复制同输入兄弟节点并克隆全部上游连线，切换模型即可多模 PK"
          @click.stop="emit('fork-node', props.data.canvasNode.id)"
        >
          <GitFork class="h-3 w-3" />多模PK
        </button>
        <button type="button" class="rounded-lg p-1 text-[var(--cd-text-muted)] transition hover:bg-[var(--cd-danger-bg)] hover:text-[var(--cd-danger)]" title="删除节点" @click.stop="emit('delete-node', props.data.canvasNode.id)">
          <Trash2 class="h-3.5 w-3.5" />
        </button>
      </div>
    </div>

    <div class="nodrag nopan space-y-2.5 p-3" @pointerdown.stop>
      <div v-if="upstream.count > 0" class="flex items-center gap-1.5 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 text-[12px] text-emerald-400" :title="upstream.sourceNames.join(' · ')">
        <Link2 class="h-3.5 w-3.5 shrink-0" />
        <span class="truncate">已连入 {{ upstream.count }} 个参考节点：{{ upstream.sourceNames.slice(0, 3).join('、') }}</span>
      </div>

      <textarea
        v-model="draftPrompt"
        rows="3"
        :placeholder="isVideo ? '输入运镜、表演与动态描述（⌘Enter 保存并协同生成）…' : '输入视觉试验提示词，可接入上游文本/资产参考（⌘Enter 出图）…'"
        class="cd-textarea !p-2.5 !text-[13.5px] !leading-relaxed"
        @keydown="onKeydown"
        @blur="saveConfigQuietly"
      />

      <div class="space-y-1.5">
        <select :value="selectedModelKey" class="cd-select !h-8 !px-2.5 !text-[12.5px]" @change="handleModelChange(($event.target as HTMLSelectElement).value)">
          <option v-if="selectableModels.length === 0" value="">请先在模型中枢启用{{ isVideo ? '视频' : '图像' }}渠道</option>
          <option v-for="m in selectableModels" :key="m.key" :value="m.key">
            {{ m.channelName }} · {{ m.displayLabel }}{{ m.badge ? ` [${m.badge}]` : '' }}
          </option>
        </select>

        <div v-if="isVideo" class="grid grid-cols-2 gap-1.5">
          <select v-model="draftAspect" class="cd-select !h-8 !px-2 !text-[12px]" @change="saveConfigQuietly">
            <option v-for="ar in ASPECT_OPTIONS" :key="ar" :value="ar">画幅 {{ ar }}</option>
          </select>
          <select v-model.number="draftDuration" class="cd-select !h-8 !px-2 !text-[12px]" @change="saveConfigQuietly">
            <option v-for="sec in DURATION_OPTIONS" :key="sec" :value="sec">时长 {{ sec }}s</option>
          </select>
        </div>

        <div v-if="!isVideo && fanoutChannels.length > 1" class="flex flex-wrap gap-1.5">
          <button
            v-for="ch in fanoutChannels"
            :key="ch.providerConfigId"
            type="button"
            class="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11.5px] font-medium transition"
            :class="
              fanoutProviderIds.includes(ch.providerConfigId)
                ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]'
                : 'border-[var(--cd-border)] bg-[var(--cd-bg-base)] text-[var(--cd-text-secondary)] hover:border-[var(--cd-border-strong)]'
            "
            @click="toggleFanoutChannel(ch.providerConfigId)"
          >
            <span>{{ ch.channelName }}</span>
            <span v-if="ch.providerId === 'colab-bridge'" class="h-1.5 w-1.5 rounded-full bg-[var(--cd-ok)]" />
          </button>
        </div>
      </div>

      <div v-if="colabNeedsWarmup" class="rounded-xl border border-amber-500/40 bg-amber-500/12 px-2.5 py-2 text-[12px] text-[var(--cd-warn)]">
        <div class="flex items-start gap-1.5">
          <AlertTriangle class="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>所选 Colab GPU 模型尚未预热，请先在 Colab 算力中枢开机预热。</span>
        </div>
        <button type="button" class="mt-1 font-semibold underline underline-offset-2" @click.stop="system.openColabModal()">打开 Colab 控制台 →</button>
      </div>

      <button type="button" class="cd-btn cd-btn-primary w-full" :disabled="busy" @click="handleRunGeneration">
        <Loader2 v-if="busy" class="h-4 w-4 animate-spin" />
        <Film v-else-if="isVideo" class="h-4 w-4" />
        <Sparkles v-else class="h-4 w-4" />
        <span>
          {{ busy ? '派发中…' : isVideo ? '保存配置并请总导演生成' : fanoutProviderIds.length > 1 ? `多渠道并行抽卡 (${fanoutProviderIds.length} 路)` : '自由试验出图' }}
        </span>
      </button>

      <CanvasFreeformTakesBar
        :takes="nodeTakes"
        :selected-take-id="selectedTakeId"
        :target-shot-id="targetShotId"
        :episode-shots="graph.activeEpisodeShots"
        @select-take="(id) => (selectedTakeId = id)"
        @update:target-shot-id="(id) => (targetShotId = id)"
        @promote="handlePromote"
        @preview-image="(url) => emit('preview-image', url)"
        @edit-take="(take) => emit('edit-take', { nodeId: props.data.canvasNode.id, take, title: draftTitle || payload.title, prompt: draftPrompt || payload.prompt, aspectRatio: draftAspect })"
      />
    </div>
  </div>
</template>
