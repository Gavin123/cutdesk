import { z } from 'zod';
import { ContinuityAuditReportSchema, ContinuityIssueSchema } from './continuity.js';
import {
  DirectorAttachmentRefSchema,
  DirectorNextActionSchema,
  DirectorQuestionCardSchema,
} from './director-interactive.js';
import { DirectorRichMediaItemSchema, type DirectorRichMediaItem } from './director-rich-media.js';
import { ModalitySchema, VideoModelCapabilitiesSchema } from './modality.js';
export { DirectorRichMediaItemSchema, type DirectorRichMediaItem };
import {
  ID_PREFIXES,
  IsoDateTimeSchema,
  JsonObjectSchema,
  NonEmptyStringSchema,
  prefixedIdSchema,
  RevisionSchema,
} from './primitives.js';

/** 前端工作台主视图枚举 */
export const UiSurfaceSchema = z.enum([
  'projects',
  'pipeline',
  'canvas',
  'split_dual',
  'writer',
  'viral',
  'settings',
  'marketplace',
]);
export type UiSurface = z.infer<typeof UiSurfaceSchema>;

/** 四步流水线当前阶段 */
export const PipelineStageSchema = z.enum(['script', 'assets', 'storyboard', 'export']);
export type PipelineStage = z.infer<typeof PipelineStageSchema>;

/** 总导演会话与工作区唯一作用域判别联合（全局或具体剧目） */
export const DirectorScopeSchema = z.discriminatedUnion('scope', [
  z.object({
    scope: z.literal('global'),
    projectId: z.null(),
  }),
  z.object({
    scope: z.literal('project'),
    projectId: prefixedIdSchema(ID_PREFIXES.project),
  }),
]);
export type DirectorScope = z.infer<typeof DirectorScopeSchema>;

/** 当前窗口聚焦工作面判别联合（区分剧本工坊、爆款复刻与普通页面） */
export const WorkspaceFocusSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('writer'),
    stage: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
    documentId: NonEmptyStringSchema.max(80),
    revision: z.number().int().nonnegative(),
    textLength: z.number().int().nonnegative(),
    selection: z
      .object({
        start: z.number().int().nonnegative(),
        end: z.number().int().nonnegative(),
      })
      .nullable()
      .optional(),
  }),
  z.object({
    kind: z.literal('viral'),
    inputSourceLabel: z.string().max(120).optional(),
    inputUploadedMediaFileId: prefixedIdSchema(ID_PREFIXES.media).nullable().optional(),
    reportId: z.string().max(80).nullable().optional(),
    reportVersion: z.number().int().nonnegative().optional(),
    reportMediaFileId: prefixedIdSchema(ID_PREFIXES.media).nullable().optional(),
    selectedSegmentIndex: z.number().int().positive().nullable().optional(),
    selectedRangeMs: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]).nullable().optional(),
    playerPositionMs: z.number().int().nonnegative().nullable().optional(),
    applyModalOpen: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('generic'),
  }),
]);
export type WorkspaceFocus = z.infer<typeof WorkspaceFocusSchema>;

/** 版本化客户端窗口与工作区身份元数据（防乱序、防跨窗口污染，非服务端授权依据） */
export const ClientWorkspaceMetaSchema = z.object({
  version: z.literal(1),
  clientInstanceId: NonEmptyStringSchema.max(80),
  workspaceId: NonEmptyStringSchema.max(80),
  seq: z.number().int().nonnegative(),
  scope: DirectorScopeSchema,
  focus: WorkspaceFocusSchema,
});
export type ClientWorkspaceMeta = z.infer<typeof ClientWorkspaceMetaSchema>;

/** 前端轻量焦点信标（零页面 Adapter，由全局 workspaceTelemetryStore 自动派生） */
export const ClientUiBeaconSchema = z.object({
  surface: UiSurfaceSchema,
  activeIds: z.object({
    projectId: prefixedIdSchema(ID_PREFIXES.project).nullable(),
    episodeId: prefixedIdSchema(ID_PREFIXES.episode).nullable(),
    pipelineStage: PipelineStageSchema.nullable(),
  }),
  selection: z.object({
    shotIds: z.array(prefixedIdSchema(ID_PREFIXES.shot)),
    assetIds: z.array(prefixedIdSchema(ID_PREFIXES.asset)),
    canvasNodeIds: z.array(NonEmptyStringSchema),
    activeTakeId: prefixedIdSchema(ID_PREFIXES.take).nullable(),
  }),
  viewport: z.object({
    visibleShotRange: z.tuple([z.number().int().positive(), z.number().int().positive()]).optional(),
    canvasZoom: z.number().positive().optional(),
  }),
  /** 当前前端有未保存手敲草稿的实体 ID 集合（用于协同防冲手稿硬保护） */
  dirtyEntityIds: z.array(NonEmptyStringSchema),
  /** 近 60 秒内前端捕获的最近一条报错提示 */
  recentClientError: z
    .object({
      code: z.string().min(1).optional(),
      message: z.string().min(1),
      occurredAt: IsoDateTimeSchema,
    })
    .nullable(),
  /** 当前页面子标签页（设置中心仅限 SettingsSection 枚举，画布为 canvas/split_dual/graph 等） */
  activeTab: z.string().max(64).nullable().optional(),
  /** 当前打开的全局弹窗或抽屉标识（如 colab_compute / job_drawer / command_palette） */
  activeModal: z.enum(['colab_compute', 'job_drawer', 'command_palette']).nullable().optional(),
  /** 当前页面打开的表单/编辑摘要，供总导演感知上下文 */
  formSummary: z.string().max(240).nullable().optional(),
  /** 当前页面的轻量结构化状态摘要（如列表计数、空态、可见告警） */
  pageContextSummary: z.string().max(320).nullable().optional(),
  /** 窗口与工作区版本化元数据（可选，向后兼容旧客户端信标） */
  workspace: ClientWorkspaceMetaSchema.optional(),
  /** 防抢焦点与视角跟随协同控制信号 */
  userActivity: z.object({
    isComposingOrTyping: z.boolean(),
    lastInteractionAgoMs: z.number().int().nonnegative(),
    followDirectorEnabled: z.boolean(),
  }),
});
export type ClientUiBeacon = z.infer<typeof ClientUiBeaconSchema>;

/** 快捷框选投喂总导演的实体胶囊芯片 */
export const EntityChipSchema = z.object({
  entityType: z.enum(['episode', 'scene', 'shot', 'asset', 'wardrobe', 'take', 'canvas_node']),
  entityId: NonEmptyStringSchema,
  label: NonEmptyStringSchema.max(80),
  subtitle: z.string().max(120).optional(),
  thumbUrl: z.string().min(1).nullable().optional(),
});
export type EntityChip = z.infer<typeof EntityChipSchema>;

/** 服务端四维雷达路由健康项 */
export const ModalityRouteHealthSchema = z.object({
  modality: ModalitySchema,
  providerConfigId: prefixedIdSchema(ID_PREFIXES.providerConfig).nullable(),
  modelId: z.string().min(1).nullable(),
  healthy: z.boolean(),
  queuedJobs: z.number().int().nonnegative().default(0),
  remainingBudgetUsd: z.number().nullable().optional(),
});
export type ModalityRouteHealth = z.infer<typeof ModalityRouteHealthSchema>;

/** 首轮及压缩后注入的全态感知基线（<workspace_baseline>） */
export const WorkspaceStateBaselineSchema = z.object({
  seq: z.number().int().nonnegative(),
  capturedAt: IsoDateTimeSchema,
  projectId: prefixedIdSchema(ID_PREFIXES.project).nullable(),
  episodeId: prefixedIdSchema(ID_PREFIXES.episode).nullable(),
  surface: UiSurfaceSchema,
  dirtyEntityIds: z.array(NonEmptyStringSchema),
  selectionChips: z.array(EntityChipSchema),
  modalityRoutes: z.array(ModalityRouteHealthSchema),
  activeVideoCapabilities: VideoModelCapabilitiesSchema.nullable(),
  continuityIssues: z.array(ContinuityIssueSchema),
  activeBatchIds: z.array(NonEmptyStringSchema),
  renderedXml: z.string(),
});
export type WorkspaceStateBaseline = z.infer<typeof WorkspaceStateBaselineSchema>;

/** 后续轮次仅在状态变化时追加的语义增量脉冲（<workspace_delta>） */
export const WorkspaceStateDeltaSchema = z.object({
  seq: z.number().int().positive(),
  baseSeq: z.number().int().nonnegative(),
  capturedAt: IsoDateTimeSchema,
  changes: z.array(
    z.object({
      category: z.enum([
        'surface_selection',
        'model_route',
        'continuity',
        'batch',
        'client_error',
        'dirty_draft',
        'memory_sync',
        'checklist',
      ]),
      summary: NonEmptyStringSchema,
    }),
  ),
  renderedXml: z.string(),
});
export type WorkspaceStateDelta = z.infer<typeof WorkspaceStateDeltaSchema>;

/** 脏草稿或并发版本冲突自动降级生成的行内对比建议卡（proposed_diffs 表） */
export const ProposedDiffStatusSchema = z.enum(['pending', 'accepted', 'rejected']);
export type ProposedDiffStatus = z.infer<typeof ProposedDiffStatusSchema>;

export const ProposedDiffCardSchema = z.object({
  id: prefixedIdSchema(ID_PREFIXES.proposedDiff),
  projectId: prefixedIdSchema(ID_PREFIXES.project),
  directorSessionId: prefixedIdSchema(ID_PREFIXES.directorSession).nullable(),
  entityType: z.enum(['project', 'episode', 'scene', 'shot', 'asset', 'wardrobe']),
  entityId: NonEmptyStringSchema,
  baseRevision: RevisionSchema,
  beforePayload: JsonObjectSchema,
  proposedPayload: JsonObjectSchema,
  rationale: NonEmptyStringSchema,
  status: ProposedDiffStatusSchema,
  createdAt: IsoDateTimeSchema,
});
export type ProposedDiffCard = z.infer<typeof ProposedDiffCardSchema>;

/** 批次完片老手挂机档：显式勾选限额自愈授权（最多 1 轮封顶） */
export const AutoHealGrantSchema = z.object({
  enabled: z.boolean().default(false),
  maxRetryShots: z.number().int().positive().max(20).default(3),
  maxBudgetUsd: z.number().nonnegative().default(1.0),
  maxRounds: z.literal(1).default(1),
});
export type AutoHealGrant = z.infer<typeof AutoHealGrantSchema>;

/** B 类计费/高危操作审批卡（内嵌费用预估 + 一致性预检 + 可选勾选单次限额自愈） */
export const BatchApprovalCardSchema = z.object({
  approvalId: NonEmptyStringSchema,
  sessionId: prefixedIdSchema(ID_PREFIXES.directorSession),
  title: NonEmptyStringSchema.max(120),
  summary: NonEmptyStringSchema.max(500),
  commandType: NonEmptyStringSchema,
  items: z.array(
    z.object({
      itemId: NonEmptyStringSchema,
      label: NonEmptyStringSchema,
      estimatedCostUsd: z.number().nonnegative(),
      selected: z.boolean().default(true),
      warning: z.string().optional(),
    }),
  ),
  estimatedTotalCostUsd: z.number().nonnegative(),
  currency: z.enum(['USD', 'CNY']).default('USD'),
  continuityReport: ContinuityAuditReportSchema.nullable(),
  allowAutoHealOnce: AutoHealGrantSchema.default({
    enabled: false,
    maxRetryShots: 3,
    maxBudgetUsd: 1.0,
    maxRounds: 1,
  }),
  expiresAt: IsoDateTimeSchema,
});
export type BatchApprovalCard = z.infer<typeof BatchApprovalCardSchema>;

/** 总导演表单安全预填目标枚举 */
export const DirectorFormTargetSchema = z.enum([
  'create_project',
  'script_draft',
  'asset_create',
  'asset_meta',
  'shot_editor',
  'voice_binding',
  'writer_idea',
  'writer_script_patch',
  'viral_input',
  'canvas_node_prompt',
]);
export type DirectorFormTarget = z.infer<typeof DirectorFormTargetSchema>;

/** 总导演协同编排动作（受前端 3 秒键鼠活跃锁约束，绝不抢焦点） */
export const DirectorChoreographyEventSchema = z.object({
  /** 唯一编排动作追踪 ID（用于前端执行完路由与 DOM 渲染后回传真实 ACK） */
  actionId: NonEmptyStringSchema.max(80).optional(),
  action: z.enum([
    'navigate',
    'switch_stage',
    'highlight',
    'focus_shot',
    'focus_asset',
    'focus_canvas_node',
    'open_inspector',
    'fill_form',
    'set_control',
    'refresh_view',
  ]),
  surface: UiSurfaceSchema.optional(),
  projectId: prefixedIdSchema(ID_PREFIXES.project).optional(),
  episodeId: prefixedIdSchema(ID_PREFIXES.episode).optional(),
  pipelineStage: PipelineStageSchema.optional(),
  tab: z.string().min(1).max(64).optional(),
  modalId: z.enum(['colab_compute', 'job_drawer', 'command_palette']).optional(),
  entityType: z.enum(['episode', 'scene', 'shot', 'asset', 'wardrobe', 'canvas_node']).optional(),
  entityId: NonEmptyStringSchema.optional(),
  label: z.string().min(1).max(160).optional(),
  formTarget: DirectorFormTargetSchema.optional(),
  formFields: z.record(z.string(), z.unknown()).optional(),
  controlKey: z.string().min(1).max(80).optional(),
  controlValue: z.unknown().optional(),
  autoRefresh: z.boolean().optional(),
  respectUserActivityLock: z.boolean().default(true),
});
export type DirectorChoreographyEvent = z.infer<typeof DirectorChoreographyEventSchema>;

/** 总导演会话生命周期状态 */
export const DirectorSessionStatusSchema = z.enum([
  'idle',
  'running',
  'awaiting_approval',
  'watching_batch',
]);
export type DirectorSessionStatus = z.infer<typeof DirectorSessionStatusSchema>;

/** 版本化标准对话内容片段（与 Pi 内部帧完全解耦，永久保留 UI 原图与固化老化摘要） */
export const CanonicalTurnContentPartSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), text: z.string() }),
  z.object({ kind: z.literal('thinking'), text: z.string() }),
  z.object({ kind: z.literal('media_ref'), mediaFileId: prefixedIdSchema(ID_PREFIXES.media), caption: z.string().optional() }),
  z.object({ kind: z.literal('tool_call'), toolCallId: NonEmptyStringSchema, toolName: NonEmptyStringSchema, args: JsonObjectSchema }),
  z.object({
    kind: z.literal('tool_result'),
    toolCallId: NonEmptyStringSchema,
    toolName: NonEmptyStringSchema,
    isError: z.boolean().default(false),
    text: z.string(),
    mediaFileIds: z.array(prefixedIdSchema(ID_PREFIXES.media)).default([]),
    /** 落库时一次性固化的不可变老化摘要（≤ 150 字），第 4 轮由 convertToLlm 直接投影 */
    compactSummary: z.string().max(300).optional(),
    details: JsonObjectSchema.optional(),
  }),
  z.object({ kind: z.literal('approval_card'), card: BatchApprovalCardSchema }),
  z.object({ kind: z.literal('proposed_diff'), diffId: prefixedIdSchema(ID_PREFIXES.proposedDiff) }),
  z.object({ kind: z.literal('rich_media'), items: z.array(DirectorRichMediaItemSchema) }),
  z.object({ kind: z.literal('question_card'), card: DirectorQuestionCardSchema }),
  z.object({ kind: z.literal('next_actions'), actions: z.array(DirectorNextActionSchema).max(4) }),
  z.object({ kind: z.literal('attachments'), items: z.array(DirectorAttachmentRefSchema).max(4) }),
]);
export type CanonicalTurnContentPart = z.infer<typeof CanonicalTurnContentPartSchema>;

/** 单条版本化标准对话记录 */
export const CanonicalTurnRecordSchema = z.object({
  turnId: NonEmptyStringSchema,
  turnIndex: z.number().int().nonnegative(),
  role: z.enum(['user', 'assistant', 'tool_result', 'checkpoint']),
  parts: z.array(CanonicalTurnContentPartSchema),
  workspaceDeltaXml: z.string().optional(),
  createdAt: IsoDateTimeSchema,
});
export type CanonicalTurnRecord = z.infer<typeof CanonicalTurnRecordSchema>;

/** director_sessions.transcript_json 持久化信封（免疫 Pi SDK 跨版本升级坏档） */
export const CanonicalTranscriptEnvelopeSchema = z.object({
  schemaVersion: z.literal(1),
  turns: z.array(CanonicalTurnRecordSchema),
});
export type CanonicalTranscriptEnvelope = z.infer<typeof CanonicalTranscriptEnvelopeSchema>;
