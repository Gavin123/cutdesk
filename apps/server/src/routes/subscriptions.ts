import { ProviderError } from '@cutdesk/providers';
import {
  SubscriptionImportLocalInputSchema,
  SubscriptionLoginStartInputSchema,
  SubscriptionLoginSubmitInputSchema,
  SubscriptionProviderIdSchema,
  type SubscriptionProviderId,
} from '@cutdesk/shared';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { redactSubscriptionSecrets } from '../providers/subscription-vault.js';
import type { CutDeskAppDeps } from './types.js';

const ImportJsonBodySchema = z
  .object({
    rawJson: z.union([z.string().min(1), z.record(z.string(), z.unknown())]).optional(),
    authJson: z.union([z.string().min(1), z.record(z.string(), z.unknown())]).optional(),
  })
  .refine((d) => d.rawJson !== undefined || d.authJson !== undefined, {
    message: '请提供合法的 JSON 凭据内容（rawJson 或 authJson）。',
  });

function parseProviderId(c: Context): SubscriptionProviderId | null {
  const checked = SubscriptionProviderIdSchema.safeParse(c.req.param('providerId'));
  return checked.success ? checked.data : null;
}

async function readOptionalJson(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return {};
  }
}

function failJson(c: Context, status: 400 | 404 | 502, err: unknown) {
  const code =
    err instanceof ProviderError
      ? err.code
      : err instanceof z.ZodError
        ? 'VALIDATION_ERROR'
        : 'PROVIDER_AUTH_FAILED';
  const message =
    err instanceof z.ZodError
      ? (err.issues[0]?.message ?? '请求参数校验失败。')
      : redactSubscriptionSecrets(err instanceof Error ? err.message : '订阅操作失败。');
  return c.json({ ok: false as const, error: { code, message } }, status);
}

/** 创建 OpenAI / Grok / Claude 统一 LLM 订阅管理、OAuth 会话与自动建渠 REST 路由 */
export function createSubscriptionRoutes(deps: CutDeskAppDeps): Hono {
  const router = new Hono();
  const svc = deps.subscriptionService;
  if (!svc) {
    throw new Error('SubscriptionService 尚未初始化，无法挂载 /api/v1/subscriptions 路由。');
  }

  router.get('/', (c) => c.json({ ok: true, data: svc.listStatuses() }));

  router.get('/:providerId/status', (c) => {
    const providerId = parseProviderId(c);
    if (!providerId) return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: '不支持的订阅提供方。' } }, 400);
    return c.json({ ok: true, data: svc.getStatus(providerId) });
  });

  router.post('/:providerId/login/start', async (c) => {
    const providerId = parseProviderId(c);
    if (!providerId) return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: '不支持的订阅提供方。' } }, 400);
    const parsed = SubscriptionLoginStartInputSchema.safeParse(await readOptionalJson(c));
    if (!parsed.success) return failJson(c, 400, parsed.error);
    try {
      const session = await svc.startLogin(providerId, parsed.data.method);
      return c.json({ ok: true, data: session }, 201);
    } catch (err) {
      return failJson(c, 502, err);
    }
  });

  router.get('/sessions/:sessionId', async (c) => {
    try {
      const session = await svc.pollSession(c.req.param('sessionId'));
      if (!session) {
        return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '订阅登录会话不存在或已过期。' } }, 404);
      }
      return c.json({ ok: true, data: session });
    } catch (err) {
      return failJson(c, 502, err);
    }
  });

  router.post('/sessions/:sessionId/submit', async (c) => {
    const parsed = SubscriptionLoginSubmitInputSchema.safeParse(await readOptionalJson(c));
    if (!parsed.success) return failJson(c, 400, parsed.error);
    const session = svc.submitPrompt(c.req.param('sessionId'), parsed.data.value);
    if (!session) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '订阅登录会话不存在或已过期。' } }, 404);
    }
    return c.json({ ok: true, data: session });
  });

  router.post('/sessions/:sessionId/cancel', (c) => {
    const sessionId = c.req.param('sessionId');
    const cancelled = svc.cancelSession(sessionId);
    return cancelled
      ? c.json({ ok: true, data: { sessionId, cancelled: true } })
      : c.json({ ok: false, error: { code: 'NOT_FOUND', message: '订阅登录会话不存在。' } }, 404);
  });

  router.post('/:providerId/import-local', async (c) => {
    const providerId = parseProviderId(c);
    if (!providerId) return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: '不支持的订阅提供方。' } }, 400);
    const parsed = SubscriptionImportLocalInputSchema.safeParse(await readOptionalJson(c));
    if (!parsed.success) return failJson(c, 400, parsed.error);
    try {
      const res = await svc.importLocalCli(providerId, parsed.data);
      return c.json({ ok: true, data: res });
    } catch (err) {
      return failJson(c, 400, err);
    }
  });

  router.post('/:providerId/import-json', async (c) => {
    const providerId = parseProviderId(c);
    if (!providerId) return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: '不支持的订阅提供方。' } }, 400);
    const parsed = ImportJsonBodySchema.safeParse(await readOptionalJson(c));
    if (!parsed.success) return failJson(c, 400, parsed.error);
    try {
      const res = await svc.importRawJson(providerId, (parsed.data.rawJson ?? parsed.data.authJson)!);
      return c.json({ ok: true, data: res });
    } catch (err) {
      return failJson(c, 400, err);
    }
  });

  router.post('/:providerId/refresh-and-probe', async (c) => {
    const providerId = parseProviderId(c);
    if (!providerId) return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: '不支持的订阅提供方。' } }, 400);
    try {
      const res = await svc.refreshAndProbe(providerId);
      return c.json({ ok: true, data: res });
    } catch (err) {
      return failJson(c, 400, err);
    }
  });

  router.post('/:providerId/provision-channels', async (c) => {
    const providerId = parseProviderId(c);
    if (!providerId) return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: '不支持的订阅提供方。' } }, 400);
    const res = await svc.provisionChannels(providerId);
    return c.json({ ok: true, data: { status: svc.getStatus(providerId), ...res } });
  });

  router.delete('/:providerId/credential', async (c) => {
    const providerId = parseProviderId(c);
    if (!providerId) return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: '不支持的订阅提供方。' } }, 400);
    const res = await svc.clearCredential(providerId);
    return c.json({ ok: true, data: res });
  });

  return router;
}
