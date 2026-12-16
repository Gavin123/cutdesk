import { randomUUID } from 'node:crypto';
import type { DirectorChoreographyAck } from '@cutdesk/shared';

export const DEFAULT_CHOREOGRAPHY_ACK_TIMEOUT_MS = 1500;

export interface WaitForAckOptions {
  sessionId?: string;
  projectId?: string;
  clientInstanceId?: string;
  workspaceId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ResolveAckOutcome {
  matched: boolean;
  sessionId?: string;
  projectId?: string;
  clientInstanceId?: string;
  workspaceId?: string;
  reason?: 'not_found' | 'session_mismatch' | 'window_mismatch';
}

interface PendingAckEntry {
  resolve: (ack: DirectorChoreographyAck | null) => void;
  timer: ReturnType<typeof setTimeout>;
  sessionId?: string;
  projectId?: string;
  clientInstanceId?: string;
  workspaceId?: string;
  cleanupAbort?: () => void;
}

/** 总导演协同编排动作的前端真实渲染态 ACK 异步等待总线（绑定发起会话与项目归属） */
export class ChoreographyAckBus {
  private readonly pending = new Map<string, PendingAckEntry>();
  private closed = false;

  /** 生成全局唯一的协同编排动作追踪 ID */
  createActionId(): string {
    return `act_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  }

  /** 注册挂起等待指定 actionId 的前端真实回执；支持绑定会话与项目归属及外层取消清理 */
  waitForAck(
    actionId: string,
    optsOrTimeout?: number | WaitForAckOptions,
  ): Promise<DirectorChoreographyAck | null> {
    if (this.closed) return Promise.resolve(null);

    const opts: WaitForAckOptions =
      typeof optsOrTimeout === 'number' ? { timeoutMs: optsOrTimeout } : (optsOrTimeout ?? {});
    const timeoutMs = opts.timeoutMs ?? DEFAULT_CHOREOGRAPHY_ACK_TIMEOUT_MS;

    if (opts.signal?.aborted) return Promise.resolve(null);

    const existing = this.pending.get(actionId);
    if (existing) {
      clearTimeout(existing.timer);
      existing.cleanupAbort?.();
      this.pending.delete(actionId);
      existing.resolve(null);
    }

    return new Promise<DirectorChoreographyAck | null>((resolve) => {
      const finalize = (ack: DirectorChoreographyAck | null) => {
        const entry = this.pending.get(actionId);
        if (!entry) return;
        clearTimeout(entry.timer);
        entry.cleanupAbort?.();
        this.pending.delete(actionId);
        resolve(ack);
      };

      const timer = setTimeout(() => finalize(null), timeoutMs);
      timer.unref();

      let cleanupAbort: (() => void) | undefined;
      if (opts.signal) {
        const onAbort = () => finalize(null);
        opts.signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => opts.signal?.removeEventListener('abort', onAbort);
      }

      this.pending.set(actionId, {
        resolve,
        timer,
        ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
        ...(opts.projectId ? { projectId: opts.projectId } : {}),
        ...(opts.clientInstanceId ? { clientInstanceId: opts.clientInstanceId } : {}),
        ...(opts.workspaceId ? { workspaceId: opts.workspaceId } : {}),
        ...(cleanupAbort ? { cleanupAbort } : {}),
      });
    });
  }

  /** 收到前端回传的真实执行回执时核对归属、窗口与工作区版本，仅合法命中才唤醒等待者 */
  resolveAck(ack: DirectorChoreographyAck): ResolveAckOutcome {
    const entry = this.pending.get(ack.actionId);
    if (!entry) {
      return { matched: false, reason: 'not_found' };
    }
    if (entry.sessionId && ack.sessionId && ack.sessionId !== entry.sessionId) {
      return { matched: false, reason: 'session_mismatch' };
    }
    if (entry.clientInstanceId && ack.clientInstanceId && ack.clientInstanceId !== entry.clientInstanceId) {
      return { matched: false, reason: 'window_mismatch' };
    }
    if (entry.workspaceId && ack.workspaceId && ack.workspaceId !== entry.workspaceId) {
      return { matched: false, reason: 'window_mismatch' };
    }
    clearTimeout(entry.timer);
    entry.cleanupAbort?.();
    this.pending.delete(ack.actionId);
    entry.resolve(ack);
    return {
      matched: true,
      ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
      ...(entry.projectId ? { projectId: entry.projectId } : {}),
      ...(entry.clientInstanceId ? { clientInstanceId: entry.clientInstanceId } : {}),
      ...(entry.workspaceId ? { workspaceId: entry.workspaceId } : {}),
    };
  }

  /** 服务关闭时立即释放全部挂起 Promise、定时器与取消监听 */
  close(): void {
    this.closed = true;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      entry.resolve(null);
    }
    this.pending.clear();
  }
}
