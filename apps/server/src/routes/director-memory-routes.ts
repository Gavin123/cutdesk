import {
  DirectorMemoryCategorySchema,
  ID_PREFIXES,
  ProductionChecklistItemSchema,
} from '@cutdesk/shared';
import { SkillOverlayLoader } from '@cutdesk/skills';
import { desc, eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { z } from 'zod';
import { readLatestProjectChecklist, upsertProjectChecklist } from '../agent/director-checklist-tools.js';
import { publishProjectMemoriesUpdated } from '../agent/memory-diff.js';
import { createEntityId } from '../db/client.js';
import { directorMemories } from '../db/schema/agent.js';
import type { CutDeskAppDeps } from './types.js';

const CreateMemoryBodySchema = z.object({
  projectId: z.string().min(1),
  category: DirectorMemoryCategorySchema.default('world_rule'),
  content: z.string().trim().min(1).max(600),
});

const UpdateMemoryBodySchema = z.object({
  category: DirectorMemoryCategorySchema.optional(),
  content: z.string().trim().min(1).max(600).optional(),
  enabled: z.boolean().optional(),
});

const UpdateChecklistBodySchema = z.object({
  projectId: z.string().min(1),
  episodeId: z.string().nullable().optional(),
  directorSessionId: z.string().nullable().optional(),
  items: z.array(ProductionChecklistItemSchema),
});

/** 注册项目专属长期记忆、制片任务板与技能目录路由 */
export function registerDirectorMemoryRoutes(router: Hono, deps: CutDeskAppDeps): void {
  router.get('/memories', (c) => {
    const projectId = c.req.query('projectId')?.trim();
    if (!projectId) {
      return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: '缺少 projectId 参数。' } }, 400);
    }
    const rows = deps.db
      .select()
      .from(directorMemories)
      .where(eq(directorMemories.projectId, projectId))
      .orderBy(desc(directorMemories.updatedAt))
      .all();
    return c.json({ ok: true, data: rows });
  });

  router.post('/memories', async (c) => {
    const parsed = CreateMemoryBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '记忆参数非法' } }, 400);
    }
    const now = new Date().toISOString();
    const id = createEntityId(ID_PREFIXES.directorMemory);
    deps.db.insert(directorMemories).values({
      id, projectId: parsed.data.projectId, category: parsed.data.category, content: parsed.data.content,
      source: 'user', enabled: true, createdAt: now, updatedAt: now,
    }).run();
    const row = deps.db.select().from(directorMemories).where(eq(directorMemories.id, id)).get();
    publishProjectMemoriesUpdated(deps.db, deps.sseHub, parsed.data.projectId);
    return c.json({ ok: true, data: row }, 201);
  });

  router.patch('/memories/:memoryId', async (c) => {
    const memoryId = c.req.param('memoryId');
    const existing = deps.db.select().from(directorMemories).where(eq(directorMemories.id, memoryId)).get();
    if (!existing) return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标长期记忆不存在。' } }, 404);
    const parsed = UpdateMemoryBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '更新参数非法' } }, 400);
    }
    deps.db.update(directorMemories).set({
      ...(parsed.data.category ? { category: parsed.data.category } : {}),
      ...(parsed.data.content ? { content: parsed.data.content } : {}),
      ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
      updatedAt: new Date().toISOString(),
    }).where(eq(directorMemories.id, memoryId)).run();
    const updated = deps.db.select().from(directorMemories).where(eq(directorMemories.id, memoryId)).get();
    publishProjectMemoriesUpdated(deps.db, deps.sseHub, existing.projectId);
    return c.json({ ok: true, data: updated });
  });

  router.delete('/memories/:memoryId', (c) => {
    const memoryId = c.req.param('memoryId');
    const row = deps.db.select().from(directorMemories).where(eq(directorMemories.id, memoryId)).get();
    deps.db.delete(directorMemories).where(eq(directorMemories.id, memoryId)).run();
    if (row) publishProjectMemoriesUpdated(deps.db, deps.sseHub, row.projectId);
    return c.json({ ok: true, data: { deleted: true } });
  });

  router.get('/checklist', (c) => {
    const projectId = c.req.query('projectId')?.trim();
    if (!projectId) {
      return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: '缺少 projectId 参数。' } }, 400);
    }
    return c.json({ ok: true, data: readLatestProjectChecklist(deps.db, projectId) });
  });

  router.put('/checklist', async (c) => {
    const parsed = UpdateChecklistBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '任务板参数非法' } }, 400);
    }
    const checklist = upsertProjectChecklist(deps.db, deps.sseHub, {
      projectId: parsed.data.projectId,
      ...(parsed.data.episodeId !== undefined ? { episodeId: parsed.data.episodeId } : {}),
      ...(parsed.data.directorSessionId !== undefined ? { directorSessionId: parsed.data.directorSessionId } : {}),
      items: parsed.data.items,
    });
    return c.json({ ok: true, data: checklist });
  });

  router.get('/skills', (c) => {
    const projectId = c.req.query('projectId')?.trim() || undefined;
    const loader = projectId ? new SkillOverlayLoader({ dataDir: deps.config.dataDir, projectId }) : deps.skillLoader;
    return c.json({ ok: true, data: loader.listSkillCatalogWithDiagnostics().items });
  });
}
