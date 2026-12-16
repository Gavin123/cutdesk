import fs from 'node:fs';
import {
  compileVideoStylePhrase,
  ProviderError,
  type CanonicalVideoReferenceSlot,
  type CanonicalVideoRequest,
  type LocalMediaDescriptor,
} from '@cutdesk/providers';
import type { AspectRatio } from '@cutdesk/shared';
import { eq, inArray } from 'drizzle-orm';
import type { CutDeskDb } from '../db/client.js';
import { mediaFiles, projects } from '../db/schema/foundation.js';
import {
  assets,
  assetWardrobes,
  episodes,
  scenes,
  shotAssetRefs,
  shots,
  takes,
} from '../db/schema/production.js';
import type { MediaIngestService } from '../media/ingest.js';
import { resolveProjectStylePreset } from '../styles/style-preset-store.js';

export interface BuiltShotVideoContext {
  request: CanonicalVideoRequest;
  projectId: string;
  episodeId: string;
  shotNo: number;
  hasRealFirstFrame: boolean;
}

/** 将已入库的 media_files 行转为可安全读取的 LocalMediaDescriptor（校验磁盘落盘存在） */
export function resolveDiskMediaDescriptor(
  mediaMap: Map<string, typeof mediaFiles.$inferSelect>,
  mediaIngest: MediaIngestService,
  mediaId: string | null | undefined,
): LocalMediaDescriptor | null {
  if (!mediaId) return null;
  const row = mediaMap.get(mediaId);
  if (!row) return null;
  const variant = mediaIngest.resolveMediaVariantPath(row.id, 'original');
  if (!variant || !fs.existsSync(variant.absPath)) return null;
  return {
    mediaFileId: row.id,
    mediaKind: row.mediaKind as LocalMediaDescriptor['mediaKind'],
    mimeType: row.mimeType,
    byteSize: row.byteSize,
    storageKey: row.originalRelPath,
    sha256: row.sha256,
  };
}

/**
 * 统一构建分镜的 CanonicalVideoRequest（供 compileShotDialectPreview 与 video_generate 同源复用）：
 * - 严格从数据库读取剧目真实 aspectRatio、visualStylePreset、四维参考图与 activeImageTakeId 首帧；
 * - 角色参考仅取单人纯净白底主定妆卡（identity_portrait）或造型/视角独立单图卡（wardrobe），从源头杜绝拼图污染；
 * - mode='execution' 仅纳入真实存在磁盘的参考媒体；mode='preview' 允许尚未生图的资产使用逻辑占位以预览 @图片N 映射。
 */
export function buildShotVideoRequest(
  db: CutDeskDb,
  mediaIngest: MediaIngestService,
  params: {
    shotId: string;
    modelId: string;
    mode: 'execution' | 'preview';
  },
): BuiltShotVideoContext {
  const shot = db.select().from(shots).where(eq(shots.id, params.shotId)).get();
  if (!shot) {
    throw new ProviderError('NOT_FOUND', `目标分镜 "${params.shotId}" 不存在。`);
  }
  const ep = db.select().from(episodes).where(eq(episodes.id, shot.episodeId)).get();
  if (!ep) {
    throw new ProviderError('NOT_FOUND', `分镜所属剧集 "${shot.episodeId}" 不存在。`);
  }
  const prj = db.select().from(projects).where(eq(projects.id, ep.projectId)).get();
  if (!prj) {
    throw new ProviderError('NOT_FOUND', `分镜所属剧目 "${ep.projectId}" 不存在。`);
  }

  const refs = db.select().from(shotAssetRefs).where(eq(shotAssetRefs.shotId, shot.id)).all();
  const assetIds = new Set<string>(refs.map((r) => r.assetId));

  // 若分镜关联了场次且场次绑定了无人空镜资产，确保 scene_env 即使未手打 #标签 也能入槽
  let fallbackSceneAssetId: string | null = null;
  if (shot.sceneId && !refs.some((r) => r.slotRole === 'scene_env')) {
    const scn = db.select().from(scenes).where(eq(scenes.id, shot.sceneId)).get();
    if (scn?.sceneAssetId) {
      fallbackSceneAssetId = scn.sceneAssetId;
      assetIds.add(scn.sceneAssetId);
    }
  }

  const assetRows =
    assetIds.size > 0
      ? db.select().from(assets).where(inArray(assets.id, Array.from(assetIds))).all()
      : [];
  const assetMap = new Map(assetRows.map((a) => [a.id, a]));

  const wardrobeIds = refs.map((r) => r.wardrobeId).filter((id): id is string => Boolean(id));
  const wardrobeRows =
    wardrobeIds.length > 0
      ? db.select().from(assetWardrobes).where(inArray(assetWardrobes.id, wardrobeIds)).all()
      : [];
  const wardrobeMap = new Map(wardrobeRows.map((w) => [w.id, w]));

  const firstFrameTake = shot.activeImageTakeId
    ? db.select().from(takes).where(eq(takes.id, shot.activeImageTakeId)).get()
    : undefined;

  const mediaIds = new Set<string>();
  for (const a of assetRows) {
    if (a.identityPortraitMediaId) mediaIds.add(a.identityPortraitMediaId);
  }
  for (const w of wardrobeRows) {
    if (w.wardrobeMediaId) mediaIds.add(w.wardrobeMediaId);
  }
  if (firstFrameTake?.mediaFileId) {
    mediaIds.add(firstFrameTake.mediaFileId);
  }

  const mediaList =
    mediaIds.size > 0
      ? db.select().from(mediaFiles).where(inArray(mediaFiles.id, Array.from(mediaIds))).all()
      : [];
  const mediaMap = new Map(mediaList.map((m) => [m.id, m]));

  const resolveSlotMedia = (mediaId: string | null, fallbackTag: string): LocalMediaDescriptor | null => {
    const real = resolveDiskMediaDescriptor(mediaMap, mediaIngest, mediaId);
    if (real) return real;
    if (params.mode === 'preview') {
      return {
        mediaFileId: `med_preview_${fallbackTag}`,
        mediaKind: 'image',
        mimeType: 'image/png',
        byteSize: 1024,
        storageKey: `virtual/${fallbackTag}.png`,
      };
    }
    return null;
  };

  const slots: CanonicalVideoReferenceSlot[] = [];

  if (fallbackSceneAssetId) {
    const scnAsset = assetMap.get(fallbackSceneAssetId);
    if (scnAsset) {
      const media = resolveSlotMedia(scnAsset.identityPortraitMediaId, scnAsset.id);
      if (media) {
        slots.push({
          role: 'scene_env',
          label: scnAsset.name,
          semanticTag: scnAsset.semanticTag,
          media,
        });
      }
    }
  }

  for (const ref of refs) {
    const asset = assetMap.get(ref.assetId);
    if (!asset) continue;

    if (ref.slotRole === 'scene_env') {
      const media = resolveSlotMedia(asset.identityPortraitMediaId, asset.id);
      if (media) {
        slots.push({
          role: 'scene_env',
          label: asset.name,
          semanticTag: asset.semanticTag,
          media,
        });
      }
    } else if (ref.slotRole === 'character_look') {
      const wardrobe = ref.wardrobeId ? wardrobeMap.get(ref.wardrobeId) : undefined;
      const useWardrobe = Boolean(wardrobe?.wardrobeMediaId);
      const targetMediaId = useWardrobe ? wardrobe!.wardrobeMediaId : asset.identityPortraitMediaId;
      const media = resolveSlotMedia(targetMediaId, asset.id);
      if (media) {
        slots.push({
          role: 'character_look',
          characterSlot: useWardrobe ? 'wardrobe' : 'identity_portrait',
          label: asset.name,
          semanticTag: asset.semanticTag,
          continuityBrief: asset.continuityBrief || undefined,
          media,
        });
      }
    } else if (ref.slotRole === 'prop') {
      const media = resolveSlotMedia(asset.identityPortraitMediaId, asset.id);
      if (media) {
        slots.push({
          role: 'prop',
          label: asset.name,
          semanticTag: asset.semanticTag,
          media,
        });
      }
    }
  }

  const firstFrame = firstFrameTake
    ? resolveDiskMediaDescriptor(mediaMap, mediaIngest, firstFrameTake.mediaFileId)
    : null;

  const semanticWithBlocking = shot.spatialBlocking.trim()
    ? `${shot.spatialBlocking.trim()}。${shot.visualPrompt}`
    : shot.visualPrompt;

  const resolvedStylePreset = resolveProjectStylePreset(db, prj.visualStylePreset);
  const rawStyle = prj.visualStylePreset.trim();
  const videoStylePhrase = resolvedStylePreset
    ? compileVideoStylePhrase(rawStyle, resolvedStylePreset)
    : rawStyle || undefined;

  return {
    projectId: prj.id,
    episodeId: ep.id,
    shotNo: shot.shotNo,
    hasRealFirstFrame: Boolean(firstFrame),
    request: {
      modelId: params.modelId,
      semanticPrompt: semanticWithBlocking,
      aspectRatio: prj.aspectRatio as AspectRatio,
      durationSec: shot.durationSec,
      visualStylePreset: videoStylePhrase,
      references: slots,
      ...(firstFrame ? { firstFrame } : {}),
    },
  };
}

/** 提取分镜关联资产的真实磁盘参考图列表（供 shot_first_frame 生图作为图生图一致性锚点） */
export function resolveShotReferenceImagesForStills(
  db: CutDeskDb,
  mediaIngest: MediaIngestService,
  shotId: string,
): LocalMediaDescriptor[] {
  const built = buildShotVideoRequest(db, mediaIngest, {
    shotId,
    modelId: 'still-preview',
    mode: 'execution',
  });
  return built.request.references.map((slot) => slot.media);
}
