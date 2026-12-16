import { ProviderError } from '@cutdesk/providers';
import type { CutDeskErrorCode, JobRecord, JobType } from '@cutdesk/shared';
import type { Logger } from 'pino';
import type { CutDeskDb } from '../db/client.js';
import type { JobBatchBarrier } from './batch-barrier.js';
import { JobStore } from './job-store.js';
import type {
  DurableJobEngineOptions,
  EnqueueJobInput,
  JobExecutionContext,
  JobHandler,
} from './job-types.js';
import type { SseHub } from './sse-hub.js';

export * from './job-types.js';

/** 持久化可恢复异步任务引擎（崩溃续跑 / 渠道并发信号量 / 429 指数退避 / 10% 节流写盘 / Epoch CAS） */
export class DurableJobEngine {
  private readonly store: JobStore;
  private readonly handlers = new Map<JobType, JobHandler>();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly inFlightByProvider = new Map<string, number>();
  private readonly lastPersistedPct = new Map<string, number>();
  private readonly scheduledTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly pollIntervalMs: number;
  private readonly baseBackoffMs: number;
  private readonly defaultConcurrency: number;
  private closed = false;

  constructor(
    db: CutDeskDb,
    private readonly sseHub: SseHub,
    private readonly batchBarrier: JobBatchBarrier,
    private readonly logger: Logger,
    options: DurableJobEngineOptions = {},
  ) {
    this.store = new JobStore(db);
    this.pollIntervalMs = options.pollIntervalMs ?? 2_000;
    this.baseBackoffMs = options.baseBackoffMs ?? 1_500;
    this.defaultConcurrency = options.defaultConcurrency ?? 2;
  }

  registerHandler(jobType: JobType, handler: JobHandler): void {
    this.handlers.set(jobType, handler);
  }

  /** 启动恢复：崩溃前残留的 running 重置入队，polling 携带 externalTaskId 无缝续轮询 */
  recoverInFlightJobs(): number {
    const recoveredCount = this.store.resetInterruptedRunningJobs();
    if (recoveredCount > 0) {
      this.logger.info({ recoveredCount }, '恢复上次未完成的异步持久化任务');
      this.scheduleDispatch();
    }
    return recoveredCount;
  }

  enqueue(input: EnqueueJobInput): JobRecord {
    const created = this.store.insertQueued(input);
    this.sseHub.publish({ type: 'job.created', job: created }, created.projectId);
    this.scheduleDispatch();
    return created;
  }

  getJob(jobId: string): JobRecord | null {
    return this.store.getById(jobId);
  }

  listJobs(projectId?: string, limit = 100): JobRecord[] {
    return this.store.list(projectId, limit);
  }

  /** 实时取消任务：中止 AbortController、调用上游 cancel 并触发 BatchBarrier */
  async cancelJob(jobId: string): Promise<JobRecord | null> {
    const job = this.store.getById(jobId);
    if (!job) return null;
    if (job.status === 'succeeded' || job.status === 'failed' || job.status === 'cancelled') {
      return job;
    }

    this.activeControllers.get(jobId)?.abort(new Error('任务已被用户取消'));
    this.store.markCancelled(jobId);

    if (job.externalTaskId) {
      const handler = this.handlers.get(job.jobType);
      if (handler?.cancel) {
        await handler.cancel(job.externalTaskId, job).catch((err) => {
          this.logger.warn({ err, jobId }, '上游任务取消通知失败，本地已标记为取消');
        });
      }
    }

    const updated = this.store.getById(jobId)!;
    this.sseHub.publish(
      {
        type: 'job.status_changed',
        jobId: updated.id,
        projectId: updated.projectId,
        batchId: updated.batchId,
        status: 'cancelled',
        errorCode: 'CANCELLED',
        errorMessage: updated.errorMessage,
      },
      updated.projectId,
    );
    this.batchBarrier.notifyJobTerminal(updated.batchId);
    return updated;
  }

  private scheduleDispatch(delayMs = 0): void {
    if (this.closed) return;
    const timer = setTimeout(() => {
      this.scheduledTimers.delete(timer);
      this.dispatchReadyJobs();
    }, delayMs);
    timer.unref();
    this.scheduledTimers.add(timer);
  }

  private dispatchReadyJobs(): void {
    if (this.closed) return;
    const nowMs = Date.now();
    const candidates = this.store.listActiveCandidates();
    let earliestFutureMs: number | null = null;

    for (const job of candidates) {
      if (this.activeControllers.has(job.id)) continue;

      if (job.nextRunAt) {
        const dueMs = Date.parse(job.nextRunAt);
        if (dueMs > nowMs) {
          if (earliestFutureMs === null || dueMs < earliestFutureMs) earliestFutureMs = dueMs;
          continue;
        }
      }

      const bucketKey = job.providerConfigId ?? '__local__';
      const limit = this.store.getProviderConcurrencyLimit(
        job.providerConfigId,
        this.defaultConcurrency,
      );
      const runningCount = this.inFlightByProvider.get(bucketKey) ?? 0;
      if (runningCount >= limit) continue;

      const handler = this.handlers.get(job.jobType);
      if (!handler) continue;

      this.inFlightByProvider.set(bucketKey, runningCount + 1);
      const controller = new AbortController();
      this.activeControllers.set(job.id, controller);
      void this.runSingleJob(job, handler, bucketKey, controller);
    }

    if (earliestFutureMs !== null) {
      this.scheduleDispatch(Math.max(10, earliestFutureMs - nowMs));
    }
  }

  private async runSingleJob(
    job: JobRecord,
    handler: JobHandler,
    bucketKey: string,
    controller: AbortController,
  ): Promise<void> {
    try {
      if (job.status === 'polling' && job.externalTaskId && handler.poll) {
        const ctx = this.createExecutionContext(job, controller.signal);
        const pollRes = await handler.poll(job.externalTaskId, ctx);
        if (controller.signal.aborted || this.store.isCancelled(job.id)) return;

        if (pollRes.status === 'succeeded') {
          this.completeSucceeded(job, pollRes.result ?? {}, pollRes.actualCostUsd);
        } else if (pollRes.status === 'failed') {
          this.handleFailure(
            job,
            pollRes.errorCode ?? 'PROVIDER_UPSTREAM_ERROR',
            pollRes.errorMessage ?? '上游轮询返回失败状态。',
            pollRes.retryable ?? false,
          );
        } else {
          if (pollRes.progressPct !== undefined) {
            ctx.reportProgress(pollRes.progressPct, pollRes.progressMsg ?? '生成中');
          }
          this.store.reschedulePoll(job.id, new Date(Date.now() + this.pollIntervalMs).toISOString());
        }
        return;
      }

      const nextAttempts = job.attempts + 1;
      this.store.markRunning(job.id, nextAttempts);
      this.sseHub.publish(
        {
          type: 'job.status_changed',
          jobId: job.id,
          projectId: job.projectId,
          batchId: job.batchId,
          status: 'running',
        },
        job.projectId,
      );

      const currentJob: JobRecord = { ...job, status: 'running', attempts: nextAttempts };
      const outcome = await handler.execute(this.createExecutionContext(currentJob, controller.signal));
      if (controller.signal.aborted || this.store.isCancelled(job.id)) return;

      if (outcome.kind === 'succeeded') {
        this.completeSucceeded(currentJob, outcome.result, outcome.actualCostUsd);
      } else {
        this.transitionToPolling(
          currentJob,
          outcome.externalTaskId,
          outcome.progressPct ?? 10,
          outcome.progressMsg ?? '已提交至上游队列，等待结果',
          outcome.payloadPatch,
        );
      }
    } catch (err) {
      if (controller.signal.aborted || this.store.isCancelled(job.id)) return;
      if (err instanceof ProviderError) {
        this.handleFailure(job, err.code, err.message, err.retryable);
      } else {
        this.handleFailure(
          job,
          'INTERNAL_ERROR',
          err instanceof Error ? err.message : String(err),
          false,
        );
      }
    } finally {
      this.activeControllers.delete(job.id);
      const nextCount = Math.max(0, (this.inFlightByProvider.get(bucketKey) ?? 1) - 1);
      this.inFlightByProvider.set(bucketKey, nextCount);
      this.scheduleDispatch();
    }
  }

  private createExecutionContext(job: JobRecord, signal: AbortSignal): JobExecutionContext {
    return {
      job,
      signal,
      reportProgress: (pct, msg) => {
        if (signal.aborted) return;
        const clamped = Math.max(0, Math.min(100, Math.round(pct)));
        this.sseHub.publish(
          {
            type: 'job.progress',
            jobId: job.id,
            projectId: job.projectId,
            batchId: job.batchId,
            progressPct: clamped,
            progressMsg: msg,
          },
          job.projectId,
        );

        // 仅跨 10% 关口或到达 100% 时写盘，抑制 90% SQLite 磁盘写放大
        const prevPersisted = this.lastPersistedPct.get(job.id) ?? job.progressPct;
        if (Math.floor(clamped / 10) > Math.floor(prevPersisted / 10) || clamped === 100) {
          this.lastPersistedPct.set(job.id, clamped);
          this.store.updateProgress(job.id, clamped, msg);
        }
      },
      markPolling: (externalTaskId, progressMsg) => {
        this.transitionToPolling(
          job,
          externalTaskId,
          Math.max(job.progressPct, 10),
          progressMsg ?? '上游处理中',
        );
      },
      verifyEpochCas: (actualEpochReader) => {
        if (job.expectedEpoch === null) return true;
        return actualEpochReader() === job.expectedEpoch;
      },
    };
  }

  private transitionToPolling(
    job: JobRecord,
    externalTaskId: string,
    progressPct: number,
    progressMsg: string,
    payloadPatch?: Record<string, unknown>,
  ): void {
    const nextPoll = new Date(Date.now() + this.pollIntervalMs).toISOString();
    this.lastPersistedPct.set(job.id, progressPct);
    this.store.markPolling(job.id, externalTaskId, progressPct, progressMsg, nextPoll, payloadPatch);
    this.sseHub.publish(
      {
        type: 'job.status_changed',
        jobId: job.id,
        projectId: job.projectId,
        batchId: job.batchId,
        status: 'polling',
      },
      job.projectId,
    );
  }

  private completeSucceeded(
    job: JobRecord,
    result: Record<string, unknown>,
    actualCostUsd?: number | null,
  ): void {
    this.lastPersistedPct.delete(job.id);
    this.store.markSucceeded(job.id, result, actualCostUsd ?? job.estimatedCostUsd);
    this.sseHub.publish(
      {
        type: 'job.status_changed',
        jobId: job.id,
        projectId: job.projectId,
        batchId: job.batchId,
        status: 'succeeded',
        result,
      },
      job.projectId,
    );
    this.batchBarrier.notifyJobTerminal(job.batchId);
  }

  private handleFailure(
    job: JobRecord,
    code: CutDeskErrorCode,
    message: string,
    retryable: boolean,
  ): void {
    const latest = this.store.getById(job.id);
    const currentAttempts = latest?.attempts ?? job.attempts;
    // polling 阶段不经过 markRunning，此处必须显式递增尝试次数防止无限退避死循环
    const isPollingPhase = Boolean(latest?.externalTaskId);
    const effectiveAttempts = isPollingPhase ? currentAttempts + 1 : currentAttempts;

    if (retryable && effectiveAttempts < job.maxAttempts) {
      const backoffMs = this.baseBackoffMs * Math.pow(2, Math.max(0, effectiveAttempts - 1));
      const nextRunAt = new Date(Date.now() + backoffMs).toISOString();
      this.store.scheduleRetry(
        job.id,
        isPollingPhase ? 'polling' : 'queued',
        code,
        message,
        nextRunAt,
        effectiveAttempts,
      );
      this.logger.warn(
        { jobId: job.id, attempts: effectiveAttempts, backoffMs, code },
        '任务遇可重试错误，已排入指数退避重试',
      );
      return;
    }

    this.lastPersistedPct.delete(job.id);
    this.store.markFailed(job.id, code, message);
    this.sseHub.publish(
      {
        type: 'job.status_changed',
        jobId: job.id,
        projectId: job.projectId,
        batchId: job.batchId,
        status: 'failed',
        errorCode: code,
        errorMessage: message,
      },
      job.projectId,
    );
    this.batchBarrier.notifyJobTerminal(job.batchId);
  }

  close(): void {
    this.closed = true;
    for (const timer of this.scheduledTimers) clearTimeout(timer);
    this.scheduledTimers.clear();
    for (const controller of this.activeControllers.values()) {
      controller.abort(new Error('服务关闭'));
    }
    this.activeControllers.clear();
  }
}
