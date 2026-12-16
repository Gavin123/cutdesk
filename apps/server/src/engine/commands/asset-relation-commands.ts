import { ID_PREFIXES } from '@cutdesk/shared';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { createEntityId, type CutDeskDb } from '../../db/client.js';
import { assetRelations, assets } from '../../db/schema/production.js';
import { CommandExecutionError, type CommandDispatcher } from '../command-dispatcher.js';

export const UpsertAssetRelationCommandInputSchema = z.object({
  projectId: z.string().min(1),
  sourceAssetId: z.string().min(1),
  targetAssetId: z.string().min(1),
  relationLabel: z.string().trim().min(1).max(60),
});

export const DeleteAssetRelationCommandInputSchema = z.object({
  relationId: z.string().min(1),
});

/** 注册人物关系边维护（幂等 Upsert 与删除）领域命令 */
export function registerAssetRelationCommands(
  db: CutDeskDb,
  dispatcher: CommandDispatcher,
): void {
  dispatcher.register({
    definition: {
      type: 'asset.relation_upsert',
      toolName: 'upsert_asset_relation',
      label: '维护人物关系边',
      description: '记录或更新两位角色之间的叙事关系（如师兄妹/宿敌），校验归属同剧目且防自环。',
      toolset: 'episode-assets',
      safetyClass: 'reversible_mutation',
      executionMode: 'sequential',
      undoScope: 'single_entity',
      inputSchema: UpsertAssetRelationCommandInputSchema,
    },
    execute: (input) => {
      if (input.sourceAssetId === input.targetAssetId) {
        throw new CommandExecutionError('VALIDATION_ERROR', '关系边的源角色与目标角色不能相同。');
      }
      const src = db.select().from(assets).where(eq(assets.id, input.sourceAssetId)).get();
      const dst = db.select().from(assets).where(eq(assets.id, input.targetAssetId)).get();
      if (!src || !dst || src.projectId !== input.projectId || dst.projectId !== input.projectId) {
        throw new CommandExecutionError(
          'VALIDATION_ERROR',
          '关系边的源资产或目标资产不存在，或不属于当前剧目。',
        );
      }

      const existing = db
        .select()
        .from(assetRelations)
        .where(
          and(
            eq(assetRelations.projectId, input.projectId),
            eq(assetRelations.sourceAssetId, input.sourceAssetId),
            eq(assetRelations.targetAssetId, input.targetAssetId),
          ),
        )
        .get();

      if (existing) {
        db.update(assetRelations)
          .set({ relationLabel: input.relationLabel })
          .where(eq(assetRelations.id, existing.id))
          .run();
        const updated = db.select().from(assetRelations).where(eq(assetRelations.id, existing.id)).get()!;
        return {
          beforeSnapshot: { existed: true, row: existing },
          afterSnapshot: { existed: true, row: updated },
          affectedEntities: [{ entityType: 'asset', entityId: input.sourceAssetId }],
          output: updated,
        };
      }

      const id = createEntityId(ID_PREFIXES.assetRelation);
      const row: typeof assetRelations.$inferInsert = {
        id,
        projectId: input.projectId,
        sourceAssetId: input.sourceAssetId,
        targetAssetId: input.targetAssetId,
        relationLabel: input.relationLabel,
        metaJson: '{}',
        createdAt: new Date().toISOString(),
      };
      db.insert(assetRelations).values(row).run();
      return {
        beforeSnapshot: { existed: false, id },
        afterSnapshot: { existed: false, row },
        affectedEntities: [{ entityType: 'asset', entityId: input.sourceAssetId }],
        output: row,
      };
    },
    undo: (before, after) => {
      if (before['existed']) {
        const prev = before['row'] as typeof assetRelations.$inferSelect;
        db.update(assetRelations)
          .set({ relationLabel: prev.relationLabel })
          .where(eq(assetRelations.id, prev.id))
          .run();
      } else {
        const row = after['row'] as typeof assetRelations.$inferSelect;
        db.delete(assetRelations).where(eq(assetRelations.id, row.id)).run();
      }
    },
    redo: (_before, after) => {
      const row = after['row'] as typeof assetRelations.$inferSelect;
      if (after['existed']) {
        db.update(assetRelations)
          .set({ relationLabel: row.relationLabel })
          .where(eq(assetRelations.id, row.id))
          .run();
      } else {
        db.insert(assetRelations).values(row).onConflictDoNothing().run();
      }
    },
  });

  dispatcher.register({
    definition: {
      type: 'asset.relation_delete',
      toolName: 'delete_asset_relation',
      label: '删除人物关系边',
      description: '删除指定人物关系边，支持撤销。',
      toolset: 'episode-assets',
      safetyClass: 'reversible_mutation',
      executionMode: 'sequential',
      undoScope: 'single_entity',
      inputSchema: DeleteAssetRelationCommandInputSchema,
    },
    execute: (input) => {
      const existing = db
        .select()
        .from(assetRelations)
        .where(eq(assetRelations.id, input.relationId))
        .get();
      if (!existing) {
        throw new CommandExecutionError('NOT_FOUND', `目标人物关系 "${input.relationId}" 不存在。`);
      }
      db.delete(assetRelations).where(eq(assetRelations.id, existing.id)).run();
      return {
        beforeSnapshot: { row: existing },
        afterSnapshot: { deletedId: existing.id },
        affectedEntities: [{ entityType: 'asset', entityId: existing.sourceAssetId }],
        output: { id: existing.id, deleted: true },
      };
    },
    undo: (before) => {
      db.insert(assetRelations)
        .values(before['row'] as typeof assetRelations.$inferInsert)
        .onConflictDoNothing()
        .run();
    },
    redo: (_before, after) => {
      db.delete(assetRelations).where(eq(assetRelations.id, String(after['deletedId']))).run();
    },
  });
}
