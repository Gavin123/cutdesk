import type { CutDeskSseEvent, CutDeskSsePayload } from '@cutdesk/shared';

export type SseSubscriber = (event: CutDeskSseEvent) => void;

interface SubscriberEntry {
  id: number;
  projectId?: string;
  clientInstanceId?: string;
  send: SseSubscriber;
}

const DEFAULT_RING_BUFFER_SIZE = 500;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;

export interface SseHubOptions {
  ringBufferSize?: number;
  heartbeatIntervalMs?: number;
}

export interface SsePublishMeta {
  sessionScope?: 'global' | 'project';
  targetClientInstanceId?: string;
}

function isGlobalSystemEvent(type: CutDeskSsePayload['type']): boolean {
  return type === 'system.connected' || type === 'system.heartbeat' || type === 'provider.status_changed';
}

function shouldDeliverEvent(
  sub: Pick<SubscriberEntry, 'projectId' | 'clientInstanceId'>,
  event: CutDeskSseEvent,
): boolean {
  // 定向窗口事件（如 director.choreography）严格仅投递匹配窗口，绝不误触其他窗口
  if (event.targetClientInstanceId) {
    if (!sub.clientInstanceId || sub.clientInstanceId !== event.targetClientInstanceId) {
      return false;
    }
  }
  if (!sub.projectId) return true;
  if (isGlobalSystemEvent(event.payload.type)) return true;
  if (event.sessionScope === 'global') return false;
  if (event.projectId && event.projectId !== sub.projectId) return false;
  return true;
}

/** 全局单通道 SSE 事件总线：单调递增 Event ID + 500 条环形缓冲补发 + 窗口与作用域精准隔离 + 15s 心跳 */
export class SseHub {
  private seq = 0;
  private subscriberSeq = 0;
  private readonly ringBufferSize: number;
  private readonly buffer: CutDeskSseEvent[] = [];
  private readonly subscribers = new Map<number, SubscriberEntry>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: SseHubOptions = {}) {
    this.ringBufferSize = options.ringBufferSize ?? DEFAULT_RING_BUFFER_SIZE;
    const heartbeatMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    if (heartbeatMs > 0) {
      this.heartbeatTimer = setInterval(() => {
        this.broadcastHeartbeat();
      }, heartbeatMs);
      this.heartbeatTimer.unref();
    }
  }

  /** 广播一条强类型业务事件，存入环形缓冲供断线 Last-Event-ID 补发 */
  publish(payload: CutDeskSsePayload, projectId?: string, meta?: SsePublishMeta): CutDeskSseEvent {
    this.seq += 1;
    const event: CutDeskSseEvent = {
      id: String(this.seq),
      timestamp: new Date().toISOString(),
      ...(projectId ? { projectId } : {}),
      ...(meta?.sessionScope ? { sessionScope: meta.sessionScope } : {}),
      ...(meta?.targetClientInstanceId ? { targetClientInstanceId: meta.targetClientInstanceId } : {}),
      payload,
    };

    this.buffer.push(event);
    if (this.buffer.length > this.ringBufferSize) {
      this.buffer.shift();
    }

    for (const [subId, sub] of this.subscribers.entries()) {
      if (!shouldDeliverEvent(sub, event)) continue;
      try {
        sub.send(event);
      } catch (_err) {
        // 隔离单个失效订阅者异常并立即摘除，防止阻断其余健康客户端广播
        this.subscribers.delete(subId);
      }
    }

    return event;
  }

  /** 订阅全局或指定剧目/窗口的事件流，若提供 lastEventId 则同步补发环形缓冲内匹配该订阅者的漏推事件 */
  subscribe(
    send: SseSubscriber,
    options?: { projectId?: string; clientInstanceId?: string; lastEventId?: string },
  ): { unsubscribe: () => void; replayedCount: number } {
    let replayedCount = 0;
    const lastIdNum = options?.lastEventId ? Number(options.lastEventId) : NaN;
    const filter = { projectId: options?.projectId, clientInstanceId: options?.clientInstanceId };

    if (Number.isInteger(lastIdNum) && lastIdNum >= 0) {
      for (const evt of this.buffer) {
        if (Number(evt.id) <= lastIdNum) continue;
        if (!shouldDeliverEvent(filter, evt)) continue;
        send(evt);
        replayedCount += 1;
      }
    }

    const subId = ++this.subscriberSeq;
    this.subscribers.set(subId, {
      id: subId,
      projectId: options?.projectId,
      clientInstanceId: options?.clientInstanceId,
      send,
    });

    return {
      replayedCount,
      unsubscribe: () => {
        this.subscribers.delete(subId);
      },
    };
  }

  /** 心跳不进入环形缓冲，仅在线推送维持连接活性 */
  private broadcastHeartbeat(): void {
    if (this.subscribers.size === 0) return;
    const now = new Date().toISOString();
    const heartbeat: CutDeskSseEvent = {
      id: `hb_${Date.now()}`,
      timestamp: now,
      payload: { type: 'system.heartbeat', serverTime: now },
    };
    for (const [subId, sub] of this.subscribers.entries()) {
      try {
        sub.send(heartbeat);
      } catch (_err) {
        this.subscribers.delete(subId);
      }
    }
  }

  /** 检查是否存在可接收该剧目/窗口事件的活跃 SSE 订阅者 */
  hasSubscribers(projectId?: string, targetClientInstanceId?: string): boolean {
    if (this.subscribers.size === 0) return false;
    for (const sub of this.subscribers.values()) {
      if (targetClientInstanceId && sub.clientInstanceId !== targetClientInstanceId) continue;
      if (projectId && sub.projectId && sub.projectId !== projectId) continue;
      return true;
    }
    return false;
  }

  getSubscriberCount(): number {
    return this.subscribers.size;
  }

  close(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.subscribers.clear();
  }
}
