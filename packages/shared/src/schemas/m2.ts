import { z } from 'zod';
import {
  ID_PREFIXES,
  IsoDateTimeSchema,
  JsonObjectSchema,
  NonEmptyStringSchema,
  prefixedIdSchema,
} from './primitives.js';
import {
  BatchApprovalCardSchema,
  CanonicalTranscriptEnvelopeSchema,
  DirectorSessionStatusSchema,
} from './telemetry.js';

/** 自由试验画布节点载荷结构（与 domain.ts CanvasNodeSchema.freeformPayload 配合使用） */
export const CanvasFreeformPayloadSchema = z.object({
  title: z.string().max(120).default('自由试验节点'),
  prompt: z.string().max(4000).default(''),
  modality: z.enum(['image', 'video', 'text']).default('image'),
  nodeRole: z.enum(['image', 'video', 'text', 'group']).optional(),
  groupColor: z.string().max(32).optional(),
  parentGroupId: z.string().max(80).nullable().optional(),
  width: z.number().min(120).max(4000).optional(),
  height: z.number().min(80).max(4000).optional(),
  aspectRatio: z.string().max(16).optional(),
  durationSec: z.number().positive().max(60).optional(),
  mediaFileId: prefixedIdSchema(ID_PREFIXES.media).nullable().optional(),
  providerConfigId: prefixedIdSchema(ID_PREFIXES.providerConfig).nullable().optional(),
  modelId: z.string().max(120).nullable().optional(),
  targetShotId: prefixedIdSchema(ID_PREFIXES.shot).nullable().optional(),
  takeIds: z.array(prefixedIdSchema(ID_PREFIXES.take)).default([]),
  activeTakeId: prefixedIdSchema(ID_PREFIXES.take).nullable().optional(),
  notes: z.string().max(1000).default(''),
});
export type CanvasFreeformPayload = z.infer<typeof CanvasFreeformPayloadSchema>;

/** 总导演项目级长期记忆分类 */
export const DirectorMemoryCategorySchema = z.enum([
  'world_rule',
  'style_decree',
  'character_arc',
  'user_preference',
]);
export type DirectorMemoryCategory = z.infer<typeof DirectorMemoryCategorySchema>;

export const DirectorMemorySchema = z.object({
  id: prefixedIdSchema(ID_PREFIXES.directorMemory),
  projectId: prefixedIdSchema(ID_PREFIXES.project),
  category: DirectorMemoryCategorySchema,
  content: NonEmptyStringSchema.max(600),
  source: z.enum(['user', 'auto_extracted']).default('user'),
  enabled: z.boolean().default(true),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type DirectorMemory = z.infer<typeof DirectorMemorySchema>;

/** 持久化制片任务板条目 */
export const ProductionChecklistItemSchema = z.object({
  id: NonEmptyStringSchema.max(64),
  title: NonEmptyStringSchema.max(200),
  status: z.enum(['pending', 'in_progress', 'done', 'blocked']).default('pending'),
  note: z.string().max(400).optional(),
  entityId: z.string().max(80).optional(),
});
export type ProductionChecklistItem = z.infer<typeof ProductionChecklistItemSchema>;

export const ProductionChecklistSchema = z.object({
  id: prefixedIdSchema(ID_PREFIXES.checklist),
  projectId: prefixedIdSchema(ID_PREFIXES.project),
  episodeId: prefixedIdSchema(ID_PREFIXES.episode).nullable(),
  directorSessionId: prefixedIdSchema(ID_PREFIXES.directorSession).nullable(),
  items: z.array(ProductionChecklistItemSchema),
  updatedAt: IsoDateTimeSchema,
});
export type ProductionChecklist = z.infer<typeof ProductionChecklistSchema>;

/** 总导演会话摘要与详情契约（按全局/项目作用域判别联合，全局分支不含虚构 projectTitle） */
const DirectorSessionSummaryBaseSchema = z.object({
  id: prefixedIdSchema(ID_PREFIXES.directorSession),
  title: NonEmptyStringSchema.max(120),
  status: DirectorSessionStatusSchema,
  unlockedToolsets: z.array(z.string()),
  activeSkillIds: z.array(z.string()),
  activeBatchId: z.string().nullable(),
  hasPendingApproval: z.boolean(),
  turnCount: z.number().int().nonnegative(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});

const GlobalDirectorSessionSummarySchema = DirectorSessionSummaryBaseSchema.extend({
  scope: z.literal('global'),
  projectId: z.null(),
});

const ProjectDirectorSessionSummarySchema = DirectorSessionSummaryBaseSchema.extend({
  scope: z.literal('project'),
  projectId: prefixedIdSchema(ID_PREFIXES.project),
  projectTitle: z.string().max(160).optional(),
});

export const DirectorSessionSummarySchema = z.discriminatedUnion('scope', [
  GlobalDirectorSessionSummarySchema,
  ProjectDirectorSessionSummarySchema,
]);
export type DirectorSessionSummary = z.infer<typeof DirectorSessionSummarySchema>;

const DirectorSessionDetailExtraShape = {
  checkpointSummary: z.string().nullable(),
  pendingApproval: BatchApprovalCardSchema.nullable(),
  transcript: CanonicalTranscriptEnvelopeSchema,
};

export const DirectorSessionDetailSchema = z.discriminatedUnion('scope', [
  GlobalDirectorSessionSummarySchema.extend(DirectorSessionDetailExtraShape),
  ProjectDirectorSessionSummarySchema.extend(DirectorSessionDetailExtraShape),
]);
export type DirectorSessionDetail = z.infer<typeof DirectorSessionDetailSchema>;

/** Anchor-Diff 视觉审片单镜结论与批次验收报告 */
export const VisionQaShotVerdictSchema = z.object({
  shotId: prefixedIdSchema(ID_PREFIXES.shot),
  shotNo: z.number().int().positive(),
  score: z.number().int().min(0).max(100),
  verdict: z.enum(['pass', 'warn', 'fail', 'vision_unsupported']),
  issues: z.array(z.string()),
  suggestedPromptFix: z.string().optional(),
  comparisonMediaId: prefixedIdSchema(ID_PREFIXES.media).nullable().optional(),
  compactSummary: z.string().max(300),
});
export type VisionQaShotVerdict = z.infer<typeof VisionQaShotVerdictSchema>;

export const VisionQaBatchReportSchema = z.object({
  batchId: z.string().min(1),
  visionSupported: z.boolean(),
  passedCount: z.number().int().nonnegative(),
  warnCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  verdicts: z.array(VisionQaShotVerdictSchema),
  summary: z.string(),
});
export type VisionQaBatchReport = z.infer<typeof VisionQaBatchReportSchema>;

/** 外部 MCP Client 服务器持久化配置契约 */
export const McpTransportTypeSchema = z.enum(['streamable_http', 'sse', 'stdio']);
export type McpTransportType = z.infer<typeof McpTransportTypeSchema>;

export const McpServerTransportConfigSchema = z.object({
  command: z.string().min(1).optional(),
  args: z.array(z.string()).default([]),
  cwd: z.string().optional(),
  env: z.record(z.string(), z.string()).default({}),
  url: z.string().url().optional(),
  headers: z.record(z.string(), z.string()).default({}),
  allowLocalService: z.boolean().default(false),
  timeoutMs: z.number().int().min(1000).max(120_000).default(30_000),
  maxOutputBytes: z.number().int().min(1024).max(131_072).default(24_576),
});
export type McpServerTransportConfig = z.infer<typeof McpServerTransportConfigSchema>;

export const McpServerRecordSchema = z.object({
  id: prefixedIdSchema(ID_PREFIXES.mcpServer),
  name: NonEmptyStringSchema.max(80),
  transport: McpTransportTypeSchema,
  config: McpServerTransportConfigSchema,
  enabled: z.boolean(),
  lastProbeAt: IsoDateTimeSchema.nullable(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type McpServerRecord = z.infer<typeof McpServerRecordSchema>;

/** 内置实用 MCP 工具套件契约（进程内零子进程、100% SSRF 受控、零强制 Key 开箱即用） */
export const BuiltinMcpToolMetaSchema = z.object({
  name: NonEmptyStringSchema,
  label: NonEmptyStringSchema,
  description: z.string(),
});
export type BuiltinMcpToolMeta = z.infer<typeof BuiltinMcpToolMetaSchema>;

export const BuiltinMcpOptionalSecretFieldSchema = z.object({
  key: NonEmptyStringSchema,
  label: NonEmptyStringSchema,
  placeholder: z.string(),
  configured: z.boolean(),
  maskedValue: z.string().nullable(),
});
export type BuiltinMcpOptionalSecretField = z.infer<typeof BuiltinMcpOptionalSecretFieldSchema>;

export const BuiltinMcpServerRecordSchema = z.object({
  id: NonEmptyStringSchema,
  name: NonEmptyStringSchema,
  description: z.string(),
  category: z.enum(['web_search', 'studio_utils']),
  enabled: z.boolean(),
  zeroKeyReady: z.boolean(),
  activeEngineHint: z.string(),
  tools: z.array(BuiltinMcpToolMetaSchema),
  optionalSecrets: z.array(BuiltinMcpOptionalSecretFieldSchema).default([]),
});
export type BuiltinMcpServerRecord = z.infer<typeof BuiltinMcpServerRecordSchema>;

export const CommunityMcpPresetSchema = z.object({
  id: NonEmptyStringSchema,
  name: NonEmptyStringSchema,
  description: z.string(),
  transport: McpTransportTypeSchema,
  command: z.string().optional(),
  args: z.array(z.string()).default([]),
  url: z.string().optional(),
  requiresApiKeyHint: z.string().optional(),
});
export type CommunityMcpPreset = z.infer<typeof CommunityMcpPresetSchema>;

/** 独立 AI 剧本工坊（Writer Studio）四阶段金字塔数据结构 */
export const WriterSparkOptionSchema = z.object({
  id: NonEmptyStringSchema,
  title: NonEmptyStringSchema.max(100),
  logline: NonEmptyStringSchema.max(400),
  genre: z.string().max(60),
  hook: z.string().max(300),
  conflictCore: z.string().max(300),
});
export type WriterSparkOption = z.infer<typeof WriterSparkOptionSchema>;

export const WriterStoryBibleSchema = z.object({
  title: NonEmptyStringSchema.max(120),
  logline: NonEmptyStringSchema.max(500),
  worldRules: z.array(z.string()).default([]),
  styleTone: z.string().max(240).default(''),
  characters: z.array(
    z.object({
      name: NonEmptyStringSchema,
      role: z.string().max(80),
      arc: z.string().max(300),
      visualAnchor: z.string().max(300),
    }),
  ),
  episodeCount: z.number().int().min(1).max(120).default(3),
});
export type WriterStoryBible = z.infer<typeof WriterStoryBibleSchema>;

export const WriterEpisodeOutlineSchema = z.object({
  episodeNo: z.number().int().positive(),
  title: NonEmptyStringSchema.max(120),
  hook: z.string().max(300),
  beats: z.array(z.string()),
  cliffhanger: z.string().max(300),
});
export type WriterEpisodeOutline = z.infer<typeof WriterEpisodeOutlineSchema>;

export const WriterDoctorReportSchema = z.object({
  score: z.number().int().min(0).max(100),
  strengths: z.array(z.string()),
  issues: z.array(
    z.object({
      severity: z.enum(['high', 'medium', 'low']),
      category: z.string(),
      detail: z.string(),
      fixSuggestion: z.string(),
    }),
  ),
  revisedExcerpt: z.string().optional(),
});
export type WriterDoctorReport = z.infer<typeof WriterDoctorReportSchema>;

/** 爆款拉片工坊（Viral Studio）切点拆解与复刻配方契约 */
export const ViralCutSegmentSchema = z.object({
  index: z.number().int().positive(),
  startSec: z.number().nonnegative(),
  endSec: z.number().positive(),
  durationSec: z.number().positive(),
  shotSize: z.string().max(40),
  cameraMove: z.string().max(60),
  pacingNote: z.string().max(200),
  visualTemplate: z.string().max(500),
  dialogueBeat: z.string().max(300).default(''),
});
export type ViralCutSegment = z.infer<typeof ViralCutSegmentSchema>;

export const ViralFormulaReportSchema = z.object({
  sourceLabel: NonEmptyStringSchema.max(120),
  totalDurationSec: z.number().nonnegative(),
  avgShotDurationSec: z.number().nonnegative(),
  hookSummary: z.string().max(400),
  rhythmPattern: z.string().max(300),
  segments: z.array(ViralCutSegmentSchema),
  meta: JsonObjectSchema.optional(),
});
export type ViralFormulaReport = z.infer<typeof ViralFormulaReportSchema>;
