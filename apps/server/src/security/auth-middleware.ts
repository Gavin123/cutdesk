import crypto from 'node:crypto';
import type { MiddlewareHandler } from 'hono';

/** 常量时间比对令牌，防止时序侧信道泄露 */
function safeTokenEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export interface AuthMiddlewareOptions {
  accessToken?: string;
  localHandshakeToken?: string;
}

/**
 * 访问令牌鉴权中间件：
 * 只要配置了 CUTDESK_ACCESS_TOKEN 或桌面端 localHandshakeToken（即使绑定 127.0.0.1），
 * 全部非健康检查接口均强制校验 Bearer Token（SSE 兼容 ?token=）。
 */
export function createAuthMiddleware(options: AuthMiddlewareOptions): MiddlewareHandler {
  const acceptedTokens = [options.accessToken, options.localHandshakeToken].filter(
    (t): t is string => Boolean(t && t.length > 0),
  );

  return async (c, next) => {
    if (acceptedTokens.length === 0 || c.req.path === '/api/v1/health') {
      await next();
      return;
    }

    const authHeader = c.req.header('authorization') ?? '';
    const bearerMatch = authHeader.match(/^bearer\s+(.+)$/i);
    let token = bearerMatch?.[1]?.trim() ?? '';

    // 浏览器原生 EventSource / <img> / <video> / <audio> 无法附带自定义 Header，仅对 SSE 与只读媒体流兼容 ?token=
    const allowQueryToken =
      c.req.path === '/api/v1/events' ||
      (c.req.method === 'GET' &&
        (c.req.path.startsWith('/api/v1/media/') || c.req.path === '/api/v1/studio/tts/sample-audio'));
    if (!token && allowQueryToken) {
      token = c.req.query('token')?.trim() ?? '';
    }

    const matched = token.length > 0 && acceptedTokens.some((expected) => safeTokenEquals(token, expected));
    if (!matched) {
      return c.json(
        {
          ok: false,
          error: {
            code: 'UNAUTHORIZED',
            message: '访问未授权：缺少或提供了无效的 CutDesk 访问令牌。',
            retryable: false,
          },
        },
        401,
      );
    }

    await next();
  };
}
