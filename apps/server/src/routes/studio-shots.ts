import { ProviderError } from '@cutdesk/providers';
import { ID_PREFIXES, PromptDialectSchema } from '@cutdesk/shared';
import { and, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { createEntityId } from '../db/client.js';
import { episodes, shots, takes } from '../db/schema/production.js';
import {
  auditEpisodeContinuity,
  compileShotDialectPreview,
} from '../engine/continuity-auditor.js';
import { toShotRecord } from './studio-graph.js';
import type { CutDeskAppDeps } from './types.js';

const SelectTakeBodySchema = z.object({
  modality: z.enum(['image', 'video', 'tts']),
  takeId: z.string().min(1),
});

const CompilePreviewBodySchema = z.object({
  modelId: z.string().min(1).optional(),
  dialectOverride: PromptDialectSchema.optional(),
});

const BatchGenerateShotsBodySchema = z.object({
  projectId: z.string().min(1),
  episodeId: z.string().min(1),
  shotIds: z.array(z.string().min(1)).min(1),
  kind: z.enum(['image', 'video', 'tts']),
  providerConfigId: z.string().min(1).optional(),
  modelId: z.string().min(1).optional(),
});

/** M1.4 分镜表 CRUD、多 Take 定版切换、Pre-Flight 一致性雷达、实时方言编译预览与批量生成派发路由 */
export function createStudioShotRoutes(deps: CutDeskAppDeps): Hono {
  const router = new Hono();

  router.post('/episodes/:episodeId/shots', async (c) => {
    const episodeId = c.req.param('episodeId');
    const ep = deps.db.select().from(episodes).where(eq(episodes.id, episodeId)).get();
    if (!ep) return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标剧集不存在。' } }, 404);

    const body = (await c.req.json()) as Record<string, unknown>;
    const { receipt, output } = await deps.commandDispatcher.dispatch(
      'shot.create',
      { ...body, episodeId },
      { actor: 'user', projectId: ep.projectId, episodeId, dirtyEntityIds: [] },
    );
    return c.json(
      { ok: true, data: { receipt, shot: toShotRecord(output as typeof shots.$inferSelect) } },
      201,
    );
  });

  router.patch('/shots/:shotId', async (c) => {
    const shotId = c.req.param('shotId');
    const existing = deps.db.select().from(shots).where(eq(shots.id, shotId)).get();
    if (!existing) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标分镜不存在。' } }, 404);
    }
    const ep = deps.db.select().from(episodes).where(eq(episodes.id, existing.episodeId)).get()!;
    const body = (await c.req.json()) as Record<string, unknown>;
    const { receipt, output } = await deps.commandDispatcher.dispatch(
      'shot.update',
      { ...body, shotId },
      {
        actor: 'user',
        projectId: ep.projectId,
        episodeId: ep.id,
        expectedRevision:
          typeof body['expectedRevision'] === 'number' ? body['expectedRevision'] : undefined,
        dirtyEntityIds: Array.isArray(body['dirtyEntityIds'])
          ? (body['dirtyEntityIds'] as string[])
          : [],
      },
    );
    return c.json({
      ok: true,
      data: { receipt, shot: output ? toShotRecord(output as typeof shots.$inferSelect) : null },
    });
  });

  router.delete('/shots/:shotId', async (c) => {
    const shotId = c.req.param('shotId');
    const existing = deps.db.select().from(shots).where(eq(shots.id, shotId)).get();
    if (!existing) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标分镜不存在。' } }, 404);
    }
    const ep = deps.db.select().from(episodes).where(eq(episodes.id, existing.episodeId)).get()!;
    const { receipt } = await deps.commandDispatcher.dispatch(
      'shot.delete',
      { shotId },
      { actor: 'user', projectId: ep.projectId, episodeId: ep.id, dirtyEntityIds: [] },
    );
    return c.json({ ok: true, data: { receipt, id: shotId, deleted: true } });
  });

  router.post('/shots/:shotId/select-take', async (c) => {
    const shotId = c.req.param('shotId');
    const existing = deps.db.select().from(shots).where(eq(shots.id, shotId)).get();
    if (!existing) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标分镜不存在。' } }, 404);
    }
    const parsed = SelectTakeBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '参数非法' } },
        400,
      );
    }
    const ep = deps.db.select().from(episodes).where(eq(episodes.id, existing.episodeId)).get()!;
    const { receipt, output } = await deps.commandDispatcher.dispatch(
      'shot.select_take',
      { shotId, ...parsed.data },
      { actor: 'user', projectId: ep.projectId, episodeId: ep.id, dirtyEntityIds: [] },
    );
    return c.json({ ok: true, data: { receipt, selection: output } });
  });

  router.post('/takes/:takeId/star', (c) => {
    const takeId = c.req.param('takeId');
    const row = deps.db.select().from(takes).where(eq(takes.id, takeId)).get();
    if (!row) return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标 Take 不存在。' } }, 404);
    const nextStar = !row.isStarred;
    deps.db.update(takes).set({ isStarred: nextStar }).where(eq(takes.id, takeId)).run();
    return c.json({ ok: true, data: { id: takeId, isStarred: nextStar } });
  });

  /** Pre-Flight 一致性雷达与分模态费用预估二合一检测 */
  router.get('/episodes/:episodeId/continuity-audit', (c) => {
    const episodeId = c.req.param('episodeId');
    const targetVideoModelId = c.req.query('modelId') ?? null;
    const rawKind = c.req.query('kind');
    const kind =
      rawKind === 'image' || rawKind === 'tts' || rawKind === 'video' ? rawKind : 'video';
    const rawShotIds = c.req.query('shotIds');
    const shotIds = rawShotIds
      ? rawShotIds
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    try {
      const result = auditEpisodeContinuity(deps.db, {
        episodeId,
        targetVideoModelId,
        shotIds,
        kind,
      });
      return c.json({ ok: true, data: result });
    } catch (err) {
      if (err instanceof ProviderError && err.code === 'NOT_FOUND') {
        return c.json({ ok: false, error: { code: 'NOT_FOUND', message: err.message } }, 404);
      }
      throw err;
    }
  });

  /** 实时编译单镜面向目标模型的方言提示词预览（与 video_generate 100% 同源） */
  router.post('/shots/:shotId/compile-preview', async (c) => {
    const shotId = c.req.param('shotId');
    const parsed = CompilePreviewBodySchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '参数非法' } },
        400,
      );
    }
    try {
      const compiled = compileShotDialectPreview(deps.db, deps.mediaIngest, {
        shotId,
        modelId: parsed.data.modelId,
        dialectOverride: parsed.data.dialectOverride,
      });
      return c.json({ ok: true, data: compiled });
    } catch (err) {
      if (err instanceof ProviderError && err.code === 'NOT_FOUND') {
        return c.json({ ok: false, error: { code: 'NOT_FOUND', message: err.message } }, 404);
      }
      throw err;
    }
  });

  /** 触发尾帧接首帧抽帧任务（递增 imageEpoch CAS + 完成后自动解除下游 stale_upstream 标脏） */
  router.post('/shots/:shotId/extract-tail-frame', (c) => {
    const shotId = c.req.param('shotId');
    const shot = deps.db.select().from(shots).where(eq(shots.id, shotId)).get();
    if (!shot) return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标分镜不存在。' } }, 404);
    const ep = deps.db.select().from(episodes).where(eq(episodes.id, shot.episodeId)).get()!;
    const nextEpoch = shot.imageEpoch + 1;
    deps.db
      .update(shots)
      .set({ imageEpoch: nextEpoch, updatedAt: new Date().toISOString() })
      .where(eq(shots.id, shot.id))
      .run();
    const job = deps.jobEngine.enqueue({
      projectId: ep.projectId,
      episodeId: ep.id,
      jobType: 'tail_frame_extract',
      initiator: 'user',
      targetEntityType: 'shot',
      targetEntityId: shot.id,
      expectedEpoch: nextEpoch,
      payload: { upstreamShotId: shot.tailFrameFromShotId },
    });
    return c.json({ ok: true, data: { job } }, 202);
  });

  /** 批量派发分镜首帧 / 视频 / 角色配音生成任务（校验归属 + 递增 CAS epoch + 归入同一 batchId） */
  router.post('/shots/batch-generate', async (c) => {
    const parsed = BatchGenerateShotsBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '参数非法' } },
        400,
      );
    }

    const { projectId, episodeId, shotIds, kind, providerConfigId, modelId } = parsed.data;
    const ep = deps.db
      .select()
      .from(episodes)
      .where(and(eq(episodes.id, episodeId), eq(episodes.projectId, projectId)))
      .get();
    if (!ep) {
      return c.json(
        { ok: false, error: { code: 'NOT_FOUND', message: '目标剧集不存在或不属于当前剧目。' } },
        404,
      );
    }

    const uniqueShotIds = Array.from(new Set(shotIds));
    const shotRows = deps.db
      .select()
      .from(shots)
      .where(and(eq(shots.episodeId, episodeId), inArray(shots.id, uniqueShotIds)))
      .all();
    if (shotRows.length !== uniqueShotIds.length) {
      return c.json(
        {
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: '部分分镜不存在或不属于目标剧集，拒绝跨集批量派发。',
          },
        },
        400,
      );
    }

    const batchId = createEntityId(ID_PREFIXES.batch);
    const now = new Date().toISOString();
    const jobs = [];

    for (const shot of shotRows) {
      if (kind === 'image') {
        const nextEpoch = shot.imageEpoch + 1;
        deps.db.update(shots).set({ imageEpoch: nextEpoch, updatedAt: now }).where(eq(shots.id, shot.id)).run();
        jobs.push(
          deps.jobEngine.enqueue({
            projectId,
            episodeId,
            batchId,
            jobType: 'image_generate',
            initiator: 'user',
            targetEntityType: 'shot',
            targetEntityId: shot.id,
            expectedEpoch: nextEpoch,
            providerConfigId: providerConfigId ?? null,
            modelId: modelId ?? null,
            payload: {
              slot: 'shot_first_frame',
              prompt: `${shot.shotSize}，${shot.spatialBlocking ? `${shot.spatialBlocking}，` : ''}${shot.visualPrompt}`,
            },
          }),
        );
      } else if (kind === 'video') {
        const nextEpoch = shot.videoEpoch + 1;
        deps.db.update(shots).set({ videoEpoch: nextEpoch, updatedAt: now }).where(eq(shots.id, shot.id)).run();
        jobs.push(
          deps.jobEngine.enqueue({
            projectId,
            episodeId,
            batchId,
            jobType: 'video_generate',
            initiator: 'user',
            targetEntityType: 'shot',
            targetEntityId: shot.id,
            expectedEpoch: nextEpoch,
            providerConfigId: providerConfigId ?? null,
            modelId: modelId ?? null,
            payload: {
              semanticPrompt: shot.spatialBlocking
                ? `${shot.spatialBlocking}。${shot.visualPrompt}`
                : shot.visualPrompt,
              durationSec: shot.durationSec,
            },
          }),
        );
      } else {
        const nextEpoch = shot.audioEpoch + 1;
        deps.db.update(shots).set({ audioEpoch: nextEpoch, updatedAt: now }).where(eq(shots.id, shot.id)).run();
        jobs.push(
          deps.jobEngine.enqueue({
            projectId,
            episodeId,
            batchId,
            jobType: 'tts_synthesize',
            initiator: 'user',
            targetEntityType: 'shot',
            targetEntityId: shot.id,
            expectedEpoch: nextEpoch,
            payload: { shotNo: shot.shotNo },
          }),
        );
      }
    }

    return c.json({ ok: true, data: { batchId, jobs } }, 202);
  });

  return router;
}
