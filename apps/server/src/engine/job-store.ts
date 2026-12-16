import { ID_PREFIXES, type CutDeskErrorCode, type JobRecord } from '@cutdesk/shared';
import { desc, eq, inArray } from 'drizzle-orm';
import { createEntityId, type CutDeskDb } from '../db/client.js';
import { jobs, providerConfigs } from '../db/schema/foundation.js';
import { toJobRecord, type EnqueueJobInput } from './job-types.js';

/** DurableJobEngine 的 SQLite 持久化访问层（封装读写与状态跃迁原子操作） */
export class JobStore {
  constructor(private readonly db: CutDeskDb) {}

  insertQueued(input: EnqueueJobInput): JobRecord {
    const now = new Date().toISOString();
    const id = createEntityId(ID_PREFIXES.job);
    this.db
      .insert(jobs)
      .values({
        id,
        projectId: input.projectId,
        episodeId: input.episodeId ?? null,
        jobType: input.jobType,
        status: 'queued',
        initiator: input.initiator,
        directorSessionId: input.directorSessionId ?? null,
        batchId: input.batchId ?? null,
        targetEntityType: input.targetEntityType ?? null,
        targetEntityId: input.targetEntityId ?? null,
        expectedEpoch: input.expectedEpoch ?? null,
        providerConfigId: input.providerConfigId ?? null,
        modelId: input.modelId ?? null,
        payloadJson: JSON.stringify(input.payload ?? {}),
        progressPct: 0,
        progressMsg: '排队中',
        estimatedCostUsd: input.estimatedCostUsd ?? null,
        attempts: 0,
        maxAttempts: input.maxAttempts ?? 3,
        nextRunAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    return this.getById(id)!;
  }

  getById(jobId: string): JobRecord | null {
    const row = this.db.select().from(jobs).where(eq(jobs.id, jobId)).get();
    return row ? toJobRecord(row) : null;
  }

  list(projectId?: string, limit = 100): JobRecord[] {
    const rows = projectId
      ? this.db
          .select()
          .from(jobs)
          .where(eq(jobs.projectId, projectId))
          .orderBy(desc(jobs.createdAt))
          .limit(limit)
          .all()
      : this.db.select().from(jobs).orderBy(desc(jobs.createdAt)).limit(limit).all();
    return rows.map(toJobRecord);
  }

  listActiveCandidates(): JobRecord[] {
    return this.db
      .select()
      .from(jobs)
      .where(inArray(jobs.status, ['queued', 'polling']))
      .all()
      .map(toJobRecord);
  }

  /** 启动恢复：将异常中断的 running 任务重置回 queued，polling 任务原样保留续轮询 */
  resetInterruptedRunningJobs(): number {
    const staleRows = this.db
      .select()
      .from(jobs)
      .where(inArray(jobs.status, ['queued', 'running', 'polling']))
      .all();

    const now = new Date().toISOString();
    for (const row of staleRows) {
      if (row.status === 'running') {
        this.db
          .update(jobs)
          .set({ status: 'queued', nextRunAt: now, updatedAt: now })
          .where(eq(jobs.id, row.id))
          .run();
      }
    }
    return staleRows.length;
  }

  getProviderConcurrencyLimit(providerConfigId: string | null, fallback: number): number {
    if (!providerConfigId) return fallback;
    const cfg = this.db
      .select({ concurrencyLimit: providerConfigs.concurrencyLimit })
      .from(providerConfigs)
      .where(eq(providerConfigs.id, providerConfigId))
      .get();
    return cfg?.concurrencyLimit ?? fallback;
  }

  isCancelled(jobId: string): boolean {
    const row = this.db.select({ status: jobs.status }).from(jobs).where(eq(jobs.id, jobId)).get();
    return row?.status === 'cancelled';
  }

  markRunning(jobId: string, nextAttempts: number): void {
    const now = new Date().toISOString();
    this.db
      .update(jobs)
      .set({ status: 'running', attempts: nextAttempts, startedAt: now, updatedAt: now })
      .where(eq(jobs.id, jobId))
      .run();
  }

  updateProgress(jobId: string, pct: number, msg: string): void {
    this.db
      .update(jobs)
      .set({ progressPct: pct, progressMsg: msg, updatedAt: new Date().toISOString() })
      .where(eq(jobs.id, jobId))
      .run();
  }

  markPolling(
    jobId: string,
    externalTaskId: string,
    pct: number,
    msg: string,
    nextPollAt: string,
    payloadPatch?: Record<string, unknown>,
  ): void {
    let nextPayloadJson: string | undefined;
    if (payloadPatch && Object.keys(payloadPatch).length > 0) {
      const existing = this.db
        .select({ payloadJson: jobs.payloadJson })
        .from(jobs)
        .where(eq(jobs.id, jobId))
        .get();
      const prev = existing ? (JSON.parse(existing.payloadJson) as Record<string, unknown>) : {};
      nextPayloadJson = JSON.stringify({ ...prev, ...payloadPatch });
    }
    this.db
      .update(jobs)
      .set({
        status: 'polling',
        externalTaskId,
        progressPct: pct,
        progressMsg: msg,
        nextRunAt: nextPollAt,
        ...(nextPayloadJson ? { payloadJson: nextPayloadJson } : {}),
        updatedAt: new Date().toISOString(),
      })
      .where(eq(jobs.id, jobId))
      .run();
  }

  reschedulePoll(jobId: string, nextPollAt: string): void {
    this.db
      .update(jobs)
      .set({ nextRunAt: nextPollAt, updatedAt: new Date().toISOString() })
      .where(eq(jobs.id, jobId))
      .run();
  }

  markSucceeded(jobId: string, result: Record<string, unknown>, actualCostUsd: number | null): void {
    const now = new Date().toISOString();
    this.db
      .update(jobs)
      .set({
        status: 'succeeded',
        progressPct: 100,
        progressMsg: '已完成',
        resultJson: JSON.stringify(result),
        actualCostUsd,
        nextRunAt: null,
        errorCode: null,
        errorMessage: null,
        finishedAt: now,
        updatedAt: now,
      })
      .where(eq(jobs.id, jobId))
      .run();
  }

  scheduleRetry(
    jobId: string,
    nextStatus: 'queued' | 'polling',
    code: CutDeskErrorCode,
    message: string,
    nextRunAt: string,
    attempts?: number,
  ): void {
    this.db
      .update(jobs)
      .set({
        status: nextStatus,
        ...(attempts !== undefined ? { attempts } : {}),
        errorCode: code,
        errorMessage: message,
        nextRunAt,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(jobs.id, jobId))
      .run();
  }

  markFailed(jobId: string, code: CutDeskErrorCode, message: string): void {
    const now = new Date().toISOString();
    this.db
      .update(jobs)
      .set({
        status: 'failed',
        errorCode: code,
        errorMessage: message,
        nextRunAt: null,
        finishedAt: now,
        updatedAt: now,
      })
      .where(eq(jobs.id, jobId))
      .run();
  }

  markCancelled(jobId: string): void {
    const now = new Date().toISOString();
    this.db
      .update(jobs)
      .set({
        status: 'cancelled',
        nextRunAt: null,
        errorCode: 'CANCELLED',
        errorMessage: '任务已被用户手动取消。',
        finishedAt: now,
        updatedAt: now,
      })
      .where(eq(jobs.id, jobId))
      .run();
  }
}
