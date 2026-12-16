import type { CanonicalTranscriptEnvelope, DirectorAttachmentRef } from '@cutdesk/shared';
import type { AssistantMessage, ToolResultMessage } from '@earendil-works/pi-ai';
import {
  createAgentSession,
  DefaultResourceLoader,
  SettingsManager,
  type AgentSession,
} from '@earendil-works/pi-coding-agent';
import { buildShortHistoryCompactionDraft } from './context-lifecycle.js';
import {
  createCutDeskDirectorExtension,
  flushPendingUserPersistedCallbacks,
  registerDynamicToolInExtension,
  type DirectorExtensionState,
  type UserTurnChannel,
} from './director-extension.js';
import { createDirectorSseBridge } from './event-mapper.js';
import { ensureModelRuntimeForHandle } from './provider-bridge.js';
import {
  openOrCreateSessionManager,
  projectSessionEntriesToCanonical,
  seedSessionManagerFromEnvelope,
} from './session-jsonl-view.js';
import {
  BUILTIN_CODING_TOOLS,
  detectPiContextOverflow,
  negotiateThinkingLevel,
  toPiToolDefinition,
  type DirectorSessionCreateOptions,
  type DirectorSessionHandle,
  type DirectorTurnRunResult,
  type EngineContentBlock,
  type EngineTool,
  type EngineUsage,
} from './session-port.js';

const EMPTY_USAGE: EngineUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, costUsd: 0 };

/**
 * 创建基于 @earendil-works/pi-coding-agent@1.10.0 AgentSession 的总导演持久化会话句柄：
 * - 双保险彻底禁用内置 coding 工具，严格隔离宿主 ~/.pi/agent/；
 * - 压缩、超限恢复与指数退避重试彻底收归 Pi 原生状态机，零 appendMessage/prepareNextTurnWithContext patch；
 * - 仅保留极薄 finishTurn 包装兜底混合批次 A+B 工具强停（规避上游 every(terminate) 限制）。
 */
export async function createCutDeskAgentSession(
  opts: DirectorSessionCreateOptions,
): Promise<DirectorSessionHandle> {
  const { modelRuntime, model } = await ensureModelRuntimeForHandle(opts.runtime);
  const highWatermarkRatio = opts.compactionHighWatermarkRatio ?? 0.65;
  const highWatermarkTokens = Math.max(1, Math.floor(model.contextWindow * highWatermarkRatio));
  const reserveTokens = Math.max(1, Math.min(model.contextWindow - 1, model.contextWindow - highWatermarkTokens));
  const keepRecentTokens = Math.max(1, Math.min(highWatermarkTokens - 1, Math.floor(model.contextWindow * 0.25)));

  const retryEnabled = opts.retry?.enabled ?? !opts.runtime.isMock;
  const maxRetries = retryEnabled ? Math.max(0, opts.retry?.maxRetries ?? 2) : 0;
  const settingsManager = SettingsManager.inMemory({
    images: { autoResize: false },
    compaction: { enabled: Boolean(opts.onCompactContext), reserveTokens, keepRecentTokens },
    retry: {
      enabled: retryEnabled,
      maxRetries,
      baseDelayMs: opts.retry?.baseDelayMs ?? 800,
      maxAgentDelayMs: opts.retry?.maxDelayMs ?? 6_000,
    },
    cacheWarming: opts.cacheWarmingMode ?? 'off',
  });

  const sessionManager = openOrCreateSessionManager({
    cwd: opts.cwd,
    sessionDir: opts.sessionDir,
    sessionFilePath: opts.sessionFilePath,
    sessionId: opts.sessionId,
    inMemory: opts.inMemory,
  });
  if (opts.initialTranscript && sessionManager.getBranch().length === 0) {
    seedSessionManagerFromEnvelope(sessionManager, opts.initialTranscript);
  }

  const extState: DirectorExtensionState = {
    toolMap: new Map<string, EngineTool>(),
    pendingUserMetaQueue: [],
    pendingUserPersistedCallbacks: [],
    volatileUserImagesByTs: new Map(),
    volatileToolContentByCallId: new Map(),
    pulseByUserTs: new Map(),
    activeSystemPrompt: opts.systemPrompt,
    compactedCount: 0,
    overflowFallbackUsed: false,
  };

  const sessionHolder: { current?: AgentSession } = {};
  const unlockedToolNames: string[] = [];

  const registerAndActivateDynamicTools = (incoming: readonly EngineTool[]): string[] => {
    if (incoming.length === 0) return [];
    const session = sessionHolder.current;
    const activeBefore = new Set(session ? session.getActiveToolNames() : []);
    const allRegistered = new Set(session ? session.getAllTools().map((t) => t.name) : []);
    const addedNames: string[] = [];

    for (const tool of incoming) {
      extState.toolMap.set(tool.name, tool);
      if (session && !allRegistered.has(tool.name)) {
        registerDynamicToolInExtension(extState, toPiToolDefinition(tool, handleUnlockedFromTool));
        allRegistered.add(tool.name);
      }
      if (!activeBefore.has(tool.name)) {
        addedNames.push(tool.name);
        if (!unlockedToolNames.includes(tool.name)) unlockedToolNames.push(tool.name);
      }
    }

    if (session && addedNames.length > 0) {
      session.setActiveToolsByName([...session.getActiveToolNames(), ...addedNames]);
      opts.onToolsUnlocked?.(addedNames);
    }
    return addedNames;
  };

  const handleUnlockedFromTool = (incoming: EngineTool[]): void => {
    registerAndActivateDynamicTools(incoming);
  };

  const customTools = opts.tools.map((tool) => {
    extState.toolMap.set(tool.name, tool);
    return toPiToolDefinition(tool, handleUnlockedFromTool);
  });

  const directorExtension = createCutDeskDirectorExtension({
    sessionId: opts.sessionId,
    isMock: opts.runtime.isMock,
    highWatermarkTokens,
    keepRecentTokens,
    state: extState,
    imageTtlTurns: opts.imageTtlTurns ?? 3,
    logger: opts.logger,
    resolveSystemPrompt: opts.resolveSystemPrompt,
    computeWorkspacePulseXml: opts.computeWorkspacePulseXml,
    beforeToolGate: opts.beforeToolGate,
    onCompactContext: opts.onCompactContext,
    resolveMediaBase64: opts.resolveMediaBase64,
    onApplyRetainedTools: (retainedNames) => {
      sessionHolder.current?.setActiveToolsByName(retainedNames);
    },
  });

  const resourceLoader = new DefaultResourceLoader({
    cwd: opts.cwd,
    agentDir: opts.agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [directorExtension],
    systemPrompt: opts.systemPrompt,
  });
  await resourceLoader.reload();

  const { session } = await createAgentSession({
    cwd: opts.cwd,
    agentDir: opts.agentDir,
    modelRuntime,
    model,
    thinkingLevel: negotiateThinkingLevel(model, opts.runtime.reasoningEffort ?? 'off'),
    settingsManager,
    resourceLoader,
    sessionManager,
    noTools: 'builtin',
    excludeTools: [...BUILTIN_CODING_TOOLS],
    customTools,
  });
  sessionHolder.current = session;
  if (opts.initialActiveToolNames) session.setActiveToolsByName(opts.initialActiveToolNames);
  await session.bindExtensions({ mode: 'print' });

  let turnSeq = 0;
  let runSuspended = false;
  let runHalted = false;
  let runAborted = false;
  let runOverflow = false;
  let lastUsage: EngineUsage = { ...EMPTY_USAGE };

  const sseBridge = opts.onDirectorEvent
    ? createDirectorSseBridge({
        sessionId: opts.sessionId,
        contextWindow: model.contextWindow,
        retryEnabled,
        maxRetries,
        hasCompactionHook: Boolean(opts.onCompactContext),
        getTurnId: () => `trn_${turnSeq}`,
        isAborted: () => runAborted,
        isOverflowFallbackUsed: () => extState.overflowFallbackUsed,
        logger: opts.logger,
        onDirectorEvent: opts.onDirectorEvent,
      })
    : undefined;
  const unsubEvents = sseBridge ? session.subscribe((ev) => sseBridge.handleEvent(ev)) : undefined;

  const resetRunTelemetry = () => {
    turnSeq += 1;
    runSuspended = false;
    runHalted = false;
    runAborted = false;
    runOverflow = false;
    sseBridge?.reset();
    extState.compactedCount = 0;
    extState.overflowFallbackUsed = false;
  };

  // 仅保留极薄 finishTurn 包装：规避上游 pi-agent-core 混合批次 A+B 工具 every(terminate) 漏停
  const origFinishTurn = session.agent.finishTurn;
  session.agent.finishTurn = async (turn, signal) => {
    const prev = await origFinishTurn?.(turn, signal);
    const msg = turn.message as AssistantMessage;
    if (msg.role === 'assistant') {
      lastUsage = {
        input: msg.usage.input,
        output: msg.usage.output,
        cacheRead: msg.usage.cacheRead,
        cacheWrite: msg.usage.cacheWrite,
        totalTokens: msg.usage.totalTokens,
        costUsd: msg.usage.cost.total,
      };
      if (detectPiContextOverflow(msg, model.contextWindow)) runOverflow = true;
      if (signal?.aborted || msg.stopReason === 'aborted') {
        runAborted = true;
        return { action: 'end' };
      }
    }
    const toolResults = turn.toolResults as ToolResultMessage[];
    if (
      toolResults.some(
        (res) =>
          res.toolName === 'propose_production_plan' ||
          (res.details as Record<string, unknown> | undefined)?.['suspendSession'] === true,
      )
    ) {
      runSuspended = true;
      return { action: 'end' };
    }
    if (toolResults.some((res) => (res.details as Record<string, unknown> | undefined)?.['haltTurn'] === true)) {
      runHalted = true;
      return { action: 'end' as const };
    }
    return prev ?? undefined;
  };

  const collectRunResult = (): DirectorTurnRunResult => {
    const msgs = session.messages;
    let finalText = '';
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      const m = msgs[i]!;
      if (m.role === 'assistant') {
        finalText = m.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
        break;
      }
    }
    return {
      finalText,
      suspended: runSuspended,
      halted: runHalted,
      aborted: runAborted,
      overflowDetected: runOverflow,
      compactedCount: extState.compactedCount,
      usage: { ...lastUsage },
      unlockedToolNames: [...unlockedToolNames],
    };
  };

  let userMetaSeq = 0;
  const enqueueUserMeta = (
    channel: UserTurnChannel,
    text: string,
    meta?: {
      images?: ReadonlyArray<Extract<EngineContentBlock, { type: 'image' }>>;
      attachments?: readonly DirectorAttachmentRef[];
      onUserMessagePersisted?: () => void;
    },
  ): string => {
    userMetaSeq += 1;
    const id = `um_${userMetaSeq}`;
    extState.pendingUserMetaQueue.push({
      id,
      channel,
      text,
      ...(meta?.images && meta.images.length > 0 ? { images: meta.images } : {}),
      ...(meta?.attachments && meta.attachments.length > 0 ? { attachments: meta.attachments } : {}),
      ...(meta?.onUserMessagePersisted ? { onPersisted: meta.onUserMessagePersisted } : {}),
    });
    return id;
  };

  const removeQueuedUserMeta = (id: string): void => {
    const idx = extState.pendingUserMetaQueue.findIndex((item) => item.id === id);
    if (idx >= 0) extState.pendingUserMetaQueue.splice(idx, 1);
  };

  const runQueuedDelivery = async (
    channel: 'steer' | 'follow_up',
    userText: string,
    meta?: {
      images?: ReadonlyArray<Extract<EngineContentBlock, { type: 'image' }>>;
      attachments?: readonly DirectorAttachmentRef[];
      onUserMessagePersisted?: () => void;
    },
  ): Promise<'handled' | 'queued'> => {
    const metaId = enqueueUserMeta(channel, userText, meta);
    try {
      return await (channel === 'steer' ? session.steer(userText) : session.followUp(userText));
    } catch (err) {
      removeQueuedUserMeta(metaId);
      throw err;
    }
  };

  return {
    sessionId: opts.sessionId,
    get isStreaming() { return session.isStreaming; },
    get isIdle() { return session.isIdle; },
    getSessionFile() { return session.sessionFile; },
    async prompt(userText, promptOpts) {
      resetRunTelemetry();
      const metaId = enqueueUserMeta('prompt', userText, promptOpts);
      try {
        await session.prompt(userText, { expandPromptTemplates: false });
      } finally {
        removeQueuedUserMeta(metaId);
        flushPendingUserPersistedCallbacks(extState);
        sseBridge?.flushDeferredIfNeeded();
      }
      return collectRunResult();
    },
    steer: (userText, steerOpts) => runQueuedDelivery('steer', userText, steerOpts),
    followUp: (userText, followOpts) => runQueuedDelivery('follow_up', userText, followOpts),
    async abort() {
      runAborted = true;
      sseBridge?.clearDeferred();
      extState.pendingUserMetaQueue.length = 0;
      extState.pendingUserPersistedCallbacks.length = 0;
      await session.abort();
    },
    async compact(customInstructions) {
      try {
        const res = await session.compact(customInstructions);
        return { summary: res.summary, tokensBefore: res.tokensBefore };
      } catch (err) {
        if (opts.onCompactContext && err instanceof Error && /Nothing to compact/i.test(err.message)) {
          const tokensBefore = Math.max(lastUsage.input + lastUsage.cacheRead + lastUsage.cacheWrite, 1);
          const fallback = await buildShortHistoryCompactionDraft({
            branchEntries: session.sessionManager.getBranch(),
            reason: 'threshold',
            effectivePromptTokens: tokensBefore,
            contextWindow: model.contextWindow,
            onCompactContext: opts.onCompactContext,
          });
          if (fallback && fallback.draft.firstKeptEntryId) {
            session.sessionManager.appendCompaction(fallback.draft.summary, fallback.draft.firstKeptEntryId, tokensBefore);
            extState.compactedCount += 1;
            extState.pulseByUserTs.clear();
            extState.volatileUserImagesByTs.clear();
            extState.volatileToolContentByCallId.clear();
            if (fallback.refreshedSystemPrompt) extState.activeSystemPrompt = fallback.refreshedSystemPrompt;
            if (fallback.retainedToolNames) session.setActiveToolsByName(fallback.retainedToolNames);
            session.refreshContext();
            return { summary: fallback.draft.summary, tokensBefore };
          }
        }
        throw err;
      }
    },
    getActiveToolNames() { return session.getActiveToolNames(); },
    activateTools(toolNames) {
      const current = session.getActiveToolNames();
      const existing = new Set(current);
      const registered = new Set(session.getAllTools().map((t) => t.name));
      const added = toolNames.filter((name) => !existing.has(name) && registered.has(name));
      if (added.length === 0) return [];
      session.setActiveToolsByName([...current, ...added]);
      for (const n of added) if (!unlockedToolNames.includes(n)) unlockedToolNames.push(n);
      return added;
    },
    setActiveTools(toolNames) { session.setActiveToolsByName([...toolNames]); },
    appendMonotonicTools(incoming) { return registerAndActivateDynamicTools(incoming); },
    exportCanonicalTranscript(): CanonicalTranscriptEnvelope {
      return projectSessionEntriesToCanonical(session.sessionManager.getBranch()).envelope;
    },
    dispose() {
      unsubEvents?.();
      session.dispose();
    },
  };
}
