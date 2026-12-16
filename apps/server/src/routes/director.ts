import {
  AutoHealGrantSchema,
  ClientUiBeaconSchema,
  ClientWorkspaceSnapshotUpsertSchema,
  DirectorAttachmentRefSchema,
  DirectorChoreographyAckSchema,
  ID_PREFIXES,
  prefixedIdSchema,
} from '@cutdesk/shared';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { resolveSessionScope, validateBeaconForSessionScope } from '../agent/scope-guard.js';
import { captureGlobalPerceivedWorkspaceState, capturePerceivedWorkspaceState } from '../agent/state-diff-pulse.js';
import { directorSessions } from '../db/schema/agent.js';
import { registerDirectorMediaRoutes } from './director-media-routes.js';
import { registerDirectorMemoryRoutes } from './director-memory-routes.js';
import type { CutDeskAppDeps } from './types.js';

const CreateSessionBodySchema = z.union([
  z.object({
    scope: z.literal('global'),
    projectId: z.null(),
    title: z.string().max(120).optional(),
  }),
  z.object({
    scope: z.literal('project'),
    projectId: prefixedIdSchema(ID_PREFIXES.project),
    title: z.string().max(120).optional(),
  }),
  // 兼容旧客户端仅传 projectId 的项目会话创建请求
  z.object({
    scope: z.undefined().optional(),
    projectId: prefixedIdSchema(ID_PREFIXES.project),
    title: z.string().max(120).optional(),
  }),
]);

const RenameSessionBodySchema = z.object({ title: z.string().trim().min(1).max(120) });

const SendMessageBodySchema = z.object({
  text: z.string().trim().min(1).max(16_000),
  mode: z.enum(['steer', 'follow_up']).optional(),
  beacon: ClientUiBeaconSchema.optional(),
  waitForTurn: z.boolean().optional(),
  attachments: z.array(DirectorAttachmentRefSchema).max(4).optional(),
});

const ResolveApprovalBodySchema = z.object({
  approved: z.boolean(),
  selectedItemIds: z.array(z.string().min(1)).optional(),
  allowAutoHealOnce: AutoHealGrantSchema.partial().optional(),
});

const ForkSessionBodySchema = z.object({
  fromTurnIndex: z.number().int().min(0),
  title: z.string().max(120).optional(),
});

/** 总导演会话、窗口隔离信标、审批放行、长期记忆、制片任务板与技能热覆盖路由 */
export function createDirectorRoutes(deps: CutDeskAppDeps): Hono {
  const router = new Hono();

  router.get('/sessions', (c) => {
    const scopeParam = c.req.query('scope')?.trim();
    const projectId = c.req.query('projectId')?.trim();
    const rawLimit = Number(c.req.query('limit'));
    const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 200) : 50;

    if (scopeParam === 'global') {
      return c.json({ ok: true, data: deps.directorRegistry.listSessionsByScope({ scope: 'global', limit }) });
    }
    if (scopeParam === 'project') {
      if (!projectId) {
        return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: 'scope=project 必须提供 projectId 参数。' } }, 400);
      }
      return c.json({ ok: true, data: deps.directorRegistry.listSessionsByScope({ scope: 'project', projectId }) });
    }
    if (scopeParam === 'all') {
      return c.json({ ok: true, data: deps.directorRegistry.listSessionsByScope({ scope: 'all', limit }) });
    }
    if (scopeParam) {
      return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: `不支持的 scope 参数 "${scopeParam}"。` } }, 400);
    }
    if (projectId) {
      return c.json({ ok: true, data: deps.directorRegistry.listSessions(projectId) });
    }
    return c.json({ ok: true, data: deps.directorRegistry.listAllSessions(limit) });
  });

  router.post('/sessions', async (c) => {
    const parsed = CreateSessionBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '会话创建入参不合法' } },
        400,
      );
    }
    const input =
      parsed.data.scope === 'global'
        ? { scope: 'global' as const, projectId: null, ...(parsed.data.title ? { title: parsed.data.title } : {}) }
        : { scope: 'project' as const, projectId: parsed.data.projectId, ...(parsed.data.title ? { title: parsed.data.title } : {}) };
    const detail = deps.directorRegistry.createSession(input);
    return c.json({ ok: true, data: detail }, 201);
  });

  router.get('/sessions/:sessionId', (c) =>
    c.json({ ok: true, data: deps.directorRegistry.getSessionDetail(c.req.param('sessionId')) }),
  );

  router.patch('/sessions/:sessionId', async (c) => {
    const parsed = RenameSessionBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '会话标题不合法' } }, 400);
    }
    return c.json({ ok: true, data: deps.directorRegistry.renameSession(c.req.param('sessionId'), parsed.data.title) });
  });

  router.delete('/sessions/:sessionId', async (c) => {
    await deps.directorRegistry.deleteSession(c.req.param('sessionId'));
    return c.json({ ok: true, data: { deleted: true } });
  });

  router.post('/sessions/:sessionId/fork', async (c) => {
    const parsed = ForkSessionBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '分支参数非法' } }, 400);
    }
    const forked = await deps.directorRegistry.forkSession(
      c.req.param('sessionId'),
      parsed.data.fromTurnIndex,
      parsed.data.title,
    );
    return c.json({ ok: true, data: forked }, 201);
  });

  router.post('/sessions/:sessionId/messages', async (c) => {
    const parsed = SendMessageBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '消息格式不合法' } }, 400);
    }
    const sessionId = c.req.param('sessionId');
    const row = deps.db.select({ projectId: directorSessions.projectId }).from(directorSessions).where(eq(directorSessions.id, sessionId)).get();
    if (!row) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: `总导演会话 "${sessionId}" 不存在。` } }, 404);
    }
    if (parsed.data.beacon) {
      const check = validateBeaconForSessionScope(resolveSessionScope(row), parsed.data.beacon);
      if (!check.ok) {
        return c.json({ ok: false, error: { code: 'CONFLICT', message: check.message } }, 409);
      }
    }
    const res = await deps.directorRegistry.sendMessage(sessionId, parsed.data.text, {
      beacon: parsed.data.beacon,
      mode: parsed.data.mode,
      waitForTurn: parsed.data.waitForTurn,
      attachments: parsed.data.attachments,
    });
    return c.json({ ok: true, data: res });
  });

  router.post('/sessions/:sessionId/approve', async (c) => {
    const parsed = ResolveApprovalBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '审批参数不合法' } }, 400);
    }
    const detail = await deps.directorRegistry.resolveApproval(c.req.param('sessionId'), parsed.data);
    return c.json({ ok: true, data: detail });
  });

  router.post('/sessions/:sessionId/abort', (c) =>
    c.json({ ok: true, data: deps.directorRegistry.abortSession(c.req.param('sessionId')) }),
  );

  // 窗口隔离 UI 焦点信标上报（支持无项目全局稳定身份；未知会话不写缓存，过期 seq 丢弃）
  router.post('/beacon', async (c) => {
    const body = (await c.req.json()) as {
      sessionId?: string | null;
      projectId?: string | null;
      beacon?: unknown;
    };
    const parsed = ClientUiBeaconSchema.safeParse(body.beacon);
    if (!parsed.success) {
      return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '信标格式非法' } }, 400);
    }
    const projectId = body.projectId ?? parsed.data.activeIds.projectId ?? null;
    if (body.projectId && parsed.data.activeIds.projectId && parsed.data.activeIds.projectId !== body.projectId) {
      return c.json({ ok: false, error: { code: 'CONFLICT', message: '信标项目参数与页面活跃项目不一致。' } }, 409);
    }
    if (body.sessionId) {
      const row = deps.db
        .select({ projectId: directorSessions.projectId })
        .from(directorSessions)
        .where(eq(directorSessions.id, body.sessionId))
        .get();
      if (!row) {
        return c.json({ ok: false, error: { code: 'NOT_FOUND', message: `总导演会话 "${body.sessionId}" 不存在，拒绝写入信标缓存。` } }, 404);
      }
      const check = validateBeaconForSessionScope(resolveSessionScope(row), parsed.data);
      if (!check.ok) {
        return c.json({ ok: false, error: { code: 'CONFLICT', message: check.message } }, 409);
      }
    }
    const outcome = deps.directorRegistry.updateUiBeacon({
      sessionId: body.sessionId ?? null,
      projectId,
      beacon: parsed.data,
    });
    return c.json({ ok: true, data: { receivedAt: new Date().toISOString(), accepted: outcome.accepted, ...(outcome.reason ? { reason: outcome.reason } : {}) } });
  });

  // 单窗口纯内存工作区临时快照上报（零 SQLite 写盘、零原文日志、10 分钟 TTL 自动回收）
  router.post('/workspace-snapshot', async (c) => {
    const parsed = ClientWorkspaceSnapshotUpsertSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '工作区快照格式非法' } },
        400,
      );
    }
    const entry = deps.workspaceSnapshotCache?.upsertSnapshot(parsed.data);
    return c.json({
      ok: true,
      data: {
        receivedAt: new Date().toISOString(),
        writerRevision: entry?.writer?.revision ?? null,
        viralReportVersion: entry?.viral?.reportVersion ?? null,
      },
    });
  });

  // 前端执行协同编排动作后的真实渲染态回执（核对在途记录、会话、窗口与工作区版本）
  router.post('/choreography-ack', async (c) => {
    const raw = (await c.req.json()) as Record<string, unknown>;
    const parsed = DirectorChoreographyAckSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '编排回执格式非法' } }, 400);
    }
    const ack = parsed.data;
    const resolution = deps.choreographyAckBus
      ? deps.choreographyAckBus.resolveAck(ack)
      : { matched: false as const };

    if (resolution.matched) {
      const targetSessionId = resolution.sessionId ?? ack.sessionId ?? null;
      const targetClientId = resolution.clientInstanceId ?? ack.clientInstanceId ?? null;
      let targetProjectId = resolution.projectId ?? null;
      if (!targetProjectId && targetSessionId) {
        const sess = deps.db.select({ projectId: directorSessions.projectId }).from(directorSessions).where(eq(directorSessions.id, targetSessionId)).get();
        if (sess) targetProjectId = sess.projectId;
      }
      deps.uiStateCache.patchWindowStateFromAck({
        sessionId: targetSessionId,
        projectId: targetProjectId,
        clientInstanceId: targetClientId,
        actualState: ack.actualState,
      });
    }

    return c.json({ ok: true, data: { accepted: true, matched: resolution.matched } });
  });

  // 实时查看当前全态雷达基线快照（支持全局 scope=global 或指定 projectId，按会话及窗口取值）
  router.get('/state-radar', (c) => {
    const scopeParam = c.req.query('scope')?.trim();
    const projectId = c.req.query('projectId')?.trim() || null;
    const sessionId = c.req.query('sessionId')?.trim() || null;
    const clientInstanceId = c.req.query('clientInstanceId')?.trim() || null;

    if (scopeParam === 'global') {
      const win = deps.uiStateCache.getWindowState({ sessionId, projectId: null, clientInstanceId });
      const snap = captureGlobalPerceivedWorkspaceState(deps.db, {
        beacon: win.beacon,
        seq: 1,
        clientInstanceId: win.clientInstanceId,
        windowOnline: win.online,
      });
      return c.json({ ok: true, data: snap.baseline });
    }
    if (!projectId) {
      return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: '缺少 projectId 参数（全局雷达请传 scope=global）。' } }, 400);
    }
    const win = deps.uiStateCache.getWindowState({ sessionId, projectId, clientInstanceId });
    const snap = capturePerceivedWorkspaceState(deps.db, {
      projectId,
      beacon: win.beacon,
      seq: 1,
      clientInstanceId: win.clientInstanceId,
      windowOnline: win.online,
    });
    return c.json({ ok: true, data: snap.baseline });
  });

  registerDirectorMemoryRoutes(router, deps);
  registerDirectorMediaRoutes(router, deps);

  return router;
}
