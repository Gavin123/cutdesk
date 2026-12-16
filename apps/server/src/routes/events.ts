import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { CutDeskAppDeps } from './types.js';

/** 全局单通道 SSE 事件流端点（支持 Last-Event-ID 断线补发与 15s 心跳） */
export function createEventsRoutes(deps: CutDeskAppDeps): Hono {
  const router = new Hono();

  router.get('/', (c) => {
    const projectId = c.req.query('projectId')?.trim() || undefined;
    const clientInstanceId = c.req.query('clientInstanceId')?.trim() || undefined;
    const lastEventId =
      c.req.header('last-event-id')?.trim() || c.req.query('lastEventId')?.trim() || undefined;

    c.header('Cache-Control', 'no-cache, no-transform');
    c.header('X-Accel-Buffering', 'no');

    return streamSSE(c, async (stream) => {
      let replaying = true;
      const replayWrites: Array<Promise<void>> = [];

      const { unsubscribe, replayedCount } = deps.sseHub.subscribe(
        (event) => {
          // 仅真实业务事件携带递增数字 id，心跳省略 id 字段以防覆写浏览器 Last-Event-ID
          const sseMessage = {
            ...(event.payload.type === 'system.heartbeat' ? {} : { id: event.id }),
            event: event.payload.type,
            data: JSON.stringify(event),
          };
          const writePromise = stream.writeSSE(sseMessage).catch(() => {
            // 连接已关闭时静默退出，由 onAbort 释放订阅
          });
          if (replaying) {
            replayWrites.push(writePromise);
          }
        },
        { projectId, clientInstanceId, lastEventId },
      );

      // 仅等待初始环形缓冲补发完成，随后清空引用避免长连接内存增长
      replaying = false;
      await Promise.all(replayWrites);
      replayWrites.length = 0;
      const connectedNow = new Date().toISOString();
      // system.connected 同样不发 SSE id 字段，保留浏览器上一次有效数字 Last-Event-ID
      await stream.writeSSE({
        event: 'system.connected',
        data: JSON.stringify({
          id: `conn_${Date.now()}`,
          timestamp: connectedNow,
          ...(projectId ? { projectId } : {}),
          payload: {
            type: 'system.connected',
            serverTime: connectedNow,
            replayedCount,
          },
        }),
      });

      await new Promise<void>((resolve) => {
        stream.onAbort(() => {
          unsubscribe();
          resolve();
        });
      });
    });
  });

  return router;
}
