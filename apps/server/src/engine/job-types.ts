import type {
  CutDeskErrorCode,
  JobInitiator,
  JobRecord,
  JobStatus,
  JobTargetEntityType,
  JobType,
} from '@cutdesk/shared';
import type { jobs } from '../db/schema/foundation.js';

export interface EnqueueJobInput {
  projectId: string;
  episodeId?: string | null;
  jobType: JobType;
  initiator: JobInitiator;
  directorSessionId?: string | null;
  batchId?: string | null;
  targetEntityType?: JobTargetEntityType | null;
  targetEntityId?: string | null;
  expectedEpoch?: number | null;
  providerConfigId?: string | null;
  modelId?: string | null;
  payload?: Record<string, unknown>;
  estimatedCostUsd?: number | null;
  maxAttempts?: number;
}

export interface JobExecutionContext {
  job: JobRecord;
  signal: AbortSignal;
  /** 上报实时进度（内存直推 SSE，仅跨 10% 关口落盘以抑制 SQLite 写放大） */
  reportProgress: (pct: number, msg: string) => void;
  /** 进入异步轮询前持久化外部任务 ID，确保服务崩溃重启后可直接续轮询 */
  markPolling: (externalTaskId: string, progressMsg?: string) => void;
  /** 验证目标实体代次是否仍然匹配，返回 false 时产物仅留历史不可覆盖当前激活槽 */
  verifyEpochCas: (actualEpochReader: () => number | null) => boolean;
}

export type JobExecutionOutcome =
  | { kind: 'succeeded'; result: Record<string, unknown>; actualCostUsd?: number | null }
  | {
      kind: 'polling';
      externalTaskId: string;
      progressPct?: number;
      progressMsg?: string;
      payloadPatch?: Record<string, unknown>;
    };

export interface JobPollOutcome {
  status: 'polling' | 'succeeded' | 'failed';
  progressPct?: number;
  progressMsg?: string;
  result?: Record<string, unknown>;
  actualCostUsd?: number | null;
  errorCode?: CutDeskErrorCode;
  errorMessage?: string;
  retryable?: boolean;
}

export interface JobHandler {
  execute(ctx: JobExecutionContext): Promise<JobExecutionOutcome>;
  poll?(externalTaskId: string, ctx: JobExecutionContext): Promise<JobPollOutcome>;
  cancel?(externalTaskId: string, job: JobRecord): Promise<void>;
}

export interface DurableJobEngineOptions {
  pollIntervalMs?: number;
  baseBackoffMs?: number;
  defaultConcurrency?: number;
}

/** 将数据库行映射为标准 JobRecord 领域契约 */
export function toJobRecord(row: typeof jobs.$inferSelect): JobRecord {
  return {
    id: row.id,
    projectId: row.projectId,
    episodeId: row.episodeId,
    jobType: row.jobType as JobType,
    status: row.status as JobStatus,
    initiator: row.initiator as JobInitiator,
    directorSessionId: row.directorSessionId,
    batchId: row.batchId,
    targetEntityType: row.targetEntityType as JobTargetEntityType | null,
    targetEntityId: row.targetEntityId,
    expectedEpoch: row.expectedEpoch,
    providerConfigId: row.providerConfigId,
    modelId: row.modelId,
    externalTaskId: row.externalTaskId,
    payload: JSON.parse(row.payloadJson) as Record<string, unknown>,
    result: row.resultJson ? (JSON.parse(row.resultJson) as Record<string, unknown>) : null,
    progressPct: row.progressPct,
    progressMsg: row.progressMsg,
    estimatedCostUsd: row.estimatedCostUsd,
    actualCostUsd: row.actualCostUsd,
    attempts: row.attempts,
    maxAttempts: row.maxAttempts,
    nextRunAt: row.nextRunAt,
    errorCode: row.errorCode as CutDeskErrorCode | null,
    errorMessage: row.errorMessage,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
