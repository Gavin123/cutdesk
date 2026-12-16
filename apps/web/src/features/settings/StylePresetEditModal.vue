<script setup lang="ts">
import type {
  CharacterStudioTrack,
  StylePreset,
  StylePresetCategory,
  StylePresetCompilePreviewResult,
} from '@cutdesk/shared';
import { Clapperboard, Film, Image, Loader2, RefreshCw, Save, Sparkles, UserCheck, X } from 'lucide-vue-next';
import { DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from 'reka-ui';
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useStylesStore } from '../../stores/styles.store.js';
import { useSystemStore } from '../../stores/system.store.js';

const props = defineProps<{ open: boolean; editing: StylePreset | null }>();
const emit = defineEmits<{ (e: 'update:open', value: boolean): void; (e: 'saved', preset: StylePreset): void }>();

const stylesStore = useStylesStore();
const system = useSystemStore();
const CATEGORY_OPTIONS: ReadonlyArray<{ value: StylePresetCategory; label: string }> = [
  { value: 'live_action', label: '真人实拍' },
  { value: 'animation', label: '动漫 / 3D' },
  { value: 'stylized', label: '风格化 / 艺术定格' },
  { value: 'custom', label: '自定义' },
];

const form = ref({
  name: '',
  slug: '',
  category: 'custom' as StylePresetCategory,
  isLiveAction: false,
  description: '',
  imagePrompt: '',
  negativePrompt: '',
  characterStudioPrefix: '',
  videoStylePhrase: '',
  colors: ['#0F172A', '#6366F1', '#E2E8F0'] as [string, string, string],
});
const samplePrompt = ref('年轻剑客立于雨夜青石长街，玄黑衣袂微扬，三视图');
const previewData = ref<StylePresetCompilePreviewResult | null>(null);
const previewError = ref('');
const previewLoading = ref(false);
const saving = ref(false);
let previewTimer: number | null = null;

const isEditMode = computed(() => props.editing !== null);
const phraseLength = computed(() => form.value.videoStylePhrase.trim().length);
const isOptimalPhraseLen = computed(() => phraseLength.value >= 15 && phraseLength.value <= 28);
const gradientPreview = computed(
  () => `linear-gradient(120deg, ${form.value.colors[0]} 0%, ${form.value.colors[1]} 54%, ${form.value.colors[2]} 100%)`,
);

const trackLabel = (t: CharacterStudioTrack): string =>
  t === 'live_human' ? '轨道 A · 真人影棚防 CG 漂移' : t === 'live_nonhuman' ? '轨道 B · 微距实拍器物材质' : '轨道 C · 动漫/风格化单人白底';

function clearPreviewTimer(): void {
  if (previewTimer !== null) {
    window.clearTimeout(previewTimer);
    previewTimer = null;
  }
}

async function runPreviewCompile(): Promise<void> {
  if (!props.open) return;
  previewLoading.value = true;
  previewError.value = '';
  try {
    const f = form.value;
    previewData.value = await stylesStore.previewCompile({
      styleIdOrSlug: props.editing?.id,
      samplePrompt: samplePrompt.value.trim(),
      draftPreset: {
        slug: f.slug.trim() || props.editing?.slug,
        name: f.name.trim() || '草稿画风',
        isLiveAction: f.isLiveAction,
        imagePrompt: f.imagePrompt,
        negativePrompt: f.negativePrompt,
        videoStylePhrase: f.videoStylePhrase,
        characterStudioPrefix: f.characterStudioPrefix,
      },
    });
  } catch (err) {
    previewError.value = err instanceof Error ? err.message : '预览编译失败';
  } finally {
    previewLoading.value = false;
  }
}

watch(
  () => [props.open, props.editing] as const,
  ([isOpen, target]) => {
    clearPreviewTimer();
    if (!isOpen) return;
    form.value = {
      name: target?.name ?? '',
      slug: target?.slug ?? '',
      category: target?.category ?? 'custom',
      isLiveAction: target?.isLiveAction ?? false,
      description: target?.description ?? '',
      imagePrompt: target?.imagePrompt ?? '',
      negativePrompt: target?.negativePrompt ?? 'watermark, text, blurry, extra fingers',
      characterStudioPrefix: target?.characterStudioPrefix ?? '',
      videoStylePhrase: target?.videoStylePhrase ?? '电影级清晰镜头质感，统一冷暖光影与自然景深',
      colors: [target?.paletteColors[0] ?? '#0F172A', target?.paletteColors[1] ?? '#6366F1', target?.paletteColors[2] ?? '#F59E0B'],
    };
    void runPreviewCompile();
  },
  { immediate: true },
);

watch(
  () => [form.value.isLiveAction, form.value.imagePrompt, form.value.negativePrompt, form.value.characterStudioPrefix, form.value.videoStylePhrase, samplePrompt.value],
  () => {
    if (!props.open) return;
    clearPreviewTimer();
    previewTimer = window.setTimeout(() => void runPreviewCompile(), 260);
  },
);

onBeforeUnmount(clearPreviewTimer);

async function handleSave(): Promise<void> {
  if (saving.value) return;
  const f = form.value;
  const name = f.name.trim();
  const imagePrompt = f.imagePrompt.trim();
  const videoStylePhrase = f.videoStylePhrase.trim();
  if (!name || !imagePrompt) {
    system.pushToast('请完整填写画风名称与生图精控提示词', 'warn', 2600);
    return;
  }
  if (videoStylePhrase.length < 8 || videoStylePhrase.length > 40) {
    system.pushToast('视频光影短语需在 8~40 字之间（推荐 15~28 字纯正向中文）', 'warn', 3000);
    return;
  }
  saving.value = true;
  try {
    const payload = {
      name,
      category: f.category,
      isLiveAction: f.isLiveAction,
      imagePrompt,
      negativePrompt: f.negativePrompt.trim(),
      videoStylePhrase,
      characterStudioPrefix: f.characterStudioPrefix.trim(),
      paletteColors: [...f.colors],
      description: f.description.trim(),
    };
    const saved = props.editing
      ? await stylesStore.updatePreset(props.editing.id, payload)
      : await stylesStore.createPreset({ ...payload, slug: f.slug.trim() || undefined, isActive: true });
    system.pushToast(props.editing ? `已更新画风「${saved.name}」` : `已新建自定义画风「${saved.name}」`, 'success', 2200);
    emit('saved', saved);
    emit('update:open', false);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '保存画风失败', 'error', 3400);
  } finally {
    saving.value = false;
  }
}

const { onKeydown: onInputEnter } = useImeSafeEnter({ onSubmit: () => void handleSave() });
</script>

<template>
  <DialogRoot :open="open" @update:open="emit('update:open', $event)">
    <DialogPortal>
      <DialogOverlay class="fixed inset-0 z-50 backdrop-blur-[3px]" style="background: var(--cd-scrim)" />
      <DialogContent class="cd-card fixed left-1/2 top-1/2 z-50 flex max-h-[90vh] w-[calc(100vw-2rem)] max-w-[780px] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden !rounded-2xl border-[var(--cd-border-strong)] bg-[var(--cd-bg-surface)] shadow-[var(--cd-shadow-panel)] focus:outline-none">
        <div class="h-2.5 w-full shrink-0" :style="{ background: gradientPreview }" />
        <div class="flex items-start justify-between gap-3 border-b border-[var(--cd-border)] px-6 py-3.5">
          <div>
            <DialogTitle class="text-[18px] font-semibold text-[var(--cd-text-primary)]">{{ isEditMode ? `编辑影视画风 · ${editing?.name}` : '新建自定义影视画风' }}</DialogTitle>
            <DialogDescription class="mt-0.5 text-[12.5px] text-[var(--cd-text-secondary)]">配置生图多维提示词、角色棚拍防漂移轨道与 15~28 字纯正向中文视频光影短语</DialogDescription>
          </div>
          <button type="button" class="rounded-lg p-1.5 text-[var(--cd-text-muted)] hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]" @click="emit('update:open', false)"><X class="h-4 w-4" /></button>
        </div>

        <div class="flex-1 space-y-3 overflow-y-auto px-6 py-4">
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <label class="space-y-1">
              <span class="text-[12.5px] font-medium text-[var(--cd-text-secondary)]">画风中文名 *</span>
              <input v-model="form.name" type="text" maxlength="60" placeholder="如：敦煌壁画岩彩" class="cd-input !h-9" @keydown="onInputEnter" />
            </label>
            <label class="space-y-1">
              <span class="text-[12.5px] font-medium text-[var(--cd-text-secondary)]">Slug 标识{{ isEditMode ? '（锁定）' : '（可选）' }}</span>
              <input v-model="form.slug" type="text" maxlength="64" :disabled="isEditMode" placeholder="dunhuang-mineral" class="cd-input !h-9 font-mono !text-[12.5px] disabled:opacity-60" @keydown="onInputEnter" />
            </label>
            <label class="space-y-1">
              <span class="text-[12.5px] font-medium text-[var(--cd-text-secondary)]">所属分类</span>
              <select v-model="form.category" class="cd-select !h-9">
                <option v-for="opt in CATEGORY_OPTIONS" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
              </select>
            </label>
          </div>

          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div class="space-y-1.5 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)]/60 p-2.5">
              <div class="flex items-center justify-between text-[12px]">
                <span class="font-medium text-[var(--cd-text-primary)]">3 色电影渐变色板</span>
                <span class="font-mono text-[11px] text-[var(--cd-text-muted)]">{{ form.colors.join(' · ') }}</span>
              </div>
              <div class="flex items-center gap-2">
                <label v-for="idx in [0, 1, 2]" :key="idx" class="flex flex-1 items-center gap-1.5 rounded-lg border border-[var(--cd-border)] bg-[var(--cd-bg-input)] px-2 py-1">
                  <input v-model="form.colors[idx]" type="color" class="h-5 w-5 cursor-pointer rounded border-0 bg-transparent p-0" />
                  <span class="font-mono text-[11px] text-[var(--cd-text-secondary)]">{{ form.colors[idx] }}</span>
                </label>
              </div>
            </div>
            <label class="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)]/60 p-2.5">
              <div>
                <div class="flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--cd-text-primary)]"><Clapperboard class="h-3.5 w-3.5 text-[var(--cd-warn)]" /><span>真人实拍系（三轨棚拍防漂移）</span></div>
                <p class="mt-0.5 text-[11.5px] text-[var(--cd-text-muted)]">角色定妆自动切换 85mm 纯白底真实肤质，隔离夜景与 CG 污染</p>
              </div>
              <input v-model="form.isLiveAction" type="checkbox" class="h-4 w-4 accent-[var(--cd-accent)]" />
            </label>
          </div>

          <label class="block space-y-1">
            <span class="text-[12.5px] font-medium text-[var(--cd-text-secondary)]">画风简介</span>
            <input v-model="form.description" type="text" maxlength="300" placeholder="一句话概述画面介质、色彩氛围与适用题材" class="cd-input !h-9" />
          </label>

          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label class="block space-y-1">
              <span class="text-[12.5px] font-medium text-[var(--cd-text-secondary)]">生图多维精控提示词 (imagePrompt) *</span>
              <textarea v-model="form.imagePrompt" rows="3" placeholder="镜头焦段、材质肌理、光影调色与艺术介质..." class="cd-textarea !text-[12.5px]" />
            </label>
            <label class="block space-y-1">
              <span class="text-[12.5px] font-medium text-[var(--cd-text-secondary)]">生图负向排除词 (negativePrompt)</span>
              <textarea v-model="form.negativePrompt" rows="3" placeholder="watermark, text, plastic skin..." class="cd-textarea !text-[12.5px]" />
            </label>
          </div>

          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label class="block space-y-1">
              <div class="flex items-center justify-between">
                <span class="text-[12.5px] font-medium text-[var(--cd-text-secondary)]">视频纯正向中文光影短语 *</span>
                <span class="tabular-nums text-[11.5px]" :class="isOptimalPhraseLen ? 'text-[var(--cd-ok)]' : 'text-[var(--cd-warn)]'">{{ phraseLength }} 字（推荐 15~28 字）</span>
              </div>
              <input v-model="form.videoStylePhrase" type="text" maxlength="40" class="cd-input !h-9" />
            </label>
            <label class="block space-y-1">
              <span class="text-[12.5px] font-medium text-[var(--cd-text-secondary)]">自定义角色棚拍前缀（可选）</span>
              <input v-model="form.characterStudioPrefix" type="text" placeholder="留空自动启用三轨默认影棚定妆前缀" class="cd-input !h-9" />
            </label>
          </div>

          <div class="space-y-2 rounded-xl border border-[var(--cd-accent-border)] bg-[var(--cd-bg-elevated)]/70 p-3">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--cd-accent-text)]"><Sparkles class="h-3.5 w-3.5" /><span>实时双通道编译预览</span></span>
              <div class="flex flex-1 items-center justify-end gap-2">
                <input v-model="samplePrompt" type="text" placeholder="试编译样例词（含“木偶”测轨道 B）" class="cd-input !h-7 max-w-[260px] !text-[12px]" />
                <button type="button" class="cd-btn cd-btn-sm" :disabled="previewLoading" @click="runPreviewCompile">
                  <Loader2 v-if="previewLoading" class="h-3.5 w-3.5 animate-spin" /><RefreshCw v-else class="h-3.5 w-3.5" /><span>刷新</span>
                </button>
              </div>
            </div>
            <p v-if="previewError" class="text-[12px] text-[var(--cd-danger)]">{{ previewError }}</p>
            <div v-else-if="previewData" class="grid grid-cols-1 gap-1.5 text-[12px]">
              <div class="rounded-lg border border-[var(--cd-border)] bg-[var(--cd-bg-base)]/70 p-2">
                <div class="flex items-center gap-1.5 font-medium text-[var(--cd-text-primary)]"><Image class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" /><span>生图通道最终词</span></div>
                <p class="mt-0.5 break-words text-[var(--cd-text-secondary)]">{{ previewData.imagePrompt }}</p>
              </div>
              <div class="rounded-lg border border-[var(--cd-border)] bg-[var(--cd-bg-base)]/70 p-2">
                <div class="flex items-center justify-between gap-2">
                  <span class="flex items-center gap-1.5 font-medium text-[var(--cd-text-primary)]"><UserCheck class="h-3.5 w-3.5 text-[var(--cd-warn)]" /><span>角色定妆棚拍词</span></span>
                  <span class="cd-pill !py-0 !text-[11px]">{{ trackLabel(previewData.characterStudioTrack) }}</span>
                </div>
                <p class="mt-0.5 break-words text-[var(--cd-text-secondary)]">{{ previewData.characterStudioPrompt }}</p>
              </div>
              <div class="rounded-lg border border-[var(--cd-border)] bg-[var(--cd-bg-base)]/70 p-2">
                <div class="flex items-center justify-between gap-2">
                  <span class="flex items-center gap-1.5 font-medium text-[var(--cd-text-primary)]"><Film class="h-3.5 w-3.5 text-[var(--cd-ok)]" /><span>视频防漂移短语</span></span>
                  <span class="cd-pill cd-pill-ok !py-0 !text-[11px]">{{ previewData.videoStylePhrase.length }} 字 · 纯正向</span>
                </div>
                <p class="mt-0.5 font-medium text-[var(--cd-text-primary)]">{{ previewData.videoStylePhrase }}</p>
              </div>
            </div>
          </div>
        </div>

        <footer class="flex items-center justify-end gap-2.5 border-t border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-6 py-3">
          <button type="button" class="cd-btn cd-btn-ghost" :disabled="saving" @click="emit('update:open', false)">取消</button>
          <button type="button" class="cd-btn cd-btn-primary" :disabled="saving" @click="handleSave">
            <Loader2 v-if="saving" class="h-4 w-4 animate-spin" /><Save v-else class="h-4 w-4" />
            <span>{{ isEditMode ? '保存修改' : '创建画风' }}</span>
          </button>
        </footer>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
