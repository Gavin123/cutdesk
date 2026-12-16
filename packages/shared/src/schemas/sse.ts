import { z } from 'zod';
import { CutDeskErrorCodeSchema } from '../errors/codes.js';
import { JobBatchSummarySchema, JobRecordSchema, JobStatusSchema } from './job.js';
import {
  ID_PREFIXES,
  IsoDateTimeSchema,
  JsonObjectSchema,
  NonEmptyStringSchema,
  prefixedIdSchema,
  RevisionSchema,
} from './primitives.js';
import { DIRECTOR_SSE_EVENT_SCHEMAS } from './director-sse-schemas.js';

/** 全局单通道 SSE 判别联合载荷 */
export const CutDeskSsePayloadSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('system.connected'),
    serverTime: IsoDateTimeSchema,
    replayedCount: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('system.heartbeat'),
    serverTime: IsoDateTimeSchema,
  }),
  z.object({
    type: z.literal('job.created'),
    job: JobRecordSchema,
  }),
  z.object({
    type: z.literal('job.progress'),
    jobId: prefixedIdSchema(ID_PREFIXES.job),
    projectId: prefixedIdSchema(ID_PREFIXES.project),
    batchId: z.string().min(1).nullable(),
    progressPct: z.number().int().min(0).max(100),
    progressMsg: z.string(),
  }),
  z.object({
    type: z.literal('job.status_changed'),
    jobId: prefixedIdSchema(ID_PREFIXES.job),
    projectId: prefixedIdSchema(ID_PREFIXES.project),
    batchId: z.string().min(1).nullable(),
    status: JobStatusSchema,
    result: JsonObjectSchema.nullable().optional(),
    errorCode: CutDeskErrorCodeSchema.nullable().optional(),
    errorMessage: z.string().nullable().optional(),
  }),
  z.object({
    type: z.literal('batch.completed'),
    summary: JobBatchSummarySchema,
  }),
  /** 归一化实体增量补丁：同步驱动分镜表、画布与 Inspector 零漂移更新 */
  z.object({
    type: z.literal('entity.updated'),
    projectId: prefixedIdSchema(ID_PREFIXES.project),
    entityType: z.enum([
      'project',
      'episode',
      'scene',
      'shot',
      'asset',
      'asset_relation',
      'wardrobe',
      'shot_asset_ref',
      'take',
      'canvas_node',
      'canvas_edge',
      'proposed_diff',
    ]),
    entityId: NonEmptyStringSchema,
    operation: z.enum(['created', 'patched', 'deleted']),
    revision: RevisionSchema.optional(),
    patch: JsonObjectSchema.optional(),
  }),
  z.object({
    type: z.literal('command.executed'),
    commandId: prefixedIdSchema(ID_PREFIXES.command),
    projectId: prefixedIdSchema(ID_PREFIXES.project),
    commandType: NonEmptyStringSchema,
    label: NonEmptyStringSchema,
    canUndo: z.boolean(),
  }),
  z.object({
    type: z.literal('command.undone'),
    commandId: prefixedIdSchema(ID_PREFIXES.command),
    projectId: prefixedIdSchema(ID_PREFIXES.project),
    label: NonEmptyStringSchema,
  }),
  z.object({
    type: z.literal('command.redone'),
    commandId: prefixedIdSchema(ID_PREFIXES.command),
    projectId: prefixedIdSchema(ID_PREFIXES.project),
    label: NonEmptyStringSchema,
  }),
  z.object({
    type: z.literal('provider.status_changed'),
    providerConfigId: prefixedIdSchema(ID_PREFIXES.providerConfig),
    healthy: z.boolean(),
    message: z.string().optional(),
  }),
  ...DIRECTOR_SSE_EVENT_SCHEMAS,
]);
export type CutDeskSsePayload = z.infer<typeof CutDeskSsePayloadSchema>;

/** 带 Last-Event-ID 序号与时间戳的完整单通道 SSE 信封 */
export const CutDeskSseEventSchema = z.object({
  id: NonEmptyStringSchema,
  timestamp: IsoDateTimeSchema,
  projectId: prefixedIdSchema(ID_PREFIXES.project).optional(),
  sessionScope: z.enum(['global', 'project']).optional(),
  targetClientInstanceId: NonEmptyStringSchema.max(80).optional(),
  payload: CutDeskSsePayloadSchema,
});
export type CutDeskSseEvent = z.infer<typeof CutDeskSseEventSchema>;
