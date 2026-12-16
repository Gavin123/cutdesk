import { ID_PREFIXES, type AffectedEntity } from '@cutdesk/shared';
import type Database from 'better-sqlite3';
import { asc, eq, inArray } from 'drizzle-orm';
import { createEntityId, type CutDeskDb } from '../../db/client.js';
import {
  assetRelations,
  assets,
  assetWardrobes,
  episodes,
  scenes,
  shotAssetRefs,
  shots,
} from '../../db/schema/production.js';
import { CommandExecutionError } from '../command-dispatcher.js';
import {
  ApplyEpisodeBreakdownCommandInputSchema,
  type ApplyEpisodeBreakdownInput,
} from './breakdown-schemas.js';
import {
  assertPureSemanticPrompt,
  extractSemanticTags,
} from './script-breakdown-helper.js';

export { ApplyEpisodeBreakdownCommandInputSchema, type ApplyEpisodeBreakdownInput };

export interface EpisodeBreakdownSnapshot {
  episodeId: string;
  episodePrevStatus: string;
  episodePrevRevision: number;
  scenes: Array<typeof scenes.$inferSelect>;
  shots: Array<typeof shots.$inferSelect>;
  refs: Array<typeof shotAssetRefs.$inferSelect>;
  createdAssetIds: string[];
  createdAssets: Array<typeof assets.$inferSelect>;
}

/** 原子恢复整集拆镜快照（供 Undo 与 Redo 双向重放） */
export function restoreBreakdownSnapshot(
  sqlite: Database.Database,
  db: CutDeskDb,
  snapshot: EpisodeBreakdownSnapshot,
  mode: 'undo' | 'redo',
): void {
  const existingShots = db
    .select({ id: shots.id })
    .from(shots)
    .where(eq(shots.episodeId, snapshot.episodeId))
    .all();
  const existingShotIds = existingShots.map((s) => s.id);

  sqlite.transaction(() => {
    if (existingShotIds.length > 0) {
      db.delete(shotAssetRefs).where(inArray(shotAssetRefs.shotId, existingShotIds)).run();
    }
    db.delete(shots).where(eq(shots.episodeId, snapshot.episodeId)).run();
    db.delete(scenes).where(eq(scenes.episodeId, snapshot.episodeId)).run();

    if (mode === 'undo' && snapshot.createdAssetIds.length > 0) {
      // 仅删除未在其他剧集分镜/造型/关系中被二次引用的新建资产，防止跨集级联误删
      const ids = snapshot.createdAssetIds;
      const protectedIds = new Set<string>([
        ...db.select({ id: shotAssetRefs.assetId }).from(shotAssetRefs).where(inArray(shotAssetRefs.assetId, ids)).all().map((r) => r.id),
        ...db.select({ id: assetWardrobes.assetId }).from(assetWardrobes).where(inArray(assetWardrobes.assetId, ids)).all().map((r) => r.id),
        ...db.select({ id: assetRelations.sourceAssetId }).from(assetRelations).where(inArray(assetRelations.sourceAssetId, ids)).all().map((r) => r.id),
        ...db.select({ id: assetRelations.targetAssetId }).from(assetRelations).where(inArray(assetRelations.targetAssetId, ids)).all().map((r) => r.id),
      ]);
      const deletable = ids.filter((id) => !protectedIds.has(id));
      if (deletable.length > 0) db.delete(assets).where(inArray(assets.id, deletable)).run();
    } else if (mode === 'redo' && snapshot.createdAssets.length > 0) {
      for (const a of snapshot.createdAssets) {
        db.insert(assets).values(a).onConflictDoNothing().run();
      }
    }

    for (const scn of snapshot.scenes) {
      db.insert(scenes).values(scn).run();
    }
    for (const sht of snapshot.shots) {
      db.insert(shots).values(sht).run();
    }
    for (const ref of snapshot.refs) {
      db.insert(shotAssetRefs).values(ref).onConflictDoNothing().run();
    }

    db.update(episodes)
      .set({
        status: snapshot.episodePrevStatus,
        revision: snapshot.episodePrevRevision,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(episodes.id, snapshot.episodeId))
      .run();
  })();
}

/** 执行整集拆场拆镜原子落库并生成双向前置/后置快照 */
export function executeEpisodeBreakdown(
  sqlite: Database.Database,
  db: CutDeskDb,
  input: ApplyEpisodeBreakdownInput,
): {
  beforeSnapshot: EpisodeBreakdownSnapshot;
  afterSnapshot: EpisodeBreakdownSnapshot;
  affectedEntities: AffectedEntity[];
  output: { episodeId: string; sceneCount: number; shotCount: number; createdAssetCount: number };
} {
  const ep = db.select().from(episodes).where(eq(episodes.id, input.episodeId)).get();
  if (!ep) {
    throw new CommandExecutionError('NOT_FOUND', `目标剧集 "${input.episodeId}" 不存在。`);
  }

  for (const s of input.shots) {
    try {
      assertPureSemanticPrompt(s.visualPrompt);
    } catch (err) {
      throw new CommandExecutionError(
        'VALIDATION_ERROR',
        err instanceof Error ? err.message : '分镜提示词含非法模型方言标记。',
      );
    }
  }

  const prevScenes = db
    .select()
    .from(scenes)
    .where(eq(scenes.episodeId, ep.id))
    .orderBy(asc(scenes.sceneNo))
    .all();
  const prevShots = db
    .select()
    .from(shots)
    .where(eq(shots.episodeId, ep.id))
    .orderBy(asc(shots.shotNo))
    .all();
  const prevShotIds = prevShots.map((s) => s.id);
  const prevRefs =
    prevShotIds.length > 0
      ? db.select().from(shotAssetRefs).where(inArray(shotAssetRefs.shotId, prevShotIds)).all()
      : [];

  const now = new Date().toISOString();
  const projectAssets = db.select().from(assets).where(eq(assets.projectId, ep.projectId)).all();
  const assetByTag = new Map(projectAssets.map((a) => [a.semanticTag, a]));
  const newlyCreatedAssets: Array<typeof assets.$inferSelect> = [];

  const ensureAsset = (
    assetType: 'character' | 'scene',
    name: string,
    semanticTag: string,
    promptHint: string,
    brief: string,
  ): typeof assets.$inferSelect => {
    const hit = assetByTag.get(semanticTag);
    if (hit) return hit;
    const created: typeof assets.$inferSelect = {
      id: createEntityId(ID_PREFIXES.asset),
      projectId: ep.projectId,
      assetType,
      name,
      semanticTag,
      portraitGenPrompt: promptHint,
      continuityBrief: brief,
      identityPortraitMediaId: null,
      turnaroundSheetMediaId: null,
      portraitEpoch: 0,
      voiceBindingJson: null,
      metaJson: '{}',
      revision: 0,
      createdAt: now,
      updatedAt: now,
    };
    assetByTag.set(semanticTag, created);
    newlyCreatedAssets.push(created);
    return created;
  };

  for (const ch of input.characters) {
    ensureAsset(
      'character',
      ch.name,
      ch.semanticTag,
      `${ch.name}，${ch.brief || '剧集主角'}，单人正面全身站姿，纯净白底，无文字无分格`,
      ch.brief || ch.name,
    );
  }
  for (const sa of input.sceneAssets) {
    ensureAsset(
      'scene',
      sa.name,
      sa.semanticTag,
      `${sa.name}无人空镜，${sa.lightingHint || '电影级自然光影'}，严禁出现任何人物`,
      sa.name,
    );
  }

  const nextScenes: Array<typeof scenes.$inferSelect> = [];
  const sceneByNo = new Map<number, typeof scenes.$inferSelect>();
  for (const scn of input.scenes) {
    const sceneAsset = ensureAsset(
      'scene',
      scn.sceneTag,
      scn.sceneTag,
      `${scn.sceneTag}无人空镜，${scn.lightingMood}，严禁出现任何人物`,
      scn.sceneTag,
    );
    const row: typeof scenes.$inferSelect = {
      id: createEntityId(ID_PREFIXES.scene),
      episodeId: ep.id,
      sceneNo: scn.sceneNo,
      title: scn.title,
      sceneAssetId: sceneAsset.id,
      timeOfDay: scn.timeOfDay,
      lightingMood: scn.lightingMood,
      defaultWardrobeMapJson: '{}',
      createdAt: now,
      updatedAt: now,
    };
    nextScenes.push(row);
    sceneByNo.set(scn.sceneNo, row);
  }

  const nextShots: Array<typeof shots.$inferSelect> = [];
  const nextRefs: Array<typeof shotAssetRefs.$inferSelect> = [];
  const sortedShots = [...input.shots].sort((a, b) => a.shotNo - b.shotNo);

  for (let idx = 0; idx < sortedShots.length; idx += 1) {
    const item = sortedShots[idx]!;
    const parentScene = sceneByNo.get(item.sceneNo) ?? nextScenes[0]!;
    const prevShotInSameScene =
      idx > 0 && nextShots[idx - 1]?.sceneId === parentScene.id ? nextShots[idx - 1] : undefined;
    const shotId = createEntityId(ID_PREFIXES.shot);

    const dialogueLines = item.dialogueLines.map((d, dIdx) => {
      const speakerAsset = ensureAsset(
        'character',
        d.speakerName,
        d.speakerName,
        `${d.speakerName}，单人正面全身站姿，纯净白底，无文字无分格`,
        d.speakerName,
      );
      return {
        lineId: `dl_${dIdx + 1}`,
        characterAssetId: speakerAsset.id,
        speakerName: d.speakerName,
        text: d.text,
        ...(d.emotion ? { emotion: d.emotion } : {}),
      };
    });

    const shotRow: typeof shots.$inferSelect = {
      id: shotId,
      episodeId: ep.id,
      sceneId: parentScene.id,
      shotNo: idx + 1,
      durationSec: item.durationSec,
      shotSize: item.shotSize,
      cameraMove: item.cameraMove,
      spatialBlocking: item.spatialBlocking,
      visualPrompt: item.visualPrompt,
      dialogueLinesJson: JSON.stringify(dialogueLines),
      continuityMode:
        item.continuityMode === 'chain_prev_tail' && prevShotInSameScene
          ? 'chain_prev_tail'
          : 'independent',
      continuityStatus: 'ok',
      tailFrameFromShotId:
        item.continuityMode === 'chain_prev_tail' && prevShotInSameScene
          ? prevShotInSameScene.id
          : null,
      activeImageTakeId: null,
      activeVideoTakeId: null,
      activeAudioTakeId: null,
      imageEpoch: 0,
      videoEpoch: 0,
      audioEpoch: 0,
      revision: 0,
      createdAt: now,
      updatedAt: now,
    };
    nextShots.push(shotRow);

    const seenRefKey = new Set<string>();
    const addRef = (assetId: string, slotRole: 'scene_env' | 'character_look'): void => {
      const k = `${assetId}:${slotRole}`;
      if (seenRefKey.has(k)) return;
      seenRefKey.add(k);
      nextRefs.push({
        id: createEntityId(ID_PREFIXES.shotAssetRef),
        shotId,
        assetId,
        wardrobeId: null,
        slotRole,
      });
    };

    if (parentScene.sceneAssetId) addRef(parentScene.sceneAssetId, 'scene_env');
    const tags = extractSemanticTags(item.visualPrompt);
    for (const cTag of tags.characterTags) {
      const chAsset = ensureAsset(
        'character',
        cTag,
        cTag,
        `${cTag}，单人正面全身站姿，纯净白底，无文字无分格`,
        cTag,
      );
      addRef(chAsset.id, 'character_look');
    }
    for (const sTag of tags.sceneTags) {
      const scAsset = assetByTag.get(sTag);
      if (scAsset) addRef(scAsset.id, 'scene_env');
    }
    for (const d of dialogueLines) {
      if (d.characterAssetId) addRef(d.characterAssetId, 'character_look');
    }
  }

  const nextRev = ep.revision + 1;
  const beforeSnapshot: EpisodeBreakdownSnapshot = {
    episodeId: ep.id,
    episodePrevStatus: ep.status,
    episodePrevRevision: ep.revision,
    scenes: prevScenes,
    shots: prevShots,
    refs: prevRefs,
    createdAssetIds: newlyCreatedAssets.map((a) => a.id),
    createdAssets: [],
  };
  const afterSnapshot: EpisodeBreakdownSnapshot = {
    episodeId: ep.id,
    episodePrevStatus: 'producing',
    episodePrevRevision: nextRev,
    scenes: nextScenes,
    shots: nextShots,
    refs: nextRefs,
    createdAssetIds: newlyCreatedAssets.map((a) => a.id),
    createdAssets: newlyCreatedAssets,
  };

  restoreBreakdownSnapshot(sqlite, db, afterSnapshot, 'redo');

  const affectedEntities: AffectedEntity[] = [
    { entityType: 'episode', entityId: ep.id, newRevision: nextRev },
    ...nextScenes.map((s) => ({
      entityType: 'scene' as const,
      entityId: s.id,
    })),
    ...nextShots.map((s) => ({
      entityType: 'shot' as const,
      entityId: s.id,
    })),
  ];

  return {
    beforeSnapshot,
    afterSnapshot,
    affectedEntities,
    output: {
      episodeId: ep.id,
      sceneCount: nextScenes.length,
      shotCount: nextShots.length,
      createdAssetCount: newlyCreatedAssets.length,
    },
  };
}
