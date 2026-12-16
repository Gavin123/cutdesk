import { DialogueLineSchema, ID_PREFIXES, ShotContinuityModeSchema } from '@cutdesk/shared';
import type Database from 'better-sqlite3';
import { asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { createEntityId, type CutDeskDb } from '../../db/client.js';
import { episodes, shotAssetRefs, shots } from '../../db/schema/production.js';
import { CommandExecutionError, type CommandDispatcher } from '../command-dispatcher.js';
import { assertPureSemanticPrompt } from './script-breakdown-helper.js';
import { registerShotTakeCommands, syncShotAssetRefs } from './shot-take-commands.js';

export { markDownstreamShotsStale } from './shot-take-commands.js';

export const CreateShotCommandInputSchema = z.object({
  episodeId: z.string().min(1),
  sceneId: z.string().min(1).nullable().optional(),
  durationSec: z.number().positive().max(60).default(5),
  shotSize: z.string().max(40).default('中景'),
  cameraMove: z.string().max(80).default('固定镜头'),
  spatialBlocking: z.string().max(240).default(''),
  visualPrompt: z.string().max(1000).default(''),
  dialogueLines: z.array(DialogueLineSchema).default([]),
  continuityMode: ShotContinuityModeSchema.default('independent'),
  tailFrameFromShotId: z.string().min(1).nullable().optional(),
});

export const UpdateShotCommandInputSchema = z.object({
  shotId: z.string().min(1),
  sceneId: z.string().min(1).nullable().optional(),
  durationSec: z.number().positive().max(60).optional(),
  shotSize: z.string().max(40).optional(),
  cameraMove: z.string().max(80).optional(),
  spatialBlocking: z.string().max(240).optional(),
  visualPrompt: z.string().max(1000).optional(),
  dialogueLines: z.array(DialogueLineSchema).optional(),
  continuityMode: ShotContinuityModeSchema.optional(),
  tailFrameFromShotId: z.string().min(1).nullable().optional(),
});

export const DeleteShotCommandInputSchema = z.object({
  shotId: z.string().min(1),
});

interface ShotEditableFieldsSnapshot {
  id: string;
  sceneId: string | null;
  durationSec: number;
  shotSize: string;
  cameraMove: string;
  spatialBlocking: string;
  visualPrompt: string;
  dialogueLinesJson: string;
  continuityMode: string;
  tailFrameFromShotId: string | null;
  revision: number;
}

/** 校验尾帧承接上游镜头不构成自环且同属本剧集 */
function validateTailFrameSource(
  db: CutDeskDb,
  episodeId: string,
  selfShotId: string | null,
  tailFrameFromShotId: string | null | undefined,
): void {
  if (!tailFrameFromShotId) return;
  if (selfShotId && tailFrameFromShotId === selfShotId) {
    throw new CommandExecutionError('VALIDATION_ERROR', '分镜的尾帧承接上游不能指向自身。');
  }
  const upstream = db.select().from(shots).where(eq(shots.id, tailFrameFromShotId)).get();
  if (!upstream || upstream.episodeId !== episodeId) {
    throw new CommandExecutionError('VALIDATION_ERROR', '尾帧承接上游分镜不存在或不属于当前剧集。');
  }
}

/** 从完整分镜行抽取仅可由 shot.update 撤销/重做的编辑字段，绝不触碰 Take 定版与 CAS 代次 */
function pickEditableShotSnapshot(row: typeof shots.$inferSelect): ShotEditableFieldsSnapshot {
  return {
    id: row.id,
    sceneId: row.sceneId,
    durationSec: row.durationSec,
    shotSize: row.shotSize,
    cameraMove: row.cameraMove,
    spatialBlocking: row.spatialBlocking,
    visualPrompt: row.visualPrompt,
    dialogueLinesJson: row.dialogueLinesJson,
    continuityMode: row.continuityMode,
    tailFrameFromShotId: row.tailFrameFromShotId,
    revision: row.revision,
  };
}

/** 注册 M1.4 分镜增删改与多 Take 切换领域命令 */
export function registerShotCommands(
  sqlite: Database.Database,
  db: CutDeskDb,
  dispatcher: CommandDispatcher,
): void {
  dispatcher.register({
    definition: {
      type: 'shot.create',
      toolName: 'create_shot',
      label: '新增分镜',
      description: '在指定剧集末尾新增一条标准分镜并自动同步 @/# 资产引用，支持撤销。',
      toolset: 'episode-storyboard',
      safetyClass: 'reversible_mutation',
      executionMode: 'sequential',
      undoScope: 'single_entity',
      inputSchema: CreateShotCommandInputSchema,
    },
    execute: (input) => {
      const ep = db.select().from(episodes).where(eq(episodes.id, input.episodeId)).get();
      if (!ep) throw new CommandExecutionError('NOT_FOUND', `目标剧集 "${input.episodeId}" 不存在。`);
      try {
        assertPureSemanticPrompt(input.visualPrompt);
      } catch (err) {
        throw new CommandExecutionError('VALIDATION_ERROR', err instanceof Error ? err.message : '非法提示词');
      }
      validateTailFrameSource(db, ep.id, null, input.tailFrameFromShotId);

      const existingShots = db
        .select({ shotNo: shots.shotNo })
        .from(shots)
        .where(eq(shots.episodeId, ep.id))
        .orderBy(asc(shots.shotNo))
        .all();
      const nextNo = (existingShots[existingShots.length - 1]?.shotNo ?? 0) + 1;
      const now = new Date().toISOString();
      const id = createEntityId(ID_PREFIXES.shot);
      const row: typeof shots.$inferSelect = {
        id,
        episodeId: ep.id,
        sceneId: input.sceneId ?? null,
        shotNo: nextNo,
        durationSec: input.durationSec,
        shotSize: input.shotSize,
        cameraMove: input.cameraMove,
        spatialBlocking: input.spatialBlocking,
        visualPrompt: input.visualPrompt,
        dialogueLinesJson: JSON.stringify(input.dialogueLines),
        continuityMode: input.continuityMode,
        continuityStatus: 'ok',
        tailFrameFromShotId: input.tailFrameFromShotId ?? null,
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

      let createdRefs: Array<typeof shotAssetRefs.$inferSelect> = [];
      sqlite.transaction(() => {
        db.insert(shots).values(row).run();
        createdRefs = syncShotAssetRefs(db, ep.projectId, row);
      })();

      return {
        beforeSnapshot: { id },
        afterSnapshot: { row, refs: createdRefs },
        affectedEntities: [{ entityType: 'shot', entityId: id, newRevision: 0 }],
        output: row,
      };
    },
    undo: (_before, after) => {
      const row = after['row'] as typeof shots.$inferSelect;
      db.delete(shots).where(eq(shots.id, row.id)).run();
    },
    redo: (_before, after) => {
      const row = after['row'] as typeof shots.$inferInsert;
      const refs = after['refs'] as Array<typeof shotAssetRefs.$inferInsert>;
      sqlite.transaction(() => {
        db.insert(shots).values(row).onConflictDoNothing().run();
        for (const r of refs) db.insert(shotAssetRefs).values(r).onConflictDoNothing().run();
      })();
    },
  });

  dispatcher.register({
    definition: {
      type: 'shot.update',
      toolName: 'update_shot',
      label: '编辑分镜内容',
      description: '更新分镜景别、运镜、时长、站位、台词与纯净 @/# 提示词，自动维护关联边并支持脏草稿防冲。',
      toolset: 'episode-storyboard',
      safetyClass: 'reversible_mutation',
      executionMode: 'sequential',
      undoScope: 'single_entity',
      inputSchema: UpdateShotCommandInputSchema,
    },
    inspectConflictTarget: (input) => {
      const row = db.select().from(shots).where(eq(shots.id, input.shotId)).get();
      if (!row) return null;
      return {
        entityType: 'shot',
        entityId: row.id,
        currentRevision: row.revision,
        currentPayload: {
          durationSec: row.durationSec,
          shotSize: row.shotSize,
          cameraMove: row.cameraMove,
          spatialBlocking: row.spatialBlocking,
          visualPrompt: row.visualPrompt,
        },
        proposedPayload: {
          durationSec: input.durationSec ?? row.durationSec,
          shotSize: input.shotSize ?? row.shotSize,
          cameraMove: input.cameraMove ?? row.cameraMove,
          spatialBlocking: input.spatialBlocking ?? row.spatialBlocking,
          visualPrompt: input.visualPrompt ?? row.visualPrompt,
        },
        rationale: `修改第 ${row.shotNo} 镜画面与调度设定`,
      };
    },
    execute: (input) => {
      const existing = db.select().from(shots).where(eq(shots.id, input.shotId)).get();
      if (!existing) throw new CommandExecutionError('NOT_FOUND', `目标分镜 "${input.shotId}" 不存在。`);
      if (input.visualPrompt !== undefined) {
        try {
          assertPureSemanticPrompt(input.visualPrompt);
        } catch (err) {
          throw new CommandExecutionError('VALIDATION_ERROR', err instanceof Error ? err.message : '非法提示词');
        }
      }
      if (input.tailFrameFromShotId !== undefined) {
        validateTailFrameSource(db, existing.episodeId, existing.id, input.tailFrameFromShotId);
      }

      const ep = db.select().from(episodes).where(eq(episodes.id, existing.episodeId)).get()!;
      const prevRefs = db
        .select()
        .from(shotAssetRefs)
        .where(eq(shotAssetRefs.shotId, existing.id))
        .all();
      const nextRev = existing.revision + 1;
      const now = new Date().toISOString();

      let updatedRow!: typeof shots.$inferSelect;
      let nextRefs: Array<typeof shotAssetRefs.$inferSelect> = [];
      sqlite.transaction(() => {
        db.update(shots)
          .set({
            sceneId: input.sceneId !== undefined ? input.sceneId : existing.sceneId,
            durationSec: input.durationSec ?? existing.durationSec,
            shotSize: input.shotSize ?? existing.shotSize,
            cameraMove: input.cameraMove ?? existing.cameraMove,
            spatialBlocking: input.spatialBlocking ?? existing.spatialBlocking,
            visualPrompt: input.visualPrompt ?? existing.visualPrompt,
            dialogueLinesJson:
              input.dialogueLines !== undefined
                ? JSON.stringify(input.dialogueLines)
                : existing.dialogueLinesJson,
            continuityMode: input.continuityMode ?? existing.continuityMode,
            tailFrameFromShotId:
              input.tailFrameFromShotId !== undefined
                ? input.tailFrameFromShotId
                : existing.tailFrameFromShotId,
            revision: nextRev,
            updatedAt: now,
          })
          .where(eq(shots.id, existing.id))
          .run();
        updatedRow = db.select().from(shots).where(eq(shots.id, existing.id)).get()!;
        nextRefs = syncShotAssetRefs(db, ep.projectId, updatedRow);
      })();

      return {
        beforeSnapshot: { fields: pickEditableShotSnapshot(existing), refs: prevRefs },
        afterSnapshot: { fields: pickEditableShotSnapshot(updatedRow), refs: nextRefs },
        affectedEntities: [{ entityType: 'shot', entityId: updatedRow.id, newRevision: updatedRow.revision }],
        output: updatedRow,
      };
    },
    undo: (before) => {
      const fields = before['fields'] as ShotEditableFieldsSnapshot;
      const refs = before['refs'] as Array<typeof shotAssetRefs.$inferInsert>;
      sqlite.transaction(() => {
        db.update(shots)
          .set({
            sceneId: fields.sceneId,
            durationSec: fields.durationSec,
            shotSize: fields.shotSize,
            cameraMove: fields.cameraMove,
            spatialBlocking: fields.spatialBlocking,
            visualPrompt: fields.visualPrompt,
            dialogueLinesJson: fields.dialogueLinesJson,
            continuityMode: fields.continuityMode,
            tailFrameFromShotId: fields.tailFrameFromShotId,
            revision: fields.revision,
            updatedAt: new Date().toISOString(),
          })
          .where(eq(shots.id, fields.id))
          .run();
        db.delete(shotAssetRefs).where(eq(shotAssetRefs.shotId, fields.id)).run();
        for (const r of refs) db.insert(shotAssetRefs).values(r).onConflictDoNothing().run();
      })();
    },
    redo: (_before, after) => {
      const fields = after['fields'] as ShotEditableFieldsSnapshot;
      const refs = after['refs'] as Array<typeof shotAssetRefs.$inferInsert>;
      sqlite.transaction(() => {
        db.update(shots)
          .set({
            sceneId: fields.sceneId,
            durationSec: fields.durationSec,
            shotSize: fields.shotSize,
            cameraMove: fields.cameraMove,
            spatialBlocking: fields.spatialBlocking,
            visualPrompt: fields.visualPrompt,
            dialogueLinesJson: fields.dialogueLinesJson,
            continuityMode: fields.continuityMode,
            tailFrameFromShotId: fields.tailFrameFromShotId,
            revision: fields.revision,
            updatedAt: new Date().toISOString(),
          })
          .where(eq(shots.id, fields.id))
          .run();
        db.delete(shotAssetRefs).where(eq(shotAssetRefs.shotId, fields.id)).run();
        for (const r of refs) db.insert(shotAssetRefs).values(r).onConflictDoNothing().run();
      })();
    },
  });

  dispatcher.register({
    definition: {
      type: 'shot.delete',
      toolName: 'delete_shot',
      label: '删除分镜',
      description: '删除指定分镜及其关联引用，支持一键撤销恢复。',
      toolset: 'episode-storyboard',
      safetyClass: 'reversible_mutation',
      executionMode: 'sequential',
      undoScope: 'single_entity',
      inputSchema: DeleteShotCommandInputSchema,
    },
    execute: (input) => {
      const existing = db.select().from(shots).where(eq(shots.id, input.shotId)).get();
      if (!existing) throw new CommandExecutionError('NOT_FOUND', `目标分镜 "${input.shotId}" 不存在。`);
      const refs = db
        .select()
        .from(shotAssetRefs)
        .where(eq(shotAssetRefs.shotId, existing.id))
        .all();
      db.delete(shots).where(eq(shots.id, existing.id)).run();
      return {
        beforeSnapshot: { row: existing, refs },
        afterSnapshot: { deletedId: existing.id },
        affectedEntities: [{ entityType: 'shot', entityId: existing.id }],
        output: { id: existing.id, deleted: true },
      };
    },
    undo: (before) => {
      const row = before['row'] as typeof shots.$inferInsert;
      const refs = before['refs'] as Array<typeof shotAssetRefs.$inferInsert>;
      sqlite.transaction(() => {
        db.insert(shots).values(row).onConflictDoNothing().run();
        for (const r of refs) db.insert(shotAssetRefs).values(r).onConflictDoNothing().run();
      })();
    },
    redo: (_before, after) => {
      db.delete(shots).where(eq(shots.id, String(after['deletedId']))).run();
    },
  });

  registerShotTakeCommands(sqlite, db, dispatcher);
}
