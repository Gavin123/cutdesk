<script setup lang="ts">
import type { AspectRatio, Project, StylePreset } from '@cutdesk/shared';
import { Clapperboard, LayoutGrid, Sparkles, X } from 'lucide-vue-next';
import { DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from 'reka-ui';
import { computed, ref, watch } from 'vue';
import { apiRequest } from '../../api/http.js';
import StylePresetPicker from '../../components/shared/StylePresetPicker.vue';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useStylesStore } from '../../stores/styles.store.js';
import { useSystemStore } from '../../stores/system.store.js';

export type ProjectEntryMode = 'pipeline' | 'canvas';
export interface CreateProjectPrefill {
  title?: string;
  aspectRatio?: AspectRatio;
  visualStylePreset?: string;
}

const props = withDefaults(
  defineProps<{ open: boolean; stayInWorkshop?: boolean; defaultEntryMode?: ProjectEntryMode; prefill?: CreateProjectPrefill | null }>(),
  { defaultEntryMode: 'pipeline', prefill: null },
);

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void;
  (e: 'created', payload: { project: Project; entryMode: ProjectEntryMode }): void;
}>();

const ENTRY_MODES: ReadonlyArray<{ id: ProjectEntryMode; title: string; desc: string }> = [
  { id: 'pipeline', title: '标准剧集流水线', desc: '剧本拆镜 → 角色定妆 → 分镜多 Take → 成片导出' },
  { id: 'canvas', title: '自由无限画布', desc: '节点自由拼贴、角色关系网与多模态镜头实验' },
];

const ASPECT_OPTIONS: ReadonlyArray<{ value: AspectRatio; label: string; hint: string }> = [
  { value: '16:9', label: '16:9', hint: '横屏影院' },
  { value: '9:16', label: '9:16', hint: '竖屏短剧' },
  { value: '1:1', label: '1:1', hint: '方形社媒' },
];

const DEFAULT_STYLE_SLUG = 'cinematic-live';

const system = useSystemStore();
const stylesStore = useStylesStore();
const entryMode = ref<ProjectEntryMode>('pipeline');
const title = ref('');
const aspectRatio = ref<AspectRatio>('16:9');
const visualStylePreset = ref(DEFAULT_STYLE_SLUG);
const submitting = ref(false);

const selectedPreset = computed<StylePreset | undefined>(() =>
  stylesStore.findPreset(visualStylePreset.value),
);

watch(
  () => props.open,
  async (isOpen) => {
    if (!isOpen) return;
    const pre = props.prefill;
    entryMode.value = props.defaultEntryMode;
    title.value = pre?.title ?? '';
    aspectRatio.value = pre?.aspectRatio ?? '16:9';
    try {
      await stylesStore.fetchPresets();
      const firstSlug =
        stylesStore.activePresets.find((item) => item.slug === DEFAULT_STYLE_SLUG)?.slug ??
        stylesStore.activePresets[0]?.slug ??
        DEFAULT_STYLE_SLUG;
      visualStylePreset.value = pre?.visualStylePreset || firstSlug;
    } catch (err) {
      visualStylePreset.value = pre?.visualStylePreset || DEFAULT_STYLE_SLUG;
      system.pushToast(err instanceof Error ? err.message : '加载影视画风预设失败', 'warn', 2600);
    }
  },
);

async function handleCreate(): Promise<void> {
  if (submitting.value) return;
  const trimmed = title.value.trim();
  if (!trimmed) {
    system.pushToast('请填写剧目名称', 'warn', 2400);
    return;
  }
  submitting.value = true;
  try {
    const project = await apiRequest<Project>('/api/v1/projects', {
      method: 'POST',
      body: { title: trimmed, aspectRatio: aspectRatio.value, visualStylePreset: visualStylePreset.value },
    });
    system.pushToast(`剧目「${project.title}」已创建`, 'success', 2200);
    emit('update:open', false);
    emit('created', { project, entryMode: entryMode.value });
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '创建剧目失败', 'error', 3400);
  } finally {
    submitting.value = false;
  }
}

const { onKeydown: onTitleEnter } = useImeSafeEnter({
  onSubmit: () => {
    void handleCreate();
  },
});
</script>

<template>
  <DialogRoot :open="open" @update:open="emit('update:open', $event)">
    <DialogPortal>
      <DialogOverlay class="fixed inset-0 z-50 backdrop-blur-[3px]" style="background: var(--cd-scrim)" />
      <DialogContent class="cd-card fixed left-1/2 top-1/2 z-50 flex max-h-[90vh] w-[calc(100vw-2rem)] max-w-[680px] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden !rounded-2xl border-[var(--cd-border-strong)] bg-[var(--cd-bg-surface)] shadow-[var(--cd-shadow-panel)] focus:outline-none">
        <div class="flex items-start justify-between gap-3 border-b border-[var(--cd-border)] px-6 py-4">
          <div>
            <DialogTitle class="text-[19px] font-semibold tracking-tight text-[var(--cd-text-primary)]">新建影视剧目</DialogTitle>
            <DialogDescription class="mt-1 text-[13.5px] text-[var(--cd-text-secondary)]">
              {{ stayInWorkshop ? '创建后留在当前工坊，继续编辑并与总导演对话。' : '选定起步方式、影视双轨画风与成片画幅，即刻进入 AI 制片工作区' }}
            </DialogDescription>
          </div>
          <button
            type="button"
            class="rounded-lg p-1.5 text-[var(--cd-text-muted)] transition hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]"
            @click="emit('update:open', false)"
          >
            <X class="h-4 w-4" />
          </button>
        </div>

        <div class="flex-1 space-y-5 overflow-y-auto p-6">
          <div v-if="!stayInWorkshop" class="space-y-2">
            <label class="text-[14px] font-medium text-[var(--cd-text-primary)]">起步方式</label>
            <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <button
                v-for="item in ENTRY_MODES"
                :key="item.id"
                type="button"
                class="rounded-xl border p-3.5 text-left transition"
                :class="
                  entryMode === item.id
                    ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] shadow-[0_4px_14px_rgba(99,102,241,0.14)]'
                    : 'border-[var(--cd-border)] bg-[var(--cd-bg-card)] hover:border-[var(--cd-border-strong)]'
                "
                @click="entryMode = item.id"
              >
                <div class="flex items-center gap-2.5 text-[14px] font-semibold text-[var(--cd-text-primary)]">
                  <div
                    class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border"
                    :class="item.id === 'pipeline' ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]' : 'border-[var(--cd-ok)]/35 bg-[var(--cd-ok-bg)] text-[var(--cd-ok)]'"
                  >
                    <Clapperboard v-if="item.id === 'pipeline'" class="h-3.5 w-3.5" />
                    <LayoutGrid v-else class="h-3.5 w-3.5" />
                  </div>
                  <span>{{ item.title }}</span>
                </div>
                <p class="mt-1.5 text-[12.5px] leading-relaxed text-[var(--cd-text-secondary)]">{{ item.desc }}</p>
              </button>
            </div>
          </div>

          <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div class="space-y-2">
              <label class="text-[14px] font-medium text-[var(--cd-text-primary)]">剧目名称</label>
              <input
                v-model="title"
                type="text"
                maxlength="120"
                autofocus
                placeholder="例如：雨夜霓虹侦探社 / 青云问剑第二季"
                class="cd-input !h-10 !text-[14px]"
                @keydown="onTitleEnter"
              />
            </div>

            <div class="space-y-2">
              <label class="text-[14px] font-medium text-[var(--cd-text-primary)]">成片画幅</label>
              <div class="cd-seg w-full">
                <button
                  v-for="opt in ASPECT_OPTIONS"
                  :key="opt.value"
                  type="button"
                  class="cd-seg-btn !h-9 flex-1 justify-center !text-[13px]"
                  :class="aspectRatio === opt.value ? 'cd-seg-btn-active' : ''"
                  @click="aspectRatio = opt.value"
                >
                  <span class="font-mono font-semibold">{{ opt.label }}</span>
                  <span class="text-[12px] opacity-80">{{ opt.hint }}</span>
                </button>
              </div>
            </div>
          </div>

          <div class="space-y-2">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <label class="text-[14px] font-medium text-[var(--cd-text-primary)]">视觉画风预设（双轨生图 + 防漂移视频）</label>
              <span v-if="selectedPreset" class="text-[12px] text-[var(--cd-text-secondary)]">
                {{ selectedPreset.name }} — {{ selectedPreset.description }}
              </span>
            </div>
            <StylePresetPicker v-model="visualStylePreset" max-height="268px" />
          </div>
        </div>

        <footer class="flex items-center justify-end gap-2.5 border-t border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-6 py-4">
          <button type="button" class="cd-btn cd-btn-ghost !h-10 !px-4 !text-[13.5px]" :disabled="submitting" @click="emit('update:open', false)">
            取消
          </button>
          <button type="button" class="cd-btn cd-btn-primary !h-10 !px-5 !text-[14px]" :disabled="submitting || !title.trim()" @click="handleCreate">
            <Sparkles class="h-4 w-4" />
            <span>{{ stayInWorkshop ? '创建并继续编辑' : entryMode === 'canvas' ? '创建并进入无限画布' : '创建并进入流水线' }}</span>
          </button>
        </footer>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
