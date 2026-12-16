import { ID_PREFIXES, type AffectedEntity } from '@cutdesk/shared';
import type Database from 'better-sqlite3';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { createEntityId, type CutDeskDb } from '../../db/client.js';
import { assets, scenes, shotAssetRefs, shots, takes } from '../../db/schema/production.js';
import { CommandExecutionError, type CommandDispatcher } from '../command-dispatcher.js';
import { extractSemanticTags } from './script-breakdown-helper.js';

export const SelectShotTakeCommandInputSchema = z.object({
  shotId: z.string().min(1),
  modality: z.enum(['image', 'video', 'tts']),
  takeId: z.string().min(1),
});

/** 根据分镜纯净提示词（@/#）与场次自动同步重建 shot_asset_refs */
export function syncShotAssetRefs(
  db: CutDeskDb,
  projectId: string,
  shotRow: typeof shots.$inferSelect,
): Array<typeof shotAssetRefs.$inferSelect> {
  const projectAssets = db.select().from(assets).where(eq(assets.projectId, projectId)).all();
  const byTag = new Map(projectAssets.map((a) => [a.semanticTag, a]));
  const existingRefs = db
    .select()
    .from(shotAssetRefs)
    .where(eq(shotAssetRefs.shotId, shotRow.id))
    .all();
  const existingWardrobeByAsset = new Map(
    existingRefs.map((r) => [r.assetId, r.wardrobeId ?? null]),
  );

  const nextRefs: Array<typeof shotAssetRefs.$inferSelect> = [];
  const seen = new Set<string>();
  const pushRef = (assetId: string, slotRole: 'scene_env' | 'character_look' | 'prop'): void => {
    const key = `${assetId}:${slotRole}`;
    if (seen.has(key)) return;
    seen.add(key);
    nextRefs.push({
      id: createEntityId(ID_PREFIXES.shotAssetRef),
      shotId: shotRow.id,
      assetId,
      wardrobeId: slotRole === 'character_look' ? (existingWardrobeByAsset.get(assetId) ?? null) : null,
      slotRole,
    });
  };

  if (shotRow.sceneId) {
    const scn = db.select().from(scenes).where(eq(scenes.id, shotRow.sceneId)).get();
    if (scn?.sceneAssetId) pushRef(scn.sceneAssetId, 'scene_env');
  }

  const tags = extractSemanticTags(`${shotRow.spatialBlocking} ${shotRow.visualPrompt}`);
  for (const cTag of tags.characterTags) {
    const asset = byTag.get(cTag);
    if (asset && asset.assetType === 'character') pushRef(asset.id, 'character_look');
  }
  for (const sTag of tags.sceneTags) {
    const asset = byTag.get(sTag);
    if (asset) {
      pushRef(asset.id, asset.assetType === 'prop' ? 'prop' : 'scene_env');
    }
  }

  const dialogues = JSON.parse(shotRow.dialogueLinesJson) as Array<{ characterAssetId?: string | null }>;
  for (const d of dialogues) {
    if (d.characterAssetId) pushRef(d.characterAssetId, 'character_look');
  }

  db.delete(shotAssetRefs).where(eq(shotAssetRefs.shotId, shotRow.id)).run();
  for (const ref of nextRefs) {
    db.insert(shotAssetRefs).values(ref).onConflictDoNothing().run();
  }
  return nextRefs;
}

/** 将所有以当前镜头为尾帧接戏上游的下游分镜标脏为 stale_upstream，返回受影响下游快照 */
export function markDownstreamShotsStale(
  db: CutDeskDb,
  upstreamShotId: string,
): Array<{ id: string; prevStatus: string }> {
  const downstream = db
    .select()
    .from(shots)
    .where(
      and(
        eq(shots.tailFrameFromShotId, upstreamShotId),
        eq(shots.continuityMode, 'chain_prev_tail'),
      ),
    )
    .all();

  const changed: Array<{ id: string; prevStatus: string }> = [];
  const now = new Date().toISOString();
  for (const d of downstream) {
    changed.push({ id: d.id, prevStatus: d.continuityStatus });
    if (d.continuityStatus !== 'stale_upstream') {
      db.update(shots)
        .set({ continuityStatus: 'stale_upstream', updatedAt: now })
        .where(eq(shots.id, d.id))
        .run();
    }
  }
  return changed;
}

/** 注册分镜定版 Take 切换命令（切换视频 Take 时自动将下游尾帧接戏分镜标脏且支持 Undo 还原） */
export function registerShotTakeCommands(
  sqlite: Database.Database,
  db: CutDeskDb,
  dispatcher: CommandDispatcher,
): void {
  dispatcher.register({
    definition: {
      type: 'shot.select_take',
      toolName: 'select_shot_take',
      label: '切换分镜定版 Take',
      description: '切换分镜激活的首帧/视频/配音 Take；切换视频 Take 时自动将尾帧下游分镜标脏 stale_upstream。',
      toolset: 'episode-storyboard',
      safetyClass: 'reversible_mutation',
      executionMode: 'sequential',
      undoScope: 'single_entity',
      inputSchema: SelectShotTakeCommandInputSchema,
    },
    execute: (input) => {
      const shot = db.select().from(shots).where(eq(shots.id, input.shotId)).get();
      if (!shot) throw new CommandExecutionError('NOT_FOUND', `目标分镜 "${input.shotId}" 不存在。`);
      const take = db.select().from(takes).where(eq(takes.id, input.takeId)).get();
      if (!take || take.ownerType !== 'shot' || take.ownerId !== shot.id) {
        throw new CommandExecutionError('VALIDATION_ERROR', '目标 Take 不属于当前分镜。');
      }
      if (take.modality !== input.modality) {
        throw new CommandExecutionError(
          'VALIDATION_ERROR',
          `目标 Take 模态为 "${take.modality}"，禁止选作 "${input.modality}" 定版。`,
        );
      }

      const prevTakeId =
        input.modality === 'image'
          ? shot.activeImageTakeId
          : input.modality === 'video'
            ? shot.activeVideoTakeId
            : shot.activeAudioTakeId;

      const patchField =
        input.modality === 'image'
          ? { activeImageTakeId: take.id }
          : input.modality === 'video'
            ? { activeVideoTakeId: take.id }
            : { activeAudioTakeId: take.id };

      let downstreamStale: Array<{ id: string; prevStatus: string }> = [];
      sqlite.transaction(() => {
        db.update(shots)
          .set({ ...patchField, updatedAt: new Date().toISOString() })
          .where(eq(shots.id, shot.id))
          .run();
        if (input.modality === 'video' && prevTakeId !== take.id) {
          downstreamStale = markDownstreamShotsStale(db, shot.id);
        }
      })();

      const affected: AffectedEntity[] = [
        { entityType: 'shot', entityId: shot.id },
        ...downstreamStale.map((d) => ({ entityType: 'shot' as const, entityId: d.id })),
      ];
      return {
        beforeSnapshot: { shotId: shot.id, modality: input.modality, takeId: prevTakeId, downstreamStale },
        afterSnapshot: { shotId: shot.id, modality: input.modality, takeId: take.id, downstreamStale },
        affectedEntities: affected,
        output: {
          shotId: shot.id,
          modality: input.modality,
          activeTakeId: take.id,
          staleDownstreamShotIds: downstreamStale.map((d) => d.id),
        },
      };
    },
    undo: (before) => {
      const shotId = String(before['shotId']);
      const modality = String(before['modality']);
      const prevTakeId = (before['takeId'] as string | null) ?? null;
      const downstream = before['downstreamStale'] as Array<{ id: string; prevStatus: string }>;
      const patch =
        modality === 'image'
          ? { activeImageTakeId: prevTakeId }
          : modality === 'video'
            ? { activeVideoTakeId: prevTakeId }
            : { activeAudioTakeId: prevTakeId };
      sqlite.transaction(() => {
        db.update(shots).set({ ...patch, updatedAt: new Date().toISOString() }).where(eq(shots.id, shotId)).run();
        for (const d of downstream) {
          db.update(shots).set({ continuityStatus: d.prevStatus }).where(eq(shots.id, d.id)).run();
        }
      })();
    },
    redo: (_before, after) => {
      const shotId = String(after['shotId']);
      const modality = String(after['modality']);
      const nextTakeId = (after['takeId'] as string | null) ?? null;
      const downstream = after['downstreamStale'] as Array<{ id: string; prevStatus: string }>;
      const patch =
        modality === 'image'
          ? { activeImageTakeId: nextTakeId }
          : modality === 'video'
            ? { activeVideoTakeId: nextTakeId }
            : { activeAudioTakeId: nextTakeId };
      sqlite.transaction(() => {
        db.update(shots).set({ ...patch, updatedAt: new Date().toISOString() }).where(eq(shots.id, shotId)).run();
        if (downstream.length > 0) {
          db.update(shots)
            .set({ continuityStatus: 'stale_upstream' })
            .where(inArray(shots.id, downstream.map((d) => d.id)))
            .run();
        }
      })();
    },
  });
}
