import type {
  MediaProcessorPort,
  ProviderPluginRegistry,
  S3StagingUploadPort,
  SafeHttpClientPort,
} from '@cutdesk/providers';
import {
  AutoHealGrantSchema,
  ID_PREFIXES,
  type BatchApprovalCard,
  type DirectorAttachmentRef,
  type DirectorRichMediaItem,
} from '@cutdesk/shared';
import { asc, eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import { createEntityId, type CutDeskDb } from '../db/client.js';
import { mcpServers } from '../db/schema/agent.js';
import { modalityDefaults } from '../db/schema/foundation.js';
import { shots } from '../db/schema/production.js';
import type { CommandDispatcher } from '../engine/command-dispatcher.js';
import { auditEpisodeContinuity } from '../engine/continuity-auditor.js';
import type { DurableJobEngine } from '../engine/job-engine.js';
import type { SseHub } from '../engine/sse-hub.js';
import type { UnifiedToolExporter } from '../engine/tool-exporter.js';
import type { MediaIngestService } from '../media/ingest.js';
import type { ChoreographyAckBus } from './choreography-ack-bus.js';
import { buildDirectorAppTools } from './director-app-tools.js';
import { enqueueShotBatchForDirector } from './director-batch-helper.js';
import { buildDirectorBuiltinMcpTools } from './director-builtin-mcp-tools.js';
import { buildDirectorChecklistTools } from './director-checklist-tools.js';
import { buildDirectorDirectMediaTools } from './director-direct-media-tools.js';
import { buildDirectorInteractiveTools } from './director-interactive-tools.js';
import { buildDirectorExternalMcpTools } from './director-mcp-tools.js';
import { buildDirectorMemoryTools } from './director-memory-tools.js';
import { buildDirectorNavigationTools } from './director-navigation-tools.js';
import { buildDirectorReadTools, resolveDirectorEpisodeId } from './director-read-tools.js';
import { buildDirectorSettingsTools } from './director-settings-tools.js';
import { buildDirectorSkillMarketTools } from './director-skill-market-tools.js';
import type { DirectorTurnContext } from './director-ui-inspect-tool.js';
import { buildDirectorWorkspaceTextTools } from './director-workspace-text-tools.js';
import { buildDirectorWorkspaceVideoTool } from './director-workspace-video-tool.js';
import type { DirectorRuntimeHandle, EngineTool } from './pi-adapter/session-port.js';
import type { SkillRuntime } from './skill-runtime.js';
import type { SessionUiStateCache } from './state-diff-pulse.js';
import type { PiTaskRunner } from './task-runner.js';
import type { VisionQaService } from './vision-qa.js';
import type { WorkspaceSnapshotCache } from './workspace-snapshot-cache.js';

export interface DirectorToolBuildDeps {
  db: CutDeskDb;
  masterKey: Buffer;
  httpClient: SafeHttpClientPort;
  mediaIngest?: MediaIngestService;
  providerRegistry?: ProviderPluginRegistry;
  mediaProcessor?: MediaProcessorPort;
  s3Staging?: S3StagingUploadPort;
  logger?: Logger;
  sessionId: string;
  projectId: string;
  visionSupported: boolean;
  uiCache: SessionUiStateCache;
  workspaceSnapshotCache?: WorkspaceSnapshotCache;
  taskRunner?: PiTaskRunner;
  resolveDiagnosisRuntime?: () => DirectorRuntimeHandle;
  commandDispatcher: CommandDispatcher;
  toolExporter: UnifiedToolExporter;
  skillRuntime: SkillRuntime;
  visionQa: VisionQaService;
  jobEngine: DurableJobEngine;
  sseHub: SseHub;
  choreographyAckBus?: ChoreographyAckBus;
  getUnlockedToolsets: () => string[];
  getCurrentTurnId?: () => string;
  getTurnContext?: () => DirectorTurnContext | null;
  emitRichMedia?: (items: DirectorRichMediaItem[], toolCallId?: string) => void;
  getTurnAttachments?: () => DirectorAttachmentRef[];
  onInvalidateIdleActors?: () => void;
  onToolsetsUnlocked: (skillId: string, newToolsets: string[]) => void;
  onApprovalProposed: (
    card: BatchApprovalCard,
    meta: { kind: 'video' | 'image' | 'tts'; episodeId: string; shotIds: string[] },
  ) => void;
  onBatchDispatched: (
    batchId: string,
    kind: 'video' | 'image' | 'tts',
    episodeId: string,
    shotIds: string[],
  ) => void;
}

/** 构造从 CommandDispatcher 桥接出来的领域命令工具（透传前端 dirtyEntityIds 触发防冲降级） */
export function buildCommandBridgeTools(
  deps: DirectorToolBuildDeps,
  toolsets: readonly string[],
): EngineTool[] {
  const descriptors = deps.toolExporter.exportPiTools(toolsets);
  return descriptors.map((desc) => ({
    name: desc.name,
    label: desc.label,
    description: desc.description,
    safetyClass: desc.safetyClass,
    executionMode: desc.executionMode,
    toolset: desc.toolset,
    ...(desc.toolset === 'studio-canvas' ? { defaultActive: false } : {}),
    parameters: desc.parameters,
    execute: async (_callId, params) => {
      const dirtyEntityIds = deps.uiCache.getDirtyEntityIds({
        sessionId: deps.sessionId,
        projectId: deps.projectId,
      });
      const beacon = deps.uiCache.getBeacon({
        sessionId: deps.sessionId,
        projectId: deps.projectId,
      });
      const approvalToken =
        typeof params['approvalToken'] === 'string' ? params['approvalToken'] : undefined;
      const { receipt, output } = await deps.commandDispatcher.dispatch(desc.commandType, params, {
        actor: 'director',
        projectId: deps.projectId,
        ...(beacon?.activeIds.episodeId ? { episodeId: beacon.activeIds.episodeId } : {}),
        directorSessionId: deps.sessionId,
        dirtyEntityIds,
        ...(approvalToken ? { approvalToken } : {}),
      });

      if (receipt.status === 'proposed_diff') {
        return {
          content: [
            {
              type: 'text',
              text: `目标实体存在未保存手稿或版本并发冲突，已自动转为待采纳建议卡（diffId=${receipt.proposedDiffId}），严禁覆盖用户草稿。`,
            },
          ],
          details: { receipt, proposedDiffId: receipt.proposedDiffId },
        };
      }
      if (receipt.status === 'requires_approval') {
        return {
          content: [{ type: 'text', text: `命令 "${desc.commandType}" 属于 B 类操作，需用户审批令牌后执行。` }],
          details: { receipt },
        };
      }
      const undoNote = receipt.canUndo ? '，支持单步撤销' : '';
      return {
        content: [
          {
            type: 'text',
            text: `已执行「${desc.label}」（commandId=${receipt.commandId ?? 'none'}${undoNote}）。`,
          },
        ],
        details: { receipt, output },
      };
    },
  }));
}

/** 按当前已解锁工具域精准组装领域命令工具 + 门控专属 Agent 工具（workspace-settings / skill-marketplace） */
export function buildScopedDomainTools(
  deps: DirectorToolBuildDeps,
  toolsets: readonly string[],
): EngineTool[] {
  if (toolsets.length === 0) return [];
  const allowed = new Set(toolsets);
  const tools = buildCommandBridgeTools(deps, toolsets);
  if (allowed.has('workspace-settings')) {
    tools.push(...buildDirectorSettingsTools(deps));
  }
  if (allowed.has('skill-marketplace')) {
    tools.push(...buildDirectorSkillMarketTools(deps));
  }
  return tools;
}

/** 组装总导演全套核心感知工具（读并行）与协同元工具（写串行 + B 类硬闸门） */
export function buildDirectorCoreTools(deps: DirectorToolBuildDeps): EngineTool[] {
  const readTools = buildDirectorReadTools(deps);

  const activateSkill: EngineTool = {
    name: 'activate_skill',
    label: '热解锁专项制片技能',
    description: '按需加载 L2 专项 SKILL.md 规范与 L3 当前激活视频模型方言手册，并在下一跳单调解锁对应工具域（零缓存破坏）。',
    safetyClass: 'read_only',
    executionMode: 'sequential',
    parameters: {
      type: 'object',
      properties: { skillId: { type: 'string', description: '技能 ID，例如 video-prompt-dialect' } },
      required: ['skillId'],
    },
    execute: async (_callId, params) => {
      const skillId = String(params['skillId'] ?? '').trim();
      const videoDef = deps.db.select().from(modalityDefaults).where(eq(modalityDefaults.modality, 'video')).get();
      const activated = deps.skillRuntime.activateSkill({
        skillId,
        projectId: deps.projectId,
        activeVideoModelId: videoDef?.modelId,
      });
      const existing = new Set(deps.getUnlockedToolsets());
      const newlyAdded = activated.unlockedToolsets.filter((ts) => !existing.has(ts));
      deps.onToolsetsUnlocked(skillId, newlyAdded);
      const unlockedTools =
        newlyAdded.length > 0 ? buildScopedDomainTools(deps, newlyAdded) : [];
      return {
        content: [{ type: 'text', text: activated.renderedInstruction }],
        compactSummary: `[已解锁技能] ${activated.skill.frontmatter.name}(${skillId})，新增工具域：${newlyAdded.join(',') || '已全部解锁'}。`,
        unlockedTools,
        details: { skillId, newlyAddedToolsets: newlyAdded },
      };
    },
  };

  const proposeProductionPlan: EngineTool = {
    name: 'propose_production_plan',
    label: '输出批量生成审批计划卡',
    description: '在执行批量出图/出视频/配音等 B 类扣费操作前，计算 Pre-Flight 一致性与费用预估并挂起会话等待用户批准。',
    safetyClass: 'read_only',
    executionMode: 'sequential',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        summary: { type: 'string' },
        kind: { type: 'string', enum: ['video', 'image', 'tts'] },
        episodeId: { type: 'string' },
        shotIds: { type: 'array', items: { type: 'string' } },
      },
      required: ['title', 'summary', 'kind'],
    },
    execute: async (_callId, params) => {
      const epId = resolveDirectorEpisodeId(deps, params['episodeId']);
      if (!epId) return { content: [{ type: 'text', text: '未找到可执行批量生成的剧集。' }] };
      const kind = (params['kind'] === 'image' || params['kind'] === 'tts' ? params['kind'] : 'video') as
        | 'video'
        | 'image'
        | 'tts';
      const requestedShotIds = Array.isArray(params['shotIds'])
        ? params['shotIds'].map(String).filter(Boolean)
        : [];
      const epShots = deps.db.select().from(shots).where(eq(shots.episodeId, epId)).orderBy(asc(shots.shotNo)).all();
      const targetShots =
        requestedShotIds.length > 0 ? epShots.filter((s) => requestedShotIds.includes(s.id)) : epShots;
      if (targetShots.length === 0) return { content: [{ type: 'text', text: '目标剧集暂无可生成的分镜。' }] };

      const audit = auditEpisodeContinuity(deps.db, {
        episodeId: epId,
        kind,
        shotIds: targetShots.map((s) => s.id),
      });
      const perShotCost =
        targetShots.length > 0
          ? Math.round((audit.estimatedCostUsd / targetShots.length) * 10000) / 10000
          : 0;
      const issueMap = new Map<string, string>();
      for (const issue of audit.report.issues) {
        if (!issueMap.has(issue.entityId)) issueMap.set(issue.entityId, issue.message);
      }

      const card: BatchApprovalCard = {
        approvalId: createEntityId(ID_PREFIXES.batch),
        sessionId: deps.sessionId,
        title: String(params['title']).slice(0, 120),
        summary: String(params['summary']).slice(0, 500),
        commandType: 'dispatch_batch_generation',
        items: targetShots.map((s) => ({
          itemId: s.id,
          label: `镜头 #${s.shotNo} (${s.durationSec}s)`,
          estimatedCostUsd: perShotCost,
          selected: true,
          ...(issueMap.get(s.id) ? { warning: issueMap.get(s.id) } : {}),
        })),
        estimatedTotalCostUsd: audit.estimatedCostUsd,
        currency: 'USD',
        continuityReport: audit.report,
        allowAutoHealOnce: AutoHealGrantSchema.parse({ enabled: false }),
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      };

      deps.onApprovalProposed(card, { kind, episodeId: epId, shotIds: targetShots.map((s) => s.id) });
      deps.sseHub.publish(
        { type: 'director.approval_required', sessionId: deps.sessionId, card },
        deps.projectId,
      );

      return {
        content: [
          {
            type: 'text',
            text: `已向用户推送审批计划卡「${card.title}」（共 ${card.items.length} 镜，预计 $${card.estimatedTotalCostUsd}，阻断告警 ${audit.report.errorCount} 项），等待批准。`,
          },
        ],
        suspendSession: true,
        details: { suspendSession: true, approvalCard: card },
      };
    },
  };

  const dispatchBatchGeneration: EngineTool = {
    name: 'dispatch_batch_generation',
    label: '派发批量生成任务（B 类计费）',
    description: 'B 类硬闸门保护工具：仅在携带用户批准的有效 approvalToken 后向 DurableJobEngine 派发批量生成并挂载 JobBatchBarrier。',
    safetyClass: 'billable_confirm',
    executionMode: 'sequential',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['video', 'image', 'tts'] },
        episodeId: { type: 'string' },
        shotIds: { type: 'array', items: { type: 'string' } },
        approvalToken: { type: 'string' },
      },
      required: ['kind', 'approvalToken'],
    },
    execute: async (_callId, params) => {
      const epId = resolveDirectorEpisodeId(deps, params['episodeId']);
      if (!epId) return { content: [{ type: 'text', text: '未找到目标剧集，无法派发批量任务。' }] };
      const kind = (params['kind'] === 'image' || params['kind'] === 'tts' ? params['kind'] : 'video') as
        | 'video'
        | 'image'
        | 'tts';
      const requestedIds = Array.isArray(params['shotIds'])
        ? params['shotIds'].map(String).filter(Boolean)
        : [];
      const dispatched = enqueueShotBatchForDirector({
        db: deps.db,
        jobEngine: deps.jobEngine,
        projectId: deps.projectId,
        episodeId: epId,
        sessionId: deps.sessionId,
        kind,
        ...(requestedIds.length > 0 ? { shotIds: requestedIds } : {}),
      });
      deps.onBatchDispatched(dispatched.batchId, kind, epId, dispatched.shotIds);
      return {
        content: [
          {
            type: 'text',
            text: `已派发批量 ${kind.toUpperCase()} 任务批次 ${dispatched.batchId}（共 ${dispatched.shotIds.length} 镜），已挂载 JobBatchBarrier，整批完片后将自动唤醒审片。`,
          },
        ],
        suspendSession: true,
        details: { suspendSession: true, batchId: dispatched.batchId, kind, shotIds: dispatched.shotIds },
      };
    },
  };

  const hasEnabledExternalMcp =
    deps.db
      .select({ id: mcpServers.id })
      .from(mcpServers)
      .where(eq(mcpServers.enabled, true))
      .limit(1)
      .get() !== undefined;
  const externalMcpTools = buildDirectorExternalMcpTools(deps)
    .filter((tool) => hasEnabledExternalMcp || tool.name !== 'call_external_mcp_tool')
    .map((tool) => (tool.name === 'call_external_mcp_tool' ? { ...tool, defaultActive: true } : tool));

  return [
    ...readTools,
    ...buildDirectorWorkspaceTextTools({
      scope: { scope: 'project', projectId: deps.projectId },
      workspaceSnapshotCache: deps.workspaceSnapshotCache,
      taskRunner: deps.taskRunner,
      getTurnContext: () => deps.getTurnContext?.() ?? null,
      resolveDiagnosisRuntime: deps.resolveDiagnosisRuntime,
    }),
    buildDirectorWorkspaceVideoTool({
      db: deps.db,
      projectId: deps.projectId,
      visionSupported: deps.visionSupported,
      mediaIngest: deps.mediaIngest,
      workspaceSnapshotCache: deps.workspaceSnapshotCache,
      getTurnContext: deps.getTurnContext,
    }),
    ...buildDirectorAppTools(deps),
    ...buildDirectorDirectMediaTools(deps),
    ...buildDirectorInteractiveTools(deps),
    activateSkill,
    proposeProductionPlan,
    dispatchBatchGeneration,
    ...buildDirectorNavigationTools(deps),
    ...buildDirectorMemoryTools(deps),
    ...buildDirectorChecklistTools(deps),
    ...buildDirectorBuiltinMcpTools({ db: deps.db, masterKey: deps.masterKey, httpClient: deps.httpClient }),
    ...externalMcpTools,
  ];
}
