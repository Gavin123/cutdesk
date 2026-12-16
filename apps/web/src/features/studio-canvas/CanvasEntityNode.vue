<script setup lang="ts">
import type { CanvasNode } from '@cutdesk/shared';
import { Handle, Position } from '@vue-flow/core';
import {
  AlertTriangle,
  Box,
  Clapperboard,
  ExternalLink,
  Film,
  Image as ImageIcon,
  MapPin,
  Play,
  User,
} from 'lucide-vue-next';
import { computed } from 'vue';
import { useCanvasStore } from '../../stores/canvas.store.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { resolveEntityBadgeMeta } from './canvas-graph-builder.js';

const props = defineProps<{
  data: { canvasNode: CanvasNode };
  selected?: boolean;
  highlighted?: boolean;
}>();

const emit = defineEmits<{
  (e: 'spawn-downstream', payload: { sourceNodeId: string; targetRole: 'image' | 'video' }): void;
  (e: 'open-inspector', shotId: string): void;
  (e: 'preview-image', url: string): void;
}>();

const graph = useProjectGraphStore();
const canvas = useCanvasStore();

// 三级缩放 LOD：low (<0.4x) 极简色块 / mid (0.4~0.85x) 缩略卡 / full (≥0.85x) 完整交互卡
const lodTier = computed<'low' | 'mid' | 'full'>(() =>
  canvas.zoomLevel < 0.4 ? 'low' : canvas.zoomLevel < 0.85 ? 'mid' : 'full',
);

const shotEntity = computed(() =>
  props.data.canvasNode.nodeKind === 'entity_projection' &&
  props.data.canvasNode.refEntityType === 'shot'
    ? (graph.shotsById[props.data.canvasNode.refEntityId] ?? null)
    : null,
);

const assetEntity = computed(() =>
  props.data.canvasNode.nodeKind === 'entity_projection' &&
  props.data.canvasNode.refEntityType === 'asset'
    ? (graph.assetsById[props.data.canvasNode.refEntityId] ?? null)
    : null,
);

const isCharacterAsset = computed(() => assetEntity.value?.assetType === 'character');
const hasVideoTake = computed(() => Boolean(shotEntity.value?.activeVideoTakeId));
const badgeMeta = computed(() => resolveEntityBadgeMeta(shotEntity.value, assetEntity.value));

/** 严禁将视频 mediaFileId 赋给 <img>：仅读取静态定妆/首帧图像或关联资产封面 */
const safeImageMediaId = computed<string | null>(() => {
  const verifyImage = (mediaId: string | null | undefined): string | null => {
    if (!mediaId) return null;
    const media = graph.getMedia(mediaId);
    if (media?.mediaKind === 'video') return null;
    return mediaId;
  };

  if (assetEntity.value) return verifyImage(assetEntity.value.identityPortraitMediaId);
  if (shotEntity.value) {
    if (shotEntity.value.activeImageTakeId) {
      const imgTake = graph.takesById[shotEntity.value.activeImageTakeId];
      const hit = verifyImage(imgTake?.mediaFileId);
      if (hit) return hit;
    }
    for (const refItem of graph.shotRefsByShotId[shotEntity.value.id] ?? []) {
      const hit = verifyImage(graph.assetsById[refItem.assetId]?.identityPortraitMediaId);
      if (hit) return hit;
    }
  }
  return null;
});

const thumbSrc = computed(() =>
  safeImageMediaId.value ? graph.getMediaUrl(safeImageMediaId.value, 'thumb') : null,
);
const previewSrc = computed(() =>
  safeImageMediaId.value ? graph.getMediaUrl(safeImageMediaId.value, 'preview') : null,
);

const titleText = computed(() =>
  shotEntity.value
    ? `镜头 #${shotEntity.value.shotNo}`
    : assetEntity.value
      ? assetEntity.value.name
      : '已删除实体投影',
);
</script>

<template>
  <div
    class="overflow-hidden rounded-2xl border bg-[var(--cd-bg-card)] shadow-[var(--cd-shadow-card)] transition"
    :class="[
      shotEntity?.continuityStatus === 'stale_upstream' ? 'border-[var(--cd-warn)]' : badgeMeta.borderClass,
      props.selected ? 'ring-2 ring-[var(--cd-accent)] shadow-[var(--cd-accent-glow)]' : '',
      props.highlighted ? 'cd-spotlight-pulse' : '',
    ]"
    :style="{ width: `${props.data.canvasNode.width}px` }"
  >
    <Handle
      v-if="shotEntity"
      type="target"
      :position="Position.Left"
      class="!h-3 !w-3 !border-2 !border-[var(--cd-bg-card)]"
      :class="badgeMeta.handleColor"
    />
    <Handle
      type="source"
      :position="Position.Right"
      class="!h-3 !w-3 !border-2 !border-[var(--cd-bg-card)]"
      :class="badgeMeta.handleColor"
    />

    <div v-if="lodTier === 'low'" class="flex items-center justify-between gap-2 px-3 py-2.5">
      <div class="flex min-w-0 items-center gap-2 text-[13.5px] font-semibold text-[var(--cd-text-primary)]">
        <span class="rounded-full border px-2 py-0.5 text-[12px]" :class="badgeMeta.pillClass">{{ badgeMeta.label }}</span>
        <span class="truncate">{{ titleText }}</span>
      </div>
      <span v-if="shotEntity" class="shrink-0 font-mono text-[12px] text-[var(--cd-text-muted)]">{{ shotEntity.durationSec }}s</span>
    </div>

    <template v-else>
      <div class="flex items-center justify-between gap-2 border-b border-[var(--cd-border)] bg-[var(--cd-bg-elevated)]/75 px-3 py-2">
        <div class="flex min-w-0 items-center gap-2">
          <span class="inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[12px] font-semibold" :class="badgeMeta.pillClass">
            <Film v-if="hasVideoTake" class="h-3 w-3" />
            <Clapperboard v-else-if="shotEntity" class="h-3 w-3" />
            <User v-else-if="isCharacterAsset" class="h-3 w-3" />
            <MapPin v-else-if="assetEntity?.assetType === 'scene'" class="h-3 w-3" />
            <Box v-else class="h-3 w-3" />
            <span>{{ badgeMeta.label }}</span>
          </span>
          <span class="truncate text-[14px] font-semibold text-[var(--cd-text-primary)]">{{ titleText }}</span>
        </div>

        <span v-if="shotEntity?.continuityStatus === 'stale_upstream'" class="cd-pill cd-pill-warn shrink-0">
          <AlertTriangle class="h-3 w-3" />尾帧过期
        </span>
        <button
          v-else-if="shotEntity"
          type="button"
          class="nodrag nopan inline-flex shrink-0 items-center gap-1 rounded-lg px-1.5 py-0.5 text-[12px] text-[var(--cd-text-muted)] transition hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-accent-text)]"
          title="前往制片台检查器"
          @pointerdown.stop
          @click.stop="emit('open-inspector', shotEntity.id)"
        >
          <span class="font-mono tabular-nums">{{ shotEntity.durationSec }}s</span>
          <ExternalLink class="h-3 w-3" />
        </button>
      </div>

      <div class="p-2.5">
        <!-- 角色资产采用柔光白底 4:5 不裁头画框，场景与分镜使用 16:9 影院画幅 -->
        <div
          class="relative w-full overflow-hidden rounded-xl"
          :class="
            isCharacterAsset
              ? 'cd-portrait-stage aspect-[4/5]'
              : 'aspect-video bg-[var(--cd-bg-media)]'
          "
        >
          <img
            v-if="thumbSrc"
            :src="thumbSrc"
            :alt="titleText"
            class="nodrag nopan h-full w-full cursor-zoom-in transition duration-200 hover:scale-[1.02]"
            :class="isCharacterAsset ? 'object-contain object-top' : 'object-cover'"
            loading="lazy"
            @pointerdown.stop
            @click.stop="previewSrc && emit('preview-image', previewSrc)"
          />
          <div
            v-else
            class="flex h-full flex-col items-center justify-center gap-1.5 text-[12px]"
            :class="isCharacterAsset ? 'text-slate-500' : 'text-[var(--cd-text-muted)]'"
          >
            <Film v-if="hasVideoTake" class="h-6 w-6 text-violet-400/80" />
            <span>{{ hasVideoTake ? '视频片段已就绪' : '暂无参考封面' }}</span>
          </div>

          <div v-if="shotEntity && hasVideoTake" class="pointer-events-none absolute inset-x-2 bottom-2 flex items-center justify-between">
            <span class="inline-flex items-center gap-1 rounded-full bg-violet-600/90 px-2.5 py-0.5 text-[11.5px] font-medium text-white shadow">
              <Play class="h-3 w-3 fill-current" />视频已出片
            </span>
            <span class="rounded-md bg-black/75 px-1.5 py-0.5 font-mono text-[11.5px] tabular-nums text-white">
              {{ shotEntity.durationSec }}s
            </span>
          </div>
        </div>

        <template v-if="lodTier === 'full'">
          <p v-if="shotEntity" class="mt-2.5 line-clamp-2 text-[12.5px] leading-relaxed text-[var(--cd-text-secondary)]">
            {{ shotEntity.visualPrompt || '未填写分镜画面描述' }}
          </p>
          <p v-else-if="assetEntity" class="mt-2.5 line-clamp-2 text-[12.5px] leading-relaxed text-[var(--cd-text-secondary)]">
            {{ assetEntity.continuityBrief || assetEntity.portraitGenPrompt || '暂无资产设定说明' }}
          </p>

          <div v-if="shotEntity" class="mt-2 flex items-center justify-between border-t border-[var(--cd-border-subtle)] pt-2 text-[12px] text-[var(--cd-text-muted)]">
            <span class="truncate">{{ shotEntity.shotSize }} · {{ shotEntity.cameraMove }}</span>
            <span class="shrink-0 font-medium" :class="hasVideoTake ? 'text-violet-400' : shotEntity.activeImageTakeId ? 'text-[var(--cd-ok)]' : ''">
              {{ hasVideoTake ? '视频定版' : shotEntity.activeImageTakeId ? '首帧就绪' : '待生成' }}
            </span>
          </div>

          <div class="nodrag nopan mt-2.5 flex items-center gap-1.5 border-t border-[var(--cd-border-subtle)] pt-2" @pointerdown.stop>
            <button
              type="button"
              class="cd-btn cd-btn-sm cd-btn-ghost flex-1 !h-7 !px-2 !text-[12px]"
              @click.stop="emit('spawn-downstream', { sourceNodeId: props.data.canvasNode.id, targetRole: 'image' })"
            >
              <ImageIcon class="h-3.5 w-3.5 text-sky-400" />参考生图
            </button>
            <button
              type="button"
              class="cd-btn cd-btn-sm cd-btn-ghost flex-1 !h-7 !px-2 !text-[12px]"
              @click.stop="emit('spawn-downstream', { sourceNodeId: props.data.canvasNode.id, targetRole: 'video' })"
            >
              <Film class="h-3.5 w-3.5 text-violet-400" />直连视频
            </button>
          </div>
        </template>
      </div>
    </template>
  </div>
</template>
