<script setup lang="ts">
import type { ViralFormulaReport } from '@cutdesk/shared';
import {
  CheckCircle2,
  Film,
  Flame,
  Globe,
  Link2,
  Loader2,
  Scissors,
  Trash2,
  Upload,
} from 'lucide-vue-next';
import { ref } from 'vue';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';

export interface SavedViralRecipe {
  id: string;
  projectId: string;
  mediaFileId: string | null;
  sourceLabel: string;
  sourceUrl?: string | null;
  usedFfmpeg: boolean;
  createdAt: string;
  report: ViralFormulaReport;
}

const props = defineProps<{
  recipes: SavedViralRecipe[];
  activeRecipeId: string | null;
  uploadedMediaId: string | null;
  hasLocalPreview: boolean;
  sourceLabel: string;
  videoUrl: string;
  threshold: number;
  busy: boolean;
  importingUrl: boolean;
}>();

const emit = defineEmits<{
  (e: 'update:sourceLabel', val: string): void;
  (e: 'update:videoUrl', val: string): void;
  (e: 'update:threshold', val: number): void;
  (e: 'upload-file', file: File): void;
  (e: 'import-url', url: string): void;
  (e: 'analyze'): void;
  (e: 'select-recipe', id: string): void;
  (e: 'delete-recipe', id: string): void;
}>();

const THRESHOLD_PRESETS = [
  { label: '精细', value: 0.18 },
  { label: '标准', value: 0.32 },
  { label: '宽松', value: 0.45 },
] as const;

const inputMode = ref<'file' | 'url'>('file');
const dragOver = ref(false);

function handleFileInput(evt: Event): void {
  const input = evt.target as HTMLInputElement;
  const file = input.files?.[0];
  if (file) emit('upload-file', file);
  input.value = '';
}

function handleDrop(evt: DragEvent): void {
  dragOver.value = false;
  const file = evt.dataTransfer?.files?.[0];
  if (file) emit('upload-file', file);
}

function submitUrlImport(): void {
  const target = props.videoUrl.trim();
  if (!target || props.busy || props.importingUrl) return;
  emit('import-url', target);
}

const { onKeydown: onLabelEnter } = useImeSafeEnter({
  onSubmit: () => {
    if (!props.busy && props.uploadedMediaId) emit('analyze');
  },
});

const { onKeydown: onUrlEnter } = useImeSafeEnter({
  onSubmit: submitUrlImport,
});
</script>

<template>
  <aside class="flex h-full w-[320px] shrink-0 flex-col border-r border-[var(--cd-border)] bg-[var(--cd-bg-surface)]">
    <div class="flex h-14 shrink-0 items-center justify-between border-b border-[var(--cd-border)] px-4">
      <div class="flex items-center gap-2 text-[15px] font-semibold tracking-tight text-[var(--cd-text-primary)]">
        <Flame class="h-4 w-4 text-[var(--cd-warn)]" />
        <span>爆款拉片源与配方库</span>
      </div>
      <span class="cd-pill font-mono">{{ props.recipes.length }} 份</span>
    </div>

    <div class="space-y-3 border-b border-[var(--cd-border)] p-4">
      <!-- 双源输入分段切换：本地拖拽 / 视频链接 URL -->
      <div class="grid grid-cols-2 gap-1 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-base)] p-1">
        <button
          type="button"
          class="inline-flex h-8 items-center justify-center gap-1.5 rounded-lg text-[12.5px] font-medium transition"
          :class="inputMode === 'file' ? 'bg-[var(--cd-bg-elevated)] text-[var(--cd-text-primary)] shadow-sm' : 'text-[var(--cd-text-muted)] hover:text-[var(--cd-text-primary)]'"
          @click="inputMode = 'file'"
        >
          <Upload class="h-3.5 w-3.5" /><span>本地视频</span>
        </button>
        <button
          type="button"
          class="inline-flex h-8 items-center justify-center gap-1.5 rounded-lg text-[12.5px] font-medium transition"
          :class="inputMode === 'url' ? 'bg-[var(--cd-bg-elevated)] text-[var(--cd-text-primary)] shadow-sm' : 'text-[var(--cd-text-muted)] hover:text-[var(--cd-text-primary)]'"
          @click="inputMode = 'url'"
        >
          <Link2 class="h-3.5 w-3.5" /><span>视频链接 URL</span>
        </button>
      </div>

      <!-- 模式 1：本地拖拽上传 -->
      <label
        v-if="inputMode === 'file'"
        class="group flex cursor-pointer flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed px-3.5 py-4 text-center transition"
        :class="
          dragOver
            ? 'border-[var(--cd-accent)] bg-[var(--cd-accent-muted)] shadow-[var(--cd-accent-glow)]'
            : props.uploadedMediaId || props.hasLocalPreview
              ? 'border-[var(--cd-ok)]/45 bg-[var(--cd-ok-bg)]/40 hover:border-[var(--cd-accent-border)]'
              : 'border-[var(--cd-border-strong)] bg-[var(--cd-bg-base)] hover:border-[var(--cd-accent-border)]'
        "
        @dragover.prevent="dragOver = true"
        @dragleave="dragOver = false"
        @drop.prevent="handleDrop"
      >
        <div
          class="flex h-10 w-10 items-center justify-center rounded-xl transition group-hover:scale-105"
          :class="props.uploadedMediaId || props.hasLocalPreview ? 'bg-[var(--cd-ok-bg)] text-[var(--cd-ok)]' : 'bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]'"
        >
          <CheckCircle2 v-if="props.uploadedMediaId || props.hasLocalPreview" class="h-5 w-5" />
          <Upload v-else class="h-5 w-5" />
        </div>
        <div class="text-[13px] font-semibold text-[var(--cd-text-primary)]">
          {{ props.uploadedMediaId ? '已入库参考视频 · 点击替换' : props.hasLocalPreview ? '已载入本地预览 · 选择项目即可拆解' : '拖拽或点击导入 MP4 / MOV' }}
        </div>
        <div class="text-[11.5px] text-[var(--cd-text-muted)]">右侧监视器即时可播 · 支持 FFmpeg 自动切点</div>
        <input type="file" accept="video/*" class="hidden" @change="handleFileInput" />
      </label>

      <!-- 模式 2：视频 URL 导入 -->
      <div v-else class="space-y-2 rounded-2xl border border-[var(--cd-border-strong)] bg-[var(--cd-bg-base)] p-3">
        <div class="flex items-center gap-1.5 text-[12px] font-medium text-[var(--cd-text-secondary)]">
          <Globe class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" />
          <span>粘贴公开视频直链或网页链接</span>
        </div>
        <input
          :value="props.videoUrl"
          type="url"
          placeholder="https://example.com/sample.mp4"
          class="cd-input !h-9 !text-[12.5px]"
          @input="emit('update:videoUrl', ($event.target as HTMLInputElement).value)"
          @keydown="onUrlEnter"
        />
        <button
          type="button"
          class="cd-btn cd-btn-sm w-full !h-8 border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)] hover:brightness-110 disabled:opacity-50"
          :disabled="props.busy || props.importingUrl || !props.videoUrl.trim()"
          @click="submitUrlImport"
        >
          <Loader2 v-if="props.importingUrl" class="h-3.5 w-3.5 animate-spin" />
          <Link2 v-else class="h-3.5 w-3.5" />
          <span>{{ props.importingUrl ? '正在安全抓取并入库...' : '抓取视频到监视器' }}</span>
        </button>
        <p class="text-[11px] leading-relaxed text-[var(--cd-text-muted)]">
          支持 MP4/MOV/WebM 直链、含视频源的公开网页（本机装有 yt-dlp 时支持主流平台链接）。
        </p>
      </div>

      <input
        :value="props.sourceLabel"
        type="text"
        placeholder="参考片名称（Enter 开始拆解）..."
        class="cd-input !h-9 !text-[13px]"
        @input="emit('update:sourceLabel', ($event.target as HTMLInputElement).value)"
        @keydown="onLabelEnter"
      />

      <!-- 切点灵敏度滑块 + 三档快捷预设 -->
      <div class="space-y-1.5">
        <div class="flex items-center justify-between text-[12px] text-[var(--cd-text-secondary)]">
          <span>切点灵敏度</span>
          <div class="flex items-center gap-1">
            <button
              v-for="preset in THRESHOLD_PRESETS"
              :key="preset.label"
              type="button"
              class="rounded-md px-1.5 py-0.5 text-[11px] transition"
              :class="Math.abs(props.threshold - preset.value) < 0.02 ? 'bg-[var(--cd-accent-muted)] font-semibold text-[var(--cd-accent-text)]' : 'text-[var(--cd-text-muted)] hover:bg-[var(--cd-bg-hover)]'"
              @click="emit('update:threshold', preset.value)"
            >
              {{ preset.label }}
            </button>
            <span class="ml-1 w-8 text-right font-mono text-[11.5px] tabular-nums text-[var(--cd-text-primary)]">{{ props.threshold.toFixed(2) }}</span>
          </div>
        </div>
        <input
          :value="props.threshold"
          type="range"
          min="0.1"
          max="0.8"
          step="0.02"
          class="w-full accent-[var(--cd-accent)]"
          @input="emit('update:threshold', Number(($event.target as HTMLInputElement).value))"
        />
      </div>

      <button
        type="button"
        class="cd-btn cd-btn-primary !h-10 w-full disabled:cursor-not-allowed disabled:opacity-50"
        :disabled="props.busy || props.importingUrl || (!props.uploadedMediaId && !props.hasLocalPreview)"
        :title="props.uploadedMediaId ? '基于已入库参考视频执行 FFmpeg 真实切点与视觉拆解' : '请先拖入本地视频或通过 URL 导入视频'"
        @click="emit('analyze')"
      >
        <Loader2 v-if="props.busy" class="h-4 w-4 animate-spin" />
        <Scissors v-else class="h-4 w-4" />
        <span>{{ props.busy ? 'AI 拉片拆解中...' : props.uploadedMediaId ? '开始 AI 拉片拆解' : props.hasLocalPreview ? '选择项目并开始拆解' : '请先导入参考视频' }}</span>
      </button>
    </div>

    <!-- 历史配方库 -->
    <div class="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-4">
      <div class="flex items-center justify-between text-[12px] font-semibold text-[var(--cd-text-muted)]">
        <span>历史配方记录</span>
        <span v-if="props.recipes.length > 0" class="font-normal">点击切换复看</span>
      </div>
      <div
        v-if="props.recipes.length === 0"
        class="rounded-2xl border border-dashed border-[var(--cd-border)] px-4 py-8 text-center text-[12.5px] leading-relaxed text-[var(--cd-text-muted)]"
      >
        <Film class="mx-auto mb-2 h-6 w-6 opacity-40" />
        暂无历史配方，拖入视频或贴入 URL 即可开始拉片
      </div>
      <div
        v-for="item in props.recipes"
        :key="item.id"
        class="cd-card cd-card-hover group relative cursor-pointer overflow-hidden p-3 pl-3.5"
        :class="props.activeRecipeId === item.id ? '!border-[var(--cd-accent)] bg-[var(--cd-accent-muted)]/35' : ''"
        @click="emit('select-recipe', item.id)"
      >
        <span
          v-if="props.activeRecipeId === item.id"
          class="absolute inset-y-2 left-0 w-1 rounded-r-full bg-[var(--cd-accent)]"
        />
        <div class="flex items-start justify-between gap-2">
          <div class="truncate text-[13.5px] font-semibold text-[var(--cd-text-primary)]">{{ item.sourceLabel }}</div>
          <button
            type="button"
            class="shrink-0 rounded p-0.5 text-[var(--cd-text-muted)] opacity-0 transition hover:text-[var(--cd-danger)] group-hover:opacity-100"
            title="删除该配方"
            @click.stop="emit('delete-recipe', item.id)"
          >
            <Trash2 class="h-3.5 w-3.5" />
          </button>
        </div>
        <div class="mt-2 flex flex-wrap items-center gap-1.5 text-[11.5px] text-[var(--cd-text-secondary)]">
          <span class="cd-tabular font-mono">{{ item.report.totalDurationSec }}s · {{ item.report.segments.length }} 镜</span>
          <span v-if="item.sourceUrl" class="cd-pill cd-pill-accent !px-1.5 !py-0 !text-[10.5px]">URL</span>
          <span v-if="item.usedFfmpeg" class="cd-pill cd-pill-ok !px-1.5 !py-0 !text-[10.5px]">FFmpeg</span>
          <span class="ml-auto text-[var(--cd-text-muted)]">{{ item.createdAt }}</span>
        </div>
      </div>
    </div>
  </aside>
</template>
