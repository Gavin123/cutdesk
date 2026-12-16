import type {
  BatchApprovalCard,
  CanonicalTranscriptEnvelope,
  CommandExecutionMode,
  CommandSafetyClass,
  CutDeskDirectorSseEvent,
  DirectorAttachmentRef,
  DirectorNextAction,
  DirectorQuestionCard,
  DirectorRichMediaItem,
} from '@cutdesk/shared';
import type { StreamFn, ThinkingLevel } from '@earendil-works/pi-agent-core';
import {
  clampThinkingLevel,
  getSupportedThinkingLevels,
  isContextOverflow,
  type Api,
  type AssistantMessage,
  type JsonValue,
  type Model,
  type ModelThinkingLevel,
} from '@earendil-works/pi-ai';
import type { ReasoningEffortLevel } from './reasoning-effort.js';
import { normalizeLooseToolArgs, toPiToolDefinition } from './tool-bridge.js';

export { normalizeLooseToolArgs, toPiToolDefinition };

/** Pi Coding Agent 内置编程工具清单（配合 noTools: 'builtin' + excludeTools 双保险彻底禁绝） */
export const BUILTIN_CODING_TOOLS = [
  'read',
  'bash',
  'powershell',
  'edit',
  'write',
  'grep',
  'find',
  'ls',
] as const;

/** 业务层与 Pi SDK 解耦的通用多模态内容片段 */
export type EngineContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

/** 业务层工具返回结构（原生支持多模态图像回传、脱敏落盘与固化老化摘要） */
export interface EngineToolResult {
  content: EngineContentBlock[];
  details?: Record<string, unknown>;
  isError?: boolean;
  /** 落库与 3 轮老化降级时使用的不可变摘要（≤ 150 字） */
  compactSummary?: string;
  /** 写入 JSONL 时替代原文的脱敏持久化文本（保护未落库草稿零落盘） */
  persistText?: string;
  /** 广播 director.tool_end SSE 时替代默认文本切片的脱敏摘要 */
  sseSummary?: string;
  /** 工具需要挂起当前会话（审批卡/批次监工），由 finishTurn 100% 强停 */
  suspendSession?: boolean;
  /** 交互确认卡（ask_user_options），立即结束当前回合等待用户轻点 */
  haltTurn?: boolean;
  /** activate_skill 动态单调解锁的新工具列表 */
  unlockedTools?: EngineTool[];
  /** 工具产出的富媒体列表（图片/视频/音频） */
  richMedia?: DirectorRichMediaItem[];
  /** 工具产出的结构化确认选项卡 */
  questionCard?: DirectorQuestionCard;
  /** 工具产出的下一步快捷跟进建议 */
  nextActions?: DirectorNextAction[];
}

/** 与 Pi ToolAnnotations 对齐的业务层语义标注 */
export interface EngineToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** 业务层工具契约（零 @earendil-works/pi-* 类型泄露） */
export interface EngineTool {
  name: string;
  label: string;
  description: string;
  /** 纯 JSON Schema 对象（由 @cutdesk/shared toCommandInputJsonSchema 生成） */
  parameters: Record<string, unknown>;
  safetyClass: CommandSafetyClass;
  executionMode: CommandExecutionMode;
  /** false 表示预注册但不默认暴露给模型，需经页面切换或 activate_skill 单调激活 */
  defaultActive?: boolean;
  /** 所属工具域标识（供按作用域/页面编排与压缩后冷门回收） */
  toolset?: string;
  /** 工具激活时自动注入系统提示词的一行摘要 */
  promptSnippet?: string;
  /** 工具激活时自动附加到系统提示词的使用守则 */
  promptGuidelines?: string[];
  /** 语义标注（缺省按 safetyClass 自动派生） */
  annotations?: EngineToolAnnotations;
  /** 可选自定义参数预归一化钩子（在通用宽容归一化之后执行） */
  prepareArguments?: (args: Record<string, unknown>) => Record<string, unknown>;
  execute: (
    toolCallId: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<EngineToolResult>;
}

/** 业务层统一 Token 用量与上下文窗口统计 */
export interface EngineUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  costUsd: number;
}

/** 业务层通用模型配置（屏蔽底层 Pi Model<Api> 细节） */
export interface EngineModelSpec {
  id: string;
  name?: string;
  provider: string;
  api?: Api;
  baseUrl: string;
  contextWindow: number;
  maxTokens: number;
  reasoning?: boolean;
  supportsVision?: boolean;
  compat?: Record<string, unknown>;
}

/** B 类工具执行前硬闸门拦截判定器 */
export type BeforeToolGateFn = (input: {
  toolName: string;
  args: Record<string, unknown>;
  safetyClass: EngineTool['safetyClass'];
}) => { block: true; reason: string } | undefined;

/** 供上下文压缩摘要使用的纯文本历史条目（零 Pi 类型泄露） */
export interface PlainHistoryEntry {
  role: string;
  text: string;
}

/** 上下文压缩钩子输入（原生透传 previousSummary 与全量实体 ID 保障多次压缩零失忆） */
export interface DirectorCompactionHookInput {
  olderPlain: PlainHistoryEntry[];
  previousSummary?: string;
  allEntityIds?: string[];
  effectivePromptTokens: number;
  contextWindow: number;
  keepRecentTurns: number;
  reason: 'manual' | 'threshold' | 'overflow';
  signal?: AbortSignal;
}

/** 上下文压缩钩子返回结果 */
export interface DirectorCompactionHookResult {
  summary: string;
  workspaceBaselineXml?: string;
  refreshedSystemPrompt?: string;
  retainedToolNames?: string[];
}

export type DirectorCompactionHookFn = (
  input: DirectorCompactionHookInput,
) => Promise<DirectorCompactionHookResult>;

/** 极简脱敏诊断日志接口（避免耦合 pino 具体实现） */
export interface DirectorDiagnosticLogger {
  warn: (obj: Record<string, unknown>, msg: string) => void;
  info?: (obj: Record<string, unknown>, msg: string) => void;
}

/** 自动重试配置（透传 Pi 原生 settings.retry） */
export interface DirectorRetryOptions {
  enabled?: boolean;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

/** 对外稳定的总导演运行期渠道句柄（兼容生产 ModelRuntime 与测试 Faux 注入，不泄露 Pi 内部类） */
export interface DirectorRuntimeHandle {
  model: Model<Api>;
  /** 可选底层流式驱动（测试 faux 注入或旧调用方透传时由 provider-bridge 自动包装入 ModelRuntime） */
  streamFn: StreamFn;
  /** 内部封装的 ModelRuntime 实例（仅由 pi-adapter/ 消费） */
  modelRuntime?: unknown;
  apiKey?: string;
  supportsVision: boolean;
  isMock: boolean;
  reasoningEffort?: ReasoningEffortLevel;
}

/** 单次总导演回合执行汇总结果 */
export interface DirectorTurnRunResult {
  finalText: string;
  suspended: boolean;
  halted: boolean;
  aborted: boolean;
  overflowDetected: boolean;
  compactedCount: number;
  usage: EngineUsage;
  unlockedToolNames: string[];
}

/** 创建总导演持久化会话的配置入参 */
export interface DirectorSessionCreateOptions {
  sessionId: string;
  cwd: string;
  /** 隔离的 Pi agentDir（如 ${dataDir}/pi-agent-isolated，严禁读写 ~/.pi/agent） */
  agentDir: string;
  /** 已有 JSONL 文件的绝对路径（不存在时配合 sessionDir 按 sessionId 新建） */
  sessionFilePath?: string;
  /** 新建 JSONL 的目标目录（${dataDir}/sessions/global 或 sessions/projects/<pid>） */
  sessionDir?: string;
  /** true 时强制使用 SessionManager.inMemory() 不写盘 */
  inMemory?: boolean;
  /** 可选初始版本化信封（供内存测试或冷迁移一次性灌入空会话） */
  initialTranscript?: CanonicalTranscriptEnvelope;
  runtime: DirectorRuntimeHandle;
  systemPrompt: string;
  /** 每轮启动前动态刷新段 1 系统提示词 */
  resolveSystemPrompt?: () => string;
  /** 全量注册工具（含 defaultActive: false 域工具） */
  tools: EngineTool[];
  /** 初始激活工具名列表（省略时自动启用 defaultActive !== false 的工具） */
  initialActiveToolNames?: string[];
  /** 每轮进入模型前动态计算 <workspace_baseline>/<workspace_delta> 脉冲 XML */
  computeWorkspacePulseXml?: (opts?: { forceBaseline?: boolean }) => string | null;
  beforeToolGate?: BeforeToolGateFn;
  onCompactContext?: DirectorCompactionHookFn;
  onDirectorEvent?: (event: CutDeskDirectorSseEvent) => void;
  /** 按 mediaFileId 同步读取本地衍生图 base64（仅在 3 轮水合窗口内按需调用） */
  resolveMediaBase64?: (mediaFileId: string) => { data: string; mimeType: string } | null;
  imageTtlTurns?: number;
  compactionHighWatermarkRatio?: number;
  onToolsUnlocked?: (toolNames: string[]) => void;
  /** 可选结构化日志器（用于 CacheStats 与 Auto Retry 脱敏诊断） */
  logger?: DirectorDiagnosticLogger;
  /** 可选 Pi 原生重试策略覆盖（默认真实渠道启用 maxRetries=2，mock/faux 禁用） */
  retry?: DirectorRetryOptions;
  /** 预留 Pi 原生 CacheWarmer 模式配置位（默认 off） */
  cacheWarmingMode?: 'off' | 'idle';
}

/** 面向业务层的总导演会话操作句柄（彻底隔离 AgentSession 细节） */
export interface DirectorSessionHandle {
  readonly sessionId: string;
  readonly isStreaming: boolean;
  readonly isIdle: boolean;
  /** 当前绑定 JSONL 绝对路径（inMemory 为 undefined） */
  getSessionFile(): string | undefined;
  prompt(
    userText: string,
    opts?: {
      images?: ReadonlyArray<Extract<EngineContentBlock, { type: 'image' }>>;
      attachments?: readonly DirectorAttachmentRef[];
      /** 首条用户消息完成持久化后立刻回调（供 waitForTurn: false 防竞态丢消息） */
      onUserMessagePersisted?: () => void;
    },
  ): Promise<DirectorTurnRunResult>;
  steer(
    userText: string,
    opts?: {
      images?: ReadonlyArray<Extract<EngineContentBlock, { type: 'image' }>>;
      attachments?: readonly DirectorAttachmentRef[];
    },
  ): Promise<'handled' | 'queued'>;
  followUp(
    userText: string,
    opts?: {
      images?: ReadonlyArray<Extract<EngineContentBlock, { type: 'image' }>>;
      attachments?: readonly DirectorAttachmentRef[];
    },
  ): Promise<'handled' | 'queued'>;
  abort(): Promise<void>;
  compact(customInstructions?: string): Promise<{ summary: string; tokensBefore: number }>;
  getActiveToolNames(): string[];
  /** 单调追加激活已注册工具名，返回本次新增激活的工具名 */
  activateTools(toolNames: readonly string[]): string[];
  /** 显式设置活跃工具集（供压缩后回收冷门工具域） */
  setActiveTools(toolNames: readonly string[]): void;
  /** 注册并单调激活新增动态工具（如外部 MCP 工具） */
  appendMonotonicTools(incoming: readonly EngineTool[]): string[];
  /** 导出当前会话的 CanonicalTranscriptEnvelope */
  exportCanonicalTranscript(): CanonicalTranscriptEnvelope;
  dispose(): void;
}

/** 态 B 无头子任务执行配置（SessionManager.inMemory()，执行即销毁） */
export interface HeadlessTaskRunOptions {
  taskRunId: string;
  cwd?: string;
  agentDir?: string;
  systemPrompt: string;
  userInstruction: string;
  userImages?: ReadonlyArray<Extract<EngineContentBlock, { type: 'image' }>>;
  runtime: DirectorRuntimeHandle;
  tools: EngineTool[];
  beforeToolGate?: BeforeToolGateFn;
  signal?: AbortSignal;
  retry?: DirectorRetryOptions;
}

export type HeadlessTaskOutcome = 'completed' | 'aborted' | 'overflow' | 'error';

export interface HeadlessTaskRunResult {
  status: HeadlessTaskOutcome;
  finalText: string;
  overflowDetected: boolean;
  aborted: boolean;
  errorMessage?: string;
  usage: EngineUsage;
}

/** JSONL Fork 与写回参数契约（供 session-store / session-actor-ops 消费） */
export interface ForkSessionJsonlParams {
  sourceAbsPath: string;
  targetSessionDir: string;
  cwd: string;
  newSessionId: string;
  fromTurnIndex: number;
}

export interface AppendBatchAssistantJsonlParams {
  absPath: string;
  cwd: string;
  sessionDir: string;
  sessionId: string;
  summaryText: string;
  approvalCard?: BatchApprovalCard | null;
}

/** 构造 Pi 1.10.0 合规的 Model<Api> 描述对象 */
export function buildPiModel(spec: EngineModelSpec): Model<Api> {
  return {
    id: spec.id,
    name: spec.name ?? spec.id,
    api: spec.api ?? 'openai-completions',
    provider: spec.provider,
    baseUrl: spec.baseUrl,
    reasoning: spec.reasoning ?? false,
    input: spec.supportsVision ? ['text', 'image'] : ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: spec.contextWindow,
    maxTokens: spec.maxTokens,
    ...(spec.compat ? { compat: spec.compat } : {}),
  } as Model<Api>;
}

/** 动态协商当前模型支持的推理档位 */
export function negotiateThinkingLevel(
  model: Model<Api>,
  requested: ThinkingLevel,
): ThinkingLevel {
  if (requested === 'off') return 'off';
  const supported = getSupportedThinkingLevels(model);
  if (supported.length === 0) return 'off';
  return clampThinkingLevel(model, requested as ModelThinkingLevel);
}

/** 检测 AssistantMessage 是否触达上下文窗口溢出 */
export function detectPiContextOverflow(
  message: AssistantMessage,
  contextWindow: number,
): boolean {
  return isContextOverflow(message, contextWindow);
}

/** 计算真实上下文窗口占用（必含 input + cacheRead + cacheWrite） */
export function computeEffectivePromptTokens(usage: AssistantMessage['usage']): number {
  return usage.input + usage.cacheRead + usage.cacheWrite;
}

/** 提取可序列化 JSON 对象供工具入参或落库使用 */
export function toPlainJsonDetails(val: unknown): JsonValue | undefined {
  if (val === undefined) return undefined;
  return JSON.parse(JSON.stringify(val)) as JsonValue;
}
