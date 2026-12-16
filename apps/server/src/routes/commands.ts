import { desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { proposedDiffs } from '../db/schema/foundation.js';
import { CommandExecutionError } from '../engine/command-dispatcher.js';
import type { CutDeskAppDeps } from './types.js';

/** 创建统一命令执行、Undo/Redo 与三端工具契约自检路由 */
export function createCommandsRoutes(deps: CutDeskAppDeps): Hono {
  const router = new Hono();

  router.get('/', (c) => {
    return c.json({
      ok: true,
      data: {
        rest: deps.toolExporter.exportRestCommands(),
        piTools: deps.toolExporter.exportPiTools(),
        mcpTools: deps.toolExporter.exportMcpTools(),
      },
    });
  });

  router.get('/history', (c) => {
    const projectId = c.req.query('projectId')?.trim();
    if (!projectId) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: '缺少 projectId 查询参数。' } },
        400,
      );
    }
    const rows = deps.commandDispatcher.listHistory(projectId);
    return c.json({ ok: true, data: rows });
  });

  router.get('/diffs', (c) => {
    const projectId = c.req.query('projectId')?.trim();
    const rows = projectId
      ? deps.db
          .select()
          .from(proposedDiffs)
          .where(eq(proposedDiffs.projectId, projectId))
          .orderBy(desc(proposedDiffs.createdAt))
          .all()
      : deps.db.select().from(proposedDiffs).orderBy(desc(proposedDiffs.createdAt)).limit(50).all();

    return c.json({
      ok: true,
      data: rows.map((r) => ({
        id: r.id,
        projectId: r.projectId,
        directorSessionId: r.directorSessionId,
        entityType: r.entityType,
        entityId: r.entityId,
        baseRevision: r.baseRevision,
        beforePayload: JSON.parse(r.beforePayloadJson),
        proposedPayload: JSON.parse(r.proposedPayloadJson),
        rationale: r.rationale,
        status: r.status,
        createdAt: r.createdAt,
      })),
    });
  });

  // 采纳脏草稿/版本并发冲突建议卡：经 CommandDispatcher 正式落库并记入 Undo 栈
  router.post('/diffs/:id/accept', async (c) => {
    const diffId = c.req.param('id');
    const row = deps.db.select().from(proposedDiffs).where(eq(proposedDiffs.id, diffId)).get();
    if (!row) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标建议卡不存在。' } }, 404);
    }
    if (row.status !== 'pending') {
      return c.json({ ok: false, error: { code: 'CONFLICT', message: `建议卡状态已为 "${row.status}"，不可重复采纳。` } }, 409);
    }

    const payload = JSON.parse(row.proposedPayloadJson) as Record<string, unknown>;
    let commandType: string;
    let input: Record<string, unknown>;
    if (row.entityType === 'project') {
      commandType = 'project.update';
      input = { projectId: row.entityId, ...payload };
    } else if (row.entityType === 'episode') {
      commandType = 'episode.update_script';
      input = { episodeId: row.entityId, ...payload };
    } else if (row.entityType === 'asset') {
      commandType = 'asset.update';
      input = { assetId: row.entityId, ...payload };
    } else if (row.entityType === 'shot') {
      commandType = 'shot.update';
      input = { shotId: row.entityId, ...payload };
    } else {
      return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: `不支持采纳实体类型 "${row.entityType}"。` } }, 400);
    }

    const result = await deps.commandDispatcher.dispatch(commandType, input, {
      actor: 'user',
      projectId: row.projectId,
      ...(row.directorSessionId ? { directorSessionId: row.directorSessionId } : {}),
      dirtyEntityIds: [],
    });

    deps.db.update(proposedDiffs).set({ status: 'accepted' }).where(eq(proposedDiffs.id, diffId)).run();
    deps.sseHub.publish(
      {
        type: 'entity.updated',
        projectId: row.projectId,
        entityType: 'proposed_diff',
        entityId: diffId,
        operation: 'patched',
        patch: { status: 'accepted', targetEntityId: row.entityId },
      },
      row.projectId,
    );
    return c.json({ ok: true, data: { id: diffId, status: 'accepted', result } });
  });

  // 拒绝建议卡：保留用户当前手稿
  router.post('/diffs/:id/reject', (c) => {
    const diffId = c.req.param('id');
    const row = deps.db.select().from(proposedDiffs).where(eq(proposedDiffs.id, diffId)).get();
    if (!row) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标建议卡不存在。' } }, 404);
    }
    if (row.status !== 'pending') {
      return c.json({ ok: false, error: { code: 'CONFLICT', message: `建议卡状态已为 "${row.status}"。` } }, 409);
    }
    deps.db.update(proposedDiffs).set({ status: 'rejected' }).where(eq(proposedDiffs.id, diffId)).run();
    deps.sseHub.publish(
      {
        type: 'entity.updated',
        projectId: row.projectId,
        entityType: 'proposed_diff',
        entityId: diffId,
        operation: 'patched',
        patch: { status: 'rejected', targetEntityId: row.entityId },
      },
      row.projectId,
    );
    return c.json({ ok: true, data: { id: diffId, status: 'rejected' } });
  });

  router.post('/:type', async (c) => {
    const commandType = c.req.param('type');
    const body = (await c.req.json()) as { input?: unknown; context?: unknown };
    try {
      const result = await deps.commandDispatcher.dispatch(commandType, body.input, body.context);
      return c.json({ ok: true, data: result });
    } catch (err) {
      if (err instanceof CommandExecutionError) {
        const status = err.code === 'NOT_FOUND' ? 404 : err.code === 'CONFLICT' ? 409 : 400;
        return c.json({ ok: false, error: { code: err.code, message: err.message } }, status);
      }
      throw err;
    }
  });

  router.post('/:id/undo', async (c) => {
    try {
      const res = await deps.commandDispatcher.undo(c.req.param('id'));
      return c.json({ ok: true, data: res });
    } catch (err) {
      if (err instanceof CommandExecutionError) {
        const status = err.code === 'NOT_FOUND' ? 404 : 409;
        return c.json({ ok: false, error: { code: err.code, message: err.message } }, status);
      }
      throw err;
    }
  });

  router.post('/:id/redo', async (c) => {
    try {
      const res = await deps.commandDispatcher.redo(c.req.param('id'));
      return c.json({ ok: true, data: res });
    } catch (err) {
      if (err instanceof CommandExecutionError) {
        const status = err.code === 'NOT_FOUND' ? 404 : 409;
        return c.json({ ok: false, error: { code: err.code, message: err.message } }, status);
      }
      throw err;
    }
  });

  return router;
}
