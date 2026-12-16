import type {
  AutoHealGrant, BatchApprovalCard, CutDeskSseEvent, DirectorAttachmentRef,
  DirectorMemory, DirectorNextAction, DirectorQuestionCard, DirectorRichMediaItem,
  DirectorScope, DirectorSessionDetail, DirectorSessionStatus, DirectorSessionSummary,
  ProductionChecklist, ProposedDiffCard, SkillCatalogIndexItem,
} from '@cutdesk/shared';
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import {
  clearSavedSessionIdEverywhere, createOptimisticUserTurn, directorApi,
  pickPreferredSessionIdForScope, readShowProcessDetails, withSessionTurns,
  writeSavedSessionIdForScope, writeShowProcessDetails, type ActiveToolStatus,
} from '../features/director/director-api.js';
import { createDirectorBeaconSync, sameScope, scopeKeyOf, sessionScopeOf } from './director-beacon-sync.js';
import { useDirectorChoreography } from './director-choreography.js';
import { createDirectorProjectAux } from './director-project-aux.js';
import { applyDirectorSseEventBatch } from './director-sse-handler.js';
import { useTelemetryStore } from './telemetry.store.js';

export type { ActiveToolStatus };

/** AI 总导演前端协同状态 Store（全局/项目双作用域严格隔离、单飞建会话、即时信标与后台运行感知） */
export const useDirectorStore = defineStore('director', () => {
  const telemetry = useTelemetryStore();
  const currentScope = ref<DirectorScope>({ scope: 'global', projectId: null });
  const sessions = ref<DirectorSessionSummary[]>([]);
  const allSessions = ref<DirectorSessionSummary[]>([]);
  const activeSession = ref<DirectorSessionDetail | null>(null);
  const status = ref<DirectorSessionStatus>('idle');
  const backgroundSessionStatuses = ref<Record<string, DirectorSessionStatus>>({});
  const streamingText = ref('');
  const streamingThinking = ref('');
  const liveRichMedia = ref<DirectorRichMediaItem[]>([]);
  const liveQuestionCard = ref<DirectorQuestionCard | null>(null);
  const liveNextActions = ref<DirectorNextAction[]>([]);
  const showProcessDetails = ref<boolean>(readShowProcessDetails());
  const lastError = ref<string | null>(null);
  const lastFailedPrompt = ref<string | null>(null);
  const turnStartedAtMs = ref<number | null>(null);
  const activeTools = ref<ActiveToolStatus[]>([]);
  const pendingApproval = ref<BatchApprovalCard | null>(null);
  const pendingDiffs = ref<ProposedDiffCard[]>([]);
  const memories = ref<DirectorMemory[]>([]);
  const checklist = ref<ProductionChecklist | null>(null);
  const skills = ref<SkillCatalogIndexItem[]>([]);
  const sending = ref(false);
  const { deferredChoreography, registerChoreographyHandler, handleIncomingChoreography, applyDeferredChoreography } =
    useDirectorChoreography(activeSession);

  let contextVersion = 0;
  let mutedAbortedSessionId: string | null = null;
  let inFlightCreate: { scopeKey: string; promise: Promise<DirectorSessionDetail> } | null = null;

  const isRunning = computed(() => status.value === 'running' || sending.value);
  const isGlobalScope = computed(() => currentScope.value.scope === 'global');
  const backgroundRunningCount = computed(() =>
    Object.values(backgroundSessionStatuses.value).filter((st) => st === 'running' || st === 'watching_batch').length,
  );

  const beaconSync = createDirectorBeaconSync({ telemetry, activeSession });

  async function syncRunningSessionIfSettled(sessionId: string): Promise<void> {
    try {
      const detail = await directorApi.getSession(sessionId);
      if (activeSession.value?.id !== sessionId || detail.status === 'running') return;
      applySessionDetail(detail);
      clearStreamingBuffer();
      void refreshSessionLists(currentScope.value);
    } catch (err) {
      console.debug('[director-sync]', err);
    }
  }

  const aux = createDirectorProjectAux({
    telemetry, activeSession, status, pendingDiffs, memories, checklist,
    onSyncSettled: syncRunningSessionIfSettled,
  });

  function toggleProcessDetails(): void {
    showProcessDetails.value = !showProcessDetails.value;
    writeShowProcessDetails(showProcessDetails.value);
  }

  function clearStreamingBuffer(): void {
    streamingText.value = ''; streamingThinking.value = ''; liveRichMedia.value = [];
    liveQuestionCard.value = null; liveNextActions.value = [];
    activeTools.value = []; sending.value = false; turnStartedAtMs.value = null;
    aux.stopStallWatchdog();
  }

  function resetActiveSessionEmpty(): void {
    activeSession.value = null; status.value = 'idle'; pendingApproval.value = null; lastError.value = null;
    clearStreamingBuffer();
  }

  function applySessionDetail(detail: DirectorSessionDetail): void {
    activeSession.value = detail;
    status.value = detail.status;
    pendingApproval.value = detail.pendingApproval;
    if (detail.id in backgroundSessionStatuses.value) {
      const next = { ...backgroundSessionStatuses.value };
      delete next[detail.id];
      backgroundSessionStatuses.value = next;
    }
  }

  async function refreshSessionLists(scopeOrPid?: DirectorScope | string | null): Promise<void> {
    const scope: DirectorScope =
      typeof scopeOrPid === 'string'
        ? { scope: 'project', projectId: scopeOrPid }
        : scopeOrPid ?? currentScope.value;
    const [allList, scopedList] = await Promise.all([
      directorApi.listAllSessions(50),
      scope.scope === 'project'
        ? directorApi.listProjectSessions(scope.projectId)
        : directorApi.listGlobalSessions(50),
    ]);
    if (!sameScope(scope, currentScope.value)) return;
    allSessions.value = allList;
    sessions.value = scopedList;
  }

  /** 按当前权威作用域加载会话与上下文（global 严格清零项目记忆/任务板/草稿建议且只恢复全局会话） */
  async function loadScopeDirectorContext(scope: DirectorScope): Promise<void> {
    const version = ++contextVersion;
    const scopeChanged = !sameScope(currentScope.value, scope);
    currentScope.value = scope;

    if (scopeChanged || (activeSession.value && !sameScope(sessionScopeOf(activeSession.value), scope))) {
      resetActiveSessionEmpty();
      sessions.value = []; pendingDiffs.value = []; memories.value = []; checklist.value = null; skills.value = [];
      lastFailedPrompt.value = null; deferredChoreography.value = null;
    }

    if (scope.scope === 'global') {
      const [globalList, allList, skillList] = await directorApi.loadGlobalBundle(50);
      if (version !== contextVersion) return;
      sessions.value = globalList;
      allSessions.value = allList;
      skills.value = skillList.filter((s) => s.id !== 'core-director');
      const keepId = pickPreferredSessionIdForScope(globalList, activeSession.value?.id ?? null, scope);
      if (!keepId) resetActiveSessionEmpty();
      else if (keepId !== activeSession.value?.id || !isRunning.value) await selectSession(keepId);
      return;
    }

    const [sessionList, allList, diffList, memList, chk, skillList] = await directorApi.loadProjectBundle(scope.projectId);
    if (version !== contextVersion) return;
    sessions.value = sessionList;
    allSessions.value = allList;
    pendingDiffs.value = diffList.filter((d) => d.status === 'pending');
    memories.value = memList;
    checklist.value = chk;
    skills.value = skillList.filter((s) => s.id !== 'core-director');
    const keepId = pickPreferredSessionIdForScope(sessionList, activeSession.value?.id ?? null, scope);
    if (!keepId) resetActiveSessionEmpty();
    else if (keepId !== activeSession.value?.id || !isRunning.value) await selectSession(keepId);
  }

  async function loadGlobalDirectorContext(): Promise<void> { await loadScopeDirectorContext({ scope: 'global', projectId: null }); }
  async function loadProjectDirectorContext(projectId: string): Promise<void> { await loadScopeDirectorContext({ scope: 'project', projectId }); }
  async function loadAllRecentSessions(): Promise<void> { await loadGlobalDirectorContext(); }

  /** 单飞防重创建会话（支持全局或项目作用域；若中途切域立即抛错中止不串域） */
  async function createSession(target?: DirectorScope | string | null, title?: string): Promise<DirectorSessionDetail> {
    const scope: DirectorScope = typeof target === 'string' ? { scope: 'project', projectId: target } : target ?? currentScope.value;
    const key = scopeKeyOf(scope);
    if (inFlightCreate && inFlightCreate.scopeKey === key) return inFlightCreate.promise;

    mutedAbortedSessionId = null;
    const version = ++contextVersion;
    if (target !== undefined && target !== null && !sameScope(currentScope.value, scope)) {
      currentScope.value = scope;
    }
    const promise = (async () => {
      const detail = scope.scope === 'global'
        ? await directorApi.createGlobalSession(title)
        : await directorApi.createSession(scope.projectId, title);
      if (version !== contextVersion || !sameScope(currentScope.value, scope)) {
        throw new Error('当前工作区已切换，请重新发送。');
      }
      applySessionDetail(detail); lastError.value = null; lastFailedPrompt.value = null;
      clearStreamingBuffer();
      writeSavedSessionIdForScope(scope, detail.id);
      await refreshSessionLists(scope);
      return detail;
    })();
    inFlightCreate = { scopeKey: key, promise };
    try { return await promise; } finally { if (inFlightCreate?.promise === promise) inFlightCreate = null; }
  }

  async function selectSession(sessionId: string): Promise<void> {
    mutedAbortedSessionId = null;
    const version = ++contextVersion;
    const detail = await directorApi.getSession(sessionId);
    if (version !== contextVersion) return;
    const detailScope = sessionScopeOf(detail);
    if (!sameScope(currentScope.value, detailScope)) {
      throw new Error(
        detailScope.scope === 'global'
          ? '此对话属于全局总导演，请先返回全局页面再切换。'
          : '此对话属于其他项目，请先切换到对应项目。',
      );
    }
    applySessionDetail(detail);
    void beaconSync.sendImmediateBeaconSync();
    lastError.value = null;
    writeSavedSessionIdForScope(detailScope, detail.id);
    if (detail.status === 'running') { turnStartedAtMs.value = turnStartedAtMs.value ?? Date.now(); aux.armStallWatchdog(); }
    else clearStreamingBuffer();
  }

  async function renameSession(sessionId: string, title: string): Promise<void> {
    const updated = await directorApi.renameSession(sessionId, title);
    if (activeSession.value?.id === sessionId) activeSession.value = updated;
    await refreshSessionLists(currentScope.value);
  }

  async function deleteSession(sessionId: string): Promise<void> {
    await directorApi.deleteSession(sessionId);
    clearSavedSessionIdEverywhere(sessionId);
    await refreshSessionLists(currentScope.value);
    if (activeSession.value?.id === sessionId) {
      if (sessions.value.length > 0) await selectSession(sessions.value[0]!.id);
      else resetActiveSessionEmpty();
    }
  }

  /** 0ms 乐观上屏 + 非阻塞真 SSE 流式发送（同时支持零项目全局总导演与项目总导演） */
  async function sendMessage(content: string, attachments?: DirectorAttachmentRef[]): Promise<void>;
  async function sendMessage(projectId: string, text: string, modeOrAttachments?: 'steer' | 'follow_up' | DirectorAttachmentRef[], attachments?: DirectorAttachmentRef[]): Promise<void>;
  async function sendMessage(
    first: string,
    second?: string | DirectorAttachmentRef[],
    third?: 'steer' | 'follow_up' | DirectorAttachmentRef[],
    fourth?: DirectorAttachmentRef[],
  ): Promise<void> {
    const isProjectExplicit = typeof second === 'string';
    const rawText = isProjectExplicit ? second : first;
    const resolvedMode = isProjectExplicit && typeof third === 'string' ? third : undefined;
    const resolvedAttachments = isProjectExplicit
      ? (Array.isArray(third) ? third : fourth)
      : (Array.isArray(second) ? second : undefined);
    const trimmed = rawText.trim();
    if (!trimmed) return;

    const targetScope: DirectorScope = isProjectExplicit
      ? { scope: 'project', projectId: first }
      : telemetry.workspaceScope;
    if (isProjectExplicit && telemetry.activeProjectId !== null && telemetry.activeProjectId !== first) {
      throw new Error('目标项目与当前页面不一致，请切换项目后重试。');
    }
    if (targetScope.scope === 'global' && resolvedAttachments && resolvedAttachments.length > 0) {
      throw new Error('全局对话暂不支持附加项目图片，请先选择或创建剧目。');
    }
    if (!sameScope(currentScope.value, targetScope)) currentScope.value = targetScope;

    const canReuseActive = activeSession.value && sameScope(sessionScopeOf(activeSession.value), targetScope);
    const session = canReuseActive ? activeSession.value! : await createSession(targetScope);
    const scopeStillValid = isProjectExplicit
      ? (telemetry.activeProjectId === null || telemetry.activeProjectId === first)
      : sameScope(telemetry.workspaceScope, targetScope);
    if (activeSession.value?.id !== session.id || !scopeStillValid) {
      throw new Error('当前工作区或会话已切换，请重新发送。');
    }

    const sessionId = session.id;
    beaconSync.cancelPendingBeaconSync();
    await beaconSync.flushWorkspaceSnapshotIfNeeded();
    const freshBeacon = telemetry.buildImmediateBeaconSnapshot();
    telemetry.clearUserActivityLock();
    if (mutedAbortedSessionId === sessionId) mutedAbortedSessionId = null;

    const isSteer = status.value === 'running';
    const optimisticTurn = createOptimisticUserTurn(session.transcript.turns.length, trimmed, resolvedAttachments);
    activeSession.value = withSessionTurns(session, [...session.transcript.turns, optimisticTurn]);

    if (!isSteer) {
      status.value = 'running'; sending.value = true;
      streamingText.value = ''; streamingThinking.value = ''; liveRichMedia.value = [];
      liveQuestionCard.value = null; liveNextActions.value = [];
      lastError.value = null; lastFailedPrompt.value = null; activeTools.value = [];
      turnStartedAtMs.value = Date.now();
      aux.armStallWatchdog();
    }

    try {
      const res = await directorApi.sendMessage(sessionId, {
        text: trimmed,
        ...(resolvedAttachments && resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
        ...(isSteer ? { mode: resolvedMode ?? 'steer' } : {}),
        beacon: freshBeacon,
        waitForTurn: false,
      });
      beaconSync.recordBeaconSent(freshBeacon);
      if (activeSession.value?.id === sessionId) {
        const curTurns = activeSession.value.transcript.turns;
        activeSession.value =
          res.detail.transcript.turns.length >= curTurns.length ? res.detail : withSessionTurns(res.detail, curTurns);
        if (res.detail.status !== 'running' && !isSteer) { applySessionDetail(res.detail); clearStreamingBuffer(); }
      }
      void refreshSessionLists(targetScope);
    } catch (err) {
      if (activeSession.value?.id !== sessionId) throw err;
      const rolledBack = activeSession.value.transcript.turns.filter((t) => t.turnId !== optimisticTurn.turnId);
      activeSession.value = withSessionTurns(activeSession.value, rolledBack);
      lastError.value = err instanceof Error ? err.message : '发送给总导演失败';
      lastFailedPrompt.value = trimmed;
      if (!isSteer) { status.value = 'idle'; clearStreamingBuffer(); }
      throw err;
    }
  }

  async function resolveApproval(params: {
    approved: boolean; selectedItemIds?: string[]; allowAutoHealOnce?: Partial<AutoHealGrant>;
  }): Promise<void> {
    const sid = activeSession.value?.id;
    if (!sid) return;
    if (mutedAbortedSessionId === sid) mutedAbortedSessionId = null;
    sending.value = true;
    try {
      const detail = await directorApi.resolveApproval(sid, params);
      applySessionDetail(detail);
      void refreshSessionLists(currentScope.value);
    } finally { sending.value = false; }
  }

  async function abortCurrent(): Promise<void> {
    const sid = activeSession.value?.id;
    if (!sid) return;
    mutedAbortedSessionId = sid;
    status.value = 'idle';
    lastError.value = null;
    clearStreamingBuffer();
    const detail = await directorApi.abortSession(sid);
    if (activeSession.value?.id === sid) { applySessionDetail(detail); clearStreamingBuffer(); }
    void refreshSessionLists(currentScope.value);
  }

  function clearError(): void { lastError.value = null; lastFailedPrompt.value = null; }

  async function finalizeActiveTurn(sessionId: string): Promise<void> {
    try {
      const detail = await directorApi.getSession(sessionId);
      if (activeSession.value?.id !== sessionId) return;
      if (detail.status === 'running') { window.setTimeout(() => void syncRunningSessionIfSettled(sessionId), 260); return; }
      applySessionDetail(detail);
      clearStreamingBuffer();
      void refreshSessionLists(currentScope.value);
    } catch { clearStreamingBuffer(); status.value = 'idle'; }
  }

  function applySseEventsBatch(events: CutDeskSseEvent[]): void {
    const liveScope = telemetry.workspaceScope;
    const finalizeSid = applyDirectorSseEventBatch(events, {
      currentScope: liveScope,
      currentProjectId: liveScope.scope === 'project' ? liveScope.projectId : null,
      clientInstanceId: telemetry.clientInstanceId,
      activeSession, status, streamingText, streamingThinking, liveRichMedia,
      liveQuestionCard, liveNextActions, lastError, turnStartedAtMs, activeTools,
      pendingApproval, pendingDiffs, memories, checklist, backgroundSessionStatuses,
      onStreamActivity: aux.markStreamActivity,
      onArmWatchdog: aux.armStallWatchdog,
      onClearStreaming: clearStreamingBuffer,
      onReconnectedWhileRunning: (sid) => void syncRunningSessionIfSettled(sid),
      onChoreography: handleIncomingChoreography,
      shouldIgnoreAbortedSessionEvent: (sid) => mutedAbortedSessionId === sid,
    });
    if (finalizeSid) void finalizeActiveTurn(finalizeSid);
  }

  return {
    currentScope, isGlobalScope, sessions, allSessions, activeSession, status,
    backgroundSessionStatuses, backgroundRunningCount,
    streamingText, streamingThinking, liveRichMedia, liveQuestionCard, liveNextActions,
    showProcessDetails, lastError, lastFailedPrompt, turnStartedAtMs, activeTools,
    pendingApproval, pendingDiffs, memories, checklist, skills, sending, isRunning, deferredChoreography,
    toggleProcessDetails, registerChoreographyHandler, loadScopeDirectorContext, loadGlobalDirectorContext,
    loadAllRecentSessions, loadProjectDirectorContext, refreshSessionLists, createSession, selectSession,
    renameSession, deleteSession, sendMessage, resolveApproval, abortCurrent, clearError,
    acceptDiff: aux.acceptDiff, rejectDiff: aux.rejectDiff, addMemory: aux.addMemory,
    editMemory: aux.editMemory, toggleMemory: aux.toggleMemory, deleteMemory: aux.deleteMemory,
    saveChecklist: aux.saveChecklist,
    cancelPendingBeaconSync: beaconSync.cancelPendingBeaconSync,
    sendImmediateBeaconSync: beaconSync.sendImmediateBeaconSync,
    scheduleBeaconSync: beaconSync.scheduleBeaconSync,
    registerWorkspaceSnapshotFlusher: beaconSync.registerWorkspaceSnapshotFlusher,
    applySseEventsBatch, handleIncomingChoreography, applyDeferredChoreography,
  };
});
