import type {
  MediaProcessorPort,
  ProviderPluginRegistry,
  S3StagingUploadPort,
  SafeHttpClientPort,
} from '@cutdesk/providers';
import type {
  AutoHealGrant,
  BatchApprovalCard,
  DirectorAttachmentRef,
  DirectorRichMediaItem,
  DirectorScope,
  DirectorSessionStatus,
  UiSurface,
} from '@cutdesk/shared';
import { eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { CutDeskDb } from '../db/client.js';
import { directorMemories, directorSessions } from '../db/schema/agent.js';
import type { JobBatchBarrier } from '../engine/batch-barrier.js';
import type { CommandDispatcher } from '../engine/command-dispatcher.js';
import type { DurableJobEngine } from '../engine/job-engine.js';
import type { SseHub } from '../engine/sse-hub.js';
import type { UnifiedToolExporter } from '../engine/tool-exporter.js';
import type { MediaIngestService } from '../media/ingest.js';
import { loadMediaImageForLlmSync } from '../media/vision-media-helper.js';
import type { ChoreographyAckBus } from './choreography-ack-bus.js';
import { ContextGovernor } from './context-governor.js';
import { buildGlobalDirectorCoreTools, buildGlobalScopedTools, type GlobalDirectorToolDeps } from './director-global-tools.js';
import { buildDirectorCoreTools, buildScopedDomainTools, type DirectorToolBuildDeps } from './director-tools.js';
import type { DirectorTurnContext } from './director-ui-inspect-tool.js';
import {
  createCutDeskAgentSession,
  runSingleShotTextCompletion,
  type DirectorRuntimeHandle,
  type DirectorSessionHandle,
  type EngineTool,
  type SubscriptionPiBridge,
} from './pi-adapter/index.js';
import { createBeforeToolSafetyGate, type ApprovalTokenStore } from './safety-gate.js';
import { resolveSessionScope } from './scope-guard.js';
import {
  parseSessionJson,
  resolveDirectorRuntimeHandle,
  resolveIsolatedPiAgentDir,
  resolveSessionAbsPath,
  resolveSessionDir,
  type DirectorRuntimeFactoryOverride,
  type PendingApprovalMeta,
} from './session-store.js';
import type { SkillRuntime } from './skill-runtime.js';
import type { PerceivedStateSnapshot, SessionUiStateCache } from './state-diff-pulse.js';
import type { PiTaskRunner } from './task-runner.js';
import type { VisionQaService } from './vision-qa.js';
import type { WorkspaceSnapshotCache } from './workspace-snapshot-cache.js';

export interface DirectorSessionRegistryDeps {
  dataDir?: string;
  db: CutDeskDb;
  masterKey: Buffer;
  httpClient: SafeHttpClientPort;
  subscriptionBridge?: SubscriptionPiBridge;
  mediaIngest?: MediaIngestService;
  providerRegistry?: ProviderPluginRegistry;
  mediaProcessor?: MediaProcessorPort;
  s3Staging?: S3StagingUploadPort;
  logger?: Logger;
  sseHub: SseHub;
  batchBarrier: JobBatchBarrier;
  jobEngine: DurableJobEngine;
  commandDispatcher: CommandDispatcher;
  toolExporter: UnifiedToolExporter;
  approvalStore: ApprovalTokenStore;
  skillRuntime: SkillRuntime;
  visionQa: VisionQaService;
  taskRunner?: PiTaskRunner;
  uiCache: SessionUiStateCache;
  workspaceSnapshotCache?: WorkspaceSnapshotCache;
  choreographyAckBus?: ChoreographyAckBus;
  lruIdleMs?: number;
  runtimeFactoryOverride?: DirectorRuntimeFactoryOverride;
}

export interface PendingAutoHealBinding {
  grant: AutoHealGrant;
  kind: 'video' | 'image' | 'tts';
  episodeId: string;
}

export interface ActiveActorSlot {
  sessionId: string;
  scope: DirectorScope;
  projectId: string | null;
  piSessionFile: string;
  engine: DirectorSessionHandle;
  governor: ContextGovernor;
  status: DirectorSessionStatus;
  runningPromise: Promise<void> | null;
  lastActiveAtMs: number;
  unlockedToolsets: Set<string>;
  activeSkillIds: Set<string>;
  visionSupported: boolean;
  pendingApproval: PendingApprovalMeta | null;
  pendingAutoHealForNextBatch: PendingAutoHealBinding | null;
  activeBatchId: string | null;
  activeTurnId: string;
  activeTurnContext: DirectorTurnContext | null;
  abortedTurnId: string | null;
  activeTurnAttachments: DirectorAttachmentRef[];
  pendingReloadAfterTurn: boolean;
  appendMonotonicToolsets: (surface: UiSurface) => string[];
}

export interface ScopedActorContext {
  scope: DirectorScope;
  initialTools: EngineTool[];
  initialActiveToolNames: string[];
  buildSystemPrompt: () => string;
  resolveRetainedCoreToolNames: () => string[];
  resolveScopedTools: (toolsets: readonly string[]) => EngineTool[];
  resolveSurfaceExtraActiveToolNames: (surface: UiSurface) => string[];
  resolveMediaBase64?: (mediaFileId: string) => { data: string; mimeType: string } | null;
}

type WatchBatchCb = (input: {
  sessionId: string;
  projectId: string;
  episodeId: string;
  batchId: string;
  kind: 'video' | 'image' | 'tts';
  autoHealToken: string | null;
  autoHealGrant: AutoHealGrant | null;
  isHealRound: boolean;
}) => void;

function resolveSurfaceAllowedToolsets(scope: DirectorScope, surface: UiSurface, unlockedSet: ReadonlySet<string>): Set<string> {
  const allowed = new Set(unlockedSet);
  if (surface === 'writer') allowed.add('writer-studio');
  if (scope.scope === 'project') {
    if (surface === 'viral') allowed.add('viral-studio');
    if (surface === 'pipeline' || surface === 'canvas' || surface === 'split_dual') {
      allowed.add('studio-canvas');
      allowed.add('export-qa');
    }
  }
  return allowed;
}

function pickActiveToolNames(tools: readonly EngineTool[], allowedToolsets: ReadonlySet<string>): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const tool of tools) {
    if (seen.has(tool.name)) continue;
    if (tool.defaultActive !== false || (tool.toolset !== undefined && allowedToolsets.has(tool.toolset))) {
      seen.add(tool.name);
      names.push(tool.name);
    }
  }
  return names;
}

function dedupeTools(lists: ReadonlyArray<readonly EngineTool[]>): EngineTool[] {
  const result: EngineTool[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    for (const tool of list) {
      if (seen.has(tool.name)) continue;
      seen.add(tool.name);
      result.push(tool);
    }
  }
  return result;
}

/** 构建全局作用域总导演工具与系统提示上下文（类型硬隔离：零项目读写、零记忆、零审批） */
export function buildGlobalActorContext(params: {
  sessionId: string;
  deps: DirectorSessionRegistryDeps;
  runtime: DirectorRuntimeHandle;
  initialSurface: UiSurface;
  unlockedSet: Set<string>;
  activeSkillSet: Set<string>;
  slotRef: { current?: ActiveActorSlot };
  onSaveSlot: (slot: ActiveActorSlot) => void;
}): ScopedActorContext {
  const { sessionId, deps, runtime, initialSurface, unlockedSet, activeSkillSet, slotRef } = params;
  const scope: DirectorScope = { scope: 'global', projectId: null };
  const globalDeps: GlobalDirectorToolDeps = {
    db: deps.db, masterKey: deps.masterKey, httpClient: deps.httpClient, mediaIngest: deps.mediaIngest, sessionId,
    uiCache: deps.uiCache, workspaceSnapshotCache: deps.workspaceSnapshotCache,
    taskRunner: deps.taskRunner, resolveDiagnosisRuntime: () => runtime,
    skillRuntime: deps.skillRuntime, sseHub: deps.sseHub, choreographyAckBus: deps.choreographyAckBus,
    getUnlockedToolsets: () => Array.from(unlockedSet),
    getCurrentTurnId: () => slotRef.current?.activeTurnId || `trn_${Date.now()}`,
    getTurnContext: () => slotRef.current?.activeTurnContext ?? null,
    onToolsetsUnlocked: (skillId, newlyAdded) => {
      activeSkillSet.add(skillId);
      for (const ts of newlyAdded) unlockedSet.add(ts);
      if (slotRef.current) params.onSaveSlot(slotRef.current);
    },
  };
  const coreTools = buildGlobalDirectorCoreTools(globalDeps);
  const resolveScopedTools = (toolsets: readonly string[]) => buildGlobalScopedTools(globalDeps, toolsets);
  const initialTools = dedupeTools([coreTools, resolveScopedTools(Array.from(unlockedSet))]);
  return {
    scope,
    initialTools,
    initialActiveToolNames: pickActiveToolNames(initialTools, resolveSurfaceAllowedToolsets(scope, initialSurface, unlockedSet)),
    buildSystemPrompt: () => deps.skillRuntime.buildDirectorSystemPrompt({ scope: 'global', projectId: null, memories: [] }),
    resolveScopedTools,
    resolveSurfaceExtraActiveToolNames: (surface) =>
      pickActiveToolNames(coreTools, resolveSurfaceAllowedToolsets(scope, surface, unlockedSet)),
    resolveRetainedCoreToolNames: () => {
      const latest = deps.uiCache.getBeacon({ sessionId, projectId: null, clientInstanceId: slotRef.current?.activeTurnContext?.clientInstanceId ?? null });
      const surface = latest?.surface ?? 'projects';
      const coreOnly = deps.skillRuntime.resolveInitialToolsetsForScope('global', surface, []);
      unlockedSet.clear();
      for (const ts of coreOnly) unlockedSet.add(ts);
      return pickActiveToolNames(dedupeTools([coreTools, resolveScopedTools(coreOnly)]), resolveSurfaceAllowedToolsets(scope, surface, unlockedSet));
    },
  };
}

/** 构建项目作用域总导演工具、记忆、审批与多模态水合上下文 */
export function buildProjectActorContext(params: {
  sessionId: string;
  projectId: string;
  deps: DirectorSessionRegistryDeps;
  runtime: DirectorRuntimeHandle;
  initialSurface: UiSurface;
  unlockedSet: Set<string>;
  activeSkillSet: Set<string>;
  slotRef: { current?: ActiveActorSlot };
  onSaveSlot: (slot: ActiveActorSlot) => void;
  onInvalidateIdleActors?: () => void;
  onWatchBatch: WatchBatchCb;
}): ScopedActorContext {
  const { sessionId, projectId, deps, runtime, initialSurface, unlockedSet, activeSkillSet, slotRef } = params;
  const scope: DirectorScope = { scope: 'project', projectId };
  const buildSystemPrompt = (): string => {
    const enabledMemories = deps.db.select().from(directorMemories).where(eq(directorMemories.projectId, projectId)).all()
      .filter((m) => m.enabled).map((m) => ({ id: m.id, category: m.category, content: m.content }));
    return deps.skillRuntime.buildDirectorSystemPrompt({ scope: 'project', projectId, memories: enabledMemories });
  };

  const toolDeps: DirectorToolBuildDeps = {
    db: deps.db, masterKey: deps.masterKey, httpClient: deps.httpClient, mediaIngest: deps.mediaIngest,
    providerRegistry: deps.providerRegistry, mediaProcessor: deps.mediaProcessor, s3Staging: deps.s3Staging,
    logger: deps.logger, sessionId, projectId, visionSupported: runtime.supportsVision, uiCache: deps.uiCache,
    workspaceSnapshotCache: deps.workspaceSnapshotCache, taskRunner: deps.taskRunner,
    resolveDiagnosisRuntime: () => runtime, commandDispatcher: deps.commandDispatcher, toolExporter: deps.toolExporter,
    skillRuntime: deps.skillRuntime, visionQa: deps.visionQa, jobEngine: deps.jobEngine,
    sseHub: deps.sseHub, choreographyAckBus: deps.choreographyAckBus,
    getUnlockedToolsets: () => Array.from(unlockedSet),
    getCurrentTurnId: () => slotRef.current?.activeTurnId || `trn_${Date.now()}`,
    getTurnContext: (): DirectorTurnContext | null => slotRef.current?.activeTurnContext ?? null,
    emitRichMedia: (items: DirectorRichMediaItem[], toolCallId?: string) => {
      if (items.length === 0) return;
      if (slotRef.current?.abortedTurnId && slotRef.current.abortedTurnId === slotRef.current.activeTurnId) return;
      deps.sseHub.publish(
        { type: 'director.rich_media', sessionId, turnId: slotRef.current?.activeTurnId || `trn_${Date.now()}`, ...(toolCallId ? { toolCallId } : {}), items },
        projectId,
        { sessionScope: 'project' },
      );
    },
    getTurnAttachments: () => slotRef.current?.activeTurnAttachments ?? [],
    onInvalidateIdleActors: params.onInvalidateIdleActors,
    onToolsetsUnlocked: (skillId, newlyAdded) => {
      activeSkillSet.add(skillId);
      for (const ts of newlyAdded) unlockedSet.add(ts);
      if (slotRef.current) params.onSaveSlot(slotRef.current);
    },
    onApprovalProposed: (card: BatchApprovalCard, meta) => {
      if (!slotRef.current) return;
      slotRef.current.pendingApproval = { card, ...meta };
      slotRef.current.status = 'awaiting_approval';
      params.onSaveSlot(slotRef.current);
    },
    onBatchDispatched: (batchId, kind, episodeId) => {
      if (!slotRef.current) return;
      slotRef.current.activeBatchId = batchId;
      slotRef.current.status = 'watching_batch';
      const autoHeal = slotRef.current.pendingAutoHealForNextBatch;
      slotRef.current.pendingAutoHealForNextBatch = null;
      const healToken = autoHeal?.grant.enabled ? deps.approvalStore.issueAutoHealGrant(batchId, autoHeal.grant) : null;
      params.onSaveSlot(slotRef.current);
      params.onWatchBatch({ sessionId, projectId, episodeId, batchId, kind, autoHealToken: healToken, autoHealGrant: autoHeal?.grant ?? null, isHealRound: false });
    },
  };

  const coreTools = buildDirectorCoreTools(toolDeps);
  const resolveScopedTools = (toolsets: readonly string[]) => buildScopedDomainTools(toolDeps, toolsets);
  const initialTools = dedupeTools([coreTools, resolveScopedTools(Array.from(unlockedSet))]);
  return {
    scope,
    initialTools,
    initialActiveToolNames: pickActiveToolNames(initialTools, resolveSurfaceAllowedToolsets(scope, initialSurface, unlockedSet)),
    buildSystemPrompt,
    resolveScopedTools,
    resolveSurfaceExtraActiveToolNames: (surface) =>
      pickActiveToolNames(coreTools, resolveSurfaceAllowedToolsets(scope, surface, unlockedSet)),
    resolveRetainedCoreToolNames: () => {
      const latest = deps.uiCache.getBeacon({ sessionId, projectId, clientInstanceId: slotRef.current?.activeTurnContext?.clientInstanceId ?? null });
      const surface = latest?.surface ?? 'pipeline';
      const coreOnly = deps.skillRuntime.resolveInitialToolsetsForScope('project', surface, []);
      unlockedSet.clear();
      for (const ts of coreOnly) unlockedSet.add(ts);
      return pickActiveToolNames(dedupeTools([coreTools, resolveScopedTools(coreOnly)]), resolveSurfaceAllowedToolsets(scope, surface, unlockedSet));
    },
    ...(runtime.supportsVision && deps.mediaIngest
      ? { resolveMediaBase64: (mediaFileId: string) => loadMediaImageForLlmSync({ db: deps.db, mediaIngest: deps.mediaIngest!, projectId, mediaFileId }) }
      : {}),
  };
}

/** 计算切页时当前作用域允许单调补齐的初始工具域 */
export function resolveMonotonicSurfaceToolsets(
  deps: DirectorSessionRegistryDeps,
  scope: DirectorScope,
  surface: UiSurface,
  existingUnlocked: ReadonlySet<string>,
): string[] {
  const desired = deps.skillRuntime.resolveInitialToolsetsForScope(scope.scope, surface, Array.from(existingUnlocked));
  return desired.filter((ts) => !existingUnlocked.has(ts));
}

/** 从 SQLite 索引行与 JSONL 路径水合内存 ActiveActorSlot（绑定 Pi AgentSession 与 InlineExtension） */
export async function hydrateDirectorActorSlot(params: {
  row: typeof directorSessions.$inferSelect;
  dataDir: string;
  deps: DirectorSessionRegistryDeps;
  runtimeFactoryOverride?: DirectorRuntimeFactoryOverride;
  onSaveSlot: (slot: ActiveActorSlot) => void;
  onInvalidateIdleActors?: () => void;
  onWatchBatch: WatchBatchCb;
}): Promise<ActiveActorSlot> {
  const { row, dataDir, deps } = params;
  const scope = resolveSessionScope(row);
  const unlockedArr = parseSessionJson<string[]>(row.unlockedToolsetsJson, []);
  const activeSkillsArr = parseSessionJson<string[]>(row.activeSkillIdsJson, []);
  const lastSnapshot = parseSessionJson<PerceivedStateSnapshot | null>(row.lastPerceivedStateJson, null);
  const pendingApproval = scope.scope === 'project' ? parseSessionJson<PendingApprovalMeta | null>(row.pendingApprovalJson, null) : null;
  const beacon = deps.uiCache.getBeacon({ sessionId: row.id, projectId: row.projectId });
  const initialSurface: UiSurface = beacon?.surface ?? (scope.scope === 'global' ? 'projects' : 'pipeline');
  const unlockedSet = new Set(deps.skillRuntime.resolveInitialToolsetsForScope(scope.scope, initialSurface, unlockedArr));
  const activeSkillSet = new Set(activeSkillsArr);

  const runtime = resolveDirectorRuntimeHandle({
    db: deps.db, masterKey: deps.masterKey, httpClient: deps.httpClient, subscriptionBridge: deps.subscriptionBridge,
    dataDir, sessionId: row.id, projectId: row.projectId, scope, override: params.runtimeFactoryOverride,
  });

  const slotRef: { current?: ActiveActorSlot } = {};
  const ctx =
    scope.scope === 'global'
      ? buildGlobalActorContext({ sessionId: row.id, deps, runtime, initialSurface, unlockedSet, activeSkillSet, slotRef, onSaveSlot: params.onSaveSlot })
      : buildProjectActorContext({
          sessionId: row.id, projectId: scope.projectId, deps, runtime, initialSurface, unlockedSet, activeSkillSet, slotRef,
          onSaveSlot: params.onSaveSlot, onInvalidateIdleActors: params.onInvalidateIdleActors, onWatchBatch: params.onWatchBatch,
        });

  const governor = new ContextGovernor(deps.db, deps.uiCache, {
    sessionId: row.id, projectId: row.projectId, scope: scope.scope,
    getTurnClientInstanceId: () => slotRef.current?.activeTurnContext?.clientInstanceId ?? null,
    initialSnapshot: lastSnapshot, initialCheckpoint: row.checkpointSummary,
    summarizeHistory: ({ systemPrompt, userPrompt, signal }) =>
      runSingleShotTextCompletion({ runtime, systemPrompt, userPrompt, signal, logger: deps.logger }),
    resolveRefreshedSystemPrompt: ctx.buildSystemPrompt,
    resolveRetainedCoreToolNames: ctx.resolveRetainedCoreToolNames,
    onSnapshotPersisted: (snap, checkpoint) => {
      deps.db.update(directorSessions)
        .set({ lastPerceivedStateJson: JSON.stringify(snap), ...(checkpoint !== null ? { checkpointSummary: checkpoint } : {}), updatedAt: new Date().toISOString() })
        .where(eq(directorSessions.id, row.id)).run();
    },
  });

  const engine = await createCutDeskAgentSession({
    sessionId: row.id, cwd: dataDir, agentDir: resolveIsolatedPiAgentDir(dataDir),
    sessionFilePath: resolveSessionAbsPath(dataDir, row.piSessionFile!),
    sessionDir: resolveSessionDir(dataDir, row.projectId),
    runtime, systemPrompt: ctx.buildSystemPrompt(), tools: ctx.initialTools, initialActiveToolNames: ctx.initialActiveToolNames,
    computeWorkspacePulseXml: (pulseOpts) => governor.computeNextPulseXml(pulseOpts).xml,
    beforeToolGate: createBeforeToolSafetyGate(row.id, deps.approvalStore),
    onCompactContext: governor.createCompactionHook(),
    logger: deps.logger,
    ...(ctx.resolveMediaBase64 ? { resolveMediaBase64: ctx.resolveMediaBase64 } : {}),
    onDirectorEvent: (evt) => {
      if (slotRef.current?.abortedTurnId && slotRef.current.abortedTurnId === slotRef.current.activeTurnId) return;
      deps.sseHub.publish(evt, row.projectId ?? undefined, { sessionScope: scope.scope });
    },
  });

  const slot: ActiveActorSlot = {
    sessionId: row.id, scope, projectId: row.projectId, piSessionFile: row.piSessionFile!, engine, governor,
    status: row.status as DirectorSessionStatus, runningPromise: null, lastActiveAtMs: Date.now(),
    unlockedToolsets: unlockedSet, activeSkillIds: activeSkillSet, visionSupported: runtime.supportsVision,
    pendingApproval, pendingAutoHealForNextBatch: null, activeBatchId: scope.scope === 'project' ? row.activeBatchId : null,
    activeTurnId: '', activeTurnContext: null, abortedTurnId: null, activeTurnAttachments: [], pendingReloadAfterTurn: false,
    appendMonotonicToolsets: (surface: UiSurface) => {
      const newlyAdded = resolveMonotonicSurfaceToolsets(deps, scope, surface, unlockedSet);
      for (const ts of newlyAdded) unlockedSet.add(ts);
      if (newlyAdded.length > 0) engine.appendMonotonicTools(ctx.resolveScopedTools(newlyAdded));
      engine.activateTools(ctx.resolveSurfaceExtraActiveToolNames(surface));
      return newlyAdded;
    },
  };
  slotRef.current = slot;
  return slot;
}
