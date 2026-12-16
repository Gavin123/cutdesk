import { ProviderError, type ProviderRuntimeConfig, type SafeHttpClientPort } from '@cutdesk/providers';
import { ExecutionDigestSchema, ID_PREFIXES, type ExecutionDigest } from '@cutdesk/shared';
import type { SkillOverlayLoader } from '@cutdesk/skills';
import { eq } from 'drizzle-orm';
import { createEntityId, type CutDeskDb } from '../db/client.js';
import { modalityDefaults, providerConfigs } from '../db/schema/foundation.js';
import { toRuntimeProviderConfig } from '../routes/provider-mapper.js';
import {
  createTaskRunnerRuntime,
  resolveEffectiveReasoningEffort,
  runHeadlessPiSession,
  type DirectorRetryOptions,
  type DirectorRuntimeHandle,
  type EngineContentBlock,
  type EngineTool,
  type ReasoningEffortLevel,
  type SubscriptionPiBridge,
} from './pi-adapter/index.js';
import { ApprovalTokenStore, createBeforeToolSafetyGate } from './safety-gate.js';

export interface MockToolStepSpec {
  toolName: string;
  toolArgs: Record<string, unknown>;
  finalSummary: string;
}

export interface TextChannelResolveParams {
  db: CutDeskDb;
  masterKey: Buffer;
  providerConfigId?: string;
  modelId?: string;
}

export interface ResolvedTextChannelConfig {
  config: ProviderRuntimeConfig;
  modelId: string;
  reasoningEffort: ReasoningEffortLevel;
  isMockStudio: boolean;
}

export interface ResolveTaskChannelRuntimeParams extends TextChannelResolveParams {
  httpClient: SafeHttpClientPort;
  subscriptionBridge?: SubscriptionPiBridge;
  dataDir?: string;
  allowVisionDowngrade?: boolean;
  mockToolStep?:
    | MockToolStepSpec
    | ((resolved: ResolvedTextChannelConfig) => MockToolStepSpec | undefined);
}

export interface ResolvedTaskChannelRuntime extends ResolvedTextChannelConfig {
  runtime: DirectorRuntimeHandle;
}

export interface RunHeadlessSkillTaskInput {
  taskRunId: string;
  skillId: string;
  userInstruction: string;
  userImages?: ReadonlyArray<Extract<EngineContentBlock, { type: 'image' }>>;
  activeVideoModelFamily?: string;
  runtime?: DirectorRuntimeHandle;
  /** 兼容旧单测直传 { model, streamFn, apiKey } 的调用方式 */
  model?: DirectorRuntimeHandle['model'];
  streamFn?: DirectorRuntimeHandle['streamFn'];
  apiKey?: string;
  cwd?: string;
  agentDir?: string;
  tools: EngineTool[];
  approvalStore?: ApprovalTokenStore;
  affectedEntities?: ExecutionDigest['affectedEntities'];
  warnings?: string[];
  commandId?: string;
  signal?: AbortSignal;
  retry?: DirectorRetryOptions;
}

export interface RunSkillTaskWithChannelInput
  extends Omit<RunHeadlessSkillTaskInput, 'taskRunId' | 'runtime' | 'model' | 'streamFn' | 'apiKey'>,
    ResolveTaskChannelRuntimeParams {
  taskRunId?: string;
}

/** 严格解析已启用文本渠道（缺失/停用/跨模态/缺模型均直接 Fail-Fast 抛错） */
export function resolveTextChannelConfig(
  params: TextChannelResolveParams,
): ResolvedTextChannelConfig {
  const def = params.db.select().from(modalityDefaults).where(eq(modalityDefaults.modality, 'text')).get();
  let targetId = params.providerConfigId;
  let routeModel: string | null = null;

  if (!targetId) {
    if (!def) {
      throw new ProviderError(
        'PROVIDER_NOT_FOUND',
        '尚未配置默认文本推理渠道（text），请先在设置中心配置并绑定默认文本渠道（零密钥演练可添加 mock-studio 文本通道）。',
      );
    }
    targetId = def.providerConfigId;
    routeModel = def.modelId;
  }

  const row = params.db.select().from(providerConfigs).where(eq(providerConfigs.id, targetId)).get();
  if (!row) throw new ProviderError('PROVIDER_NOT_FOUND', `文本渠道 "${targetId}" 不存在。`);
  if (row.modality !== 'text') {
    throw new ProviderError(
      'PROVIDER_MODALITY_MISMATCH',
      `渠道「${row.name}」的模态为 ${row.modality}，不能用于文本推理任务。`,
    );
  }
  if (!row.enabled) {
    throw new ProviderError('PROVIDER_DISABLED', `文本渠道「${row.name}」已停用。`);
  }

  const config = toRuntimeProviderConfig(row, params.masterKey);
  const modelId =
    params.modelId?.trim() ||
    routeModel?.trim() ||
    row.defaultModel?.trim() ||
    (row.providerId === 'mock-studio' ? 'mock-director-text' : '');
  if (!modelId) {
    throw new ProviderError(
      'VALIDATION_ERROR',
      `文本渠道「${config.name}」未配置默认模型 ID，请先在设置中心指定模型。`,
    );
  }

  let defaultParams: Record<string, unknown> | undefined;
  if (def && def.providerConfigId === row.id) {
    try {
      defaultParams = JSON.parse(def.defaultParamsJson) as Record<string, unknown>;
    } catch {
      defaultParams = undefined;
    }
  }
  return {
    config,
    modelId,
    reasoningEffort: resolveEffectiveReasoningEffort(defaultParams, config.extraConfig),
    isMockStudio: config.providerId === 'mock-studio',
  };
}

/** 解析文本渠道并构建与总导演 100% 同源的无头任务运行期句柄 */
export function resolveTaskChannelRuntime(
  params: ResolveTaskChannelRuntimeParams,
): ResolvedTaskChannelRuntime {
  const base = resolveTextChannelConfig(params);
  const resolvedMockStep = base.isMockStudio
    ? typeof params.mockToolStep === 'function'
      ? params.mockToolStep(base)
      : params.mockToolStep
    : undefined;
  const runtime = createTaskRunnerRuntime({
    config: base.config,
    modelId: base.modelId,
    httpClient: params.httpClient,
    subscriptionBridge: params.subscriptionBridge,
    dataDir: params.dataDir,
    reasoningEffort: base.reasoningEffort,
    allowVisionDowngrade: params.allowVisionDowngrade,
    ...(resolvedMockStep ? { mockToolStep: resolvedMockStep } : {}),
  });
  return { ...base, runtime };
}

/**
 * 态 B 无头隔离子实例（PiTaskRunner）：
 * 底层走 pi-coding-agent `SessionManager.inMemory()`，执行完毕立即 dispose()，仅返回 ≤ 500 tokens ExecutionDigest。
 */
export class PiTaskRunner {
  constructor(private readonly skillLoader: SkillOverlayLoader) {}

  resolveChannelRuntime(params: ResolveTaskChannelRuntimeParams): ResolvedTaskChannelRuntime {
    return resolveTaskChannelRuntime(params);
  }

  async runSkillTask(input: RunHeadlessSkillTaskInput): Promise<ExecutionDigest> {
    const resolvedSkill = this.skillLoader.resolveSkill(input.skillId, {
      activeVideoModelFamily: input.activeVideoModelFamily,
    });

    const systemSections = [
      `# 专项任务技能：${resolvedSkill.frontmatter.name} (${resolvedSkill.frontmatter.id})`,
      resolvedSkill.bodyMarkdown,
    ];
    for (const ref of resolvedSkill.activeReferences) {
      systemSections.push(`## 附加载模型方言参考（${ref.file}）\n${ref.contentMarkdown}`);
    }

    const runtime: DirectorRuntimeHandle =
      input.runtime ??
      (() => {
        if (!input.model || !input.streamFn) {
          throw new ProviderError('VALIDATION_ERROR', '无头任务缺少有效的文本模型运行时句柄。');
        }
        return {
          model: input.model,
          streamFn: input.streamFn,
          apiKey: input.apiKey,
          supportsVision: input.model.input.includes('image'),
          isMock: input.model.provider === 'mock-studio' || input.model.provider === 'faux',
        };
      })();

    const store = input.approvalStore ?? new ApprovalTokenStore();
    const runResult = await runHeadlessPiSession({
      taskRunId: input.taskRunId,
      cwd: input.cwd,
      agentDir: input.agentDir,
      systemPrompt: systemSections.join('\n\n'),
      userInstruction: input.userInstruction,
      userImages: input.userImages,
      runtime,
      tools: input.tools,
      beforeToolGate: createBeforeToolSafetyGate(`sub_${input.taskRunId}`, store),
      signal: input.signal,
      retry: input.retry,
    });

    if (runResult.aborted || runResult.status === 'aborted') {
      const abortErr = new Error(runResult.errorMessage || `技能「${resolvedSkill.frontmatter.name}」已取消。`);
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    const isFailed = runResult.status === 'error';
    const isPartial = !isFailed && (runResult.status === 'overflow' || runResult.overflowDetected);
    const status: ExecutionDigest['status'] = isFailed ? 'failed' : isPartial ? 'partial' : 'succeeded';
    const warnings = [...(input.warnings ?? [])];
    if (isFailed && runResult.errorMessage) warnings.push(runResult.errorMessage);
    else if (isPartial && runResult.errorMessage) warnings.push(runResult.errorMessage);

    const trimmedSummary = (
      isFailed
        ? runResult.errorMessage || `技能「${resolvedSkill.frontmatter.name}」执行失败。`
        : isPartial
          ? runResult.finalText.trim() || runResult.errorMessage || `技能「${resolvedSkill.frontmatter.name}」因上下文超限仅部分完成。`
          : runResult.finalText.trim() || `技能「${resolvedSkill.frontmatter.name}」执行完成。`
    ).slice(0, 580);

    return ExecutionDigestSchema.parse({
      taskRunId: input.taskRunId,
      skillId: input.skillId,
      status,
      summary: trimmedSummary,
      affectedEntities: input.affectedEntities ?? [],
      warnings,
      ...(input.commandId ? { commandId: input.commandId } : {}),
      tokenUsage: {
        input: runResult.usage.input,
        output: runResult.usage.output,
        cacheRead: runResult.usage.cacheRead,
        cacheWrite: runResult.usage.cacheWrite,
        costUsd: runResult.usage.costUsd,
      },
    });
  }

  /** 统一收口渠道解析与无头技能任务执行（服务拆镜 / 资产提炼 / 剧本工坊 / 拉片 / 视觉审片） */
  async runSkillTaskWithChannel(input: RunSkillTaskWithChannelInput): Promise<ExecutionDigest> {
    const { runtime } = resolveTaskChannelRuntime(input);
    return this.runSkillTask({
      taskRunId: input.taskRunId ?? createEntityId(ID_PREFIXES.taskRun),
      skillId: input.skillId,
      userInstruction: input.userInstruction,
      userImages: input.userImages,
      activeVideoModelFamily: input.activeVideoModelFamily,
      runtime,
      cwd: input.cwd,
      agentDir: input.agentDir,
      tools: input.tools,
      approvalStore: input.approvalStore,
      affectedEntities: input.affectedEntities,
      warnings: input.warnings,
      commandId: input.commandId,
      signal: input.signal,
      retry: input.retry,
    });
  }
}
