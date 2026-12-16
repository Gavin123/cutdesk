import { JobInitiatorSchema, JobTypeSchema } from '@cutdesk/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import type { CutDeskAppDeps } from './types.js';

const CreateJobBodySchema = z.object({
  projectId: z.string().min(1),
  episodeId: z.string().min(1).nullable().optional(),
  jobType: JobTypeSchema,
  initiator: JobInitiatorSchema.default('user'),
  directorSessionId: z.string().min(1).nullable().optional(),
  batchId: z.string().min(1).nullable().optional(),
  providerConfigId: z.string().min(1).nullable().optional(),
  modelId: z.string().min(1).nullable().optional(),
  expectedEpoch: z.number().int().nonnegative().nullable().optional(),
  payload: z.record(z.string(), z.unknown()).default({}),
  estimatedCostUsd: z.number().nonnegative().nullable().optional(),
});

/** 创建持久化异步任务查询、入队与实时取消路由 */
export function createJobsRoutes(deps: CutDeskAppDeps): Hono {
  const router = new Hono();

  router.get('/', (c) => {
    const projectId = c.req.query('projectId')?.trim() || undefined;
    const rawLimit = Number(c.req.query('limit') ?? 100);
    const safeLimit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.trunc(rawLimit))) : 100;
    return c.json({
      ok: true,
      data: deps.jobEngine.listJobs(projectId, safeLimit),
    });
  });

  router.get('/:id', (c) => {
    const job = deps.jobEngine.getJob(c.req.param('id'));
    if (!job) {
      return c.json({ ok: false, error: { code: 'JOB_NOT_FOUND', message: '指定任务不存在。' } }, 404);
    }
    return c.json({ ok: true, data: job });
  });

  router.post('/', async (c) => {
    const raw = await c.req.json();
    const parsed = CreateJobBodySchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        {
          ok: false,
          error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '任务参数非法' },
        },
        400,
      );
    }

    if (parsed.data.jobType === 'video_export' && 'bgmAbsPath' in parsed.data.payload) {
      return c.json(
        {
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: '安全策略禁止在任务载荷中传入本地原始路径 bgmAbsPath，请使用受控 bgmMediaId。',
          },
        },
        400,
      );
    }

    const created = deps.jobEngine.enqueue(parsed.data);
    return c.json({ ok: true, data: created }, 201);
  });

  router.post('/:id/cancel', async (c) => {
    const cancelled = await deps.jobEngine.cancelJob(c.req.param('id'));
    if (!cancelled) {
      return c.json({ ok: false, error: { code: 'JOB_NOT_FOUND', message: '指定任务不存在。' } }, 404);
    }
    return c.json({ ok: true, data: cancelled });
  });

  return router;
}
