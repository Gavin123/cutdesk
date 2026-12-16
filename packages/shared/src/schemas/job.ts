import { z } from 'zod';
import { CutDeskErrorCodeSchema } from '../errors/codes.js';
import {
  EpochSchema,
  ID_PREFIXES,
  IsoDateTimeSchema,
  JsonObjectSchema,
  NonEmptyStringSchema,
  prefixedIdSchema,
} from './primitives.js';

/** Durable Job Engine 托管的全部长耗时任务类型 */
export const JobTypeSchema = z.enum([
  'script_breakdown',
  'asset_extraction',
  'image_generate',
  'image_edit',
  'video_generate',
  'tts_synthesize',
  'media_ingest',
  'tail_frame_extract',
  'vision_qa',
  'video_export',
  'viral_deconstruct',
  'colab_warmup',
]);
export type JobType = z.infer<typeof JobTypeSchema>;

/** Durable Job 有限状态机 */
export const JobStatusSchema = z.enum([
  'queued',
  'running',
  'polling',
  'succeeded',
  'failed',
  'cancelled',
]);
export type JobStatus = z.infer<typeof JobStatusSchema>;

/** 终态任务集合 */
export const TERMINAL_JOB_STATUSES = ['succeeded', 'failed', 'cancelled'] as const;

/** 任务发起者来源（用于 JobBatchBarrier 精确回唤总导演） */
export const JobInitiatorSchema = z.enum(['user', 'director', 'mcp']);
export type JobInitiator = z.infer<typeof JobInitiatorSchema>;

/** 任务关联的目标业务实体大类 */
export const JobTargetEntityTypeSchema = z.enum([
  'project',
  'episode',
  'scene',
  'shot',
  'asset',
  'wardrobe',
  'canvas_node',
  'media',
]);
export type JobTargetEntityType = z.infer<typeof JobTargetEntityTypeSchema>;

/** 持久化任务完整记录（jobs 表） */
export const JobRecordSchema = z.object({
  id: prefixedIdSchema(ID_PREFIXES.job),
  projectId: prefixedIdSchema(ID_PREFIXES.project),
  episodeId: prefixedIdSchema(ID_PREFIXES.episode).nullable().default(null),
  jobType: JobTypeSchema,
  status: JobStatusSchema,
  initiator: JobInitiatorSchema,
  directorSessionId: prefixedIdSchema(ID_PREFIXES.directorSession).nullable().default(null),
  batchId: z.string().min(1).nullable().default(null),
  targetEntityType: JobTargetEntityTypeSchema.nullable().default(null),
  targetEntityId: z.string().min(1).nullable().default(null),
  /** CAS 乐观锁预期代次，防止慢任务覆盖最新定版 */
  expectedEpoch: EpochSchema.nullable().default(null),
  providerConfigId: prefixedIdSchema(ID_PREFIXES.providerConfig).nullable().default(null),
  modelId: z.string().min(1).nullable().default(null),
  externalTaskId: z.string().min(1).nullable().default(null),
  payload: JsonObjectSchema.default({}),
  result: JsonObjectSchema.nullable().default(null),
  progressPct: z.number().int().min(0).max(100).default(0),
  progressMsg: z.string().default(''),
  estimatedCostUsd: z.number().nonnegative().nullable().default(null),
  actualCostUsd: z.number().nonnegative().nullable().default(null),
  attempts: z.number().int().nonnegative().default(0),
  maxAttempts: z.number().int().positive().default(3),
  nextRunAt: IsoDateTimeSchema.nullable().default(null),
  errorCode: CutDeskErrorCodeSchema.nullable().default(null),
  errorMessage: z.string().nullable().default(null),
  startedAt: IsoDateTimeSchema.nullable().default(null),
  finishedAt: IsoDateTimeSchema.nullable().default(null),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type JobRecord = z.infer<typeof JobRecordSchema>;

/** 批次监工聚合快照（供 JobBatchBarrier 与前端任务胶囊展示） */
export const JobBatchSummarySchema = z.object({
  batchId: NonEmptyStringSchema,
  projectId: prefixedIdSchema(ID_PREFIXES.project),
  episodeId: prefixedIdSchema(ID_PREFIXES.episode).nullable(),
  total: z.number().int().nonnegative(),
  queued: z.number().int().nonnegative(),
  running: z.number().int().nonnegative(),
  polling: z.number().int().nonnegative(),
  succeeded: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  cancelled: z.number().int().nonnegative(),
  isTerminal: z.boolean(),
  estimatedTotalCostUsd: z.number().nonnegative(),
  actualTotalCostUsd: z.number().nonnegative(),
});
export type JobBatchSummary = z.infer<typeof JobBatchSummarySchema>;
