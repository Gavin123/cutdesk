import type { JobBatchSummary } from '@cutdesk/shared';
import { eq } from 'drizzle-orm';
import type { CutDeskDb } from '../db/client.js';
import { jobs } from '../db/schema/foundation.js';
import type { SseHub } from './sse-hub.js';

export type BatchTerminalListener = (summary: JobBatchSummary) => void | Promise<void>;

export interface BatchBarrierLogger {
  error: (obj: Record<string, unknown>, msg: string) => void;
}

/** 精确 batch_id 终态事件监听屏障（零轮询唤醒总导演接力审片与补拍） */
export class JobBatchBarrier {
  private readonly listeners = new Map<string, Set<BatchTerminalListener>>();
  private readonly firedBatches = new Set<string>();

  constructor(
    private readonly db: CutDeskDb,
    private readonly sseHub: SseHub,
    private readonly logger?: BatchBarrierLogger,
  ) {}

  /** 查询指定批次的实时任务聚合统计 */
  getBatchSummary(batchId: string): JobBatchSummary | null {
    const rows = this.db.select().from(jobs).where(eq(jobs.batchId, batchId)).all();
    if (rows.length === 0) return null;

    let queued = 0;
    let running = 0;
    let polling = 0;
    let succeeded = 0;
    let failed = 0;
    let cancelled = 0;
    let estimatedTotalCostUsd = 0;
    let actualTotalCostUsd = 0;

    for (const row of rows) {
      if (row.status === 'queued') queued += 1;
      else if (row.status === 'running') running += 1;
      else if (row.status === 'polling') polling += 1;
      else if (row.status === 'succeeded') succeeded += 1;
      else if (row.status === 'failed') failed += 1;
      else if (row.status === 'cancelled') cancelled += 1;

      estimatedTotalCostUsd += row.estimatedCostUsd ?? 0;
      actualTotalCostUsd += row.actualCostUsd ?? 0;
    }

    const first = rows[0]!;
    const isTerminal = queued === 0 && running === 0 && polling === 0;
    return {
      batchId,
      projectId: first.projectId,
      episodeId: first.episodeId,
      total: rows.length,
      queued,
      running,
      polling,
      succeeded,
      failed,
      cancelled,
      isTerminal,
      estimatedTotalCostUsd: Math.round(estimatedTotalCostUsd * 1_000_000) / 1_000_000,
      actualTotalCostUsd: Math.round(actualTotalCostUsd * 1_000_000) / 1_000_000,
    };
  }

  /** 注册批次终态一次性唤醒回调（若注册时该批次已终态则微任务立即唤醒） */
  onBatchComplete(batchId: string, listener: BatchTerminalListener): () => void {
    const current = this.getBatchSummary(batchId);
    if (current?.isTerminal) {
      queueMicrotask(() => {
        void listener(current);
      });
      return () => {};
    }

    let set = this.listeners.get(batchId);
    if (!set) {
      set = new Set();
      this.listeners.set(batchId, set);
    }
    set.add(listener);

    return () => {
      set?.delete(listener);
      if (set?.size === 0) {
        this.listeners.delete(batchId);
      }
    };
  }

  /** 每当批次内任一任务进入终态时调用；整批到达终态瞬间精确触发一次广播与回调 */
  notifyJobTerminal(batchId: string | null): JobBatchSummary | null {
    if (!batchId || this.firedBatches.has(batchId)) return null;

    const summary = this.getBatchSummary(batchId);
    if (!summary || !summary.isTerminal) return summary;

    this.firedBatches.add(batchId);
    this.sseHub.publish({ type: 'batch.completed', summary }, summary.projectId);

    const callbacks = this.listeners.get(batchId);
    if (callbacks) {
      this.listeners.delete(batchId);
      for (const cb of callbacks) {
        void Promise.resolve(cb(summary)).catch((err: unknown) => {
          this.logger?.error(
            { batchId, err: err instanceof Error ? err.message : String(err) },
            'JobBatchBarrier 批次终态监听回调执行异常',
          );
        });
      }
    }

    return summary;
  }
}
