import { SkillModeSchema } from '@cutdesk/shared';
import { SkillLoadError } from '@cutdesk/skills';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { PathTraversalError } from '../security/path-guard.js';
import {
  createCustomSkill,
  deleteOrResetSkill,
  deleteSkillReference,
  getSkillDetail,
  importSkillMarkdown,
  listManagedSkills,
  saveSkillMarkdown,
  saveSkillReference,
  setSkillEnabled,
  SkillManagerError,
} from '../skills/skill-manager.js';
import type { CutDeskAppDeps } from './types.js';

const WriteScopeSchema = z.enum(['user', 'project']);
const OptProjectId = z.string().trim().min(1).optional();

const CreateSkillBodySchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(60),
  mode: SkillModeSchema,
  summary: z.string().trim().min(10, '摘要至少需要 10 个字符').max(200, '摘要不可超过 200 个字符'),
  toolsets: z.array(z.string().trim().min(1)).default([]),
  bodyMarkdown: z.string().default(''),
  scope: WriteScopeSchema.default('user'),
  projectId: OptProjectId,
});

const ImportSkillBodySchema = z.object({
  rawMarkdown: z.string().min(1, 'SKILL.md 内容不能为空'),
  scope: WriteScopeSchema.default('user'),
  projectId: OptProjectId,
  overwrite: z.boolean().default(false),
});

const SaveSkillBodySchema = z.object({
  rawMarkdown: z.string().min(1, 'SKILL.md 内容不能为空'),
  scope: WriteScopeSchema.default('user'),
  projectId: OptProjectId,
});

const ToggleEnabledBodySchema = z.object({
  enabled: z.boolean(),
  projectId: OptProjectId,
});

const SaveReferenceBodySchema = z.object({
  refPath: z.string().trim().min(1),
  content: z.string(),
  scope: WriteScopeSchema.default('user'),
  projectId: OptProjectId,
});

const DeleteReferenceBodySchema = z.object({
  refPath: z.string().trim().min(1),
  scope: WriteScopeSchema.default('user'),
  projectId: OptProjectId,
});

function validationError(c: Context, message: string): Response {
  return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message } }, 400);
}

async function runSkillAction(c: Context, fn: () => Promise<Response> | Response): Promise<Response> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof SkillManagerError) {
      return c.json({ ok: false, error: { code: err.code, message: err.message } }, err.status);
    }
    if (err instanceof SkillLoadError) {
      const status = err.code === 'SKILL_NOT_FOUND' ? 404 : err.code === 'PATH_TRAVERSAL_BLOCKED' ? 403 : 400;
      return c.json({ ok: false, error: { code: err.code, message: err.message } }, status);
    }
    if (err instanceof PathTraversalError) {
      return c.json({ ok: false, error: { code: err.code, message: err.message } }, 403);
    }
    if (err instanceof SyntaxError) {
      return validationError(c, '请求体 JSON 格式不合法。');
    }
    throw err;
  }
}

/** 技能配置变更后驱逐空闲总导演 Actor 缓存，实现下轮对话 0 秒热生效（兼容单测未注入 registry 的轻量桩） */
function invalidateDirectorSkillsCache(deps: CutDeskAppDeps): void {
  deps.directorRegistry?.invalidateIdleActors();
}

/** 开放技能包全生命周期管理路由（列表、详情、覆盖编辑、新建、导入、启停与 L3 参考切片） */
export function createSkillsRoutes(deps: CutDeskAppDeps): Hono {
  const router = new Hono();

  router.get('/', (c) =>
    runSkillAction(c, () => {
      const projectId = c.req.query('projectId')?.trim() || undefined;
      return c.json({ ok: true, data: listManagedSkills(deps.db, deps.config.dataDir, projectId) });
    }),
  );

  router.post('/', (c) =>
    runSkillAction(c, async () => {
      const parsed = CreateSkillBodySchema.safeParse(await c.req.json());
      if (!parsed.success) return validationError(c, parsed.error.issues[0]?.message ?? '技能参数不合法');
      const data = createCustomSkill(deps.db, deps.config.dataDir, parsed.data);
      invalidateDirectorSkillsCache(deps);
      return c.json({ ok: true, data }, 201);
    }),
  );

  router.post('/import', (c) =>
    runSkillAction(c, async () => {
      const parsed = ImportSkillBodySchema.safeParse(await c.req.json());
      if (!parsed.success) return validationError(c, parsed.error.issues[0]?.message ?? '导入参数不合法');
      const data = importSkillMarkdown(deps.db, deps.config.dataDir, parsed.data);
      invalidateDirectorSkillsCache(deps);
      return c.json({ ok: true, data }, 201);
    }),
  );

  router.get('/:skillId', (c) =>
    runSkillAction(c, () => {
      const projectId = c.req.query('projectId')?.trim() || undefined;
      return c.json({ ok: true, data: getSkillDetail(deps.db, deps.config.dataDir, c.req.param('skillId'), projectId) });
    }),
  );

  router.put('/:skillId', (c) =>
    runSkillAction(c, async () => {
      const parsed = SaveSkillBodySchema.safeParse(await c.req.json());
      if (!parsed.success) return validationError(c, parsed.error.issues[0]?.message ?? '保存参数不合法');
      const data = saveSkillMarkdown(deps.db, deps.config.dataDir, { skillId: c.req.param('skillId'), ...parsed.data });
      invalidateDirectorSkillsCache(deps);
      return c.json({ ok: true, data });
    }),
  );

  router.put('/:skillId/enabled', (c) =>
    runSkillAction(c, async () => {
      const parsed = ToggleEnabledBodySchema.safeParse(await c.req.json());
      if (!parsed.success) return validationError(c, parsed.error.issues[0]?.message ?? '启停参数不合法');
      const data = setSkillEnabled(deps.db, deps.config.dataDir, c.req.param('skillId'), parsed.data.enabled, parsed.data.projectId);
      invalidateDirectorSkillsCache(deps);
      return c.json({ ok: true, data });
    }),
  );

  router.delete('/:skillId', (c) =>
    runSkillAction(c, () => {
      const parsedScope = WriteScopeSchema.safeParse(c.req.query('scope')?.trim() || 'user');
      if (!parsedScope.success) return validationError(c, 'scope 仅支持 user 或 project。');
      const projectId = c.req.query('projectId')?.trim() || undefined;
      const data = deleteOrResetSkill(deps.db, deps.config.dataDir, {
        skillId: c.req.param('skillId'),
        scope: parsedScope.data,
        projectId,
      });
      invalidateDirectorSkillsCache(deps);
      return c.json({ ok: true, data });
    }),
  );

  router.put('/:skillId/references', (c) =>
    runSkillAction(c, async () => {
      const parsed = SaveReferenceBodySchema.safeParse(await c.req.json());
      if (!parsed.success) return validationError(c, parsed.error.issues[0]?.message ?? '切片参数不合法');
      const data = saveSkillReference(deps.config.dataDir, { skillId: c.req.param('skillId'), ...parsed.data });
      invalidateDirectorSkillsCache(deps);
      return c.json({ ok: true, data });
    }),
  );

  router.delete('/:skillId/references', (c) =>
    runSkillAction(c, async () => {
      const rawText = await c.req.text();
      const rawPayload: unknown = rawText.trim()
        ? JSON.parse(rawText)
        : {
            refPath: c.req.query('refPath') ?? '',
            scope: c.req.query('scope') ?? 'user',
            ...(c.req.query('projectId') ? { projectId: c.req.query('projectId') } : {}),
          };
      const parsed = DeleteReferenceBodySchema.safeParse(rawPayload);
      if (!parsed.success) return validationError(c, parsed.error.issues[0]?.message ?? '删除切片参数不合法');
      const data = deleteSkillReference(deps.config.dataDir, { skillId: c.req.param('skillId'), ...parsed.data });
      invalidateDirectorSkillsCache(deps);
      return c.json({ ok: true, data });
    }),
  );

  return router;
}
