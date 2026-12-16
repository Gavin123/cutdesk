import { ID_PREFIXES, type AffectedEntity } from '@cutdesk/shared';
import type Database from 'better-sqlite3';
import { eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { createEntityId, type CutDeskDb } from '../../db/client.js';
import { assets } from '../../db/schema/production.js';
import { CommandExecutionError, type CommandDispatcher } from '../command-dispatcher.js';

export const BatchUpsertAssetsCommandInputSchema = z.object({
  projectId: z.string().min(1),
  items: z
    .array(
      z.object({
        assetType: z.enum(['character', 'scene', 'prop']),
        name: z.string().trim().min(1).max(80),
        semanticTag: z.string().trim().min(1).max(60),
        portraitGenPrompt: z.string().max(1000).default(''),
        continuityBrief: z.string().max(120).default(''),
      }),
    )
    .min(1),
});

/** 生成符合四维一致性规范的默认白底定妆/空镜生图提示词 */
export function defaultGenPromptForAsset(assetType: string, name: string, brief: string): string {
  if (assetType === 'character') {
    return `单人正面全身纯净白底主定妆卡，${name}，${brief || '影视主角造型'}，均匀柔和影棚白光，无文字无分格无拼图`;
  }
  if (assetType === 'scene') {
    return `${name}无人空镜，${brief || '电影级空间透视与光影基调'}，严禁出现任何人物`;
  }
  return `${name}核心道具设定图，${brief || '质感细腻'}，纯净白底居中展示，无文字`;
}

/** 注册从剧本批量幂等提炼资产的领域命令（支持整批一键撤销/重做） */
export function registerBatchUpsertAssetCommand(
  sqlite: Database.Database,
  db: CutDeskDb,
  dispatcher: CommandDispatcher,
): void {
  dispatcher.register({
    definition: {
      type: 'asset.batch_upsert_extracted',
      toolName: 'batch_upsert_extracted_assets',
      label: '批量入库剧本提炼资产',
      description: '将从剧本提炼的角色、空镜场景与道具幂等写入资产库并精修白底定妆提示词，支持一键撤销。',
      toolset: 'episode-assets',
      safetyClass: 'reversible_mutation',
      executionMode: 'sequential',
      undoScope: 'episode_batch',
      inputSchema: BatchUpsertAssetsCommandInputSchema,
    },
    execute: (input) => {
      const now = new Date().toISOString();
      const existing = db.select().from(assets).where(eq(assets.projectId, input.projectId)).all();
      const byTag = new Map(existing.map((a) => [a.semanticTag, a]));
      const createdRows: Array<typeof assets.$inferSelect> = [];
      const updatedBefore: Array<{ id: string; portraitGenPrompt: string; continuityBrief: string; revision: number }> = [];
      const updatedAfter: Array<{ id: string; portraitGenPrompt: string; continuityBrief: string; revision: number }> = [];

      sqlite.transaction(() => {
        for (const item of input.items) {
          const cleanTag = item.semanticTag.replace(/^[@#]+/, '').trim();
          if (!cleanTag) {
            throw new CommandExecutionError(
              'VALIDATION_ERROR',
              `资产「${item.name}」的语义标签去除 @/# 前缀后为空。`,
            );
          }
          const hit = byTag.get(cleanTag);
          const prompt =
            item.portraitGenPrompt.trim() ||
            defaultGenPromptForAsset(item.assetType, item.name, item.continuityBrief);
          if (hit) {
            const nextRev = hit.revision + 1;
            updatedBefore.push({
              id: hit.id,
              portraitGenPrompt: hit.portraitGenPrompt,
              continuityBrief: hit.continuityBrief,
              revision: hit.revision,
            });
            updatedAfter.push({
              id: hit.id,
              portraitGenPrompt: prompt,
              continuityBrief: item.continuityBrief || hit.continuityBrief,
              revision: nextRev,
            });
            db.update(assets)
              .set({
                portraitGenPrompt: prompt,
                continuityBrief: item.continuityBrief || hit.continuityBrief,
                revision: nextRev,
                updatedAt: now,
              })
              .where(eq(assets.id, hit.id))
              .run();
          } else {
            const row: typeof assets.$inferSelect = {
              id: createEntityId(ID_PREFIXES.asset),
              projectId: input.projectId,
              assetType: item.assetType,
              name: item.name,
              semanticTag: cleanTag,
              portraitGenPrompt: prompt,
              continuityBrief: item.continuityBrief || item.name,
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
            byTag.set(cleanTag, row);
            createdRows.push(row);
          }
        }
      })();

      const affected: AffectedEntity[] = [
        ...createdRows.map((r) => ({ entityType: 'asset' as const, entityId: r.id, newRevision: 0 })),
        ...updatedAfter.map((u) => ({ entityType: 'asset' as const, entityId: u.id, newRevision: u.revision })),
      ];
      return {
        beforeSnapshot: { createdIds: createdRows.map((r) => r.id), updatedBefore },
        afterSnapshot: { createdRows, updatedAfter },
        affectedEntities: affected,
        output: { createdCount: createdRows.length, updatedCount: updatedAfter.length },
      };
    },
    undo: (before) => {
      const createdIds = before['createdIds'] as string[];
      const updatedBefore = before['updatedBefore'] as Array<{
        id: string;
        portraitGenPrompt: string;
        continuityBrief: string;
        revision: number;
      }>;
      sqlite.transaction(() => {
        if (createdIds.length > 0) {
          db.delete(assets).where(inArray(assets.id, createdIds)).run();
        }
        for (const prev of updatedBefore) {
          db.update(assets)
            .set({
              portraitGenPrompt: prev.portraitGenPrompt,
              continuityBrief: prev.continuityBrief,
              revision: prev.revision,
              updatedAt: new Date().toISOString(),
            })
            .where(eq(assets.id, prev.id))
            .run();
        }
      })();
    },
    redo: (_before, after) => {
      const createdRows = after['createdRows'] as Array<typeof assets.$inferInsert>;
      const updatedAfter = after['updatedAfter'] as Array<{
        id: string;
        portraitGenPrompt: string;
        continuityBrief: string;
        revision: number;
      }>;
      sqlite.transaction(() => {
        for (const r of createdRows) db.insert(assets).values(r).onConflictDoNothing().run();
        for (const next of updatedAfter) {
          db.update(assets)
            .set({
              portraitGenPrompt: next.portraitGenPrompt,
              continuityBrief: next.continuityBrief,
              revision: next.revision,
              updatedAt: new Date().toISOString(),
            })
            .where(eq(assets.id, next.id))
            .run();
        }
      })();
    },
  });
}
