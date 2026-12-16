import { AssetTypeSchema, ID_PREFIXES } from '@cutdesk/shared';
import type Database from 'better-sqlite3';
import { and, eq, or } from 'drizzle-orm';
import { z } from 'zod';
import { createEntityId, type CutDeskDb } from '../../db/client.js';
import { projects } from '../../db/schema/foundation.js';
import {
  assetRelations,
  assets,
  assetWardrobes,
  shotAssetRefs,
} from '../../db/schema/production.js';
import { CommandExecutionError, type CommandDispatcher } from '../command-dispatcher.js';
import {
  defaultGenPromptForAsset,
  registerBatchUpsertAssetCommand,
} from './asset-batch-command.js';
import { registerAssetSubCommands } from './asset-sub-commands.js';

export { BatchUpsertAssetsCommandInputSchema } from './asset-batch-command.js';

export const CreateAssetCommandInputSchema = z.object({
  projectId: z.string().min(1),
  assetType: AssetTypeSchema,
  name: z.string().trim().min(1).max(80),
  semanticTag: z.string().trim().min(1).max(60).optional(),
  portraitGenPrompt: z.string().max(1000).default(''),
  continuityBrief: z.string().max(120).default(''),
});

export const UpdateAssetCommandInputSchema = z.object({
  assetId: z.string().min(1),
  name: z.string().trim().min(1).max(80).optional(),
  semanticTag: z.string().trim().min(1).max(60).optional(),
  portraitGenPrompt: z.string().max(1000).optional(),
  continuityBrief: z.string().max(120).optional(),
});

export const DeleteAssetCommandInputSchema = z.object({
  assetId: z.string().min(1),
});

/** 清洗并校验非空语义标签（拦截纯 '@@@'/'###' 清洗后变空串） */
export function normalizeSemanticTagOrThrow(raw: string): string {
  const cleaned = raw.replace(/^[@#]+/, '').trim();
  if (!cleaned) {
    throw new CommandExecutionError('VALIDATION_ERROR', '语义标签去除 @/# 前缀后不能为空。');
  }
  return cleaned;
}

/** 注册 M1.3 四维一致性资产主命令及子命令（造型、配音绑定、人物关系、批量提炼） */
export function registerAssetCommands(
  sqlite: Database.Database,
  db: CutDeskDb,
  dispatcher: CommandDispatcher,
): void {
  dispatcher.register({
    definition: {
      type: 'asset.create',
      toolName: 'create_asset',
      label: '新建剧目资产',
      description: '新建角色（单人白底主定妆与造型/视角独立单图卡）、无人空镜场景或核心道具，支持撤销。',
      toolset: 'episode-assets',
      safetyClass: 'reversible_mutation',
      executionMode: 'sequential',
      undoScope: 'single_entity',
      inputSchema: CreateAssetCommandInputSchema,
    },
    execute: (input) => {
      const prj = db.select().from(projects).where(eq(projects.id, input.projectId)).get();
      if (!prj) {
        throw new CommandExecutionError('NOT_FOUND', `目标剧目 "${input.projectId}" 不存在。`);
      }
      const tag = normalizeSemanticTagOrThrow(input.semanticTag ?? input.name);
      const dup = db
        .select({ id: assets.id })
        .from(assets)
        .where(and(eq(assets.projectId, input.projectId), eq(assets.semanticTag, tag)))
        .get();
      if (dup) {
        throw new CommandExecutionError('CONFLICT', `语义标签 "${tag}" 已存在，请更换名称或标签。`);
      }

      const now = new Date().toISOString();
      const id = createEntityId(ID_PREFIXES.asset);
      const row: typeof assets.$inferInsert = {
        id,
        projectId: input.projectId,
        assetType: input.assetType,
        name: input.name,
        semanticTag: tag,
        portraitGenPrompt:
          input.portraitGenPrompt.trim() ||
          defaultGenPromptForAsset(input.assetType, input.name, input.continuityBrief),
        continuityBrief: input.continuityBrief.trim() || input.name,
        identityPortraitMediaId: null,
        turnaroundSheetMediaId: null,
        portraitEpoch: 0,
        voiceBindingJson: null,
        metaJson: '{}',
        revision: 0,
        createdAt: now,
        updatedAt: now,
      };
      db.insert(assets).values(row).run();

      return {
        beforeSnapshot: { existed: false, id },
        afterSnapshot: { existed: true, row },
        affectedEntities: [{ entityType: 'asset', entityId: id, newRevision: 0 }],
        output: row,
      };
    },
    undo: (_before, after) => {
      const row = after['row'] as typeof assets.$inferSelect;
      db.delete(assets).where(eq(assets.id, row.id)).run();
    },
    redo: (_before, after) => {
      const row = after['row'] as typeof assets.$inferInsert;
      db.insert(assets).values(row).onConflictDoNothing().run();
    },
  });

  dispatcher.register({
    definition: {
      type: 'asset.update',
      toolName: 'update_asset',
      label: '修改资产设定',
      description: '更新资产名称、定妆提示词或镜头内极简身份锚定词，支持脏草稿防冲与撤销。',
      toolset: 'episode-assets',
      safetyClass: 'reversible_mutation',
      executionMode: 'sequential',
      undoScope: 'single_entity',
      inputSchema: UpdateAssetCommandInputSchema,
    },
    inspectConflictTarget: (input) => {
      const row = db.select().from(assets).where(eq(assets.id, input.assetId)).get();
      if (!row) return null;
      return {
        entityType: 'asset',
        entityId: row.id,
        currentRevision: row.revision,
        currentPayload: {
          name: row.name,
          semanticTag: row.semanticTag,
          portraitGenPrompt: row.portraitGenPrompt,
          continuityBrief: row.continuityBrief,
        },
        proposedPayload: {
          name: input.name ?? row.name,
          semanticTag: input.semanticTag ?? row.semanticTag,
          portraitGenPrompt: input.portraitGenPrompt ?? row.portraitGenPrompt,
          continuityBrief: input.continuityBrief ?? row.continuityBrief,
        },
        rationale: '修改资产设定与定妆提示词',
      };
    },
    execute: (input) => {
      const existing = db.select().from(assets).where(eq(assets.id, input.assetId)).get();
      if (!existing) {
        throw new CommandExecutionError('NOT_FOUND', `目标资产 "${input.assetId}" 不存在。`);
      }
      const nextTag = input.semanticTag
        ? normalizeSemanticTagOrThrow(input.semanticTag)
        : existing.semanticTag;

      if (nextTag !== existing.semanticTag) {
        const dup = db
          .select({ id: assets.id })
          .from(assets)
          .where(and(eq(assets.projectId, existing.projectId), eq(assets.semanticTag, nextTag)))
          .get();
        if (dup && dup.id !== existing.id) {
          throw new CommandExecutionError('CONFLICT', `语义标签 "${nextTag}" 已被其他资产使用。`);
        }
      }

      const nextRev = existing.revision + 1;
      const beforeSnapshot = {
        id: existing.id,
        name: existing.name,
        semanticTag: existing.semanticTag,
        portraitGenPrompt: existing.portraitGenPrompt,
        continuityBrief: existing.continuityBrief,
        revision: existing.revision,
      };

      db.update(assets)
        .set({
          name: input.name ?? existing.name,
          semanticTag: nextTag,
          portraitGenPrompt: input.portraitGenPrompt ?? existing.portraitGenPrompt,
          continuityBrief: input.continuityBrief ?? existing.continuityBrief,
          revision: nextRev,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(assets.id, existing.id))
        .run();

      const updated = db.select().from(assets).where(eq(assets.id, existing.id)).get()!;
      return {
        beforeSnapshot,
        afterSnapshot: {
          id: updated.id,
          name: updated.name,
          semanticTag: updated.semanticTag,
          portraitGenPrompt: updated.portraitGenPrompt,
          continuityBrief: updated.continuityBrief,
          revision: updated.revision,
        },
        affectedEntities: [{ entityType: 'asset', entityId: updated.id, newRevision: updated.revision }],
        output: updated,
      };
    },
    undo: (before) => {
      db.update(assets)
        .set({
          name: String(before['name']),
          semanticTag: String(before['semanticTag']),
          portraitGenPrompt: String(before['portraitGenPrompt']),
          continuityBrief: String(before['continuityBrief']),
          revision: Number(before['revision']),
          updatedAt: new Date().toISOString(),
        })
        .where(eq(assets.id, String(before['id'])))
        .run();
    },
    redo: (_before, after) => {
      db.update(assets)
        .set({
          name: String(after['name']),
          semanticTag: String(after['semanticTag']),
          portraitGenPrompt: String(after['portraitGenPrompt']),
          continuityBrief: String(after['continuityBrief']),
          revision: Number(after['revision']),
          updatedAt: new Date().toISOString(),
        })
        .where(eq(assets.id, String(after['id'])))
        .run();
    },
  });

  dispatcher.register({
    definition: {
      type: 'asset.delete',
      toolName: 'delete_asset',
      label: '删除资产',
      description: '删除指定资产记录及其关联造型/关系/引用，支持完整快照撤销恢复。',
      toolset: 'episode-assets',
      safetyClass: 'reversible_mutation',
      executionMode: 'sequential',
      undoScope: 'single_entity',
      inputSchema: DeleteAssetCommandInputSchema,
    },
    execute: (input) => {
      const existing = db.select().from(assets).where(eq(assets.id, input.assetId)).get();
      if (!existing) {
        throw new CommandExecutionError('NOT_FOUND', `目标资产 "${input.assetId}" 不存在。`);
      }
      // 完整快照会被 ON DELETE CASCADE 级联清理的关联子表，保证 Undo 零丢失
      const wardrobes = db
        .select()
        .from(assetWardrobes)
        .where(eq(assetWardrobes.assetId, existing.id))
        .all();
      const relations = db
        .select()
        .from(assetRelations)
        .where(
          or(
            eq(assetRelations.sourceAssetId, existing.id),
            eq(assetRelations.targetAssetId, existing.id),
          ),
        )
        .all();
      const refs = db
        .select()
        .from(shotAssetRefs)
        .where(eq(shotAssetRefs.assetId, existing.id))
        .all();

      db.delete(assets).where(eq(assets.id, existing.id)).run();
      return {
        beforeSnapshot: { row: existing, wardrobes, relations, refs },
        afterSnapshot: { deletedId: existing.id },
        affectedEntities: [{ entityType: 'asset', entityId: existing.id }],
        output: { id: existing.id, deleted: true },
      };
    },
    undo: (before) => {
      const row = before['row'] as typeof assets.$inferInsert;
      const wardrobes = (before['wardrobes'] as Array<typeof assetWardrobes.$inferInsert>) ?? [];
      const relations = (before['relations'] as Array<typeof assetRelations.$inferInsert>) ?? [];
      const refs = (before['refs'] as Array<typeof shotAssetRefs.$inferInsert>) ?? [];
      sqlite.transaction(() => {
        db.insert(assets).values(row).onConflictDoNothing().run();
        for (const w of wardrobes) db.insert(assetWardrobes).values(w).onConflictDoNothing().run();
        for (const rel of relations) db.insert(assetRelations).values(rel).onConflictDoNothing().run();
        for (const ref of refs) db.insert(shotAssetRefs).values(ref).onConflictDoNothing().run();
      })();
    },
    redo: (_before, after) => {
      db.delete(assets).where(eq(assets.id, String(after['deletedId']))).run();
    },
  });

  registerBatchUpsertAssetCommand(sqlite, db, dispatcher);
  registerAssetSubCommands(sqlite, db, dispatcher);
}
