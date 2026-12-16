import type {
  MediaProcessorPort,
  ProviderPluginRegistry,
  S3StagingUploadPort,
  SafeHttpClientPort,
} from '@cutdesk/providers';
import { eq } from 'drizzle-orm';
import type { CutDeskDb } from '../db/client.js';
import { projects } from '../db/schema/foundation.js';
import type { MediaIngestService } from '../media/ingest.js';
import { toProjectRecord, UpdateProjectCommandInputSchema } from '../routes/projects.js';
import { CommandExecutionError, type CommandDispatcher } from './command-dispatcher.js';
import type { DurableJobEngine } from './job-engine.js';
import { registerVideoGenerateJobHandler } from './shot-video-finalizer.js';
import type { SseHub } from './sse-hub.js';

export interface BuiltinHandlersDeps {
  db: CutDeskDb;
  masterKey: Buffer;
  httpClient: SafeHttpClientPort;
  mediaProcessor: MediaProcessorPort;
  s3Staging: S3StagingUploadPort;
  providerRegistry: ProviderPluginRegistry;
  mediaIngest: MediaIngestService;
  sseHub: SseHub;
  commandDispatcher: CommandDispatcher;
  jobEngine: DurableJobEngine;
}

/** 注册 M0 内置基础命令与 video_generate 异步任务处理器 */
export function registerM0BuiltinHandlers(deps: BuiltinHandlersDeps): void {
  const { db, commandDispatcher } = deps;

  commandDispatcher.register({
    definition: {
      type: 'project.update',
      toolName: 'update_project',
      label: '修改剧目基础设定',
      description: '更新剧目名称、目标画幅或视觉画风预设，支持脏草稿冲突检测与撤销重做。',
      toolset: 'project-setup',
      safetyClass: 'reversible_mutation',
      executionMode: 'sequential',
      undoScope: 'single_entity',
      inputSchema: UpdateProjectCommandInputSchema,
    },
    inspectConflictTarget: (input) => {
      const current = db.select().from(projects).where(eq(projects.id, input.projectId)).get();
      if (!current) return null;
      return {
        entityType: 'project',
        entityId: current.id,
        currentRevision: current.revision,
        currentPayload: {
          title: current.title,
          aspectRatio: current.aspectRatio,
          visualStylePreset: current.visualStylePreset,
        },
        proposedPayload: {
          title: input.title ?? current.title,
          aspectRatio: input.aspectRatio ?? current.aspectRatio,
          visualStylePreset: input.visualStylePreset ?? current.visualStylePreset,
        },
        rationale: '修改剧目基础设定参数',
      };
    },
    execute: (input) => {
      const existing = db.select().from(projects).where(eq(projects.id, input.projectId)).get();
      if (!existing) {
        throw new CommandExecutionError('NOT_FOUND', `剧目 "${input.projectId}" 不存在。`);
      }

      const now = new Date().toISOString();
      const nextRevision = existing.revision + 1;
      const beforeSnapshot = {
        id: existing.id,
        title: existing.title,
        aspectRatio: existing.aspectRatio,
        visualStylePreset: existing.visualStylePreset,
        revision: existing.revision,
      };

      const nextTitle = input.title ?? existing.title;
      const nextRatio = input.aspectRatio ?? existing.aspectRatio;
      const nextPreset = input.visualStylePreset ?? existing.visualStylePreset;

      db.update(projects)
        .set({
          title: nextTitle,
          aspectRatio: nextRatio,
          visualStylePreset: nextPreset,
          revision: nextRevision,
          updatedAt: now,
        })
        .where(eq(projects.id, existing.id))
        .run();

      const updated = db.select().from(projects).where(eq(projects.id, existing.id)).get()!;
      return {
        beforeSnapshot,
        afterSnapshot: {
          id: updated.id,
          title: updated.title,
          aspectRatio: updated.aspectRatio,
          visualStylePreset: updated.visualStylePreset,
          revision: updated.revision,
        },
        affectedEntities: [
          { entityType: 'project', entityId: updated.id, newRevision: updated.revision },
        ],
        output: toProjectRecord(updated),
      };
    },
    undo: (before) => {
      db.update(projects)
        .set({
          title: String(before['title']),
          aspectRatio: String(before['aspectRatio']),
          visualStylePreset: String(before['visualStylePreset']),
          revision: Number(before['revision']),
          updatedAt: new Date().toISOString(),
        })
        .where(eq(projects.id, String(before['id'])))
        .run();
    },
    redo: (_before, after) => {
      db.update(projects)
        .set({
          title: String(after['title']),
          aspectRatio: String(after['aspectRatio']),
          visualStylePreset: String(after['visualStylePreset']),
          revision: Number(after['revision']),
          updatedAt: new Date().toISOString(),
        })
        .where(eq(projects.id, String(after['id'])))
        .run();
    },
  });

  registerVideoGenerateJobHandler(deps);
}
