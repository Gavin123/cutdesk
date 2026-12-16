<script setup lang="ts">
import type { AssetType, DirectorAttachmentRef } from '@cutdesk/shared';
import { Check, Film, Images, UserRound } from 'lucide-vue-next';
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { withMediaAuthToken } from '../../api/http.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { useSystemStore } from '../../stores/system.store.js';

interface PickerItem {
  key: string;
  mediaFileId: string;
  label: string;
  badge: string;
  thumbUrl: string;
  source: 'asset' | 'shot';
}

const props = defineProps<{
  selectedMediaIds: string[];
  selectedCount: number;
  maxCount?: number;
  disabled?: boolean;
}>();

const emit = defineEmits<{
  (e: 'pick', attachment: DirectorAttachmentRef): void;
}>();

const graph = useProjectGraphStore();
const system = useSystemStore();
const open = ref(false);
const rootRef = ref<HTMLElement | null>(null);

const maxLimit = computed(() => props.maxCount ?? 4);
const selectedSet = computed(() => new Set(props.selectedMediaIds));

function getAssetTypeLabel(t: AssetType): string {
  return t === 'character' ? '角色' : t === 'scene' ? '场景' : '道具';
}

function getThumbUrl(mediaFileId: string): string {
  return graph.getMediaUrl(mediaFileId, 'thumb') ?? withMediaAuthToken(`/api/v1/media/${mediaFileId}/thumb`);
}

const groups = computed(() => {
  const assets: PickerItem[] = [];
  for (const a of graph.assetList) {
    if (a.assetType === 'voice_profile' || !a.identityPortraitMediaId) continue;
    assets.push({
      key: `asset_${a.id}`,
      mediaFileId: a.identityPortraitMediaId,
      label: a.name,
      badge: getAssetTypeLabel(a.assetType),
      thumbUrl: getThumbUrl(a.identityPortraitMediaId),
      source: 'asset',
    });
  }
  const shots: PickerItem[] = [];
  for (const s of graph.activeEpisodeShots) {
    const take = s.activeImageTakeId ? graph.takesById[s.activeImageTakeId] : undefined;
    if (!take) continue;
    shots.push({
      key: `shot_${s.id}`,
      mediaFileId: take.mediaFileId,
      label: `镜头 #${s.shotNo}`,
      badge: s.shotSize,
      thumbUrl: getThumbUrl(take.mediaFileId),
      source: 'shot',
    });
  }
  return [
    { key: 'assets', title: '角色 / 场景 / 道具定妆图', icon: UserRound, items: assets },
    { key: 'shots', title: '当前集分镜首帧图', icon: Film, items: shots },
  ].filter((g) => g.items.length > 0);
});

function toggleOpen(): void {
  if (!props.disabled) open.value = !open.value;
}

/** 选中剧目定妆图或分镜首帧作为多模态参考垫图 */
function handlePick(item: PickerItem): void {
  if (selectedSet.value.has(item.mediaFileId)) {
    system.pushToast(`「${item.label}」已在参考垫图中`, 'info', 1800);
    return;
  }
  if (props.selectedCount >= maxLimit.value) {
    system.pushToast(`最多支持挂载 ${maxLimit.value} 张参考垫图，请先移除已有图片`, 'warn', 2200);
    return;
  }
  const media = graph.getMedia(item.mediaFileId);
  emit('pick', {
    id: `att_${item.mediaFileId}`,
    mediaFileId: item.mediaFileId,
    url: media ? (media.previewUrl ?? media.originalUrl) : `/api/v1/media/${item.mediaFileId}/preview`,
    thumbUrl: media ? media.thumbUrl : `/api/v1/media/${item.mediaFileId}/thumb`,
    label: item.label,
    mimeType: media?.mimeType,
    source: item.source,
  });
}

function handleOutsideClick(event: PointerEvent): void {
  if (open.value && rootRef.value && !rootRef.value.contains(event.target as Node)) open.value = false;
}

function handleEscape(event: KeyboardEvent): void {
  if (open.value && event.key === 'Escape') open.value = false;
}

onMounted(() => {
  document.addEventListener('pointerdown', handleOutsideClick);
  document.addEventListener('keydown', handleEscape);
});

onUnmounted(() => {
  document.removeEventListener('pointerdown', handleOutsideClick);
  document.removeEventListener('keydown', handleEscape);
});
</script>

<template>
  <div ref="rootRef" class="relative shrink-0">
    <button
      type="button"
      class="flex h-7 items-center gap-1 rounded-lg px-2 text-[12px] text-[var(--cd-text-secondary)] transition hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
      :class="open ? 'bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]' : ''"
      :disabled="props.disabled"
      title="从当前剧目定妆图与分镜首帧选择参考垫图"
      @click="toggleOpen"
    >
      <Images class="h-3.5 w-3.5 shrink-0" /><span>剧目素材</span>
    </button>

    <Transition name="cd-popover">
      <div v-if="open" class="cd-glass-popover absolute bottom-full left-0 z-40 mb-2 flex w-[328px] max-w-[calc(100vw-2.5rem)] flex-col overflow-hidden rounded-2xl border border-[var(--cd-border-strong)] bg-[var(--cd-overlay-bg)] shadow-[var(--cd-shadow-panel)]">
        <div class="flex items-center justify-between border-b border-[var(--cd-border)] px-3 py-2 text-[12px]">
          <span class="font-semibold text-[var(--cd-text-primary)]">选剧目素材作参考图</span>
          <span class="cd-tabular text-[11px] text-[var(--cd-text-muted)]">已选 {{ props.selectedCount }} / {{ maxLimit }}</span>
        </div>

        <div class="max-h-[280px] space-y-3 overflow-y-auto p-2.5">
          <div v-if="groups.length === 0" class="py-6 text-center text-[12px] text-[var(--cd-text-muted)]">
            当前剧目暂无可用定妆图或分镜首帧
          </div>
          <section v-for="group in groups" :key="group.key" class="space-y-1.5">
            <div class="flex items-center gap-1 text-[11px] font-medium text-[var(--cd-text-muted)]">
              <component :is="group.icon" class="h-3 w-3" /><span>{{ group.title }}</span>
            </div>
            <div class="grid grid-cols-3 gap-1.5">
              <button
                v-for="item in group.items"
                :key="item.key"
                type="button"
                class="group relative overflow-hidden rounded-xl border text-left transition"
                :class="selectedSet.has(item.mediaFileId) ? 'border-[var(--cd-accent)] ring-1 ring-[var(--cd-accent)]' : 'border-[var(--cd-border)] hover:border-[var(--cd-accent-border)]'"
                :title="`${item.badge} · ${item.label}`"
                @click="handlePick(item)"
              >
                <img :src="item.thumbUrl" :alt="item.label" class="h-16 w-full object-cover" loading="lazy" />
                <span v-if="selectedSet.has(item.mediaFileId)" class="absolute top-1 right-1 flex h-4 w-4 items-center justify-center rounded-full bg-[var(--cd-accent)] text-white shadow">
                  <Check class="h-2.5 w-2.5" />
                </span>
                <div class="truncate bg-[var(--cd-bg-card)] px-1.5 py-1 text-[11px] text-[var(--cd-text-primary)]">{{ item.label }}</div>
              </button>
            </div>
          </section>
        </div>
      </div>
    </Transition>
  </div>
</template>
