import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  modalityDefaults,
  projects,
  providerConfigs,
  systemSettings,
} from '../db/schema/index.js';
import { seedBuiltinSampleProject } from './onboarding-sample-seed.js';
import type { CutDeskAppDeps } from './types.js';

const ONBOARDING_SETTING_KEY = 'onboarding_state';
const TOURS_SEEN_SETTING_KEY = 'tours_seen';

const PutToursSeenSchema = z.object({
  toursSeen: z.array(z.string().trim().min(1).max(64)).max(64),
});

/** 读取已完成的实景引导页 ID 列表（默认返回空数组） */
function readToursSeen(deps: CutDeskAppDeps): string[] {
  const row = deps.db
    .select()
    .from(systemSettings)
    .where(eq(systemSettings.key, TOURS_SEEN_SETTING_KEY))
    .get();
  if (!row) return [];
  try {
    const parsed: unknown = JSON.parse(row.valueJson);
    if (!Array.isArray(parsed)) return [];
    const normalized = parsed
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter((item) => item.length > 0 && item.length <= 64);
    return Array.from(new Set(normalized)).slice(0, 64);
  } catch (err) {
    deps.logger.warn({ err }, '解析 tours_seen 配置失败，回退空列表');
    return [];
  }
}

/** 3 分钟开拍向导状态、实景指引持久化与演示样片载入路由 */
export function createOnboardingRoutes(deps: CutDeskAppDeps): Hono {
  const router = new Hono();

  router.get('/status', (c) => {
    const setting = deps.db
      .select()
      .from(systemSettings)
      .where(eq(systemSettings.key, ONBOARDING_SETTING_KEY))
      .get();
    const state = setting
      ? (JSON.parse(setting.valueJson) as { completed?: boolean; completedAt?: string })
      : {};

    const providerCount = deps.db.select({ id: providerConfigs.id }).from(providerConfigs).all().length;
    const defaultRouteCount = deps.db
      .select({ modality: modalityDefaults.modality })
      .from(modalityDefaults)
      .all().length;
    const sampleProject = deps.db
      .select({ id: projects.id, title: projects.title })
      .from(projects)
      .where(eq(projects.isSample, true))
      .get();

    return c.json({
      ok: true,
      data: {
        completed: Boolean(state.completed),
        completedAt: state.completedAt ?? null,
        providerCount,
        defaultRouteCount,
        sampleProjectId: sampleProject?.id ?? null,
        sampleProjectTitle: sampleProject?.title ?? null,
      },
    });
  });

  router.post('/complete', (c) => {
    const now = new Date().toISOString();
    const payload = { completed: true, completedAt: now };
    deps.db
      .insert(systemSettings)
      .values({ key: ONBOARDING_SETTING_KEY, valueJson: JSON.stringify(payload), updatedAt: now })
      .onConflictDoUpdate({
        target: systemSettings.key,
        set: { valueJson: JSON.stringify(payload), updatedAt: now },
      })
      .run();
    return c.json({ ok: true, data: payload });
  });

  /** 查询已完成实景页面指引的页面 ID 集合（跨桌面随机端口持久化） */
  router.get('/tours-seen', (c) => {
    return c.json({ ok: true, data: { toursSeen: readToursSeen(deps) } });
  });

  /** 持久化实景页面指引已完成记录（严格 Zod 校验并去重规范化） */
  router.put('/tours-seen', async (c) => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch (err) {
      deps.logger.debug({ err }, 'tours-seen 请求体 JSON 解析失败');
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: '请求体必须为合法 JSON 对象。' } },
        400,
      );
    }

    const parsed = PutToursSeenSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        {
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: parsed.error.issues[0]?.message ?? 'toursSeen 参数校验失败',
          },
        },
        400,
      );
    }

    const toursSeen = Array.from(new Set(parsed.data.toursSeen));
    const now = new Date().toISOString();
    deps.db
      .insert(systemSettings)
      .values({ key: TOURS_SEEN_SETTING_KEY, valueJson: JSON.stringify(toursSeen), updatedAt: now })
      .onConflictDoUpdate({
        target: systemSettings.key,
        set: { valueJson: JSON.stringify(toursSeen), updatedAt: now },
      })
      .run();

    return c.json({ ok: true, data: { toursSeen } });
  });

  /** 一键幂等载入内置可交互演示样片剧目《青云问剑（内置演示样片）》 */
  router.post('/load-sample', (c) => {
    const existingSample = deps.db
      .select()
      .from(projects)
      .where(eq(projects.isSample, true))
      .get();
    if (existingSample) {
      return c.json({
        ok: true,
        data: {
          projectId: existingSample.id,
          title: existingSample.title,
          alreadyExisted: true,
        },
      });
    }

    const seeded = seedBuiltinSampleProject(deps);
    return c.json({ ok: true, data: { ...seeded, alreadyExisted: false } }, 201);
  });

  return router;
}
