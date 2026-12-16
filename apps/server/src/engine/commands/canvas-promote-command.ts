import { ID_PREFIXES, type CanvasEdge } from '@cutdesk/shared';
import type Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { createEntityId, type CutDeskDb } from '../../db/client.js';
import { canvasEdges, canvasNodes } from '../../db/schema/agent.js';
import { assets, assetWardrobes, episodes, shots, takes } from '../../db/schema/production.js';
import { CommandExecutionError, type CommandDispatcher } from '../command-dispatcher.js';

export const UpsertCanvasEdgeCommandInputSchema = z.object({
  edgeId: z.string().min(1).optional(),
  projectId: z.string().min(1),
  episodeId: z.string().min(1).nullable().optional(),
  sourceNodeId: z.string().min(1),
  targetNodeId: z.string().min(1),
  edgeLabel: z.string().max(60).default(''),
});

export const DeleteCanvasEdgeCommandInputSchema = z.object({
  edgeId: z.string().min(1),
});

export const PromoteTakeToShotCommandInputSchema = z.object({
  sourceTakeId: z.string().min(1),
  targetShotId: z.string().min(1),
});

/** 将画布连线行转换为共享契约 CanvasEdge */
export function toCanvasEdgeRecord(row: typeof canvasEdges.$inferSelect): CanvasEdge {
  return {
    id: row.id,
    projectId: row.projectId,
    episodeId: row.episodeId,
    sourceNodeId: row.sourceNodeId,
    targetNodeId: row.targetNodeId,
    ...(row.edgeLabel ? { edgeLabel: row.edgeLabel } : {}),
    meta: row.metaJson ? (JSON.parse(row.metaJson) as Record<string, unknown>) : {},
  };
}

/** 注册画布自由连线与 PromoteTakeToShot 晋升命令（含完整 Undo/Redo） */
export function registerCanvasPromoteCommand(
  sqlite: Database.Database,
  db: CutDeskDb,
  dispatcher: CommandDispatcher,
): void {
  dispatcher.register({
    definition: {
      type: 'canvas.edge_upsert',
      toolName: 'upsert_canvas_edge',
      label: '创建画布自由连线',
      description: '在两个画布节点之间建立自由连线（仅用于自由试验区连线）。',
      toolset: 'studio-canvas',
      safetyClass: 'reversible_mutation',
      executionMode: 'sequential',
      undoScope: 'single_entity',
      inputSchema: UpsertCanvasEdgeCommandInputSchema,
    },
    execute: (input) => {
      if (input.sourceNodeId === input.targetNodeId) {
        throw new CommandExecutionError('VALIDATION_ERROR', '不允许将画布节点连向自身。');
      }
      const src = db.select().from(canvasNodes).where(eq(canvasNodes.id, input.sourceNodeId)).get();
      const dst = db.select().from(canvasNodes).where(eq(canvasNodes.id, input.targetNodeId)).get();
      if (!src || !dst || src.projectId !== input.projectId || dst.projectId !== input.projectId) {
        throw new CommandExecutionError('NOT_FOUND', '连线端点画布节点不存在或不属于当前剧目。');
      }
      const id = createEntityId(ID_PREFIXES.canvasEdge);
      const row: typeof canvasEdges.$inferInsert = {
        id,
        projectId: input.projectId,
        episodeId: input.episodeId ?? src.episodeId ?? null,
        sourceNodeId: input.sourceNodeId,
        targetNodeId: input.targetNodeId,
        edgeLabel: input.edgeLabel,
        metaJson: '{}',
        createdAt: new Date().toISOString(),
      };
      db.insert(canvasEdges).values(row).run();
      const inserted = db.select().from(canvasEdges).where(eq(canvasEdges.id, id)).get()!;
      return {
        beforeSnapshot: { edgeId: id },
        afterSnapshot: { row: inserted },
        affectedEntities: [{ entityType: 'canvas_edge', entityId: id }],
        output: toCanvasEdgeRecord(inserted),
      };
    },
    undo: (before) => {
      db.delete(canvasEdges).where(eq(canvasEdges.id, String(before['edgeId']))).run();
    },
    redo: (_before, after) => {
      db.insert(canvasEdges).values(after['row'] as typeof canvasEdges.$inferSelect).run();
    },
  });

  dispatcher.register({
    definition: {
      type: 'canvas.edge_delete',
      toolName: 'delete_canvas_edge',
      label: '删除画布自由连线',
      description: '删除指定画布自由连线，支持撤销。',
      toolset: 'studio-canvas',
      safetyClass: 'reversible_mutation',
      executionMode: 'sequential',
      undoScope: 'single_entity',
      inputSchema: DeleteCanvasEdgeCommandInputSchema,
    },
    execute: (input) => {
      const existing = db.select().from(canvasEdges).where(eq(canvasEdges.id, input.edgeId)).get();
      if (!existing) throw new CommandExecutionError('NOT_FOUND', `画布连线 "${input.edgeId}" 不存在。`);
      db.delete(canvasEdges).where(eq(canvasEdges.id, existing.id)).run();
      return {
        beforeSnapshot: { row: existing },
        afterSnapshot: { deletedId: existing.id },
        affectedEntities: [{ entityType: 'canvas_edge', entityId: existing.id }],
        output: { deleted: true, id: existing.id },
      };
    },
    undo: (before) => {
      db.insert(canvasEdges).values(before['row'] as typeof canvasEdges.$inferSelect).run();
    },
    redo: (_before, after) => {
      db.delete(canvasEdges).where(eq(canvasEdges.id, String(after['deletedId']))).run();
    },
  });
  dispatcher.register({
    definition: {
      type: 'canvas.promote_take_to_shot',
      toolName: 'promote_take_to_shot',
      label: '晋升画布自由试验 Take 至正式分镜',
      description: '将无限画布自由节点生成的图像或视频 Take 一键晋升为正式分镜的不可变新版本定版 Take，支持单步撤销。',
      toolset: 'studio-canvas',
      safetyClass: 'reversible_mutation',
      executionMode: 'sequential',
      undoScope: 'single_entity',
      inputSchema: PromoteTakeToShotCommandInputSchema,
    },
    execute: (input) => {
      const srcTake = db.select().from(takes).where(eq(takes.id, input.sourceTakeId)).get();
      if (!srcTake) throw new CommandExecutionError('NOT_FOUND', `源 Take "${input.sourceTakeId}" 不存在。`);
      if (srcTake.modality !== 'image' && srcTake.modality !== 'video') {
        throw new CommandExecutionError(
          'VALIDATION_ERROR',
          `仅支持晋升 image 或 video 模态 Take（当前为 ${srcTake.modality}）。`,
        );
      }
      const targetShot = db.select().from(shots).where(eq(shots.id, input.targetShotId)).get();
      if (!targetShot) throw new CommandExecutionError('NOT_FOUND', `目标分镜 "${input.targetShotId}" 不存在。`);
      const targetEp = db.select().from(episodes).where(eq(episodes.id, targetShot.episodeId)).get();
      if (!targetEp) throw new CommandExecutionError('NOT_FOUND', '目标分镜所属剧集不存在。');

      // 校验源 Take 与目标分镜归属同一剧目，严禁跨剧目晋升污染资产库
      let sourceProjectId: string | null = null;
      if (srcTake.ownerType === 'canvas_node') {
        sourceProjectId =
          db.select().from(canvasNodes).where(eq(canvasNodes.id, srcTake.ownerId)).get()?.projectId ?? null;
      } else if (srcTake.ownerType === 'shot') {
        const s = db.select().from(shots).where(eq(shots.id, srcTake.ownerId)).get();
        sourceProjectId = s
          ? (db.select().from(episodes).where(eq(episodes.id, s.episodeId)).get()?.projectId ?? null)
          : null;
      } else if (srcTake.ownerType === 'asset') {
        sourceProjectId =
          db.select().from(assets).where(eq(assets.id, srcTake.ownerId)).get()?.projectId ?? null;
      } else if (srcTake.ownerType === 'wardrobe') {
        const w = db.select().from(assetWardrobes).where(eq(assetWardrobes.id, srcTake.ownerId)).get();
        sourceProjectId = w
          ? (db.select().from(assets).where(eq(assets.id, w.assetId)).get()?.projectId ?? null)
          : null;
      }
      if (sourceProjectId && sourceProjectId !== targetEp.projectId) {
        throw new CommandExecutionError('VALIDATION_ERROR', '禁止跨剧目晋升 Take 至其他剧目的分镜。');
      }

      const existingTakes = db.select().from(takes).where(eq(takes.ownerId, targetShot.id)).all();
      const maxVer = existingTakes
        .filter((t) => t.modality === srcTake.modality)
        .reduce((acc, t) => Math.max(acc, t.versionNo), 0);

      const newTakeId = createEntityId(ID_PREFIXES.take);
      const now = new Date().toISOString();
      const newTakeRow: typeof takes.$inferInsert = {
        id: newTakeId,
        ownerType: 'shot',
        ownerId: targetShot.id,
        modality: srcTake.modality,
        versionNo: maxVer + 1,
        mediaFileId: srcTake.mediaFileId,
        providerConfigId: srcTake.providerConfigId,
        modelId: srcTake.modelId,
        compiledPromptSnapshot: srcTake.compiledPromptSnapshot,
        jobId: srcTake.jobId,
        isStarred: true,
        createdAt: now,
      };

      const affectedDownstream =
        srcTake.modality === 'video'
          ? db
              .select()
              .from(shots)
              .where(eq(shots.tailFrameFromShotId, targetShot.id))
              .all()
              .map((s) => ({ id: s.id, prevStatus: s.continuityStatus }))
          : [];

      sqlite.transaction(() => {
        db.insert(takes).values(newTakeRow).run();
        if (srcTake.modality === 'image') {
          db.update(shots)
            .set({
              activeImageTakeId: newTakeId,
              imageEpoch: targetShot.imageEpoch + 1,
              revision: targetShot.revision + 1,
              updatedAt: now,
            })
            .where(eq(shots.id, targetShot.id))
            .run();
        } else {
          db.update(shots)
            .set({
              activeVideoTakeId: newTakeId,
              videoEpoch: targetShot.videoEpoch + 1,
              revision: targetShot.revision + 1,
              updatedAt: now,
            })
            .where(eq(shots.id, targetShot.id))
            .run();
          for (const d of affectedDownstream) {
            db.update(shots)
              .set({ continuityStatus: 'stale_upstream', updatedAt: now })
              .where(eq(shots.id, d.id))
              .run();
          }
        }
      })();

      return {
        beforeSnapshot: {
          shotId: targetShot.id,
          modality: srcTake.modality,
          prevActiveImageTakeId: targetShot.activeImageTakeId,
          prevActiveVideoTakeId: targetShot.activeVideoTakeId,
          promotedTakeId: newTakeId,
          downstream: affectedDownstream,
        },
        afterSnapshot: {
          shotId: targetShot.id,
          modality: srcTake.modality,
          promotedTakeRow: newTakeRow,
          downstreamIds: affectedDownstream.map((d) => d.id),
        },
        affectedEntities: [
          { entityType: 'shot', entityId: targetShot.id },
          ...affectedDownstream.map((d) => ({ entityType: 'shot' as const, entityId: d.id })),
        ],
        output: { promotedTakeId: newTakeId, targetShotId: targetShot.id, modality: srcTake.modality },
      };
    },
    undo: (before) => {
      const shotId = String(before['shotId']);
      const modality = String(before['modality']);
      const promotedTakeId = String(before['promotedTakeId']);
      const downstream = (before['downstream'] as Array<{ id: string; prevStatus: string }>) ?? [];
      sqlite.transaction(() => {
        db.delete(takes).where(eq(takes.id, promotedTakeId)).run();
        if (modality === 'image') {
          db.update(shots)
            .set({ activeImageTakeId: (before['prevActiveImageTakeId'] as string | null) ?? null })
            .where(eq(shots.id, shotId))
            .run();
        } else {
          db.update(shots)
            .set({ activeVideoTakeId: (before['prevActiveVideoTakeId'] as string | null) ?? null })
            .where(eq(shots.id, shotId))
            .run();
          for (const d of downstream) {
            db.update(shots).set({ continuityStatus: d.prevStatus }).where(eq(shots.id, d.id)).run();
          }
        }
      })();
    },
    redo: (_before, after) => {
      const row = after['promotedTakeRow'] as typeof takes.$inferInsert;
      const shotId = String(after['shotId']);
      const modality = String(after['modality']);
      const downstreamIds = (after['downstreamIds'] as string[]) ?? [];
      sqlite.transaction(() => {
        db.insert(takes).values(row).run();
        if (modality === 'image') {
          db.update(shots).set({ activeImageTakeId: row.id }).where(eq(shots.id, shotId)).run();
        } else {
          db.update(shots).set({ activeVideoTakeId: row.id }).where(eq(shots.id, shotId)).run();
          for (const dId of downstreamIds) {
            db.update(shots).set({ continuityStatus: 'stale_upstream' }).where(eq(shots.id, dId)).run();
          }
        }
      })();
    },
  });
}
