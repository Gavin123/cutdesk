<script setup lang="ts">
import type { DirectorAttachmentRef } from '@cutdesk/shared';
import { ArrowUp, Cpu, ImagePlus, Loader2, Square, X } from 'lucide-vue-next';
import { computed, ref } from 'vue';
import { withMediaAuthToken } from '../../api/http.js';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import DirectorAttachmentPicker from './DirectorAttachmentPicker.vue';

const MAX_ATTACHMENTS = 4;

const props = withDefaults(defineProps<{
  modelValue: string;
  isRunning: boolean;
  sending: boolean;
  textModelLabel: string;
  selectionLabels: string[];
  attachments: DirectorAttachmentRef[];
  uploadingAttachment: boolean;
  allowAttachments?: boolean;
}>(), { allowAttachments: true });

const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void;
  (e: 'submit'): void;
  (e: 'abort'): void;
  (e: 'upload-files', files: File[], source: 'upload' | 'paste'): void;
  (e: 'pick-attachment', attachment: DirectorAttachmentRef): void;
  (e: 'remove-attachment', id: string): void;
}>();

const fileInputRef = ref<HTMLInputElement | null>(null);
const dragActive = ref(false);
let dragDepth = 0;

const selectionSummary = computed(() => props.selectionLabels.join(' · '));
const selectedMediaIds = computed(() =>
  props.attachments.map((att) => att.mediaFileId).filter((id): id is string => Boolean(id)),
);
const canSubmit = computed(
  () => !props.uploadingAttachment && (props.modelValue.trim().length > 0 || props.attachments.length > 0),
);
const uploadDisabled = computed(
  () => !props.allowAttachments || props.uploadingAttachment || props.attachments.length >= MAX_ATTACHMENTS,
);

function resolveThumbSrc(att: DirectorAttachmentRef): string {
  return withMediaAuthToken(att.thumbUrl ?? att.url);
}

function handleInput(event: Event): void {
  emit('update:modelValue', (event.target as HTMLTextAreaElement).value);
}

function triggerFileUpload(): void {
  if (!uploadDisabled.value) fileInputRef.value?.click();
}

function handleFileInputChange(event: Event): void {
  const input = event.target as HTMLInputElement;
  const files = input.files ? Array.from(input.files) : [];
  input.value = '';
  if (files.length > 0) emit('upload-files', files, 'upload');
}

/** 拦截剪贴板截图并转为参考垫图上传 */
function handlePaste(event: ClipboardEvent): void {
  if (!props.allowAttachments) return;
  const dt = event.clipboardData;
  if (!dt) return;
  const imageFiles: File[] = [];
  for (const item of Array.from(dt.items)) {
    if (item.kind === 'file' && item.type.startsWith('image/')) {
      const file = item.getAsFile();
      if (file) imageFiles.push(file);
    }
  }
  if (imageFiles.length === 0) return;
  event.preventDefault();
  emit('upload-files', imageFiles, 'paste');
}

function handleDragEnter(event: DragEvent): void {
  if (!props.allowAttachments || !event.dataTransfer?.types.includes('Files')) return;
  dragDepth += 1;
  dragActive.value = true;
}

function handleDragOver(event: DragEvent): void {
  if (props.allowAttachments && event.dataTransfer?.types.includes('Files')) dragActive.value = true;
}

function handleDragLeave(): void {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) dragActive.value = false;
}

function handleDrop(event: DragEvent): void {
  dragDepth = 0;
  dragActive.value = false;
  if (!props.allowAttachments) return;
  const dropped = event.dataTransfer?.files ? Array.from(event.dataTransfer.files) : [];
  const imageFiles = dropped.filter((file) => file.type.startsWith('image/'));
  if (imageFiles.length > 0) emit('upload-files', imageFiles, 'upload');
}

const { onKeydown } = useImeSafeEnter({
  onSubmit: () => {
    if (canSubmit.value) emit('submit');
  },
});
</script>

<template>
  <div class="shrink-0 space-y-2 border-t border-[var(--cd-border)] bg-[var(--cd-bg-surface)] p-3.5">
    <!-- 克制的只读上下文感知微条（零 ID 拼接） -->
    <div v-if="props.selectionLabels.length > 0" class="flex items-center gap-1.5 px-1 text-[11.5px] text-[var(--cd-text-secondary)]">
      <span class="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--cd-ok)]" />
      <span class="truncate">已自动感知：{{ selectionSummary }}</span>
    </div>

    <!-- 圆角悬浮多模态输入盒（支持粘贴截图、拖拽图片、选剧目素材） -->
    <div
      class="relative rounded-2xl border bg-[var(--cd-bg-input)] p-3 shadow-[var(--cd-shadow-card),var(--cd-inset-highlight)] transition focus-within:border-[var(--cd-accent)] focus-within:ring-2 focus-within:ring-[var(--cd-accent-muted)]"
      :class="dragActive ? 'border-dashed border-[var(--cd-accent)] bg-[var(--cd-accent-muted)]/35' : 'border-[var(--cd-border-strong)]'"
      @dragenter.prevent="handleDragEnter"
      @dragover.prevent="handleDragOver"
      @dragleave="handleDragLeave"
      @drop.prevent="handleDrop"
    >
      <div v-if="dragActive" class="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-2xl border-2 border-dashed border-[var(--cd-accent)] bg-[var(--cd-bg-surface)]/85 text-[13px] font-medium text-[var(--cd-accent-text)] backdrop-blur-xs">
        松开即可作为参考垫图
      </div>

      <!-- 已挂载参考垫图缩略条（48x48） -->
      <div v-if="props.attachments.length > 0 || props.uploadingAttachment" class="mb-2.5 flex flex-wrap items-center gap-2">
        <div
          v-for="att in props.attachments"
          :key="att.id"
          class="group relative h-12 w-12 shrink-0 overflow-hidden rounded-xl border border-[var(--cd-border-strong)] bg-[var(--cd-bg-card)]"
          :title="att.label"
        >
          <img :src="resolveThumbSrc(att)" :alt="att.label" class="h-full w-full object-cover" />
          <button
            type="button"
            class="absolute top-0.5 right-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-black/70 text-white opacity-0 transition group-hover:opacity-100 hover:bg-[var(--cd-danger)]"
            title="移除参考图"
            @click="emit('remove-attachment', att.id)"
          >
            <X class="h-2.5 w-2.5" />
          </button>
        </div>
        <div v-if="props.uploadingAttachment" class="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border border-dashed border-[var(--cd-accent-border)] bg-[var(--cd-bg-elevated)] text-[var(--cd-accent-text)]" title="正在上传参考图...">
          <Loader2 class="h-4 w-4 animate-spin" />
        </div>
      </div>

      <textarea
        :value="props.modelValue"
        rows="2"
        :placeholder="
          props.isRunning
            ? '执行中：随时输入即可实时插话转向...'
            : props.allowAttachments
              ? '说出你的创作意图，或直接粘贴/拖入参考图（Enter 发送，Shift+Enter 换行）...'
              : '随时探讨创意、修改剧本草稿或导航功能（Enter 发送，Shift+Enter 换行）...'
        "
        class="min-h-[54px] w-full resize-none bg-transparent text-[14px] leading-relaxed text-[var(--cd-text-primary)] placeholder:text-[var(--cd-text-muted)] focus:outline-none"
        @input="handleInput"
        @paste="handlePaste"
        @keydown="onKeydown"
      />
      <input ref="fileInputRef" type="file" accept="image/*" multiple class="hidden" @change="handleFileInputChange" />

      <div class="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--cd-border-subtle)] pt-2">
        <div class="flex min-w-0 flex-wrap items-center gap-1">
          <button
            type="button"
            class="flex h-7 items-center gap-1 rounded-lg px-2 text-[12px] text-[var(--cd-text-secondary)] transition hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
            :disabled="uploadDisabled"
            :title="
              !props.allowAttachments
                ? '全局对话暂不支持附加项目图片，进入剧目后可用'
                : props.attachments.length >= MAX_ATTACHMENTS
                  ? `最多可添加 ${MAX_ATTACHMENTS} 张参考垫图`
                  : '上传本地图片作为参考垫图（也支持 ⌘V 粘贴或拖拽）'
            "
            @click="triggerFileUpload"
          >
            <ImagePlus class="h-3.5 w-3.5 shrink-0" /><span>上传图片</span>
          </button>
          <DirectorAttachmentPicker
            v-if="props.allowAttachments"
            :selected-media-ids="selectedMediaIds"
            :selected-count="props.attachments.length"
            :max-count="MAX_ATTACHMENTS"
            :disabled="props.uploadingAttachment"
            @pick="emit('pick-attachment', $event)"
          />
          <span class="cd-pill max-w-[148px] truncate" :title="`当前默认文本模型：${props.textModelLabel}`">
            <Cpu class="h-3 w-3 shrink-0 text-[var(--cd-accent-text)]" />
            <span class="truncate">{{ props.textModelLabel }}</span>
          </span>
        </div>

        <div class="flex shrink-0 items-center gap-1.5">
          <template v-if="props.isRunning">
            <button type="button" class="cd-btn cd-btn-sm cd-btn-primary !h-8 !rounded-full !px-3" :disabled="!canSubmit" title="不中断上下文，实时插话调整方向" @click="emit('submit')">
              <span>插话转向</span>
            </button>
            <button type="button" class="cd-btn cd-btn-sm !h-8 !rounded-xl bg-[var(--cd-danger)] !px-2.5 text-white hover:brightness-110" title="立即中止当前流式生成" @click="emit('abort')">
              <Square class="h-3 w-3 fill-current" /><span>停止生成</span>
            </button>
          </template>
          <button
            v-else
            type="button"
            class="flex h-8 w-8 items-center justify-center rounded-xl text-white transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-35"
            style="background: var(--cd-accent-gradient); box-shadow: var(--cd-accent-glow)"
            :disabled="!canSubmit"
            title="发送给总导演"
            @click="emit('submit')"
          >
            <Loader2 v-if="props.sending" class="h-4 w-4 animate-spin" />
            <ArrowUp v-else class="h-4 w-4" />
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
