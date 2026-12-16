import type {
  Asset,
  AssetRelation,
  AssetWardrobe,
  DialogueLine,
  Episode,
  MediaAssetRef,
  Project,
  Scene,
  Shot,
  ShotAssetRef,
  Take,
  VoiceBinding,
} from '@cutdesk/shared';
import { asc, eq, inArray } from 'drizzle-orm';
import type { CutDeskDb } from '../db/client.js';
import { mediaFiles, projects } from '../db/schema/foundation.js';
import {
  assetRelations,
  assets,
  assetWardrobes,
  episodes,
  scenes,
  shotAssetRefs,
  shots,
  takes,
} from '../db/schema/production.js';
import { toMediaAssetRef } from '../media/ingest.js';
import { toProjectRecord } from './projects.js';

export interface ProjectGraphPayload {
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

export function toAssetRecord(row: typeof assets.$inferSelect): Asset {
  return {
    id: row.id,
    projectId: row.projectId,
    assetType: row.assetType as Asset['assetType'],
    name: row.name,
    semanticTag: row.semanticTag,
    portraitGenPrompt: row.portraitGenPrompt,
    continuityBrief: row.continuityBrief,
    identityPortraitMediaId: row.identityPortraitMediaId,
    portraitEpoch: row.portraitEpoch,
    voiceBinding: row.voiceBindingJson ? (JSON.parse(row.voiceBindingJson) as VoiceBinding) : null,
    meta: JSON.parse(row.metaJson) as Record<string, unknown>,
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function toWardrobeRecord(row: typeof assetWardrobes.$inferSelect): AssetWardrobe {
  return {
    id: row.id,
    assetId: row.assetId,
    name: row.name,
    wardrobeMediaId: row.wardrobeMediaId,
    promptText: row.promptText,
    epoch: row.epoch,
    isDefault: row.isDefault,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function toRelationRecord(row: typeof assetRelations.$inferSelect): AssetRelation {
  return {
    id: row.id,
    projectId: row.projectId,
    sourceAssetId: row.sourceAssetId,
    targetAssetId: row.targetAssetId,
    relationLabel: row.relationLabel,
    meta: JSON.parse(row.metaJson) as Record<string, unknown>,
  };
}

export function toEpisodeRecord(row: typeof episodes.$inferSelect): Episode {
  return {
    id: row.id,
    projectId: row.projectId,
    episodeNo: row.episodeNo,
    title: row.title,
    rawScript: row.rawScript,
    status: row.status as Episode['status'],
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function toSceneRecord(row: typeof scenes.$inferSelect): Scene {
  return {
    id: row.id,
    episodeId: row.episodeId,
    sceneNo: row.sceneNo,
    title: row.title,
    sceneAssetId: row.sceneAssetId,
    timeOfDay: row.timeOfDay as Scene['timeOfDay'],
    lightingMood: row.lightingMood,
    defaultWardrobeMap: JSON.parse(row.defaultWardrobeMapJson) as Record<string, string>,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function toShotRecord(row: typeof shots.$inferSelect): Shot {
  return {
    id: row.id,
    episodeId: row.episodeId,
    sceneId: row.sceneId,
    shotNo: row.shotNo,
    durationSec: row.durationSec,
    shotSize: row.shotSize,
    cameraMove: row.cameraMove,
    spatialBlocking: row.spatialBlocking,
    visualPrompt: row.visualPrompt,
    dialogueLines: JSON.parse(row.dialogueLinesJson) as DialogueLine[],
    continuityMode: row.continuityMode as Shot['continuityMode'],
    continuityStatus: row.continuityStatus as Shot['continuityStatus'],
    tailFrameFromShotId: row.tailFrameFromShotId,
    activeImageTakeId: row.activeImageTakeId,
    activeVideoTakeId: row.activeVideoTakeId,
    activeAudioTakeId: row.activeAudioTakeId,
    imageEpoch: row.imageEpoch,
    videoEpoch: row.videoEpoch,
    audioEpoch: row.audioEpoch,
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function toShotAssetRefRecord(row: typeof shotAssetRefs.$inferSelect): ShotAssetRef {
  return {
    id: row.id,
    shotId: row.shotId,
    assetId: row.assetId,
    wardrobeId: row.wardrobeId,
    slotRole: row.slotRole as ShotAssetRef['slotRole'],
  };
}

export function toTakeRecord(row: typeof takes.$inferSelect): Take {
  return {
    id: row.id,
    ownerType: row.ownerType as Take['ownerType'],
    ownerId: row.ownerId,
    modality: row.modality as Take['modality'],
    versionNo: row.versionNo,
    mediaFileId: row.mediaFileId,
    providerConfigId: row.providerConfigId,
    modelId: row.modelId,
    compiledPromptSnapshot: row.compiledPromptSnapshot,
    jobId: row.jobId,
    isStarred: row.isStarred,
    createdAt: row.createdAt,
  };
}

/** 单源加载剧目完整生产图谱（供四步流水线与后续无限画布同源消费） */
export function loadProjectGraph(db: CutDeskDb, projectId: string): ProjectGraphPayload | null {
  const projectRow = db.select().from(projects).where(eq(projects.id, projectId)).get();
  if (!projectRow) return null;

  const epRows = db
    .select()
    .from(episodes)
    .where(eq(episodes.projectId, projectId))
    .orderBy(asc(episodes.episodeNo))
    .all();
  const epIds = epRows.map((e) => e.id);

  const assetRows = db
    .select()
    .from(assets)
    .where(eq(assets.projectId, projectId))
    .orderBy(asc(assets.createdAt))
    .all();
  const assetIds = assetRows.map((a) => a.id);

  const wardrobeRows =
    assetIds.length > 0
      ? db.select().from(assetWardrobes).where(inArray(assetWardrobes.assetId, assetIds)).all()
      : [];
  const relationRows = db
    .select()
    .from(assetRelations)
    .where(eq(assetRelations.projectId, projectId))
    .all();

  const sceneRows =
    epIds.length > 0
      ? db
          .select()
          .from(scenes)
          .where(inArray(scenes.episodeId, epIds))
          .orderBy(asc(scenes.sceneNo))
          .all()
      : [];
  const shotRows =
    epIds.length > 0
      ? db
          .select()
          .from(shots)
          .where(inArray(shots.episodeId, epIds))
          .orderBy(asc(shots.shotNo))
          .all()
      : [];
  const shotIds = shotRows.map((s) => s.id);
  const refRows =
    shotIds.length > 0
      ? db.select().from(shotAssetRefs).where(inArray(shotAssetRefs.shotId, shotIds)).all()
      : [];

  const ownerIds = [...shotIds, ...assetIds, ...wardrobeRows.map((w) => w.id), ...epIds];
  const takeRows =
    ownerIds.length > 0
      ? db
          .select()
          .from(takes)
          .where(inArray(takes.ownerId, ownerIds))
          .orderBy(asc(takes.versionNo))
          .all()
      : [];

  const mediaRows = db
    .select()
    .from(mediaFiles)
    .where(eq(mediaFiles.projectId, projectId))
    .all();

  return {
    project: toProjectRecord(projectRow),
    episodes: epRows.map(toEpisodeRecord),
    scenes: sceneRows.map(toSceneRecord),
    assets: assetRows.map(toAssetRecord),
    wardrobes: wardrobeRows.map(toWardrobeRecord),
    relations: relationRows.map(toRelationRecord),
    shots: shotRows.map(toShotRecord),
    shotAssetRefs: refRows.map(toShotAssetRefRecord),
    takes: takeRows.map(toTakeRecord),
    media: mediaRows.map(toMediaAssetRef),
  };
}
