import type { CutDeskSseEvent, CutDeskSsePayload } from '@cutdesk/shared';
import { getApiAccessToken } from './http.js';

export type SseConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'closed';

/** 服务端全量单通道 SSE 事件名穷尽映射（编译期强校验与 CutDeskSsePayload['type'] 100% 同步，防漏订阅） */
const SUBSCRIBED_EVENT_TYPE_MAP: Record<CutDeskSsePayload['type'], true> = {
  'system.connected': true,
  'system.heartbeat': true,
  'job.created': true,
  'job.progress': true,
  'job.status_changed': true,
  'batch.completed': true,
  'entity.updated': true,
  'command.executed': true,
  'command.undone': true,
  'command.redone': true,
  'provider.status_changed': true,
  'director.turn_start': true,
  'director.text_delta': true,
  'director.thinking_delta': true,
  'director.tool_start': true,
  'director.tool_progress': true,
  'director.tool_end': true,
  'director.approval_required': true,
  'director.proposed_diff': true,
  'director.choreography': true,
  'director.rich_media': true,
  'director.question': true,
  'director.next_actions': true,
  'director.checklist_updated': true,
  'director.memories_updated': true,
  'director.turn_end': true,
  'director.error': true,
};

export const SUBSCRIBED_EVENT_TYPES = Object.keys(SUBSCRIBED_EVENT_TYPE_MAP) as readonly CutDeskSsePayload['type'][];

export interface CutDeskSseClientOptions {
  projectId?: string;
  clientInstanceId?: string;
  onEvent: (event: CutDeskSseEvent) => void;
  onStateChange?: (state: SseConnectionState) => void;
}

/** 全局单通道 SSE 原生连接器（零轮询，断线自动携带 Last-Event-ID 续接，CLOSED 态自动指数退避重连） */
export class CutDeskSseClient {
  private source: EventSource | null = null;
  private reconnectTimer: number | null = null;
  private retryAttempt = 0;
  private lastEventId: string | null = null;
  private disposed = false;

  constructor(private readonly options: CutDeskSseClientOptions) {}

  connect(): void {
    if (this.disposed || this.source) return;
    this.options.onStateChange?.(this.retryAttempt > 0 ? 'reconnecting' : 'connecting');

    const params = new URLSearchParams();
    if (this.options.projectId) {
      params.set('projectId', this.options.projectId);
    }
    if (this.options.clientInstanceId) {
      params.set('clientInstanceId', this.options.clientInstanceId);
    }
    if (this.lastEventId) {
      params.set('lastEventId', this.lastEventId);
    }
    const token = getApiAccessToken();
    if (token) {
      params.set('token', token);
    }
    const query = params.toString();
    const url = query ? `/api/v1/events?${query}` : '/api/v1/events';

    const es = new EventSource(url);
    this.source = es;

    es.onopen = () => {
      this.retryAttempt = 0;
      this.options.onStateChange?.('connected');
    };

    es.onerror = () => {
      if (this.disposed) return;
      this.options.onStateChange?.('reconnecting');
      // 某些代理返回 502 时浏览器会将 EventSource 置为 CLOSED 不再自动重试，此处手动指数退避重建
      if (es.readyState === EventSource.CLOSED) {
        es.close();
        this.source = null;
        this.scheduleReconnect();
      }
    };

    const handleMessage = (raw: MessageEvent<string>) => {
      if (!raw.data) return;
      const parsed = JSON.parse(raw.data) as CutDeskSseEvent;
      if (/^\d+$/.test(parsed.id)) {
        this.lastEventId = parsed.id;
      }
      this.options.onEvent(parsed);
    };

    for (const evtType of SUBSCRIBED_EVENT_TYPES) {
      es.addEventListener(evtType, handleMessage as EventListener);
    }
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer !== null) return;
    const delayMs = Math.min(15_000, 1_000 * Math.pow(2, this.retryAttempt));
    this.retryAttempt += 1;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
  }

  disconnect(): void {
    this.disposed = true;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.source) {
      this.source.close();
      this.source = null;
    }
    this.options.onStateChange?.('closed');
  }
}
