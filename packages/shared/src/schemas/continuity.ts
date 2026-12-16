import { z } from 'zod';
import { ShotContinuityStatusSchema } from './domain.js';
import {
  ID_PREFIXES,
  IsoDateTimeSchema,
  JsonObjectSchema,
  prefixedIdSchema,
} from './primitives.js';

/** 角色资产单人白底双槽枚举（全面取消多格拼图三视图，仅保留单人主定妆卡与造型/视角独立单图卡） */
export const CharacterMediaSlotSchema = z.enum(['identity_portrait', 'wardrobe']);
export type CharacterMediaSlot = z.infer<typeof CharacterMediaSlotSchema>;

/** 仅允许注入视频多图参考槽的角色白名单槽位（单人纯净白底独立单图，从源头根绝拼图污染） */
export const VIDEO_ALLOWED_CHARACTER_SLOTS = ['identity_portrait', 'wardrobe'] as const;
export const VideoAllowedCharacterSlotSchema = z.enum(VIDEO_ALLOWED_CHARACTER_SLOTS);
export type VideoAllowedCharacterSlot = z.infer<typeof VideoAllowedCharacterSlotSchema>;

/** Pre-Flight 一致性预检问题级别 */
export const ContinuityIssueSeveritySchema = z.enum(['error', 'warning', 'info']);
export type ContinuityIssueSeverity = z.infer<typeof ContinuityIssueSeveritySchema>;

/** Pre-Flight 一致性预检问题码（8 类核心一致性病灶） */
export const ContinuityIssueCodeSchema = z.enum([
  'missing_portrait',
  'ref_images_exceed_model_cap',
  'duration_exceeds_model_cap',
  'stale_upstream',
  'missing_spatial_blocking',
  'too_many_characters_in_shot',
  'missing_tts_binding',
  'missing_scene_env',
]);
export type ContinuityIssueCode = z.infer<typeof ContinuityIssueCodeSchema>;

/** 单条一致性病灶记录 */
export const ContinuityIssueSchema = z.object({
  code: ContinuityIssueCodeSchema,
  severity: ContinuityIssueSeveritySchema,
  entityType: z.enum(['project', 'episode', 'scene', 'shot', 'asset']),
  entityId: z.string().min(1),
  shotNo: z.number().int().positive().optional(),
  message: z.string().min(1),
  suggestedFix: z.string().min(1).optional(),
  metadata: JsonObjectSchema.optional(),
});
export type ContinuityIssue = z.infer<typeof ContinuityIssueSchema>;

/** 尾帧接首帧依赖链状态 */
export const TailFrameLinkStateSchema = z.object({
  shotId: prefixedIdSchema(ID_PREFIXES.shot),
  upstreamShotId: prefixedIdSchema(ID_PREFIXES.shot),
  upstreamTakeId: prefixedIdSchema(ID_PREFIXES.take).nullable(),
  status: ShotContinuityStatusSchema,
  extractedFrameMediaId: prefixedIdSchema(ID_PREFIXES.media).nullable(),
});
export type TailFrameLinkState = z.infer<typeof TailFrameLinkStateSchema>;

/** 生成前 Pre-Flight 一致性预检雷达完整报告 */
export const ContinuityAuditReportSchema = z.object({
  projectId: prefixedIdSchema(ID_PREFIXES.project),
  episodeId: prefixedIdSchema(ID_PREFIXES.episode).nullable(),
  auditedAt: IsoDateTimeSchema,
  targetVideoModelId: z.string().min(1).nullable(),
  passed: z.boolean(),
  errorCount: z.number().int().nonnegative(),
  warningCount: z.number().int().nonnegative(),
  estimatedTruncationCount: z.number().int().nonnegative().default(0),
  issues: z.array(ContinuityIssueSchema),
});
export type ContinuityAuditReport = z.infer<typeof ContinuityAuditReportSchema>;
