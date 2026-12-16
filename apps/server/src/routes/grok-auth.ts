import { ProviderError } from '@cutdesk/providers';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import {
  cancelGrokDeviceAuth,
  clearGrokVault,
  getGrokAccessToken,
  getGrokAuthStatus,
  importGrokAuthToVault,
  pollGrokDeviceAuth,
  redactGrokSecrets,
  startGrokDeviceAuth,
} from '../providers/grok-build-auth.js';
import { provisionGrokBuildChannels } from '../providers/grok-build-provision.js';
import type { CutDeskAppDeps } from './types.js';

const ImportLocalSchema = z.object({
  filePath: z.string().trim().min(1).optional(),
  verifyAndRefresh: z.boolean().optional(),
});

const ImportJsonSchema = z
  .object({
    rawJson: z.union([z.string().min(1), z.record(z.string(), z.unknown())]).optional(),
    authJson: z.union([z.string().min(1), z.record(z.string(), z.unknown())]).optional(),
    verifyAndRefresh: z.boolean().optional(),
  })
  .refine((d) => d.rawJson !== undefined || d.authJson !== undefined, {
    message: '请提供 auth.json 原始文本（rawJson 或 authJson）。',
  });

function failJson(c: Context, status: 400 | 404 | 502, err: unknown) {
  const code = err instanceof ProviderError ? err.code : err instanceof z.ZodError ? 'VALIDATION_ERROR' : 'PROVIDER_AUTH_FAILED';
  const message =
    err instanceof z.ZodError
      ? (err.issues[0]?.message ?? '请求参数校验失败。')
      : redactGrokSecrets(err instanceof Error ? err.message : 'Grok Build 操作处理失败。');
  return c.json({ ok: false as const, error: { code, message } }, status);
}

async function readOptionalJson(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch (_err) {
    return {};
  }
}

/** 创建 Grok Build (xAI SuperGrok OAuth) 订阅认证与三模态渠道同步 REST 路由 */
export function createGrokAuthRoutes(deps: CutDeskAppDeps): Hono {
  const router = new Hono();
  const dataDir = deps.config.dataDir;
  const syncChannels = () => provisionGrokBuildChannels({ db: deps.db, dataDir, httpClient: deps.httpClient });

  router.get('/status', (c) => c.json({ ok: true, data: getGrokAuthStatus(dataDir) }));

  router.post('/import-local', async (c) => {
    const parsed = ImportLocalSchema.safeParse(await readOptionalJson(c));
    if (!parsed.success) return failJson(c, 400, parsed.error);
    try {
      const status = await importGrokAuthToVault({
        dataDir, httpClient: deps.httpClient, filePath: parsed.data.filePath, verifyAndRefresh: parsed.data.verifyAndRefresh,
      });
      const provisioned = await syncChannels();
      return c.json({ ok: true, data: { status, provisioned, summary: provisioned.summary } });
    } catch (err) {
      return failJson(c, 400, err);
    }
  });

  router.post('/import-json', async (c) => {
    let rawBody: unknown;
    try { rawBody = await c.req.json(); } catch (_err) {
      return c.json({ ok: false as const, error: { code: 'VALIDATION_ERROR', message: '请求体必须是合法 JSON。' } }, 400);
    }
    const parsed = ImportJsonSchema.safeParse(rawBody);
    if (!parsed.success) return failJson(c, 400, parsed.error);
    try {
      const status = await importGrokAuthToVault({
        dataDir, httpClient: deps.httpClient, rawJson: parsed.data.rawJson ?? parsed.data.authJson, verifyAndRefresh: parsed.data.verifyAndRefresh,
      });
      const provisioned = await syncChannels();
      return c.json({ ok: true, data: { status, provisioned, summary: provisioned.summary } });
    } catch (err) {
      return failJson(c, 400, err);
    }
  });

  router.post('/device/start', async (c) => {
    try {
      return c.json({ ok: true, data: await startGrokDeviceAuth(deps.httpClient) }, 201);
    } catch (err) {
      return failJson(c, 502, err);
    }
  });

  router.post('/device/poll/:sessionId', async (c) => {
    const result = await pollGrokDeviceAuth(dataDir, deps.httpClient, c.req.param('sessionId'));
    if (result.status === 'not_found') {
      return c.json({ ok: false as const, error: { code: 'NOT_FOUND', message: result.message } }, 404);
    }
    if (result.status === 'authorized') {
      const provisioned = await syncChannels();
      return c.json({ ok: true, data: { ...result, provisioned, summary: provisioned.summary } });
    }
    return c.json({ ok: true, data: result });
  });

  router.post('/device/cancel/:sessionId', (c) => {
    const sessionId = c.req.param('sessionId');
    return cancelGrokDeviceAuth(sessionId)
      ? c.json({ ok: true, data: { sessionId, cancelled: true } })
      : c.json({ ok: false as const, error: { code: 'NOT_FOUND', message: '设备码授权会话不存在。' } }, 404);
  });

  router.post('/refresh-and-probe', async (c) => {
    try {
      await getGrokAccessToken(dataDir, deps.httpClient, undefined, { forceRefresh: true });
      const provisioned = await syncChannels();
      return c.json({
        ok: true,
        data: {
          status: getGrokAuthStatus(dataDir),
          provisioned,
          probeOk: provisioned.probedFromRemote,
          modelCount: provisioned.discoveredCount,
          summary: provisioned.summary,
        },
      });
    } catch (err) {
      return failJson(c, 400, err);
    }
  });

  router.post('/provision-channels', async (c) => {
    const provisioned = await syncChannels();
    return c.json({ ok: true, data: { status: getGrokAuthStatus(dataDir), provisioned, summary: provisioned.summary } });
  });

  router.delete('/vault', (c) => {
    const result = clearGrokVault(dataDir);
    return c.json({ ok: true, data: { ...result, status: getGrokAuthStatus(dataDir) } });
  });

  return router;
}
