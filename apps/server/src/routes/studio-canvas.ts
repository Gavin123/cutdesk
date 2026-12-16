import { asc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { canvasEdges, canvasNodes } from '../db/schema/agent.js';
import { modalityDefaults, providerConfigs } from '../db/schema/foundation.js';
import { episodes, shots, takes } from '../db/schema/production.js';
import { CommandExecutionError } from '../engine/command-dispatcher.js';
import { toCanvasEdgeRecord, toCanvasNodeRecord } from '../engine/commands/canvas-commands.js';
import {
  CANVAS_SYNC_PROJECTIONS_COMMAND,
  type SyncCanvasProjectionsOutput,
} from '../engine/commands/canvas-sync-command.js';
import type { CutDeskAppDeps } from './types.js';

const GenerateFreeformBodySchema = z.object({
  prompt: z.string().trim().min(1).max(4000).optional(),
  providerConfigIds: z.array(z.string().min(1)).max(4).optional(),
  modelId: z.string().trim().min(1).optional(),
});

/** 无限画布单源双视图路由（节点投影自动排布、自由节点多模型扇出与一键晋升 Take） */
export function createStudioCanvasRoutes(deps: CutDeskAppDeps): Hono {
  const router = new Hono();

  router.get('/projects/:projectId/canvas', (c) => {
    const projectId = c.req.param('projectId');
    const episodeId = c.req.query('episodeId')?.trim() || null;

    const allNodes = deps.db.select().from(canvasNodes).where(eq(canvasNodes.projectId, projectId)).all();
    const filteredNodes = episodeId
      ? allNodes.filter((n) => n.episodeId === null || n.episodeId === episodeId)
      : allNodes;

    const allEdges = deps.db.select().from(canvasEdges).where(eq(canvasEdges.projectId, projectId)).all();
    const nodeIds = new Set(filteredNodes.map((n) => n.id));
    const filteredEdges = allEdges.filter(
      (e) => nodeIds.has(e.sourceNodeId) && nodeIds.has(e.targetNodeId),
    );

    const freeformTakeMap: Record<string, Array<{ id: string; mediaFileId: string; modelId: string | null; versionNo: number }>> = {};
    for (const node of filteredNodes) {
      if (node.nodeKind !== 'freeform') continue;
      const rows = deps.db.select().from(takes).where(eq(takes.ownerId, node.id)).all();
      freeformTakeMap[node.id] = rows.map((t) => ({
        id: t.id,
        mediaFileId: t.mediaFileId,
        modelId: t.modelId,
        versionNo: t.versionNo,
      }));
    }

    return c.json({
      ok: true,
      data: {
        nodes: filteredNodes.map(toCanvasNodeRecord),
        edges: filteredEdges.map(toCanvasEdgeRecord),
        freeformTakesByNodeId: freeformTakeMap,
      },
    });
  });

  // 为当前集尚未建立坐标投影的资产与分镜补建实体投影节点（经内部同步事务命令与总导演工具同源）
  router.post('/projects/:projectId/canvas/sync-projections', async (c) => {
    const projectId = c.req.param('projectId');
    const body = (await c.req.json().catch(() => ({}))) as { episodeId?: string };
    const epId =
      body.episodeId?.trim() ||
      deps.db
        .select()
        .from(episodes)
        .where(eq(episodes.projectId, projectId))
        .orderBy(asc(episodes.episodeNo))
        .limit(1)
        .get()?.id ||
      null;

    try {
      const { output } = deps.commandDispatcher.dispatchInternalSync<SyncCanvasProjectionsOutput>(
        CANVAS_SYNC_PROJECTIONS_COMMAND,
        { projectId, episodeId: epId },
        { actor: 'user', projectId, ...(epId ? { episodeId: epId } : {}), dirtyEntityIds: [] },
      );
      return c.json({ ok: true, data: { createdCount: output.createdCount, created: output.created } });
    } catch (err) {
      if (err instanceof CommandExecutionError) {
        return c.json({ ok: false, error: { code: err.code, message: err.message } }, 400);
      }
      throw err;
    }
  });

  router.post('/projects/:projectId/canvas/nodes', async (c) => {
    const projectId = c.req.param('projectId');
    const body = (await c.req.json()) as Record<string, unknown>;
    const result = await deps.commandDispatcher.dispatch(
      'canvas.node_upsert',
      { ...body, projectId },
      { actor: 'user', projectId, dirtyEntityIds: [] },
    );
    return c.json({ ok: true, data: result }, 201);
  });

  router.patch('/canvas/nodes/:nodeId', async (c) => {
    const nodeId = c.req.param('nodeId');
    const existing = deps.db.select().from(canvasNodes).where(eq(canvasNodes.id, nodeId)).get();
    if (!existing) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标画布节点不存在。' } }, 404);
    }
    const body = (await c.req.json()) as Record<string, unknown>;
    const isMoveOnly =
      body['freeformPayload'] === undefined &&
      body['x'] !== undefined &&
      body['y'] !== undefined;
    const result = isMoveOnly
      ? await deps.commandDispatcher.dispatch(
          'canvas.node_move',
          { ...body, nodeId },
          { actor: 'user', projectId: existing.projectId, dirtyEntityIds: [] },
        )
      : await deps.commandDispatcher.dispatch(
          'canvas.node_upsert',
          {
            x: existing.x,
            y: existing.y,
            width: existing.width,
            collapsed: existing.collapsed,
            ...body,
            // 锁定归属与节点类型不可被请求体篡改
            nodeId,
            projectId: existing.projectId,
            episodeId: existing.episodeId,
            nodeKind: existing.nodeKind,
          },
          { actor: 'user', projectId: existing.projectId, dirtyEntityIds: [] },
        );
    return c.json({ ok: true, data: result });
  });

  router.delete('/canvas/nodes/:nodeId', async (c) => {
    const nodeId = c.req.param('nodeId');
    const existing = deps.db.select().from(canvasNodes).where(eq(canvasNodes.id, nodeId)).get();
    if (!existing) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标画布节点不存在。' } }, 404);
    }
    const result = await deps.commandDispatcher.dispatch(
      'canvas.node_delete',
      { nodeId },
      { actor: 'user', projectId: existing.projectId, dirtyEntityIds: [] },
    );
    return c.json({ ok: true, data: result });
  });

  router.post('/projects/:projectId/canvas/edges', async (c) => {
    const projectId = c.req.param('projectId');
    const body = (await c.req.json()) as Record<string, unknown>;
    const result = await deps.commandDispatcher.dispatch(
      'canvas.edge_upsert',
      { ...body, projectId },
      { actor: 'user', projectId, dirtyEntityIds: [] },
    );
    return c.json({ ok: true, data: result }, 201);
  });

  router.delete('/canvas/edges/:edgeId', async (c) => {
    const edgeId = c.req.param('edgeId');
    const existing = deps.db.select().from(canvasEdges).where(eq(canvasEdges.id, edgeId)).get();
    if (!existing) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标画布连线不存在。' } }, 404);
    }
    const result = await deps.commandDispatcher.dispatch(
      'canvas.edge_delete',
      { edgeId },
      { actor: 'user', projectId: existing.projectId, dirtyEntityIds: [] },
    );
    return c.json({ ok: true, data: result });
  });

  // 自由试验节点多模型扇出出图（结果写入 takes[ownerType='canvas_node']，可一键晋升为正式分镜）
  router.post('/canvas/nodes/:nodeId/generate', async (c) => {
    const nodeId = c.req.param('nodeId');
    const node = deps.db.select().from(canvasNodes).where(eq(canvasNodes.id, nodeId)).get();
    if (!node || node.nodeKind !== 'freeform') {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标自由试验节点不存在。' } }, 404);
    }
    const parsed = GenerateFreeformBodySchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '参数不合法' } }, 400);
    }
    const payload = node.freeformPayloadJson
      ? (JSON.parse(node.freeformPayloadJson) as { prompt?: string; modelId?: string | null })
      : {};
    const prompt = (parsed.data.prompt ?? payload.prompt ?? '').trim();
    if (!prompt) {
      return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: '自由节点缺少提示词 prompt。' } }, 400);
    }

    const providerIds = parsed.data.providerConfigIds ?? [];
    const targets: Array<{ configId: string; modelId?: string }> = [];
    if (providerIds.length > 0) {
      for (const cid of providerIds) {
        const cfg = deps.db.select().from(providerConfigs).where(eq(providerConfigs.id, cid)).get();
        if (!cfg) {
          return c.json(
            { ok: false, error: { code: 'VALIDATION_ERROR', message: `指定的图像渠道 "${cid}" 不存在，已拒绝派发。` } },
            400,
          );
        }
        if (!cfg.enabled) {
          return c.json(
            { ok: false, error: { code: 'VALIDATION_ERROR', message: `图像渠道「${cfg.name}」已被停用，请启用或取消勾选后重试。` } },
            400,
          );
        }
        if (cfg.modality !== 'image') {
          return c.json(
            { ok: false, error: { code: 'VALIDATION_ERROR', message: `渠道「${cfg.name}」属于 ${cfg.modality} 模态而非图像渠道，拒绝混用。` } },
            400,
          );
        }
        targets.push({ configId: cfg.id, modelId: parsed.data.modelId ?? cfg.defaultModel ?? undefined });
      }
    } else {
      const def = deps.db.select().from(modalityDefaults).where(eq(modalityDefaults.modality, 'image')).get();
      if (!def) {
        return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: '尚未绑定默认图像渠道。' } }, 400);
      }
      const cfg = deps.db.select().from(providerConfigs).where(eq(providerConfigs.id, def.providerConfigId)).get();
      if (!cfg || !cfg.enabled) {
        return c.json(
          { ok: false, error: { code: 'VALIDATION_ERROR', message: '默认图像渠道不存在或已被停用，无法生成预览。' } },
          400,
        );
      }
      targets.push({ configId: def.providerConfigId, modelId: parsed.data.modelId ?? def.modelId });
    }

    const createdJobs = targets.map((t) =>
      deps.jobEngine.enqueue({
        projectId: node.projectId,
        episodeId: node.episodeId ?? undefined,
        jobType: 'image_generate',
        initiator: 'user',
        targetEntityType: 'canvas_node',
        targetEntityId: node.id,
        providerConfigId: t.configId,
        modelId: t.modelId,
        payload: { slot: 'canvas_freeform', prompt },
      }),
    );

    return c.json({ ok: true, data: { jobs: createdJobs } }, 202);
  });

  // 一键晋升自由试验节点 Take 为正式分镜 Take
  router.post('/canvas/promote-take', async (c) => {
    const body = (await c.req.json()) as { sourceTakeId?: string; targetShotId?: string };
    const targetShot = body.targetShotId
      ? deps.db.select().from(shots).where(eq(shots.id, body.targetShotId)).get()
      : undefined;
    if (!targetShot) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标分镜不存在。' } }, 404);
    }
    const ep = deps.db.select().from(episodes).where(eq(episodes.id, targetShot.episodeId)).get();
    if (!ep) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标分镜所属剧集不存在。' } }, 404);
    }
    const result = await deps.commandDispatcher.dispatch(
      'canvas.promote_take_to_shot',
      { sourceTakeId: body.sourceTakeId, targetShotId: body.targetShotId },
      { actor: 'user', projectId: ep.projectId, episodeId: ep.id, dirtyEntityIds: [] },
    );
    return c.json({ ok: true, data: result });
  });

  return router;
}
