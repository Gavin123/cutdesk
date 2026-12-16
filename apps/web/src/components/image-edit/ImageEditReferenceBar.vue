<script setup lang="ts">
import type { MediaAssetRef } from '@cutdesk/shared';
import { ImagePlus, Loader2, Upload, X } from 'lucide-vue-next';
import { computed, ref } from 'vue';
import { withMediaAuthToken } from '../../api/http.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import { uploadReferenceImage } from './image-edit-api.js';
import { readLocalImageAsBase64 } from './local-image-upload.js';

const MAX_REFS = 4;
const TYPE_LABEL: Record<string, string> = { character: '角色', scene: '场景', prop: '道具' };

const props = defineProps<{
  projectId: string;
  modelValue: string[];
  excludeMediaId?: string | null;
  disabled?: boolean;
}>();

const emit = defineEmits<{ (e: 'update:modelValue', next: string[]): void }>();

const graph = useProjectGraphStore();
const system = useSystemStore();

const fileInputRef = ref<HTMLInputElement | null>(null);
const selectedAssetMediaId = ref('');
const uploading = ref(false);
const uploadedMediaMap = ref<Record<string, { name: string; thumbUrl: string }>>({});

const isFull = computed(() => props.modelValue.length >= MAX_REFS);

const assetChoices = computed(() =>
  graph.assetList
    .filter((a) => {
      const mid = a.identityPortraitMediaId;
      return Boolean(mid) && mid !== props.excludeMediaId && !props.modelValue.includes(mid!);
    })
    .map((a) => ({
      mediaId: a.identityPortraitMediaId!,
      label: `[${TYPE_LABEL[a.assetType] ?? '资产'}] ${a.name}`,
    })),
);

const refChips = computed(() =>
  props.modelValue.map((mediaId, idx) => {
    const uploaded = uploadedMediaMap.value[mediaId];
    if (uploaded) return { mediaId, name: uploaded.name, thumbUrl: uploaded.thumbUrl };
    const asset = graph.assetList.find((a) => a.identityPortraitMediaId === mediaId);
    const thumbUrl =
      graph.getMediaUrl(mediaId, 'thumb') ??
      withMediaAuthToken(`/api/v1/media/${encodeURIComponent(mediaId)}/thumb`);
    return { mediaId, name: asset ? asset.name : `参考图 ${idx + 1}`, thumbUrl };
  }),
);

function appendMediaId(mediaId: string): void {
  if (!mediaId || props.modelValue.includes(mediaId) || isFull.value) return;
  emit('update:modelValue', [...props.modelValue, mediaId]);
}

function handleAssetSelect(): void {
  if (!selectedAssetMediaId.value) return;
  appendMediaId(selectedAssetMediaId.value);
  selectedAssetMediaId.value = '';
}

function removeRef(mediaId: string): void {
  emit('update:modelValue', props.modelValue.filter((id) => id !== mediaId));
}

function triggerUpload(): void {
  if (!props.disabled && !uploading.value && !isFull.value) fileInputRef.value?.click();
}

async function handleFileChange(evt: Event): Promise<void> {
  const input = evt.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;

  uploading.value = true;
  try {
    const { mimeType, dataBase64 } = await readLocalImageAsBase64(file);
    const refMedia: MediaAssetRef = await uploadReferenceImage({
      projectId: props.projectId,
      mimeType,
      dataBase64,
    });
    const rawThumb = refMedia.thumbUrl ?? refMedia.previewUrl ?? refMedia.originalUrl;
    uploadedMediaMap.value = {
      ...uploadedMediaMap.value,
      [refMedia.id]: {
        name: file.name.replace(/\.[^.]+$/, '').slice(0, 14) || '本地参考',
        thumbUrl: withMediaAuthToken(rawThumb),
      },
    };
    appendMediaId(refMedia.id);
    system.pushToast('已添加本地参考图', 'success', 2000);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '上传参考图失败', 'error', 3500);
  } finally {
    uploading.value = false;
  }
}
</script>

<template>
  <div class="space-y-2">
    <div class="flex items-center justify-between gap-2">
      <span class="inline-flex items-center gap-1.5 text-[12px] font-medium text-white/75">
        <ImagePlus class="h-3.5 w-3.5 text-indigo-300" />
        <span>附加参考图</span>
        <span class="font-mono text-[11px] text-white/45">{{ props.modelValue.length }}/{{ MAX_REFS }}</span>
      </span>
      <button type="button" class="inline-flex h-7 items-center gap-1 rounded-lg border border-white/15 bg-white/8 px-2 text-[11.5px] font-medium text-white/85 transition hover:border-indigo-400/50 hover:bg-white/14 disabled:opacity-40" :disabled="disabled || uploading || isFull" @click="triggerUpload">
        <Loader2 v-if="uploading" class="h-3 w-3 animate-spin" />
        <Upload v-else class="h-3 w-3" />
        <span>{{ uploading ? '上传中...' : '上传本地参考图' }}</span>
      </button>
      <input ref="fileInputRef" type="file" accept="image/png,image/jpeg,image/webp" class="hidden" @change="handleFileChange" />
    </div>

    <select v-model="selectedAssetMediaId" class="cd-select !h-8 !border-white/15 !bg-black/40 !text-[12.5px] !text-white/90" :disabled="disabled || isFull || assetChoices.length === 0" @change="handleAssetSelect">
      <option value="">{{ isFull ? '已达 4 张参考图上限' : assetChoices.length > 0 ? '从当前剧目资产一键添加参考图...' : '暂无可添加的剧目图像资产' }}</option>
      <option v-for="choice in assetChoices" :key="choice.mediaId" :value="choice.mediaId">{{ choice.label }}</option>
    </select>

    <div v-if="refChips.length > 0" class="flex flex-wrap gap-2 pt-0.5">
      <div v-for="chip in refChips" :key="chip.mediaId" class="flex items-center gap-1.5 rounded-xl border border-white/15 bg-white/8 p-1 pr-2 text-[11.5px] text-white/85">
        <img :src="chip.thumbUrl" :alt="chip.name" class="h-8 w-8 rounded-lg bg-black/50 object-cover" />
        <span class="max-w-[84px] truncate">{{ chip.name }}</span>
        <button type="button" class="rounded-md p-0.5 text-white/50 transition hover:bg-white/15 hover:text-red-300" title="移除参考图" :disabled="disabled" @click="removeRef(chip.mediaId)">
          <X class="h-3 w-3" />
        </button>
      </div>
    </div>
  </div>
</template>
