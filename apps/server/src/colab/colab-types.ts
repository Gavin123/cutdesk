import { z } from 'zod';

/** Google Colab API 接入模式 */
export const ColabApiModeSchema = z.enum(['auto', 'official_api', 'legacy_tunnel']);
export type ColabApiMode = z.infer<typeof ColabApiModeSchema>;

/** Colab GPU / CPU 算力档位 */
export const ColabGpuTierSchema = z.enum(['G4', 'H100', 'A100', 'L4', 'T4', 'CPU']);
export type ColabGpuTier = z.infer<typeof ColabGpuTierSchema>;

/** GPU 自动申请策略预设标识 */
export const ColabGpuStrategyPresetSchema = z.enum(['balanced', 'high_vram', 'budget_t4', 'custom']);
export type ColabGpuStrategyPresetId = z.infer<typeof ColabGpuStrategyPresetSchema>;

/** 工作流来源标识 */
export const ColabWorkflowSourceSchema = z.enum(['builtin', 'custom_local', 'custom_drive']);
export type ColabWorkflowSource = z.infer<typeof ColabWorkflowSourceSchema>;

/** 工作流场景分类 */
export const ColabWorkflowCategorySchema = z.enum(['recommended', 'ref_lock', 'speed', 'advanced']);
export type ColabWorkflowCategory = z.infer<typeof ColabWorkflowCategorySchema>;

/** 工作流权重来源模式 */
export const ColabWorkflowModelSourceSchema = z.enum(['drive_ready', 'hf_auto_cache']);
export type ColabWorkflowModelSource = z.infer<typeof ColabWorkflowModelSourceSchema>;

/** 模型内容尺度分级标识（nsfw: 18+ 成人向；capable: 支持成人向；general: 通用创作） */
export const ColabAdultLevelSchema = z.enum(['nsfw', 'capable', 'general']);
export type ColabAdultLevel = z.infer<typeof ColabAdultLevelSchema>;

export type ColabModelMediaType = 'video' | 'image';

/** Colab 模型目录统一条目结构（涵盖内置 14 套、Drive 同步与本地自定义工作流） */
export interface ColabModelCatalogItem {
  id: string;
  name: string;
  mediaType: ColabModelMediaType;
  family: string;
  source: ColabWorkflowSource;
  category: ColabWorkflowCategory;
  adultLevel: ColabAdultLevel;
  template: string;
  loraName: string;
  steps: number;
  defaultSteps: number;
  defaultSize: readonly [number, number];
  supportsReferenceImages: boolean;
  modelSource: ColabWorkflowModelSource;
  badge: string;
  minVramGb: number;
  vramLabel: string;
  supportedGpus: readonly ColabGpuTier[];
  requiredModels: readonly string[];
  hfModelUrls?: Readonly<Record<string, string>>;
  aliases?: readonly string[];
  overridesBuiltin?: boolean;
  summary: string;
  strengths?: string;
  tips?: string;
  tags: readonly string[];
}

/** 快捷多模型同热组合预设 */
export interface ColabQuickCombo {
  id: string;
  name: string;
  description: string;
  modes: readonly string[];
  adultLevel: ColabAdultLevel;
  badge?: string;
}

/** Google Drive 直连同步自定义工作流结果 */
export interface ColabDriveSyncResult {
  source: 'drive_api';
  remoteDir: string;
  syncedFiles: string[];
  removedFiles: string[];
  workflowsCount: number;
  customDriveCount: number;
  workflows: ColabModelCatalogItem[];
  syncedAt: string;
}

/** Google Drive 单个权重文件元数据 */
export interface ColabDriveModelEntry {
  name: string;
  relPath: string;
  category: string;
  sizeBytes: number;
  modifiedTime?: string;
}

/** 单个工作流对应的网盘权重就绪度 */
export interface ColabDriveWorkflowReadiness {
  total: number;
  ready: number;
  missing: string[];
}

/** Google Drive 模型权重目录扫描结果 */
export interface ColabDriveModelScanResult {
  source: 'drive_api';
  remoteDir: string;
  scannedAt: string;
  totalFiles: number;
  categories: Record<string, ColabDriveModelEntry[]>;
  workflowReadiness: Record<string, ColabDriveWorkflowReadiness>;
}

/** Google Drive 标准目录初始化结果（幂等建齐 CutDesk/ComfyUI 全套目录与指引） */
export interface ColabDriveLayoutInitResult {
  source: 'drive_api';
  remoteDir: string;
  engineRootFolderId: string;
  engineRootUrl: string;
  modelsFolderId: string;
  modelsFolderUrl: string;
  workflowsFolderId: string;
  workflowsFolderUrl: string;
  createdPaths: string[];
  reusedPaths: string[];
  initializedAt: string;
}

/** Google Drive 标准目录结构检查结果（不修改远端） */
export interface ColabDriveLayoutInspectResult {
  source: 'drive_api';
  remoteDir: string;
  ready: boolean;
  engineRootFolderId: string | null;
  engineRootUrl: string | null;
  modelsFolderId: string | null;
  modelsFolderUrl: string | null;
  workflowsFolderId: string | null;
  workflowsFolderUrl: string | null;
  existingPaths: string[];
  missingPaths: string[];
  checkedAt: string;
}

/** 账号别名校验（防目录穿越与非法路径片段） */
export const ColabAccountAliasSchema = z
  .string().trim()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/, '账号别名仅允许字母、数字、点、下划线与连字符')
  .refine((val) => !val.includes('..'), '账号别名禁止包含连续点号');

/** 自定义工作流 ID 校验（仅小写字母、数字、下划线与连字符，2~64 位） */
export const ColabWorkflowIdSchema = z
  .string().trim()
  .regex(/^[a-z0-9][a-z0-9_-]{1,63}$/, '工作流 ID 仅允许小写字母、数字、下划线与连字符（2~64 位）');

/** 校验模型相对路径不含绝对路径、空字节或目录穿越片段 */
export function isSafeRelativeModelPath(rawPath: string): boolean {
  const clean = rawPath.trim();
  if (!clean || clean.includes('\0') || clean.startsWith('/') || clean.startsWith('\\') || /^[a-zA-Z]:/.test(clean)) {
    return false;
  }
  return clean.replace(/\\/g, '/').split('/').every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

export const ColabRequiredModelPathSchema = z
  .string().trim().min(1, '模型相对路径不能为空').max(240, '模型相对路径长度不可超过 240 字符')
  .refine(isSafeRelativeModelPath, 'requiredModels 仅允许安全相对路径，严禁包含 ".." 或绝对路径');

export const ColabWorkflowTemplateFileSchema = z
  .string().trim()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}\.json$/, 'template 必须为安全的 .json 文件名')
  .refine((val) => !val.includes('..') && !val.endsWith('.meta.json'), 'template 禁止包含 ".." 或使用 .meta.json 后缀');

/** 自定义工作流 .meta.json 规范 Schema */
export const ColabCustomWorkflowMetaSchema = z
  .object({
    id: ColabWorkflowIdSchema,
    label: z.string().trim().min(1, '工作流名称不能为空').max(120),
    mediaType: z.enum(['video', 'image']),
    family: z.string().trim().min(1).max(64).default('Custom'),
    category: ColabWorkflowCategorySchema.default('advanced'),
    adultLevel: ColabAdultLevelSchema.optional(),
    template: ColabWorkflowTemplateFileSchema.optional(),
    loraName: z.string().trim().max(160).default(''),
    steps: z.number().int().min(1).max(100).default(12),
    defaultSize: z.tuple([z.number().int().min(64).max(4096), z.number().int().min(64).max(4096)]).optional(),
    supportsReferenceImages: z.boolean().optional(),
    modelSource: ColabWorkflowModelSourceSchema.default('drive_ready'),
    badge: z.string().trim().max(48).default(''),
    vramHint: z.string().trim().max(96).default('≥ 24GB（推荐 A100/L4）'),
    tags: z.array(z.string().trim().min(1).max(32)).max(8).default([]),
    description: z.string().trim().max(500).default(''),
    strengths: z.string().trim().max(240).optional(),
    tips: z.string().trim().max(320).optional(),
    requiredModels: z.array(ColabRequiredModelPathSchema).min(1, 'requiredModels 至少声明 1 项依赖模型路径').max(32),
    hfModelUrls: z.record(ColabRequiredModelPathSchema, z.url({ protocol: /^https?$/ })).optional(),
  })
  .transform((val) => ({ ...val, template: val.template ?? `${val.id}.json` }));
export type ColabCustomWorkflowMeta = z.infer<typeof ColabCustomWorkflowMetaSchema>;
export type ColabCustomWorkflowMetaInput = z.input<typeof ColabCustomWorkflowMetaSchema>;

/** 账号池脱敏元数据（绝不落库 token / secret） */
export const ColabAccountMetaSchema = z.object({
  alias: ColabAccountAliasSchema, email: z.string().trim().default(''),
  tier: z.string().trim().min(1).default('Colab Pro'), priority: z.number().int().min(1).max(999).default(1),
  enabled: z.boolean().default(true), notes: z.string().trim().max(240).default(''),
  hasToken: z.boolean().default(false), updatedAt: z.string().optional(),
});
export type ColabAccountMeta = z.infer<typeof ColabAccountMetaSchema>;

/** MiniMax H3 底模精度与画质增强配方 */
export const ColabH3RecipeSchema = z.object({
  presetId: z.string().trim().min(1).default('drama_continuity'), precision: z.enum(['fp16', 'fp8', 'int8']).default('fp8'),
  qualityTier: z.enum(['turbo', 'balanced', 'cinema']).default('balanced'), steps: z.number().int().min(4).max(60).default(12),
  cfgScale: z.number().min(1).max(15).default(3.5), enableAntiBurn: z.boolean().default(true),
  enableMotionStabilizer: z.boolean().default(true), enableSeamlessAnimeVae: z.boolean().default(false),
});
export type ColabH3Recipe = z.infer<typeof ColabH3RecipeSchema>;

/** 安全自动排队申请 GPU 配置 */
export const ColabAutoAcquireConfigSchema = z.object({
  enabled: z.boolean().default(false), strategyPreset: ColabGpuStrategyPresetSchema.default('balanced'),
  intervalSec: z.number().int().min(20).max(300).default(45), maxAttempts: z.number().int().min(1).max(60).default(20),
  maxDurationMin: z.number().int().min(2).max(120).default(30), autoWarmup: z.boolean().default(true),
  keepAliveHold: z.boolean().default(false),
});
export type ColabAutoAcquireConfig = z.infer<typeof ColabAutoAcquireConfigSchema>;

export const DEFAULT_COLAB_H3_RECIPE: ColabH3Recipe = ColabH3RecipeSchema.parse({});
export const DEFAULT_COLAB_AUTO_ACQUIRE: ColabAutoAcquireConfig = ColabAutoAcquireConfigSchema.parse({});

/** 持久化在 SQLite system_settings(colab_suite_config) 的全量非密文配置 */
export const ColabSuiteConfigSchema = z.object({
  apiMode: ColabApiModeSchema.default('auto'), quotaProject: z.string().trim().default(''),
  idleShutdownMinutes: z.number().int().min(0).max(720).default(20), autoSwitchAccount: z.boolean().default(true),
  gpuPriority: z.array(ColabGpuTierSchema).min(1).max(6).default(['A100', 'H100', 'L4', 'T4']),
  selectedModes: z.array(z.string().trim().min(1)).min(1).max(24).default(['h3_easy_selflift']),
  h3Preset: ColabH3RecipeSchema.default(DEFAULT_COLAB_H3_RECIPE),
  rcloneRemoteDir: z.string().trim().default('gdrive:CutDesk/ComfyUI'), driveOwnerEmail: z.string().trim().default(''),
  activeAccountAlias: z.string().trim().default(''), accounts: z.array(ColabAccountMetaSchema).default([]),
  autoAcquire: ColabAutoAcquireConfigSchema.default(DEFAULT_COLAB_AUTO_ACQUIRE),
  keepAliveHold: z.boolean().default(false),
  autoCacheHfToDrive: z.boolean().default(false),
  rcloneConfExists: z.boolean().default(false),
});
export type ColabSuiteConfig = z.infer<typeof ColabSuiteConfigSchema>;

/** 局部更新 Colab 配置输入契约（显式声明无 default，避免局部 patch 覆写未传字段） */
export const ColabSuiteConfigPatchSchema = z.object({
  apiMode: ColabApiModeSchema.optional(), quotaProject: z.string().trim().optional(),
  idleShutdownMinutes: z.number().int().min(0).max(720).optional(), autoSwitchAccount: z.boolean().optional(),
  gpuPriority: z.array(ColabGpuTierSchema).min(1).max(6).optional(),
  selectedModes: z.array(z.string().trim().min(1)).min(1).max(24).optional(),
  h3Preset: z.object({
    presetId: z.string().trim().min(1).optional(), precision: z.enum(['fp16', 'fp8', 'int8']).optional(),
    qualityTier: z.enum(['turbo', 'balanced', 'cinema']).optional(), steps: z.number().int().min(4).max(60).optional(),
    cfgScale: z.number().min(1).max(15).optional(), enableAntiBurn: z.boolean().optional(),
    enableMotionStabilizer: z.boolean().optional(), enableSeamlessAnimeVae: z.boolean().optional(),
  }).optional(),
  rcloneRemoteDir: z.string().trim().optional(), driveOwnerEmail: z.string().trim().optional(),
  activeAccountAlias: z.string().trim().optional(), accounts: z.array(ColabAccountMetaSchema).optional(),
  autoAcquire: z.object({
    enabled: z.boolean().optional(), strategyPreset: ColabGpuStrategyPresetSchema.optional(),
    intervalSec: z.number().int().min(20).max(300).optional(), maxAttempts: z.number().int().min(1).max(60).optional(),
    maxDurationMin: z.number().int().min(2).max(120).optional(), autoWarmup: z.boolean().optional(),
    keepAliveHold: z.boolean().optional(),
  }).optional(),
  keepAliveHold: z.boolean().optional(),
  autoCacheHfToDrive: z.boolean().optional(),
});
export type ColabSuiteConfigPatch = z.infer<typeof ColabSuiteConfigPatchSchema>;

/** 保险箱 0o600 token.json 中的 OAuth 凭据（严禁落库） */
export const ColabTokenFileSchema = z.object({
  token: z.string().optional(), refresh_token: z.string().optional(), token_uri: z.string().optional(),
  client_id: z.string().optional(), client_secret: z.string().optional(),
  scopes: z.array(z.string()).optional(), account: z.string().optional(), expiry: z.string().optional(),
});
export type ColabTokenFile = z.infer<typeof ColabTokenFileSchema>;

/** OAuth Loopback 会话公开状态 */
export const ColabOAuthSessionPublicSchema = z.object({
  sessionId: z.string().min(1), status: z.enum(['pending', 'authorized', 'error', 'cancelled', 'expired']),
  authUrl: z.url({ protocol: /^https?$/ }), redirectUri: z.url({ protocol: /^https?$/ }),
  alias: z.string(), email: z.string().optional(), error: z.string().optional(), expiresAt: z.string(),
});
export type ColabOAuthSessionPublic = z.infer<typeof ColabOAuthSessionPublicSchema>;

/** 本机 CLI 凭据候选（严格脱敏） */
export const ColabLocalCredentialCandidateSchema = z.object({
  id: z.string().min(1), label: z.string().min(1), filePath: z.string().min(1), exists: z.boolean(),
  accountEmail: z.string(), hasRefreshToken: z.boolean(), hasClientCreds: z.boolean(),
});
export type ColabLocalCredentialCandidate = z.infer<typeof ColabLocalCredentialCandidateSchema>;

export const ColabCcuSummarySchema = z.object({
  currentBalance: z.number(), consumptionRateHourly: z.number(), assignmentsCount: z.number().int().nonnegative(),
  eligibleGpus: z.array(z.string()), eligibleTpus: z.array(z.string()),
});
export type ColabCcuSummary = z.infer<typeof ColabCcuSummarySchema>;

export const ColabRuntimeAssignmentSchema = z.object({
  endpoint: z.string().min(1), accelerator: z.string().min(1), variant: z.number().int(), machineShape: z.number().int(),
  proxyUrl: z.string(), proxyExpiresAt: z.string(), officialRuntimeName: z.string().optional(),
  apiSource: z.enum(['official_api', 'legacy_tunnel']), quotaProject: z.string().optional(),
});
export type ColabRuntimeAssignment = z.infer<typeof ColabRuntimeAssignmentSchema>;

export const ColabBootStageSchema = z.enum([
  'idle', 'auth_check', 'assign_gpu', 'upload_scripts', 'init_runtime', 'sync_models', 'start_comfyui', 'ready', 'failed', 'cancelled',
]);
export type ColabBootStage = z.infer<typeof ColabBootStageSchema>;

export const ColabModelProgressSchema = z.object({
  current: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  currentFile: z.string(),
});
export type ColabModelProgress = z.infer<typeof ColabModelProgressSchema>;

export const ColabBootProgressSchema = z.object({
  jobId: z.string().nullable(), active: z.boolean(), stage: ColabBootStageSchema,
  stageIndex: z.number().int().min(0).max(5), stageTotal: z.literal(5), stageLabel: z.string(),
  detail: z.string(), gpu: z.string(), selectedModes: z.array(z.string()), accountAlias: z.string(),
  endpoint: z.string().nullable(), accelerator: z.string().nullable(), startedAt: z.string().nullable(),
  updatedAt: z.string().nullable(), elapsedSec: z.number().nonnegative(),
  modelProgress: ColabModelProgressSchema.nullable(),
  error: z.string().nullable(), suggestion: z.string().nullable(),
});
export type ColabBootProgress = z.infer<typeof ColabBootProgressSchema>;

export const ColabAutoAcquirePhaseSchema = z.enum([
  'idle', 'checking', 'requesting', 'waiting', 'acquired', 'warming', 'succeeded', 'stopped_safety', 'exhausted', 'cancelled',
]);
export type ColabAutoAcquirePhase = z.infer<typeof ColabAutoAcquirePhaseSchema>;

export const ColabAutoAcquireStateSchema = z.object({
  jobId: z.string().nullable(), active: z.boolean(), phase: ColabAutoAcquirePhaseSchema,
  phaseLabel: z.string(), detail: z.string(), gpuCandidates: z.array(ColabGpuTierSchema),
  currentGpu: z.string(), accountAlias: z.string(), autoWarmup: z.boolean(), keepAliveHold: z.boolean(),
  attempt: z.number().int().nonnegative(), maxAttempts: z.number().int().positive(),
  intervalSec: z.number().int().positive(), maxDurationMin: z.number().int().positive(),
  consecutiveRateLimits: z.number().int().nonnegative(), startedAt: z.string().nullable(),
  updatedAt: z.string().nullable(), nextRetryAt: z.string().nullable(), elapsedSec: z.number().nonnegative(),
  acquiredGpu: z.string().nullable(), acquiredEndpoint: z.string().nullable(), reusedExisting: z.boolean(),
  lastError: z.string().nullable(), lastErrorKind: z.string().nullable(),
  stopReason: z.string().nullable(), safetyAdvice: z.string().nullable(),
});
export type ColabAutoAcquireState = z.infer<typeof ColabAutoAcquireStateSchema>;

export const ColabKeepAliveStateSchema = z.enum([
  'inactive', 'manual_hold', 'active_workload', 'grace_window', 'paused_idle', 'stopped_safety',
]);
export type ColabKeepAliveState = z.infer<typeof ColabKeepAliveStateSchema>;

export const ColabKeepAliveSnapshotSchema = z.object({
  state: ColabKeepAliveStateSchema, label: z.string(), manualHold: z.boolean(),
  holdStartedAt: z.string().nullable(), pingCount: z.number().int().nonnegative(),
  lastPingAt: z.string().nullable(), nextPingAt: z.string().nullable(),
  consecutiveFailures: z.number().int().nonnegative(), idleGraceCapMin: z.number().int().nonnegative(),
  lastReason: z.string(),
});
export type ColabKeepAliveSnapshot = z.infer<typeof ColabKeepAliveSnapshotSchema>;

export const ColabRuntimeTelemetrySchema = z.object({
  gpu: z.string(), comfyuiReady: z.boolean(), endpoint: z.string(), accelerator: z.string(),
  installedModels: z.array(z.string()),
});

/** Colab 算力中枢运行态全量快照（含「所热即所得」真实热模状态与合规保活遥测） */
export const ColabRuntimeStatusSchema = z.object({
  runtimeState: z.enum(['offline', 'idle', 'starting', 'stopping', 'running_warming', 'ready']),
  runtimeSummary: z.string(),
  comfyReady: z.boolean(), runningGpu: z.string().nullable(),
  warmedModes: z.array(z.string()), warmedVideoModes: z.array(z.string()),
  warmedImageModes: z.array(z.string()), activeWarmedMode: z.string().nullable(),
  installedModelsCount: z.number().int().nonnegative(),
  activeAccountAlias: z.string(), accounts: z.array(ColabAccountMetaSchema),
  rcloneConfExists: z.boolean(), rcloneAvailable: z.boolean(), hasEnvOAuthClient: z.boolean(),
  keepAliveHold: z.boolean(), keepAlive: ColabKeepAliveSnapshotSchema,
  activeRuntime: ColabRuntimeAssignmentSchema.nullable(),
  telemetry: ColabRuntimeTelemetrySchema.nullable(),
  ccu: ColabCcuSummarySchema.nullable(), assignments: z.array(ColabRuntimeAssignmentSchema),
  bootProgress: ColabBootProgressSchema, autoAcquire: ColabAutoAcquireStateSchema,
  logs: z.array(z.string()), probeError: z.string().nullable(), checkedAt: z.string(),
});
export type ColabRuntimeStatus = z.infer<typeof ColabRuntimeStatusSchema>;
