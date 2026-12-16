import type { CutDeskSseEvent } from '@cutdesk/shared';
import { onUnmounted } from 'vue';
import { CutDeskSseClient, type SseConnectionState } from '../api/sse.js';

export interface EventBatchDispatcher {
  clientInstanceId?: string;
  onBatch: (events: CutDeskSseEvent[]) => void;
  onStateChange?: (state: SseConnectionState) => void;
}

/**
 * 帧对齐微批缓冲器（~16ms requestAnimationFrame 合并）：
 * 将同一动画帧内涌入的高频 job.progress / director.text_delta / entity.updated
 * 合并为单次批量更新提交给 Pinia，保证并发任务下 60fps 零掉帧。
 */
export function createRafEventBatcher(
  onBatch: (events: CutDeskSseEvent[]) => void,
  scheduleFrame: (cb: () => void) => number = (cb) => window.requestAnimationFrame(cb),
  cancelFrame: (id: number) => void = (id) => window.cancelAnimationFrame(id),
) {
  let queue: CutDeskSseEvent[] = [];
  let frameHandle: number | null = null;

  const flush = () => {
    frameHandle = null;
    if (queue.length === 0) return;
    const batch = queue;
    queue = [];
    onBatch(batch);
  };

  return {
    push(event: CutDeskSseEvent): void {
      queue.push(event);
      if (frameHandle === null) {
        frameHandle = scheduleFrame(flush);
      }
    },
    flushNow(): void {
      if (frameHandle !== null) {
        cancelFrame(frameHandle);
        frameHandle = null;
      }
      flush();
    },
    dispose(): void {
      if (frameHandle !== null) {
        cancelFrame(frameHandle);
        frameHandle = null;
      }
      queue = [];
    },
  };
}

/** 在根应用壳挂载全局单通道 SSE 连接与 rAF 微批分发，卸载时自动清理防泄漏 */
export function useEventStream(dispatcher: EventBatchDispatcher) {
  const batcher = createRafEventBatcher(dispatcher.onBatch);
  const client = new CutDeskSseClient({
    ...(dispatcher.clientInstanceId ? { clientInstanceId: dispatcher.clientInstanceId } : {}),
    onEvent: (event) => batcher.push(event),
    onStateChange: dispatcher.onStateChange,
  });

  client.connect();

  onUnmounted(() => {
    batcher.dispose();
    client.disconnect();
  });

  return {
    disconnect: () => {
      batcher.dispose();
      client.disconnect();
    },
  };
}
