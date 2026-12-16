import { z } from 'zod';
import { CutDeskErrorCodeSchema } from '../errors/codes.js';
import { DirectorNextActionSchema, DirectorQuestionCardSchema } from './director-interactive.js';
import { DirectorRichMediaItemSchema } from './director-rich-media.js';
import { DirectorMemorySchema, ProductionChecklistSchema } from './m2.js';
import {
  ID_PREFIXES,
  JsonObjectSchema,
  NonEmptyStringSchema,
  prefixedIdSchema,
} from './primitives.js';
import {
  BatchApprovalCardSchema,
  DirectorChoreographyEventSchema,
  DirectorSessionStatusSchema,
  ProposedDiffCardSchema,
} from './telemetry.js';

/** 防腐层 event-mapper.ts 输出的稳定总导演 SSE 事件成员集合 */
export const DIRECTOR_SSE_EVENT_SCHEMAS = [
  z.object({
    type: z.literal('director.turn_start'),
    sessionId: prefixedIdSchema(ID_PREFIXES.directorSession),
    turnId: NonEmptyStringSchema,
  }),
  z.object({
    type: z.literal('director.text_delta'),
    sessionId: prefixedIdSchema(ID_PREFIXES.directorSession),
    turnId: NonEmptyStringSchema,
    delta: z.string(),
  }),
  z.object({
    type: z.literal('director.thinking_delta'),
    sessionId: prefixedIdSchema(ID_PREFIXES.directorSession),
    turnId: NonEmptyStringSchema,
    delta: z.string(),
  }),
  z.object({
    type: z.literal('director.tool_start'),
    sessionId: prefixedIdSchema(ID_PREFIXES.directorSession),
    toolCallId: NonEmptyStringSchema,
    toolName: NonEmptyStringSchema,
    args: JsonObjectSchema,
  }),
  z.object({
    type: z.literal('director.tool_progress'),
    sessionId: prefixedIdSchema(ID_PREFIXES.directorSession),
    toolCallId: NonEmptyStringSchema,
    toolName: NonEmptyStringSchema,
    progressPct: z.number().int().min(0).max(100).optional(),
    message: z.string(),
  }),
  z.object({
    type: z.literal('director.tool_end'),
    sessionId: prefixedIdSchema(ID_PREFIXES.directorSession),
    toolCallId: NonEmptyStringSchema,
    toolName: NonEmptyStringSchema,
    isError: z.boolean(),
    summary: z.string(),
  }),
  z.object({
    type: z.literal('director.approval_required'),
    sessionId: prefixedIdSchema(ID_PREFIXES.directorSession),
    card: BatchApprovalCardSchema,
  }),
  z.object({
    type: z.literal('director.proposed_diff'),
    sessionId: prefixedIdSchema(ID_PREFIXES.directorSession),
    diff: ProposedDiffCardSchema,
  }),
  z.object({
    type: z.literal('director.choreography'),
    sessionId: prefixedIdSchema(ID_PREFIXES.directorSession),
    targetClientInstanceId: NonEmptyStringSchema.max(80).optional(),
    targetWorkspaceId: NonEmptyStringSchema.max(80).optional(),
    choreography: DirectorChoreographyEventSchema,
  }),
  z.object({
    type: z.literal('director.rich_media'),
    sessionId: prefixedIdSchema(ID_PREFIXES.directorSession),
    turnId: NonEmptyStringSchema,
    toolCallId: NonEmptyStringSchema.optional(),
    items: z.array(DirectorRichMediaItemSchema),
  }),
  z.object({
    type: z.literal('director.question'),
    sessionId: prefixedIdSchema(ID_PREFIXES.directorSession),
    turnId: NonEmptyStringSchema,
    card: DirectorQuestionCardSchema,
  }),
  z.object({
    type: z.literal('director.next_actions'),
    sessionId: prefixedIdSchema(ID_PREFIXES.directorSession),
    turnId: NonEmptyStringSchema,
    actions: z.array(DirectorNextActionSchema),
  }),
  z.object({
    type: z.literal('director.checklist_updated'),
    projectId: prefixedIdSchema(ID_PREFIXES.project),
    checklist: ProductionChecklistSchema,
  }),
  z.object({
    type: z.literal('director.memories_updated'),
    projectId: prefixedIdSchema(ID_PREFIXES.project),
    memories: z.array(DirectorMemorySchema),
  }),
  z.object({
    type: z.literal('director.turn_end'),
    sessionId: prefixedIdSchema(ID_PREFIXES.directorSession),
    turnId: NonEmptyStringSchema,
    status: DirectorSessionStatusSchema,
  }),
  z.object({
    type: z.literal('director.error'),
    sessionId: prefixedIdSchema(ID_PREFIXES.directorSession),
    code: CutDeskErrorCodeSchema,
    message: NonEmptyStringSchema,
  }),
] as const;

/** 稳定总导演判别联合事件协议 */
export const CutDeskDirectorSseEventSchema = z.discriminatedUnion('type', DIRECTOR_SSE_EVENT_SCHEMAS);
export type CutDeskDirectorSseEvent = z.infer<typeof CutDeskDirectorSseEventSchema>;
