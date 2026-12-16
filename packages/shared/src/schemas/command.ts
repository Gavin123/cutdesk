import { z } from 'zod';
import {
  ID_PREFIXES,
  IsoDateTimeSchema,
  JsonObjectSchema,
  NonEmptyStringSchema,
  prefixedIdSchema,
  RevisionSchema,
} from './primitives.js';

/** 命令调用方身份 */
export const CommandActorSchema = z.enum(['user', 'director', 'mcp']);
export type CommandActor = z.infer<typeof CommandActorSchema>;

/** A/B 类安全分级（驱动 Pi beforeToolCall 代码级硬闸门） */
export const CommandSafetyClassSchema = z.enum([
  'read_only',
  'reversible_mutation',
  'billable_confirm',
]);
export type CommandSafetyClass = z.infer<typeof CommandSafetyClassSchema>;

/** 读并行 / 写串行工具执行策略（对齐 Pi 1.9.0 AgentTool.executionMode） */
export const CommandExecutionModeSchema = z.enum(['parallel', 'sequential']);
export type CommandExecutionMode = z.infer<typeof CommandExecutionModeSchema>;

/** 操作级撤销快照范围 */
export const UndoScopeSchema = z.enum(['none', 'single_entity', 'episode_batch', 'project_batch']);
export type UndoScope = z.infer<typeof UndoScopeSchema>;

/** B 类计费守卫要求 */
export const CostGuardRequirementSchema = z.object({
  required: z.boolean(),
  estimatedCostUsd: z.number().nonnegative(),
  currency: z.enum(['USD', 'CNY']).default('USD'),
  itemCount: z.number().int().nonnegative(),
  summary: NonEmptyStringSchema,
  requiresContinuityPreflight: z.boolean().default(true),
});
export type CostGuardRequirement = z.infer<typeof CostGuardRequirementSchema>;

/** 命令执行上下文（用于并发冲突、手稿防冲与 B 类令牌校验） */
export const CommandContextSchema = z.object({
  actor: CommandActorSchema,
  projectId: prefixedIdSchema(ID_PREFIXES.project),
  episodeId: prefixedIdSchema(ID_PREFIXES.episode).optional(),
  directorSessionId: prefixedIdSchema(ID_PREFIXES.directorSession).optional(),
  expectedRevision: RevisionSchema.optional(),
  /** 前端未保存手稿实体 ID 列表，命中时自动降级为 ProposedDiff 零覆写 */
  dirtyEntityIds: z.array(NonEmptyStringSchema).default([]),
  approvalToken: NonEmptyStringSchema.optional(),
});
export type CommandContext = z.infer<typeof CommandContextSchema>;

/** 命令变更实体摘要 */
export const AffectedEntitySchema = z.object({
  entityType: z.enum([
    'project',
    'episode',
    'scene',
    'shot',
    'asset',
    'wardrobe',
    'take',
    'canvas_node',
    'canvas_edge',
  ]),
  entityId: NonEmptyStringSchema,
  newRevision: RevisionSchema.optional(),
});
export type AffectedEntity = z.infer<typeof AffectedEntitySchema>;

/** CommandDispatcher 统一写操作回执 */
export const MutationReceiptSchema = z.object({
  status: z.enum(['applied', 'proposed_diff', 'requires_approval']),
  commandId: prefixedIdSchema(ID_PREFIXES.command).nullable(),
  commandType: NonEmptyStringSchema,
  label: NonEmptyStringSchema,
  affectedEntities: z.array(AffectedEntitySchema).default([]),
  proposedDiffId: prefixedIdSchema(ID_PREFIXES.proposedDiff).optional(),
  canUndo: z.boolean(),
});
export type MutationReceipt = z.infer<typeof MutationReceiptSchema>;

/** 持久化操作历史记录（command_history 表） */
export const CommandHistoryRecordSchema = z.object({
  id: prefixedIdSchema(ID_PREFIXES.command),
  projectId: prefixedIdSchema(ID_PREFIXES.project),
  episodeId: prefixedIdSchema(ID_PREFIXES.episode).nullable(),
  actor: CommandActorSchema,
  directorSessionId: prefixedIdSchema(ID_PREFIXES.directorSession).nullable(),
  commandType: NonEmptyStringSchema,
  undoScope: UndoScopeSchema,
  label: NonEmptyStringSchema,
  beforeSnapshot: JsonObjectSchema,
  afterSnapshot: JsonObjectSchema,
  isUndone: z.boolean().default(false),
  createdAt: IsoDateTimeSchema,
});
export type CommandHistoryRecord = z.infer<typeof CommandHistoryRecordSchema>;

/** 重负载无头隔离子实例 PiTaskRunner 回传给主总导演的紧凑摘要（严格 ≤ 500 tokens） */
export const ExecutionDigestSchema = z.object({
  taskRunId: NonEmptyStringSchema,
  skillId: NonEmptyStringSchema,
  status: z.enum(['succeeded', 'partial', 'failed']),
  summary: NonEmptyStringSchema.max(600),
  affectedEntities: z.array(
    z.object({
      entityType: z.enum(['episode', 'scene', 'shot', 'asset', 'take']),
      ids: z.array(NonEmptyStringSchema),
      count: z.number().int().nonnegative(),
    }),
  ),
  warnings: z.array(z.string()).default([]),
  commandId: prefixedIdSchema(ID_PREFIXES.command).optional(),
  tokenUsage: z.object({
    input: z.number().int().nonnegative(),
    output: z.number().int().nonnegative(),
    cacheRead: z.number().int().nonnegative(),
    cacheWrite: z.number().int().nonnegative(),
    costUsd: z.number().nonnegative(),
  }),
});
export type ExecutionDigest = z.infer<typeof ExecutionDigestSchema>;

/** 统一命令元信息描述符（驱动 1 份 Zod 定义自动导出 REST / Pi AgentTool / MCP Tool） */
export const DomainCommandMetaSchema = z.object({
  type: NonEmptyStringSchema,
  toolName: z.string().regex(/^[a-z][a-z0-9_]{1,63}$/),
  label: NonEmptyStringSchema.max(80),
  description: NonEmptyStringSchema.max(400),
  toolset: NonEmptyStringSchema,
  safetyClass: CommandSafetyClassSchema,
  executionMode: CommandExecutionModeSchema,
  undoScope: UndoScopeSchema,
});
export type DomainCommandMeta = z.infer<typeof DomainCommandMetaSchema>;

/** 统一领域命令完整接口契约（入参必须遵守 Zod v4 纯 JSON Schema 可序列化子集） */
export interface DomainCommandDefinition<
  TInput extends z.ZodType = z.ZodType,
  TOutput extends z.ZodType = z.ZodType,
> extends DomainCommandMeta {
  readonly inputSchema: TInput;
  readonly outputSchema?: TOutput;
}

/** 将命令入参 Zod v4 Schema 强校验转为纯 JSON Schema（双向校验拦截不可序列化结构并剥离顶层 $schema 防上游拒收） */
export function toCommandInputJsonSchema(schema: z.ZodType): Record<string, unknown> {
  // 先校验输出侧以强制拦截仅在 output 阶段暴露的不可逆 .transform()
  z.toJSONSchema(schema, {
    io: 'output',
    unrepresentable: 'throw',
  });
  const raw = z.toJSONSchema(schema, {
    io: 'input',
    unrepresentable: 'throw',
  }) as Record<string, unknown>;
  const { $schema: _ignoredSchemaUri, ...cleaned } = raw;
  return cleaned;
}
