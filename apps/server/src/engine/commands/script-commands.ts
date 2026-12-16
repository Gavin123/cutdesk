import { EpisodeStatusSchema, ID_PREFIXES } from '@cutdesk/shared';
import type Database from 'better-sqlite3';
import { asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { createEntityId, type CutDeskDb } from '../../db/client.js';
import { projects } from '../../db/schema/foundation.js';
import { episodes } from '../../db/schema/production.js';
import { CommandExecutionError, type CommandDispatcher } from '../command-dispatcher.js';
import {
  ApplyEpisodeBreakdownCommandInputSchema,
  executeEpisodeBreakdown,
  restoreBreakdownSnapshot,
  type EpisodeBreakdownSnapshot,
} from './breakdown-apply-helper.js';

export { ApplyEpisodeBreakdownCommandInputSchema } from './breakdown-apply-helper.js';

export const CreateEpisodeCommandInputSchema = z.object({
  projectId: z.string().min(1),
  title: z.string().trim().min(1).max(120),
  rawScript: z.string().default(''),
  status: EpisodeStatusSchema.default('scripting'),
});

export const UpdateEpisodeScriptCommandInputSchema = z.object({
  episodeId: z.string().min(1),
  title: z.string().trim().min(1).max(120).optional(),
  rawScript: z.string().optional(),
  status: EpisodeStatusSchema.optional(),
});

/** 注册 M1.2 剧本管理与拆场拆镜领域命令（全量接入 CommandDispatcher 撤销/重做与脏草稿保护） */
export function registerScriptCommands(
  sqlite: Database.Database,
  db: CutDeskDb,
  dispatcher: CommandDispatcher,
): void {
  dispatcher.register({
    definition: {
      type: 'episode.create',
      toolName: 'create_episode',
      label: '新建剧集',
      description: '在当前剧目下新建一集并初始化剧本正文，支持撤销。',
      toolset: 'episode-storyboard',
      safetyClass: 'reversible_mutation',
      executionMode: 'sequential',
      undoScope: 'single_entity',
      inputSchema: CreateEpisodeCommandInputSchema,
    },
    execute: (input) => {
      const project = db.select().from(projects).where(eq(projects.id, input.projectId)).get();
      if (!project) {
        throw new CommandExecutionError('NOT_FOUND', `目标剧目 "${input.projectId}" 不存在。`);
      }
      const existing = db
        .select({ episodeNo: episodes.episodeNo })
        .from(episodes)
        .where(eq(episodes.projectId, input.projectId))
        .orderBy(asc(episodes.episodeNo))
        .all();
      const nextNo = (existing[existing.length - 1]?.episodeNo ?? 0) + 1;
      const now = new Date().toISOString();
      const id = createEntityId(ID_PREFIXES.episode);
      const row: typeof episodes.$inferInsert = {
        id,
        projectId: input.projectId,
        episodeNo: nextNo,
        title: input.title,
        rawScript: input.rawScript,
        status: input.status,
        revision: 0,
        createdAt: now,
        updatedAt: now,
      };
      db.insert(episodes).values(row).run();

      return {
        beforeSnapshot: { existed: false, id },
        afterSnapshot: { existed: true, row },
        affectedEntities: [{ entityType: 'episode', entityId: id, newRevision: 0 }],
        output: row,
      };
    },
    undo: (_before, after) => {
      const row = after['row'] as typeof episodes.$inferSelect;
      db.delete(episodes).where(eq(episodes.id, row.id)).run();
    },
    redo: (_before, after) => {
      const row = after['row'] as typeof episodes.$inferInsert;
      db.insert(episodes).values(row).onConflictDoNothing().run();
    },
  });

  dispatcher.register({
    definition: {
      type: 'episode.update_script',
      toolName: 'update_episode_script',
      label: '保存剧集剧本',
      description: '更新剧集标题或剧本正文，命中未保存手稿脏锁或版本冲突时自动转对比建议卡。',
      toolset: 'episode-storyboard',
      safetyClass: 'reversible_mutation',
      executionMode: 'sequential',
      undoScope: 'single_entity',
      inputSchema: UpdateEpisodeScriptCommandInputSchema,
    },
    inspectConflictTarget: (input) => {
      const row = db.select().from(episodes).where(eq(episodes.id, input.episodeId)).get();
      if (!row) return null;
      return {
        entityType: 'episode',
        entityId: row.id,
        currentRevision: row.revision,
        currentPayload: { title: row.title, rawScript: row.rawScript, status: row.status },
        proposedPayload: {
          title: input.title ?? row.title,
          rawScript: input.rawScript ?? row.rawScript,
          status: input.status ?? row.status,
        },
        rationale: '修改剧集剧本正文',
      };
    },
    execute: (input) => {
      const existing = db.select().from(episodes).where(eq(episodes.id, input.episodeId)).get();
      if (!existing) {
        throw new CommandExecutionError('NOT_FOUND', `目标剧集 "${input.episodeId}" 不存在。`);
      }
      const nextRev = existing.revision + 1;
      const beforeSnapshot = {
        id: existing.id,
        title: existing.title,
        rawScript: existing.rawScript,
        status: existing.status,
        revision: existing.revision,
      };
      db.update(episodes)
        .set({
          title: input.title ?? existing.title,
          rawScript: input.rawScript ?? existing.rawScript,
          status: input.status ?? existing.status,
          revision: nextRev,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(episodes.id, existing.id))
        .run();

      const updated = db.select().from(episodes).where(eq(episodes.id, existing.id)).get()!;
      return {
        beforeSnapshot,
        afterSnapshot: {
          id: updated.id,
          title: updated.title,
          rawScript: updated.rawScript,
          status: updated.status,
          revision: updated.revision,
        },
        affectedEntities: [
          { entityType: 'episode', entityId: updated.id, newRevision: updated.revision },
        ],
        output: updated,
      };
    },
    undo: (before) => {
      db.update(episodes)
        .set({
          title: String(before['title']),
          rawScript: String(before['rawScript']),
          status: String(before['status']),
          revision: Number(before['revision']),
          updatedAt: new Date().toISOString(),
        })
        .where(eq(episodes.id, String(before['id'])))
        .run();
    },
    redo: (_before, after) => {
      db.update(episodes)
        .set({
          title: String(after['title']),
          rawScript: String(after['rawScript']),
          status: String(after['status']),
          revision: Number(after['revision']),
          updatedAt: new Date().toISOString(),
        })
        .where(eq(episodes.id, String(after['id'])))
        .run();
    },
  });

  dispatcher.register({
    definition: {
      type: 'episode.apply_breakdown',
      toolName: 'apply_episode_breakdown',
      label: '应用智能拆场拆镜',
      description: '将拆场容器、标准分镜与纯净 @/# 语义关联原子落盘，支持整集一键撤销与重做。',
      toolset: 'episode-storyboard',
      safetyClass: 'reversible_mutation',
      executionMode: 'sequential',
      undoScope: 'episode_batch',
      inputSchema: ApplyEpisodeBreakdownCommandInputSchema,
    },
    execute: (input) => {
      const res = executeEpisodeBreakdown(sqlite, db, input);
      return {
        beforeSnapshot: res.beforeSnapshot as unknown as Record<string, unknown>,
        afterSnapshot: res.afterSnapshot as unknown as Record<string, unknown>,
        affectedEntities: res.affectedEntities,
        output: res.output,
      };
    },
    undo: (before) => {
      restoreBreakdownSnapshot(sqlite, db, before as unknown as EpisodeBreakdownSnapshot, 'undo');
    },
    redo: (_before, after) => {
      restoreBreakdownSnapshot(sqlite, db, after as unknown as EpisodeBreakdownSnapshot, 'redo');
    },
  });
}
