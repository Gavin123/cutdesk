import type {
  Asset,
  AssetRelation,
  AssetWardrobe,
  CutDeskSseEvent,
  Episode,
  MediaAssetRef,
  Project,
  Scene,
  Shot,
  ShotAssetRef,
  Take,
} from '@cutdesk/shared';
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { apiRequest, withMediaAuthToken } from '../api/http.js';

export interface ProjectGraphResponse {
  project: Project;
  episodes: Episode[];
  scenes: Scene[];
  assets: Asset[];
  wardrobes: AssetWardrobe[];
  relations: AssetRelation[];
  shots: Shot[];
  shotAssetRefs: ShotAssetRef[];
  takes: Take[];
  media: MediaAssetRef[];
}

/**
 * 全站唯一单源归一化生产图谱 Store（Simultaneous Pipeline & Canvas Truth）：
 * 同时驱动 Step 1~4 制片流水线与后续无限画布，内置请求序号防竞态与在途刷新合并。
 */
export const useProjectGraphStore = defineStore('projectGraph', () => {
  const project = ref<Project | null>(null);
  const episodesById = ref<Record<string, Episode>>({});
  const scenesById = ref<Record<string, Scene>>({});
  const assetsById = ref<Record<string, Asset>>({});
  const wardrobesById = ref<Record<string, AssetWardrobe>>({});
  const relationsById = ref<Record<string, AssetRelation>>({});
  const shotsById = ref<Record<string, Shot>>({});
  const shotAssetRefs = ref<ShotAssetRef[]>([]);
  const takesById = ref<Record<string, Take>>({});
  const mediaById = ref<Record<string, MediaAssetRef>>({});

  const activeEpisodeId = ref<string | null>(null);
  const loading = ref(false);

  let loadSeq = 0;
  let refreshInFlight = false;
  let refreshQueued = false;

  const episodeList = computed(() =>
    Object.values(episodesById.value).sort((a, b) => a.episodeNo - b.episodeNo),
  );

  const activeEpisode = computed(() =>
    activeEpisodeId.value ? (episodesById.value[activeEpisodeId.value] ?? null) : null,
  );

  const activeEpisodeScenes = computed(() =>
    Object.values(scenesById.value)
      .filter((s) => s.episodeId === activeEpisodeId.value)
      .sort((a, b) => a.sceneNo - b.sceneNo),
  );

  const activeEpisodeShots = computed(() =>
    Object.values(shotsById.value)
      .filter((s) => s.episodeId === activeEpisodeId.value)
      .sort((a, b) => a.shotNo - b.shotNo),
  );

  const assetList = computed(() => Object.values(assetsById.value));
  const relationList = computed(() => Object.values(relationsById.value));
  const characterAssets = computed(() =>
    assetList.value.filter((a) => a.assetType === 'character'),
  );
  const sceneAssets = computed(() => assetList.value.filter((a) => a.assetType === 'scene'));
  const propAssets = computed(() => assetList.value.filter((a) => a.assetType === 'prop'));

  const shotRefsByShotId = computed(() => {
    const map: Record<string, ShotAssetRef[]> = {};
    for (const r of shotAssetRefs.value) {
      if (!map[r.shotId]) map[r.shotId] = [];
      map[r.shotId]!.push(r);
    }
    return map;
  });

  const takesByOwnerKey = computed(() => {
    const map: Record<string, Take[]> = {};
    for (const t of Object.values(takesById.value)) {
      const key = `${t.ownerType}:${t.ownerId}:${t.modality}`;
      if (!map[key]) map[key] = [];
      map[key]!.push(t);
    }
    for (const list of Object.values(map)) {
      list.sort((a, b) => b.versionNo - a.versionNo);
    }
    return map;
  });

  const wardrobesByAssetId = computed(() => {
    const map: Record<string, AssetWardrobe[]> = {};
    for (const w of Object.values(wardrobesById.value)) {
      if (!map[w.assetId]) map[w.assetId] = [];
      map[w.assetId]!.push(w);
    }
    return map;
  });

  function applyGraphSnapshot(graph: ProjectGraphResponse): void {
    project.value = graph.project;
    episodesById.value = Object.fromEntries(graph.episodes.map((e) => [e.id, e]));
    scenesById.value = Object.fromEntries(graph.scenes.map((s) => [s.id, s]));
    assetsById.value = Object.fromEntries(graph.assets.map((a) => [a.id, a]));
    wardrobesById.value = Object.fromEntries(graph.wardrobes.map((w) => [w.id, w]));
    relationsById.value = Object.fromEntries(graph.relations.map((r) => [r.id, r]));
    shotsById.value = Object.fromEntries(graph.shots.map((s) => [s.id, s]));
    shotAssetRefs.value = graph.shotAssetRefs;
    takesById.value = Object.fromEntries(graph.takes.map((t) => [t.id, t]));
    mediaById.value = Object.fromEntries(graph.media.map((m) => [m.id, m]));

    if (!activeEpisodeId.value || !episodesById.value[activeEpisodeId.value]) {
      activeEpisodeId.value = graph.episodes[0]?.id ?? null;
    }
  }

  /** 带单调序号防竞态的剧目图谱加载 */
  async function loadProjectGraph(projectId: string): Promise<void> {
    const currentSeq = ++loadSeq;
    loading.value = true;
    try {
      const data = await apiRequest<ProjectGraphResponse>(
        `/api/v1/studio/projects/${encodeURIComponent(projectId)}/graph`,
      );
      if (currentSeq !== loadSeq) return;
      applyGraphSnapshot(data);
    } finally {
      if (currentSeq === loadSeq) {
        loading.value = false;
      }
    }
  }

  /** 合并并发在途刷新，防止连续 SSE 事件引发重叠 GET /graph 请求 */
  async function refreshCurrent(): Promise<void> {
    const pid = project.value?.id;
    if (!pid) return;
    if (refreshInFlight) {
      refreshQueued = true;
      return;
    }
    refreshInFlight = true;
    try {
      await loadProjectGraph(pid);
    } finally {
      refreshInFlight = false;
      if (refreshQueued) {
        refreshQueued = false;
        void refreshCurrent();
      }
    }
  }

  /** 由全局单通道 SSE 微批分发驱动生产图谱增量刷新 */
  function applySseEventsBatch(events: CutDeskSseEvent[]): void {
    const pid = project.value?.id;
    if (!pid) return;
    const hit = events.some(
      (evt) =>
        evt.projectId === pid &&
        (evt.payload.type === 'entity.updated' ||
          evt.payload.type === 'command.undone' ||
          evt.payload.type === 'command.redone' ||
          (evt.payload.type === 'job.status_changed' && evt.payload.status === 'succeeded')),
    );
    if (!hit) return;
    void refreshCurrent();
  }

  function selectEpisode(episodeId: string | null): void {
    activeEpisodeId.value = episodeId;
  }

  function getTakes(ownerType: Take['ownerType'], ownerId: string, modality: Take['modality']): Take[] {
    return takesByOwnerKey.value[`${ownerType}:${ownerId}:${modality}`] ?? [];
  }

  function getMedia(mediaId: string | null | undefined): MediaAssetRef | null {
    if (!mediaId) return null;
    return mediaById.value[mediaId] ?? null;
  }

  /** 统一返回已附带访问令牌的只读媒体展示地址（thumb / preview / original） */
  function getMediaUrl(
    mediaId: string | null | undefined,
    preferred: 'thumb' | 'preview' | 'original' = 'original',
  ): string | null {
    const media = getMedia(mediaId);
    if (!media) return null;
    const rawUrl =
      preferred === 'thumb'
        ? (media.thumbUrl ?? media.previewUrl ?? media.originalUrl)
        : preferred === 'preview'
          ? (media.previewUrl ?? media.originalUrl)
          : media.originalUrl;
    return withMediaAuthToken(rawUrl);
  }

  return {
    project,
    episodesById,
    scenesById,
    assetsById,
    wardrobesById,
    relationsById,
    shotsById,
    shotAssetRefs,
    takesById,
    mediaById,
    activeEpisodeId,
    loading,
    episodeList,
    activeEpisode,
    activeEpisodeScenes,
    activeEpisodeShots,
    assetList,
    relationList,
    characterAssets,
    sceneAssets,
    propAssets,
    shotRefsByShotId,
    takesByOwnerKey,
    wardrobesByAssetId,
    applyGraphSnapshot,
    loadProjectGraph,
    refreshCurrent,
    applySseEventsBatch,
    selectEpisode,
    getTakes,
    getMedia,
    getMediaUrl,
  };
});
