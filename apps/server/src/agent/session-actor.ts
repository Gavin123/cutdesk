import { ProviderError } from '@cutdesk/providers';
import {
  AutoHealGrantSchema,
  type AutoHealGrant,
  type ClientUiBeacon,
  type DirectorAttachmentRef,
  type DirectorSessionDetail,
  type DirectorSessionSummary,
} from '@cutdesk/shared';
import { eq } from 'drizzle-orm';
import { directorSessions } from '../db/schema/agent.js';
import {
  appendBatchAssistantToJsonl,
  invalidateRuntimeVisionCacheForConfig,
} from './pi-adapter/index.js';
import { resolveSessionScope, validateBeaconForSessionScope } from './scope-guard.js';
import {
  hydrateDirectorActorSlot,
  type ActiveActorSlot,
  type DirectorSessionRegistryDeps,
} from './session-actor-context.js';
import {
  dispatchLiveTurnSteer,
  executeBatchTerminalWakeup,
  executeDirectorPromptTurn,
  forkDirectorSessionRow,
  loadRecoverableWatchingBatches,
  recoverInterruptedRunningSessions,
  resolveApprovedShotIds,
  SessionKeyLock,
  type WatchBatchParams,
} from './session-actor-ops.js';
import {
  createDirectorSessionRow,
  deleteProjectSessionsDir,
  deleteSessionJsonlFile,
  ensureSessionMigrated,
  getDirectorSessionDetailById,
  listAllDirectorSessions,
  listDirectorSessionsByScope,
  listGlobalDirectorSessions,
  listProjectDirectorSessions,
  parseSessionJson,
  persistDirectorSessionIndex,
  renameDirectorSessionTitle,
  resolveSessionAbsPath,
  resolveSessionDir,
  toPosixRelSessionPath,
  type CreateSessionInput,
  type DirectorRuntimeFactoryOverride,
  type PendingApprovalMeta,
} from './session-store.js';

export type { ActiveActorSlot, DirectorRuntimeFactoryOverride, DirectorSessionRegistryDeps };

const DEFAULT_LRU_IDLE_MS = 15 * 60_000;

/** 总导演会话 Actor 注册表（Pi AgentSession + SQLite 索引 + JSONL 落盘 + 15m LRU + 批次零轮询唤醒） */
export class DirectorSessionRegistry {
  private readonly dataDir: string;
  private readonly actors = new Map<string, ActiveActorSlot>();
  private readonly batchWatchers = new Map<string, { sessionId: string; unsub: () => void }>();
  private readonly sessionLocks = new SessionKeyLock();
  private readonly lruTimer: NodeJS.Timeout | null;
  private readonly lruIdleMs: number;
  private closed = false;
  private runtimeFactoryOverride?: DirectorRuntimeFactoryOverride;

  constructor(private readonly deps: DirectorSessionRegistryDeps) {
    this.dataDir = deps.dataDir ?? deps.skillRuntime.getDataDir();
    this.lruIdleMs = deps.lruIdleMs ?? DEFAULT_LRU_IDLE_MS;
    this.runtimeFactoryOverride = deps.runtimeFactoryOverride;
    this.lruTimer =
      this.lruIdleMs > 0
        ? setInterval(() => this.evictIdleActors(), Math.min(60_000, Math.max(5_000, this.lruIdleMs / 2)))
        : null;
    this.lruTimer?.unref();
    this.recoverInterruptedSessions();
  }

  setRuntimeFactoryForTest(fn: DirectorRuntimeFactoryOverride | undefined): void { this.runtimeFactoryOverride = fn; }
  listSessions(projectId: string): DirectorSessionSummary[] { return listProjectDirectorSessions(this.deps.db, projectId); }
  listGlobalSessions(limit = 50): DirectorSessionSummary[] { return listGlobalDirectorSessions(this.deps.db, limit); }
  listAllSessions(limit = 50): DirectorSessionSummary[] { return listAllDirectorSessions(this.deps.db, limit); }
  listSessionsByScope(params: { scope: 'global' | 'project' | 'all'; projectId?: string; limit?: number }): DirectorSessionSummary[] {
    return listDirectorSessionsByScope(this.deps.db, params);
  }
  renameSession(sessionId: string, title: string): DirectorSessionDetail { return renameDirectorSessionTitle(this.deps.db, this.dataDir, sessionId, title); }
  createSession(input: CreateSessionInput | string, legacyTitle?: string): DirectorSessionDetail {
    return createDirectorSessionRow(this.deps.db, this.dataDir, input, legacyTitle);
  }
  getSessionDetail(sessionId: string): DirectorSessionDetail { return getDirectorSessionDetailById(this.deps.db, this.dataDir, sessionId); }

  /** 安全删除单个会话：锁外中止驱逐 -> 锁内二次驱逐、解绑监听、删 SQLite 与磁盘 JSONL */
  async deleteSession(sessionId: string): Promise<void> {
    this.evictActor(sessionId);
    await this.sessionLocks.runExclusive(sessionId, async () => {
      this.evictActor(sessionId);
      this.unsubBatchWatchersForSession(sessionId);
      const row = this.deps.db.select({ piSessionFile: directorSessions.piSessionFile }).from(directorSessions).where(eq(directorSessions.id, sessionId)).get();
      this.deps.db.delete(directorSessions).where(eq(directorSessions.id, sessionId)).run();
      deleteSessionJsonlFile(this.dataDir, row?.piSessionFile);
    });
  }

  /** 删剧目同步清理：中止并释放该项目全部活跃 Actor、解绑批次监听、执行删库并清除磁盘 JSONL 目录 */
  async cleanupProjectSessions(projectId: string, deleteProjectRows?: () => void): Promise<void> {
    const rows = this.deps.db
      .select({ id: directorSessions.id, piSessionFile: directorSessions.piSessionFile })
      .from(directorSessions)
      .where(eq(directorSessions.projectId, projectId))
      .all();

    for (const row of rows) this.evictActor(row.id);
    for (const row of rows) {
      await this.sessionLocks.runExclusive(row.id, async () => {
        this.evictActor(row.id);
        this.unsubBatchWatchersForSession(row.id);
      });
    }
    deleteProjectRows?.();
    for (const row of rows) deleteSessionJsonlFile(this.dataDir, row.piSessionFile);
    deleteProjectSessionsDir(this.dataDir, projectId);
  }

  /** 从指定轮次分支新会话（受源会话互斥锁保护，内部独立临时 open 绝不突变活跃实例） */
  async forkSession(sourceSessionId: string, fromTurnIndex: number, title?: string): Promise<DirectorSessionDetail> {
    return this.sessionLocks.runExclusive(sourceSessionId, async () =>
      forkDirectorSessionRow(this.deps.db, this.dataDir, { sourceSessionId, fromTurnIndex, title }),
    );
  }

  updateUiBeacon(params: { sessionId?: string | null; projectId?: string | null; beacon: ClientUiBeacon; nowMs?: number }) {
    return this.deps.uiCache.updateBeacon(params);
  }

  isActorLoaded(sessionId: string): boolean { return this.actors.has(sessionId); }

  evictActor(sessionId: string): void {
    const slot = this.actors.get(sessionId);
    if (!slot) return;
    this.actors.delete(sessionId);
    if (slot.status === 'running') {
      slot.abortedTurnId = slot.activeTurnId || '__aborted__';
      void slot.engine.abort().finally(() => slot.engine.dispose());
    } else {
      slot.engine.dispose();
    }
  }

  evictIdleActors(nowMs = Date.now()): number {
    let count = 0;
    for (const [id, slot] of this.actors.entries()) {
      if (slot.status !== 'running' && nowMs - slot.lastActiveAtMs >= this.lruIdleMs) {
        this.actors.delete(id);
        slot.engine.dispose();
        count += 1;
      }
    }
    return count;
  }

  invalidateIdleActors(): number {
    let count = 0;
    for (const [id, slot] of this.actors.entries()) {
      if (slot.status !== 'running') {
        this.actors.delete(id);
        slot.engine.dispose();
        count += 1;
      } else {
        // 正在运行的会话不中断当前回合，标记在回合落盘后自动驱逐以在下轮重建最新工具集
        slot.pendingReloadAfterTurn = true;
      }
    }
    return count;
  }

  invalidateProviderRuntimeCache(providerConfigId: string, evictIdle = false): number {
    invalidateRuntimeVisionCacheForConfig(providerConfigId);
    return evictIdle ? this.invalidateIdleActors() : 0;
  }

  /** 发送消息：强校验作用域与窗口隔离，运行中同窗口穿透 steer/follow_up，异窗口返回 409 */
  async sendMessage(
    sessionId: string,
    userText: string,
    opts?: { beacon?: ClientUiBeacon; mode?: 'steer' | 'follow_up'; waitForTurn?: boolean; attachments?: DirectorAttachmentRef[] },
  ): Promise<{ mode: 'prompt' | 'steer' | 'follow_up'; detail: DirectorSessionDetail }> {
    const trimmed = userText.trim();
    if (!trimmed) throw new ProviderError('VALIDATION_ERROR', '发送给总导演的消息不能为空。');

    const incomingWinId = opts?.beacon?.workspace?.clientInstanceId ?? null;
    const liveSlot = this.actors.get(sessionId);
    if (liveSlot && liveSlot.status === 'running' && liveSlot.runningPromise) {
      if (opts?.beacon) {
        const check = validateBeaconForSessionScope(liveSlot.scope, opts.beacon);
        if (!check.ok) throw new ProviderError('CONFLICT', check.message);
      }
      const activeWinId = liveSlot.activeTurnContext?.clientInstanceId ?? null;
      if (activeWinId && incomingWinId && activeWinId !== incomingWinId) {
        throw new ProviderError('CONFLICT', '该会话正在另一个窗口执行中，请在原窗口继续插话或开启新对话。');
      }
      if (opts?.beacon) this.deps.uiCache.updateBeacon({ sessionId, projectId: liveSlot.projectId, beacon: opts.beacon });
      if (liveSlot.scope.scope === 'global' && opts?.attachments && opts.attachments.length > 0) {
        throw new ProviderError('VALIDATION_ERROR', '全局对话暂不支持附加项目图片，请先选择或创建剧目。');
      }
      const mode = opts?.mode === 'follow_up' ? 'follow_up' : 'steer';
      await dispatchLiveTurnSteer(this.deps, liveSlot, trimmed, mode, opts?.attachments);
      return { mode, detail: this.getSessionDetail(sessionId) };
    }

    const prepareTurn = async () => {
      const row = this.deps.db.select().from(directorSessions).where(eq(directorSessions.id, sessionId)).get();
      if (!row) throw new ProviderError('NOT_FOUND', `总导演会话 "${sessionId}" 不存在。`);
      const scope = resolveSessionScope(row);
      if (opts?.beacon) {
        const check = validateBeaconForSessionScope(scope, opts.beacon);
        if (!check.ok) throw new ProviderError('CONFLICT', check.message);
        this.deps.uiCache.updateBeacon({ sessionId, projectId: row.projectId, beacon: opts.beacon });
      }
      if (scope.scope === 'global' && opts?.attachments && opts.attachments.length > 0) {
        throw new ProviderError('VALIDATION_ERROR', '全局对话暂不支持附加项目图片，请先选择或创建剧目。');
      }
      const migrated = ensureSessionMigrated(this.deps.db, this.dataDir, row);
      const slot = await this.getOrHydrateActor(migrated);
      const latestBeacon =
        opts?.beacon ?? this.deps.uiCache.getBeacon({ sessionId, projectId: row.projectId, clientInstanceId: incomingWinId });
      if (latestBeacon) {
        const added = slot.appendMonotonicToolsets(latestBeacon.surface);
        if (added.length > 0) this.saveSlotIndex(slot);
      }
      slot.lastActiveAtMs = Date.now();
      return { slot, startedBeacon: latestBeacon };
    };

    if (opts?.waitForTurn === false) {
      return this.sessionLocks.startExclusiveDetached(sessionId, async () => {
        const { slot, startedBeacon } = await prepareTurn();
        let resolvePersisted!: () => void;
        const userPersisted = new Promise<void>((resolve) => { resolvePersisted = resolve; });
        const background = this.launchPromptTurn(slot, trimmed, opts?.attachments, startedBeacon, resolvePersisted);
        await Promise.race([userPersisted, background.catch(() => undefined)]);
        return { ready: { mode: 'prompt' as const, detail: this.getSessionDetail(sessionId) }, background };
      });
    }

    return this.sessionLocks.runExclusive(sessionId, async () => {
      const { slot, startedBeacon } = await prepareTurn();
      await this.launchPromptTurn(slot, trimmed, opts?.attachments, startedBeacon);
      return { mode: 'prompt' as const, detail: this.getSessionDetail(sessionId) };
    });
  }

  /** 审批挂起的 B 类计划卡（仅项目会话支持批量审批） */
  async resolveApproval(
    sessionId: string,
    decision: { approved: boolean; selectedItemIds?: string[]; allowAutoHealOnce?: Partial<AutoHealGrant> },
  ): Promise<DirectorSessionDetail> {
    return this.sessionLocks.runExclusive(sessionId, async () => {
      const row = this.deps.db.select().from(directorSessions).where(eq(directorSessions.id, sessionId)).get();
      if (!row) throw new ProviderError('NOT_FOUND', `总导演会话 "${sessionId}" 不存在。`);
      if (row.projectId === null) throw new ProviderError('CONFLICT', '全局对话不支持项目批量审批流程。');
      if (!row.pendingApprovalJson) throw new ProviderError('CONFLICT', '当前会话没有待审批的计划卡。');

      const migrated = ensureSessionMigrated(this.deps.db, this.dataDir, row);
      const pending = parseSessionJson<PendingApprovalMeta | null>(migrated.pendingApprovalJson, null);
      if (!pending) throw new ProviderError('CONFLICT', '当前会话没有待审批的计划卡。');

      if (!decision.approved) {
        this.evictActor(sessionId);
        const appended = appendBatchAssistantToJsonl({
          absPath: resolveSessionAbsPath(this.dataDir, migrated.piSessionFile!),
          cwd: this.dataDir,
          sessionDir: resolveSessionDir(this.dataDir, migrated.projectId),
          sessionId,
          summaryText: '用户已取消本次批量生成计划，未触发任何扣费。',
        });
        persistDirectorSessionIndex(this.deps.db, {
          sessionId, status: 'idle',
          unlockedToolsets: parseSessionJson<string[]>(migrated.unlockedToolsetsJson, []),
          activeSkillIds: parseSessionJson<string[]>(migrated.activeSkillIdsJson, []),
          pendingApproval: null, activeBatchId: null, checkpointSummary: migrated.checkpointSummary,
          turnCount: appended.turnCount, piSessionFile: toPosixRelSessionPath(this.dataDir, appended.sessionFileAbs),
        });
        this.deps.sseHub.publish({ type: 'director.turn_end', sessionId, turnId: `apr_${Date.now()}`, status: 'idle' }, row.projectId, { sessionScope: 'project' });
        return this.getSessionDetail(sessionId);
      }

      const slot = await this.getOrHydrateActor(migrated);
      slot.pendingApproval = null;
      const selectedIds = resolveApprovedShotIds(pending.shotIds, decision.selectedItemIds);
      const token = this.deps.approvalStore.issueApprovalToken(sessionId, pending.card.commandType, 15 * 60 * 1000, { kind: pending.kind, allowedShotIds: selectedIds });
      slot.pendingAutoHealForNextBatch = decision.allowAutoHealOnce?.enabled
        ? { grant: AutoHealGrantSchema.parse({ ...decision.allowAutoHealOnce, enabled: true, maxRounds: 1 }), kind: pending.kind, episodeId: pending.episodeId }
        : null;
      this.saveSlotIndex(slot);

      const resumeText = `用户已批准「${pending.card.title}」，请立刻调用 ${pending.card.commandType} 派发任务。参数：kind=${pending.kind}，shotIds=[${selectedIds.join(', ')}]，approvalToken=${token}`;
      const latestBeacon = this.deps.uiCache.getBeacon({ sessionId, projectId: row.projectId });
      await this.launchPromptTurn(slot, resumeText, undefined, latestBeacon);
      return this.getSessionDetail(sessionId);
    });
  }

  /** 同步中止会话：立刻静音残余事件、驱逐脏槽位、归位 idle 并断开底层流（绝不发 director.error） */
  abortSession(sessionId: string): DirectorSessionDetail {
    const slot = this.actors.get(sessionId);
    if (slot) {
      slot.abortedTurnId = slot.activeTurnId || '__aborted__';
      slot.status = 'idle';
      this.actors.delete(sessionId);
      this.saveSlotIndex(slot);
      if (slot.runningPromise) void slot.engine.abort();
      else void slot.engine.abort().finally(() => slot.engine.dispose());
    }
    return this.getSessionDetail(sessionId);
  }

  close(): void {
    this.closed = true;
    if (this.lruTimer) clearInterval(this.lruTimer);
    for (const entry of this.batchWatchers.values()) entry.unsub();
    this.batchWatchers.clear();
    for (const slot of this.actors.values()) void slot.engine.abort().finally(() => slot.engine.dispose());
    this.actors.clear();
  }

  private unsubBatchWatchersForSession(sessionId: string): void {
    for (const [batchId, entry] of this.batchWatchers.entries()) {
      if (entry.sessionId === sessionId) { entry.unsub(); this.batchWatchers.delete(batchId); }
    }
  }

  private recoverInterruptedSessions(): void {
    recoverInterruptedRunningSessions(this.deps.db, this.dataDir);
    for (const item of loadRecoverableWatchingBatches(this.deps.db)) {
      this.watchBatchTerminal({ ...item, autoHealToken: null, autoHealGrant: null, isHealRound: false });
    }
  }

  private async getOrHydrateActor(row: typeof directorSessions.$inferSelect): Promise<ActiveActorSlot> {
    const cached = this.actors.get(row.id);
    if (cached) {
      if (!cached.pendingReloadAfterTurn || cached.status === 'running') return cached;
      this.actors.delete(row.id);
      cached.engine.dispose();
    }
    const slot = await hydrateDirectorActorSlot({
      row, dataDir: this.dataDir, deps: this.deps, runtimeFactoryOverride: this.runtimeFactoryOverride,
      onSaveSlot: (s) => this.saveSlotIndex(s),
      onInvalidateIdleActors: () => { this.invalidateIdleActors(); },
      onWatchBatch: (input) => this.watchBatchTerminal(input),
    });
    this.actors.set(row.id, slot);
    return slot;
  }

  private launchPromptTurn(
    slot: ActiveActorSlot,
    userText: string,
    attachments: DirectorAttachmentRef[] | undefined,
    startedBeacon: ClientUiBeacon | null,
    onUserPersisted?: () => void,
  ): Promise<void> {
    return executeDirectorPromptTurn({
      deps: this.deps, dataDir: this.dataDir, slot, userText, attachments, startedBeacon,
      isClosed: () => this.closed,
      onSaveSlot: (s, turnCountOverride, title) => this.saveSlotIndex(s, turnCountOverride, title),
      onDisposeAbortedSlot: (s) => { this.actors.delete(s.sessionId); s.engine.dispose(); },
      onUserPersisted,
    });
  }

  private watchBatchTerminal(params: WatchBatchParams): void {
    const prev = this.batchWatchers.get(params.batchId);
    if (prev) { prev.unsub(); this.batchWatchers.delete(params.batchId); }
    const unsub = this.deps.batchBarrier.onBatchComplete(params.batchId, async () => {
      this.batchWatchers.delete(params.batchId);
      await this.sessionLocks.runExclusive(params.sessionId, async () => {
        await executeBatchTerminalWakeup({
          deps: this.deps, dataDir: this.dataDir, params,
          evictActor: (sid) => this.evictActor(sid),
          watchFollowUp: (next) => this.watchBatchTerminal(next),
        });
      });
    });
    this.batchWatchers.set(params.batchId, { sessionId: params.sessionId, unsub });
  }

  private saveSlotIndex(slot: ActiveActorSlot, turnCountOverride?: number, title?: string): void {
    const absPath = slot.engine.getSessionFile() ?? resolveSessionAbsPath(this.dataDir, slot.piSessionFile);
    const turnCount = turnCountOverride ?? slot.engine.exportCanonicalTranscript().turns.length;
    persistDirectorSessionIndex(this.deps.db, {
      sessionId: slot.sessionId, status: slot.status,
      unlockedToolsets: Array.from(slot.unlockedToolsets),
      activeSkillIds: Array.from(slot.activeSkillIds),
      pendingApproval: slot.pendingApproval, activeBatchId: slot.activeBatchId,
      checkpointSummary: slot.governor.getLastCheckpointSummary(),
      turnCount, piSessionFile: toPosixRelSessionPath(this.dataDir, absPath),
      ...(title ? { title } : {}),
    });
  }
}
