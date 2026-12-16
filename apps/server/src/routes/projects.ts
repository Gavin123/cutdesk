import { AspectRatioSchema, ID_PREFIXES, type Project } from '@cutdesk/shared';
import { desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { createEntityId } from '../db/client.js';
import { projects } from '../db/schema/foundation.js';
import type { CutDeskAppDeps } from './types.js';

const CreateProjectInputSchema = z.object({
  title: z.string().trim().min(1).max(120),
  aspectRatio: AspectRatioSchema.default('16:9'),
  visualStylePreset: z.string().max(200).default(''),
  storyBible: z.record(z.string(), z.unknown()).default({}),
  isSample: z.boolean().default(false),
});

export const UpdateProjectCommandInputSchema = z.object({
  projectId: z.string().min(1),
  title: z.string().trim().min(1).max(120).optional(),
  aspectRatio: AspectRatioSchema.optional(),
  visualStylePreset: z.string().max(200).optional(),
});

/** 将数据库行转换为标准 Project 契约 */
export function toProjectRecord(row: typeof projects.$inferSelect): Project {
  return {
    id: row.id,
    title: row.title,
    aspectRatio: row.aspectRatio as Project['aspectRatio'],
    visualStylePreset: row.visualStylePreset,
    storyBible: JSON.parse(row.storyBibleJson) as Record<string, unknown>,
    isSample: row.isSample,
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** 创建剧目 CRUD 路由（修改统一经 CommandDispatcher 留痕并支持 Undo/Redo） */
export function createProjectsRoutes(deps: CutDeskAppDeps): Hono {
  const router = new Hono();

  router.get('/', (c) => {
    const rows = deps.db.select().from(projects).orderBy(desc(projects.updatedAt)).all();
    return c.json({ ok: true, data: rows.map(toProjectRecord) });
  });

  router.get('/:id', (c) => {
    const row = deps.db.select().from(projects).where(eq(projects.id, c.req.param('id'))).get();
    if (!row) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标剧目不存在。' } }, 404);
    }
    return c.json({ ok: true, data: toProjectRecord(row) });
  });

  router.post('/', async (c) => {
    const raw = await c.req.json();
    const parsed = CreateProjectInputSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        {
          ok: false,
          error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '参数非法' },
        },
        400,
      );
    }

    const now = new Date().toISOString();
    const id = createEntityId(ID_PREFIXES.project);
    deps.db
      .insert(projects)
      .values({
        id,
        title: parsed.data.title,
        aspectRatio: parsed.data.aspectRatio,
        visualStylePreset: parsed.data.visualStylePreset,
        storyBibleJson: JSON.stringify(parsed.data.storyBible),
        isSample: parsed.data.isSample,
        revision: 0,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const created = deps.db.select().from(projects).where(eq(projects.id, id)).get()!;
    const record = toProjectRecord(created);
    deps.sseHub.publish(
      {
        type: 'entity.updated',
        projectId: record.id,
        entityType: 'project',
        entityId: record.id,
        operation: 'created',
        revision: record.revision,
        patch: record,
      },
      record.id,
    );
    return c.json({ ok: true, data: record }, 201);
  });

  router.patch('/:id', async (c) => {
    const projectId = c.req.param('id');
    const body = (await c.req.json()) as Record<string, unknown>;
    const { receipt, output } = await deps.commandDispatcher.dispatch(
      'project.update',
      { ...body, projectId },
      {
        actor: 'user',
        projectId,
        expectedRevision:
          typeof body['expectedRevision'] === 'number' ? body['expectedRevision'] : undefined,
        dirtyEntityIds: Array.isArray(body['dirtyEntityIds'])
          ? (body['dirtyEntityIds'] as string[])
          : [],
      },
    );
    return c.json({ ok: true, data: { receipt, project: output ?? null } });
  });

  router.delete('/:id', async (c) => {
    const id = c.req.param('id');
    const row = deps.db.select().from(projects).where(eq(projects.id, id)).get();
    if (!row) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标剧目不存在。' } }, 404);
    }

    // 删剧目前先中止并清理该项目全部总导演活跃会话，随后删库级联并彻底清除磁盘 JSONL 目录
    await deps.directorRegistry.cleanupProjectSessions(id, () => {
      deps.db.delete(projects).where(eq(projects.id, id)).run();
    });
    deps.sseHub.publish(
      {
        type: 'entity.updated',
        projectId: id,
        entityType: 'project',
        entityId: id,
        operation: 'deleted',
      },
      id,
    );
    return c.json({ ok: true, data: { id, deleted: true } });
  });

  return router;
}
