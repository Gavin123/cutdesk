<script setup lang="ts">
import type { Take } from '@cutdesk/shared';
import { Check, Film, Image, Play, Star, Volume2 } from 'lucide-vue-next';
import { ref } from 'vue';
import { apiRequest } from '../../api/http.js';
import { useHistoryStore } from '../../stores/history.store.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { useSystemStore } from '../../stores/system.store.js';

const props = defineProps<{
  shotId: string;
  modality: 'image' | 'video' | 'tts';
  takes: Take[];
  activeTakeId: string | null;
  previewTakeId?: string | null;
  posterUrl?: string | null;
}>();

const emit = defineEmits<{
  (e: 'preview', take: Take): void;
  (e: 'selected', takeId: string): void;
}>();

const graph = useProjectGraphStore();
const history = useHistoryStore();
const system = useSystemStore();
const selectingId = ref<string | null>(null);

function getTakeThumb(take: Take): string | null {
  if (props.modality === 'image') {
    return graph.getMediaUrl(take.mediaFileId, 'thumb');
  }
  if (props.modality === 'video') {
    const media = graph.getMedia(take.mediaFileId);
    if (media?.thumbUrl) return graph.getMediaUrl(take.mediaFileId, 'thumb');
    return props.posterUrl ?? null;
  }
  return null;
}

async function selectTake(takeId: string): Promise<void> {
  if (takeId === props.activeTakeId || selectingId.value) return;
  selectingId.value = takeId;
  try {
    const res = await apiRequest<{ selection: { staleDownstreamShotIds?: string[] } }>(
      `/api/v1/studio/shots/${props.shotId}/select-take`,
      { method: 'POST', body: { modality: props.modality, takeId } },
    );
    const pid = graph.project?.id;
    await Promise.all([graph.refreshCurrent(), ...(pid ? [history.loadHistory(pid)] : [])]);
    emit('selected', takeId);
    const staleCount = res.selection.staleDownstreamShotIds?.length ?? 0;
    system.pushToast(
      staleCount > 0
        ? `已切换主定版，并自动标脏 ${staleCount} 个下游尾帧接戏镜头`
        : '已设为当前主定版（可按 ⌘Z 撤销）',
      staleCount > 0 ? 'warn' : 'success',
      3000,
    );
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '切换定版失败', 'error', 3500);
  } finally {
    selectingId.value = null;
  }
}

async function toggleStar(takeId: string): Promise<void> {
  try {
    await apiRequest(`/api/v1/studio/takes/${takeId}/star`, { method: 'POST' });
    await graph.refreshCurrent();
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '更新星标失败', 'error', 2500);
  }
}
</script>

<template>
  <div class="text-xs">
    <div
      v-if="takes.length === 0"
      class="rounded-lg border border-dashed border-[var(--cd-border)] px-3 py-4 text-center text-[11px] text-[var(--cd-text-muted)]"
    >
      暂无{{ modality === 'image' ? '首帧' : modality === 'video' ? '视频' : '配音' }}生成版本
    </div>

    <div v-else class="flex gap-2 overflow-x-auto pb-1">
      <div
        v-for="t in takes"
        :key="t.id"
        class="flex w-32 shrink-0 flex-col overflow-hidden rounded-lg border transition"
        :class="
          t.id === previewTakeId
            ? 'border-[var(--cd-accent)] bg-[var(--cd-accent-muted)] shadow-sm'
            : t.id === activeTakeId
              ? 'border-[var(--cd-ok)] bg-[var(--cd-ok-bg)]'
              : 'border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] hover:border-[var(--cd-border-strong)]'
        "
      >
        <!-- 缩略图与原位预览触发区 -->
        <div
          class="group relative flex h-18 cursor-pointer items-center justify-center overflow-hidden bg-[var(--cd-bg-media)]"
          title="点击在上方主监视器预览此版本"
          @click="emit('preview', t)"
        >
          <img
            v-if="getTakeThumb(t)"
            :src="getTakeThumb(t)!"
            :alt="`版本 v${t.versionNo}`"
            class="h-full w-full object-cover transition-transform duration-200 group-hover:scale-105"
          />
          <Film v-else-if="modality === 'video'" class="h-5 w-5 text-[var(--cd-accent-text)]" />
          <Volume2 v-else-if="modality === 'tts'" class="h-5 w-5 text-[var(--cd-warn)]" />
          <Image v-else class="h-5 w-5 text-[var(--cd-text-muted)]" />

          <!-- 视频版本微缩播放徽标 -->
          <div
            v-if="modality === 'video'"
            class="absolute inset-0 flex items-center justify-center bg-black/25 transition group-hover:bg-black/15"
          >
            <span class="flex h-6 w-6 items-center justify-center rounded-full bg-black/70 text-white ring-1 ring-white/25">
              <Play class="ml-0.5 h-3 w-3 fill-current" />
            </span>
          </div>

          <span class="absolute left-1 top-1 rounded bg-black/70 px-1.5 py-px font-mono text-[9.5px] font-semibold text-white">
            v{{ t.versionNo }}
          </span>

          <button
            type="button"
            class="absolute right-1 top-1 rounded bg-black/55 p-0.5 hover:bg-black/80"
            title="收藏星标"
            @click.stop="toggleStar(t.id)"
          >
            <Star
              class="h-3 w-3"
              :class="t.isStarred ? 'fill-[#f59e0b] text-[#f59e0b]' : 'text-white/70'"
            />
          </button>
        </div>

        <!-- 底部主定版状态 / 选用定版按钮 -->
        <div class="flex items-center justify-between gap-1 px-1.5 py-1.5 text-[10.5px]">
          <span
            v-if="t.id === activeTakeId"
            class="inline-flex w-full items-center justify-center gap-1 rounded bg-[var(--cd-ok-bg)] py-0.5 font-semibold text-[var(--cd-ok)]"
          >
            <Check class="h-3 w-3" />
            <span>当前主定版</span>
          </span>
          <button
            v-else
            type="button"
            class="w-full rounded border border-[var(--cd-border-strong)] bg-[var(--cd-bg-card)] py-0.5 font-medium text-[var(--cd-text-primary)] transition hover:border-[var(--cd-accent-border)] hover:text-[var(--cd-accent-text)] disabled:opacity-45"
            :disabled="selectingId === t.id"
            @click.stop="selectTake(t.id)"
          >
            {{ selectingId === t.id ? '切换中...' : '选用定版' }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
