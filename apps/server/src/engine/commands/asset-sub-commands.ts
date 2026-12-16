import { ID_PREFIXES, VoiceBindingSchema } from '@cutdesk/shared';
import type Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { createEntityId, type CutDeskDb } from '../../db/client.js';
import { providerConfigs } from '../../db/schema/foundation.js';
import { assets, assetWardrobes } from '../../db/schema/production.js';
import { CommandExecutionError, type CommandDispatcher } from '../command-dispatcher.js';
import { registerAssetRelationCommands } from './asset-relation-commands.js';

export {
  DeleteAssetRelationCommandInputSchema,
  UpsertAssetRelationCommandInputSchema,
} from './asset-relation-commands.js';

export const UpsertWardrobeCommandInputSchema = z.object({
  wardrobeId: z.string().min(1).optional(),
  assetId: z.string().min(1),
  name: z.string().trim().min(1).max(80),
  promptText: z.string().max(1000).default(''),
  isDefault: z.boolean().default(false),
});

export const DeleteWardrobeCommandInputSchema = z.object({
  wardrobeId: z.string().min(1),
});

export const BindAssetVoiceCommandInputSchema = z.object({
  assetId: z.string().min(1),
  voiceBinding: VoiceBindingSchema.nullable(),
});

/** 注册造型换装卡、精确 TTS 配音绑定与人物关系边领域命令 */
export function registerAssetSubCommands(
  sqlite: Database.Database,
  db: CutDeskDb,
  dispatcher: CommandDispatcher,
): void {
  dispatcher.register({
    definition: {
      type: 'asset.wardrobe_upsert',
      toolName: 'upsert_asset_wardrobe',
      label: '维护角色造型卡',
      description: '为角色新增或更新换装造型单人白底卡，可指定为角色默认造型，支持精准单行撤销。',
      toolset: 'episode-assets',
      safetyClass: 'reversible_mutation',
      executionMode: 'sequential',
      undoScope: 'single_entity',
      inputSchema: UpsertWardrobeCommandInputSchema,
    },
    execute: (input) => {
      const owner = db.select().from(assets).where(eq(assets.id, input.assetId)).get();
      if (!owner) {
        throw new CommandExecutionError('NOT_FOUND', `目标角色资产 "${input.assetId}" 不存在。`);
      }
      const now = new Date().toISOString();
      const existingList = db
        .select()
        .from(assetWardrobes)
        .where(eq(assetWardrobes.assetId, input.assetId))
        .all();

      const targetId = input.wardrobeId ?? createEntityId(ID_PREFIXES.wardrobe);
      const prevRow = existingList.find((w) => w.id === targetId) ?? null;
      if (input.wardrobeId && !prevRow) {
        throw new CommandExecutionError('NOT_FOUND', `目标造型卡 "${input.wardrobeId}" 不属于该角色。`);
      }

      const prevDefaultIds = existingList.filter((w) => w.isDefault).map((w) => w.id);
      const nextRow: typeof assetWardrobes.$inferSelect = {
        id: targetId,
        assetId: input.assetId,
        name: input.name,
        wardrobeMediaId: prevRow?.wardrobeMediaId ?? null,
        promptText:
          input.promptText.trim() ||
          `沿用${owner.name}主定妆五官，身穿${input.name}，单人正面纯净白底全身照`,
        epoch: prevRow?.epoch ?? 0,
        isDefault: input.isDefault,
        createdAt: prevRow?.createdAt ?? now,
        updatedAt: now,
      };

      sqlite.transaction(() => {
        if (input.isDefault) {
          db.update(assetWardrobes)
            .set({ isDefault: false })
            .where(eq(assetWardrobes.assetId, input.assetId))
            .run();
        }
        if (prevRow) {
          db.update(assetWardrobes)
            .set({
              name: nextRow.name,
              promptText: nextRow.promptText,
              isDefault: nextRow.isDefault,
              updatedAt: now,
            })
            .where(eq(assetWardrobes.id, targetId))
            .run();
        } else {
          db.insert(assetWardrobes).values(nextRow).run();
        }
      })();

      return {
        beforeSnapshot: {
          assetId: input.assetId,
          existed: Boolean(prevRow),
          prevRow,
          prevDefaultIds,
        },
        afterSnapshot: {
          assetId: input.assetId,
          existed: Boolean(prevRow),
          nextRow,
        },
        affectedEntities: [{ entityType: 'wardrobe', entityId: targetId }],
        output: nextRow,
      };
    },
    undo: (before, after) => {
      const assetId = String(before['assetId']);
      const existed = Boolean(before['existed']);
      const prevDefaultIds = before['prevDefaultIds'] as string[];
      const nextRow = after['nextRow'] as typeof assetWardrobes.$inferSelect;
      sqlite.transaction(() => {
        // 精准单行回滚，绝不整表删除破坏其他造型卡在 shot_asset_refs 中的外键引用
        if (existed) {
          const prevRow = before['prevRow'] as typeof assetWardrobes.$inferSelect;
          db.update(assetWardrobes)
            .set({
              name: prevRow.name,
              promptText: prevRow.promptText,
              isDefault: prevRow.isDefault,
              updatedAt: new Date().toISOString(),
            })
            .where(eq(assetWardrobes.id, prevRow.id))
            .run();
        } else {
          db.delete(assetWardrobes).where(eq(assetWardrobes.id, nextRow.id)).run();
        }
        db.update(assetWardrobes)
          .set({ isDefault: false })
          .where(eq(assetWardrobes.assetId, assetId))
          .run();
        for (const defId of prevDefaultIds) {
          db.update(assetWardrobes)
            .set({ isDefault: true })
            .where(eq(assetWardrobes.id, defId))
            .run();
        }
      })();
    },
    redo: (_before, after) => {
      const assetId = String(after['assetId']);
      const existed = Boolean(after['existed']);
      const nextRow = after['nextRow'] as typeof assetWardrobes.$inferSelect;
      sqlite.transaction(() => {
        if (nextRow.isDefault) {
          db.update(assetWardrobes)
            .set({ isDefault: false })
            .where(eq(assetWardrobes.assetId, assetId))
            .run();
        }
        if (existed) {
          db.update(assetWardrobes)
            .set({
              name: nextRow.name,
              promptText: nextRow.promptText,
              isDefault: nextRow.isDefault,
              updatedAt: new Date().toISOString(),
            })
            .where(eq(assetWardrobes.id, nextRow.id))
            .run();
        } else {
          db.insert(assetWardrobes).values(nextRow).onConflictDoNothing().run();
        }
      })();
    },
  });

  dispatcher.register({
    definition: {
      type: 'asset.wardrobe_delete',
      toolName: 'delete_asset_wardrobe',
      label: '删除角色造型卡',
      description: '删除指定角色造型/换装卡，支持撤销。',
      toolset: 'episode-assets',
      safetyClass: 'reversible_mutation',
      executionMode: 'sequential',
      undoScope: 'single_entity',
      inputSchema: DeleteWardrobeCommandInputSchema,
    },
    execute: (input) => {
      const existing = db
        .select()
        .from(assetWardrobes)
        .where(eq(assetWardrobes.id, input.wardrobeId))
        .get();
      if (!existing) {
        throw new CommandExecutionError('NOT_FOUND', `目标造型卡 "${input.wardrobeId}" 不存在。`);
      }
      db.delete(assetWardrobes).where(eq(assetWardrobes.id, existing.id)).run();
      return {
        beforeSnapshot: { row: existing },
        afterSnapshot: { deletedId: existing.id },
        affectedEntities: [{ entityType: 'wardrobe', entityId: existing.id }],
        output: { id: existing.id, deleted: true },
      };
    },
    undo: (before) => {
      db.insert(assetWardrobes)
        .values(before['row'] as typeof assetWardrobes.$inferInsert)
        .onConflictDoNothing()
        .run();
    },
    redo: (_before, after) => {
      db.delete(assetWardrobes).where(eq(assetWardrobes.id, String(after['deletedId']))).run();
    },
  });

  dispatcher.register({
    definition: {
      type: 'asset.bind_voice',
      toolName: 'bind_asset_voice',
      label: '绑定角色精确 TTS 音色',
      description: '将角色强绑定到精确 providerConfigId 与 voiceId，校验渠道存在、启用且为 tts 模态。',
      toolset: 'episode-assets',
      safetyClass: 'reversible_mutation',
      executionMode: 'sequential',
      undoScope: 'single_entity',
      inputSchema: BindAssetVoiceCommandInputSchema,
    },
    execute: (input) => {
      const existing = db.select().from(assets).where(eq(assets.id, input.assetId)).get();
      if (!existing) {
        throw new CommandExecutionError('NOT_FOUND', `目标角色资产 "${input.assetId}" 不存在。`);
      }

      if (input.voiceBinding) {
        const prov = db
          .select()
          .from(providerConfigs)
          .where(eq(providerConfigs.id, input.voiceBinding.providerConfigId))
          .get();
        if (!prov) {
          throw new CommandExecutionError(
            'VALIDATION_ERROR',
            `TTS 渠道 "${input.voiceBinding.providerConfigId}" 不存在，请先在设置中心配置。`,
          );
        }
        if (prov.modality !== 'tts') {
          throw new CommandExecutionError(
            'VALIDATION_ERROR',
            `渠道「${prov.name}」的模态为 ${prov.modality}，不能用于角色配音绑定。`,
          );
        }
        if (!prov.enabled) {
          throw new CommandExecutionError('VALIDATION_ERROR', `TTS 渠道「${prov.name}」已停用。`);
        }
      }

      const nextRev = existing.revision + 1;
      const nextJson = input.voiceBinding ? JSON.stringify(input.voiceBinding) : null;
      db.update(assets)
        .set({
          voiceBindingJson: nextJson,
          revision: nextRev,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(assets.id, existing.id))
        .run();

      const updated = db.select().from(assets).where(eq(assets.id, existing.id)).get()!;
      return {
        beforeSnapshot: {
          id: existing.id,
          voiceBindingJson: existing.voiceBindingJson,
          revision: existing.revision,
        },
        afterSnapshot: {
          id: updated.id,
          voiceBindingJson: updated.voiceBindingJson,
          revision: updated.revision,
        },
        affectedEntities: [{ entityType: 'asset', entityId: updated.id, newRevision: updated.revision }],
        output: updated,
      };
    },
    undo: (before) => {
      db.update(assets)
        .set({
          voiceBindingJson: (before['voiceBindingJson'] as string | null) ?? null,
          revision: Number(before['revision']),
          updatedAt: new Date().toISOString(),
        })
        .where(eq(assets.id, String(before['id'])))
        .run();
    },
    redo: (_before, after) => {
      db.update(assets)
        .set({
          voiceBindingJson: (after['voiceBindingJson'] as string | null) ?? null,
          revision: Number(after['revision']),
          updatedAt: new Date().toISOString(),
        })
        .where(eq(assets.id, String(after['id'])))
        .run();
    },
  });

  registerAssetRelationCommands(db, dispatcher);
}
