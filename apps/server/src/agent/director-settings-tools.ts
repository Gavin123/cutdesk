import {
  computeCalibratedBudget, createDefaultProviderRegistry, ProviderError,
  type MediaProcessorPort, type ProviderContext,
} from '@cutdesk/providers';
import { BudgetCalibrationSchema, isSubscriptionProviderId, ModalitySchema, type Modality } from '@cutdesk/shared';
import { and, asc, desc, eq, gte } from 'drizzle-orm';
import { getColabSuiteConfig } from '../colab/colab-vault.js';
import { mcpServers } from '../db/schema/agent.js';
import { modalityDefaults, providerConfigs, usageLedger } from '../db/schema/foundation.js';
import { probeFfmpegCapabilities } from '../media/ffmpeg-runner.js';
import { createGcpAuthProvider } from '../providers/gcp-vertex-auth.js';
import { createGrokAuthProvider, getGrokAuthStatus, redactGrokSecrets } from '../providers/grok-build-auth.js';
import { toRuntimeProviderConfig } from '../routes/provider-mapper.js';
import { upsertModalityDefault } from '../services/modality-defaults.js';
import type { DirectorToolBuildDeps } from './director-tools.js';
import { resolveEffectiveReasoningEffort, type ReasoningEffortLevel } from './pi-adapter/reasoning-effort.js';
import type { EngineTool, EngineToolResult } from './pi-adapter/session-port.js';

const MODALITIES: readonly Modality[] = ['text', 'image', 'video', 'tts'];
const REASONING_LEVELS: readonly ReasoningEffortLevel[] = ['off', 'low', 'medium', 'high'];
const MAX_DISCOVERED_MODELS = 60;

const UNSUPPORTED_MEDIA_PROCESSOR: MediaProcessorPort = {
  optimizeImage: async () => { throw new ProviderError('INTERNAL_ERROR', '当前上下文未注入 mediaProcessor。'); },
  optimizeVideo: async () => { throw new ProviderError('INTERNAL_ERROR', '当前上下文未注入 mediaProcessor。'); },
  readBase64: async () => { throw new ProviderError('INTERNAL_ERROR', '当前上下文未注入 mediaProcessor。'); },
};

function parseJsonRecord(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const readStringList = (v: unknown): string[] =>
  Array.isArray(v) ? Array.from(new Set(v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim()))) : [];

const failTool = (text: string, details?: Record<string, unknown>): EngineToolResult => ({
  isError: true, content: [{ type: 'text', text }], ...(details ? { details } : {}),
});

function isChannelCredReady(row: typeof providerConfigs.$inferSelect): boolean {
  if (!row.enabled) return false;
  if (row.isLocalService || row.providerId === 'mock-studio' || row.providerId === 'colab-bridge' || isSubscriptionProviderId(row.providerId)) return true;
  return Boolean(row.encryptedApiKey);
}

/** 汇总单渠道实测校准预算与增量账本消耗（严格零密钥） */
function computeChannelBudgetSummary(db: DirectorToolBuildDeps['db'], row: typeof providerConfigs.$inferSelect) {
  if (!row.budgetJson) return null;
  const parsed = BudgetCalibrationSchema.safeParse(parseJsonRecord(row.budgetJson));
  if (!parsed.success) return null;
  const calibratedAt = new Date(parsed.data.calibratedAt).toISOString();
  const ledgerRows = db.select({ costUsd: usageLedger.costUsd }).from(usageLedger)
    .where(and(eq(usageLedger.providerConfigId, row.id), gte(usageLedger.createdAt, calibratedAt))).all();
  const snap = computeCalibratedBudget({ ...parsed.data, calibratedAt }, ledgerRows.reduce((sum, item) => sum + item.costUsd, 0));
  return {
    providerConfigId: row.id, channelName: row.name, modality: row.modality,
    budgetUsd: snap.budgetUsd, totalSpentUsd: snap.totalSpentUsd,
    remainingUsd: snap.remainingUsd, usageRatio: snap.usageRatio, calibratedAt,
  };
}

/** 构建零密钥脱敏系统与模型总览只读工具（全局与项目模式共用） */
export function buildInspectSystemConfigTool(
  deps: Pick<DirectorToolBuildDeps, 'db' | 'mediaIngest' | 'skillRuntime'>,
  toolset = 'workspace-settings',
): EngineTool {
  const dataDir = deps.mediaIngest?.dataDir ?? deps.skillRuntime.getDataDir();
  return {
    name: 'inspect_system_config',
    label: '查看系统与模型总览',
    description: '零密钥脱敏返回 2×2 默认模型路由（含 defaultParams.reasoningEffort）、全部渠道健康/启用/精选模型数、预算余额、外部 MCP 列表、FFmpeg 可用性及 Colab/Grok 配置就绪摘要。',
    safetyClass: 'read_only',
    executionMode: 'parallel',
    defaultActive: false,
    toolset,
    parameters: { type: 'object', properties: {} },
    execute: async () => {
      const channelRows = deps.db.select().from(providerConfigs).orderBy(asc(providerConfigs.modality), asc(providerConfigs.createdAt)).all();
      const channelMap = new Map(channelRows.map((r) => [r.id, r]));

      const defaults = MODALITIES.map((modality) => {
        const def = deps.db.select().from(modalityDefaults).where(eq(modalityDefaults.modality, modality)).get();
        const cfg = def ? channelMap.get(def.providerConfigId) : undefined;
        const defaultParams = parseJsonRecord(def?.defaultParamsJson);
        const reasoningEffort = modality === 'text' ? resolveEffectiveReasoningEffort(defaultParams, parseJsonRecord(cfg?.extraConfigJson)) : undefined;
        return {
          modality, providerConfigId: def?.providerConfigId ?? null, providerId: cfg?.providerId ?? null,
          channelName: cfg?.name ?? null, modelId: def?.modelId ?? cfg?.defaultModel ?? null,
          enabled: cfg?.enabled ?? false, healthy: cfg ? isChannelCredReady(cfg) : false,
          defaultParams, ...(reasoningEffort ? { reasoningEffort } : {}), updatedAt: def?.updatedAt ?? null,
        };
      });

      const budgets: Array<NonNullable<ReturnType<typeof computeChannelBudgetSummary>>> = [];
      const channels = channelRows.map((row) => {
        const extra = parseJsonRecord(row.extraConfigJson);
        const enabledModels = readStringList(extra['enabledModels']);
        const availableModels = readStringList(extra['availableModels']);
        const curatedModelCount = enabledModels.length > 0 ? enabledModels.length : availableModels.length > 0 ? availableModels.length : row.defaultModel ? 1 : 0;
        const budget = computeChannelBudgetSummary(deps.db, row);
        if (budget) budgets.push(budget);
        return {
          id: row.id, providerId: row.providerId, name: row.name, modality: row.modality, defaultModel: row.defaultModel,
          enabled: row.enabled, healthy: isChannelCredReady(row), hasApiKey: Boolean(row.encryptedApiKey),
          isLocalService: row.isLocalService, concurrencyLimit: row.concurrencyLimit, curatedModelCount, availableModelCount: availableModels.length,
        };
      });

      const externalMcpServers = deps.db.select().from(mcpServers).orderBy(desc(mcpServers.updatedAt)).all()
        .map((r) => ({ id: r.id, name: r.name, transport: r.transport, enabled: r.enabled, lastProbeAt: r.lastProbeAt, updatedAt: r.updatedAt }));
      const ffmpeg = await probeFfmpegCapabilities(false, dataDir);
      const colabCfg = getColabSuiteConfig(deps.db, dataDir);
      const colabReadyAccounts = colabCfg.accounts.filter((a) => a.enabled && a.hasToken).length;
      const grokStatus = getGrokAuthStatus(dataDir);

      const payload = {
        defaults, channels, budgets, externalMcpServers,
        ffmpeg: { available: ffmpeg.available, version: ffmpeg.version ?? null, source: ffmpeg.source, selectedVideoEncoder: ffmpeg.selectedVideoEncoder },
        colabReadiness: {
          configured: colabReadyAccounts > 0, accountCount: colabCfg.accounts.length, readyAccountCount: colabReadyAccounts,
          activeAccountAlias: colabCfg.activeAccountAlias || null, gpuPriority: colabCfg.gpuPriority,
          hasRcloneConf: colabCfg.rcloneConfExists, provisionedChannelCount: channelRows.filter((r) => r.providerId === 'colab-bridge').length,
        },
        grokReadiness: {
          state: grokStatus.state, configured: grokStatus.configured, email: grokStatus.email,
          canAutoRefresh: grokStatus.canAutoRefresh, expiresAt: grokStatus.expiresAt, summary: grokStatus.summary,
        },
      };
      const enabledMcp = externalMcpServers.filter((m) => m.enabled).length;
      return {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        compactSummary: `[系统配置总览] 渠道 ${channels.length} 个，外部 MCP ${enabledMcp}/${externalMcpServers.length} 启用，FFmpeg=${ffmpeg.available}，Colab=${colabReadyAccounts > 0}，Grok=${grokStatus.state}。`,
      };
    },
  };
}

/** 构建归属 workspace-settings 工具域的系统配置只读总览、渠道探针、默认路由切换与外部 MCP 启停工具 */
export function buildDirectorSettingsTools(deps: DirectorToolBuildDeps): EngineTool[] {
  const dataDir = deps.mediaIngest?.dataDir ?? deps.skillRuntime.getDataDir();
  const inspectSystemConfig = buildInspectSystemConfigTool(deps);

  const diagnoseProviderChannel: EngineTool = {
    name: 'diagnose_provider_channel',
    label: '诊断与探测模型渠道',
    description: '对指定模型渠道执行 0 扣费连通性探针（action="probe"）或远程模型发现（action="list_models"），返回脱敏诊断与可用模型清单。',
    safetyClass: 'read_only',
    executionMode: 'parallel',
    defaultActive: false,
    toolset: 'workspace-settings',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['probe', 'list_models'] },
        providerConfigId: { type: 'string', description: '目标模型渠道 ID（prv_ 开头）' },
      },
      required: ['action', 'providerConfigId'],
    },
    execute: async (_callId, params, signal) => {
      const action = params['action'] === 'probe' || params['action'] === 'list_models' ? params['action'] : null;
      const providerConfigId = typeof params['providerConfigId'] === 'string' ? params['providerConfigId'].trim() : '';
      if (!action) return failTool('诊断被拒绝：action 仅支持 probe 或 list_models。');
      if (!providerConfigId) return failTool('诊断被拒绝：必须提供 providerConfigId。');

      const row = deps.db.select().from(providerConfigs).where(eq(providerConfigs.id, providerConfigId)).get();
      if (!row) return failTool(`目标渠道配置不存在（${providerConfigId}）。`);

      const runtimeCfg = toRuntimeProviderConfig(row, deps.masterKey);
      const plugin = (deps.providerRegistry ?? createDefaultProviderRegistry()).get(row.providerId);
      const ctx: ProviderContext = {
        config: runtimeCfg, httpClient: deps.httpClient,
        mediaProcessor: deps.mediaProcessor ?? UNSUPPORTED_MEDIA_PROCESSOR, s3Staging: deps.s3Staging,
        gcpAuthProvider: createGcpAuthProvider(deps.httpClient),
        grokAuthProvider: createGrokAuthProvider(dataDir, deps.httpClient), signal,
      };
      try {
        if (action === 'probe') {
          const probe = await plugin.probeConnection(ctx);
          deps.sseHub.publish({ type: 'provider.status_changed', providerConfigId: row.id, healthy: probe.ok, message: probe.message });
          return {
            content: [{ type: 'text', text: JSON.stringify({ action, providerConfigId: row.id, name: row.name, providerId: row.providerId, modality: row.modality, enabled: row.enabled, probe }) }],
            compactSummary: `[渠道探针] ${row.name}(${row.id}) ${probe.ok ? '连通正常' : '连通异常'}（${probe.latencyMs}ms）：${probe.message.slice(0, 60)}`,
          };
        }
        const discovered = plugin.discoverModels ? await plugin.discoverModels(ctx) : [];
        const models = discovered.slice(0, MAX_DISCOVERED_MODELS).map((m) => ({
          modelId: m.modelId, displayName: m.displayName, modality: m.modality,
          ...(m.unitPriceUsd !== undefined ? { unitPriceUsd: m.unitPriceUsd } : {}),
        }));
        return {
          content: [{ type: 'text', text: JSON.stringify({ action, providerConfigId: row.id, name: row.name, providerId: row.providerId, modality: row.modality, total: discovered.length, truncated: discovered.length > MAX_DISCOVERED_MODELS, models }) }],
          compactSummary: `[渠道模型发现] ${row.name}(${row.id}) 共发现 ${discovered.length} 个模型。`,
        };
      } catch (err) {
        let msg = redactGrokSecrets(err instanceof Error ? err.message : '渠道诊断调用失败。');
        if (runtimeCfg.apiKey && runtimeCfg.apiKey.length >= 6) msg = msg.split(runtimeCfg.apiKey).join('[REDACTED]');
        return failTool(`渠道「${row.name}」诊断失败：${msg}`, { providerConfigId: row.id, code: err instanceof ProviderError ? err.code : 'PROVIDER_UPSTREAM_ERROR' });
      }
    },
  };

  const updateModalityDefault: EngineTool = {
    name: 'update_modality_default',
    label: '切换默认模型或推理等级',
    description: '切换 text/image/video/tts 默认渠道与模型，并支持为 text 同步设置推理等级（reasoningEffort: off|low|medium|high）。严格校验目标渠道存在、已启用且模态匹配。',
    safetyClass: 'reversible_mutation',
    executionMode: 'sequential',
    defaultActive: false,
    toolset: 'workspace-settings',
    promptGuidelines: ['切换四模态默认路由前先调 inspect_system_config 确认目标渠道已启用且模态匹配，严禁猜测 providerConfigId。'],
    parameters: {
      type: 'object',
      properties: {
        modality: { type: 'string', enum: [...MODALITIES] },
        providerConfigId: { type: 'string', description: '目标已启用渠道 ID（仅调整当前 text 推理等级时可省略）' },
        modelId: { type: 'string', description: '目标模型 ID（省略时沿用目标渠道默认模型）' },
        reasoningEffort: { type: 'string', enum: [...REASONING_LEVELS] },
      },
      required: ['modality'],
    },
    execute: async (_callId, params) => {
      const modCheck = ModalitySchema.safeParse(params['modality']);
      if (!modCheck.success) return failTool('非法模态参数，仅支持 text | image | video | tts。');
      const modality = modCheck.data;

      const rawEffort = params['reasoningEffort'];
      if (rawEffort !== undefined && (typeof rawEffort !== 'string' || !(REASONING_LEVELS as readonly string[]).includes(rawEffort))) {
        return failTool(`非法推理等级 "${String(rawEffort)}"，仅支持 off | low | medium | high。`);
      }
      const reasoningEffort = rawEffort as ReasoningEffortLevel | undefined;

      const prevDef = deps.db.select().from(modalityDefaults).where(eq(modalityDefaults.modality, modality)).get();
      const targetConfigId = typeof params['providerConfigId'] === 'string' && params['providerConfigId'].trim()
        ? params['providerConfigId'].trim() : (prevDef?.providerConfigId ?? '');
      if (!targetConfigId) return failTool(`缺少目标渠道 providerConfigId，且当前 ${modality} 尚未绑定默认渠道。`);

      const cfg = deps.db.select().from(providerConfigs).where(eq(providerConfigs.id, targetConfigId)).get();
      if (!cfg) return failTool(`目标渠道配置不存在（${targetConfigId}）。`);
      const explicitModel = typeof params['modelId'] === 'string' ? params['modelId'].trim() : '';
      const modelId = explicitModel || (prevDef?.providerConfigId === cfg.id ? prevDef.modelId : '') || cfg.defaultModel || '';
      if (!modelId) return failTool(`渠道「${cfg.name}」未配置 defaultModel，切换默认路由时必须指定 modelId。`);

      const nextParams = parseJsonRecord(prevDef?.defaultParamsJson);
      if (reasoningEffort !== undefined) nextParams['reasoningEffort'] = reasoningEffort;
      const effortNote = reasoningEffort ? `（推理等级：${reasoningEffort}）` : '';

      try {
        const saved = upsertModalityDefault(
          { db: deps.db, sseHub: deps.sseHub, onInvalidateIdleActors: deps.onInvalidateIdleActors },
          {
            modality,
            providerConfigId: cfg.id,
            modelId,
            defaultParams: nextParams,
            notifyStatusMessage: `默认 ${modality} 路由已切换为「${cfg.name}」/ ${modelId}${effortNote}`,
          },
        );
        return {
          content: [{ type: 'text', text: JSON.stringify(saved) }],
          compactSummary: `[默认路由已更新] ${modality} -> ${saved.channelName}/${saved.modelId}${effortNote}。`,
        };
      } catch (err) {
        return failTool(err instanceof Error ? err.message : '更新默认模型路由失败。');
      }
    },
  };

  const toggleExternalMcp: EngineTool = {
    name: 'toggle_external_mcp',
    label: '启停外部 MCP 扩展',
    description: '按 serverId 启停既有已配置的外部 MCP Server（仅切换 enabled 开关，严禁新建 stdio 进程或删除既有配置）。',
    safetyClass: 'reversible_mutation',
    executionMode: 'sequential',
    defaultActive: false,
    toolset: 'workspace-settings',
    parameters: {
      type: 'object',
      properties: {
        serverId: { type: 'string', description: '既有外部 MCP Server ID（mcp_ 开头）' },
        enabled: { type: 'boolean', description: 'true=启用，false=停用' },
      },
      required: ['serverId', 'enabled'],
    },
    execute: async (_callId, params) => {
      const serverId = typeof params['serverId'] === 'string' ? params['serverId'].trim() : '';
      const enabled = params['enabled'];
      if (!serverId) return failTool('启停被拒绝：必须提供 serverId。');
      if (typeof enabled !== 'boolean') return failTool('启停被拒绝：enabled 必须为布尔值。');

      const existing = deps.db.select().from(mcpServers).where(eq(mcpServers.id, serverId)).get();
      if (!existing) return failTool(`目标外部 MCP Server 不存在（${serverId}）。`);
      const now = new Date().toISOString();
      deps.db.update(mcpServers).set({ enabled, updatedAt: now }).where(eq(mcpServers.id, serverId)).run();
      deps.onInvalidateIdleActors?.();

      return {
        content: [{ type: 'text', text: JSON.stringify({ serverId: existing.id, name: existing.name, transport: existing.transport, previousEnabled: existing.enabled, enabled, updatedAt: now }) }],
        compactSummary: `[外部 MCP 开关] 已${enabled ? '启用' : '停用'}外部 MCP「${existing.name}」(${existing.id})。`,
      };
    },
  };

  return [inspectSystemConfig, diagnoseProviderChannel, updateModalityDefault, toggleExternalMcp];
}
