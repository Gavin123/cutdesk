import { ProviderError } from '@cutdesk/providers';
import {
  ID_PREFIXES,
  type AutoHealGrant,
  type ClientUiBeacon,
  type DirectorAttachmentRef,
  type DirectorSessionDetail,
  type DirectorSessionStatus,
} from '@cutdesk/shared';
import { eq } from 'drizzle-orm';
import { createEntityId, type CutDeskDb } from '../db/client.js';
import { directorSessions } from '../db/schema/agent.js';
import { jobs, modalityDefaults, providerConfigs } from '../db/schema/foundation.js';
import { loadAttachmentsForLlm } from '../media/vision-media-helper.js';
import { runBatchPostMortemAndHandoff } from './director-batch-helper.js';
import {
  appendBatchAssistantToJsonl,
  forkSessionJsonl,
  projectSessionFileToCanonical,
  repairSessionJsonlOnStartup,
  resolveModelSupportsVision,
} from './pi-adapter/index.js';
import type { ActiveActorSlot, DirectorSessionRegistryDeps } from './session-actor-context.js';
import {
  ensureSessionMigrated,
  formatTurnAttachmentsSummary,
  getDirectorSessionDetailById,
  parseSessionJson,
  persistDirectorSessionIndex,
  resolveAutoSessionTitle,
  resolveSessionAbsPath,
  resolveSessionDir,
  toPosixRelSessionPath,
  type PendingApprovalMeta,
} from './session-store.js';

export const INTERRUPTED_USER_TEXT = '[系统中断] 上一轮服务意外重启，请重发或继续您的指令。';

export interface RecoverableWatchingBatch {
  sessionId: string;
  projectId: string;
  episodeId: string;
  batchId: string;
  kind: 'video' | 'image' | 'tts';
}

export interface WatchBatchParams {
  sessionId: string;
  projectId: string;
  episodeId: string;
  batchId: string;
  kind: 'video' | 'image' | 'tts';
  autoHealToken: string | null;
  autoHealGrant: AutoHealGrant | null;
  isHealRound: boolean;
}

/** 校验用户勾选的待批镜头集合（仅允许选取原审批卡内的镜头且非空） */
export function resolveApprovedShotIds(pendingShotIds: readonly string[], selectedItemIds?: readonly string[]): string[] {
  const allowedSet = new Set(pendingShotIds);
  const filtered = selectedItemIds && selectedItemIds.length > 0 ? selectedItemIds.filter((id) => allowedSet.has(id)) : pendingShotIds;
  const unique = Array.from(new Set(filtered));
  if (unique.length === 0) throw new ProviderError('VALIDATION_ERROR', '至少需要保留 1 个有效勾选镜头才能批准派发。');
  return unique;
}

/** 启动恢复扫描：找出重启前处于 watching_batch 的项目会话，全局异常状态自动归位 idle */
export function loadRecoverableWatchingBatches(db: CutDeskDb): RecoverableWatchingBatch[] {
  const rows = db.select().from(directorSessions).where(eq(directorSessions.status, 'watching_batch')).all();
  const recoverable: RecoverableWatchingBatch[] = [];
  const now = new Date().toISOString();
  for (const row of rows) {
    if (!row.projectId || !row.activeBatchId) {
      db.update(directorSessions).set({ status: 'idle', activeBatchId: null, updatedAt: now }).where(eq(directorSessions.id, row.id)).run();
      continue;
    }
    const first = db.select().from(jobs).where(eq(jobs.batchId, row.activeBatchId)).all()[0];
    if (!first || !first.episodeId) {
      db.update(directorSessions).set({ status: 'idle', activeBatchId: null, updatedAt: now }).where(eq(directorSessions.id, row.id)).run();
      continue;
    }
    const kind: 'video' | 'image' | 'tts' = first.jobType === 'image_generate' ? 'image' : first.jobType === 'tts_synthesize' ? 'tts' : 'video';
    recoverable.push({ sessionId: row.id, projectId: row.projectId, episodeId: first.episodeId, batchId: row.activeBatchId, kind });
  }
  return recoverable;
}

/** 启动崩溃恢复：同步将重启前卡在 running 态的会话迁移/修复 JSONL 尾悬空调用与尾 user 并归位 idle */
export function recoverInterruptedRunningSessions(db: CutDeskDb, dataDir: string): number {
  const rows = db.select().from(directorSessions).where(eq(directorSessions.status, 'running')).all();
  if (rows.length === 0) return 0;
  const now = new Date().toISOString();
  for (const row of rows) {
    const migrated = ensureSessionMigrated(db, dataDir, row);
    const absPath = resolveSessionAbsPath(dataDir, migrated.piSessionFile!);
    let { turnCount } = repairSessionJsonlOnStartup(absPath);
    const projected = projectSessionFileToCanonical(absPath);
    if (projected.envelope.turns[projected.envelope.turns.length - 1]?.role === 'user') {
      turnCount = appendBatchAssistantToJsonl({
        absPath, cwd: dataDir, sessionDir: resolveSessionDir(dataDir, migrated.projectId),
        sessionId: migrated.id, summaryText: INTERRUPTED_USER_TEXT,
      }).turnCount;
    }
    db.update(directorSessions).set({ status: 'idle', turnCount, updatedAt: now }).where(eq(directorSessions.id, row.id)).run();
  }
  return rows.length;
}

/** 从指定轮次截断分支新会话（内部独立临时 SessionManager.open，绝不突变活跃内存实例） */
export function forkDirectorSessionRow(
  db: CutDeskDb,
  dataDir: string,
  params: { sourceSessionId: string; fromTurnIndex: number; title?: string },
): DirectorSessionDetail {
  const source = db.select().from(directorSessions).where(eq(directorSessions.id, params.sourceSessionId)).get();
  if (!source) throw new ProviderError('NOT_FOUND', `源总导演会话 "${params.sourceSessionId}" 不存在。`);
  const migrated = ensureSessionMigrated(db, dataDir, source);
  const sourceAbsPath = resolveSessionAbsPath(dataDir, migrated.piSessionFile!);
  const projected = projectSessionFileToCanonical(sourceAbsPath);
  if (!Number.isInteger(params.fromTurnIndex) || params.fromTurnIndex < 0 || params.fromTurnIndex >= projected.turnCount) {
    throw new ProviderError('VALIDATION_ERROR', `分支截断轮次 fromTurnIndex=${params.fromTurnIndex} 超出范围（当前共 ${projected.turnCount} 条记录）。`);
  }

  const now = new Date().toISOString();
  const id = createEntityId(ID_PREFIXES.directorSession);
  const forked = forkSessionJsonl({
    sourceAbsPath, targetSessionDir: resolveSessionDir(dataDir, migrated.projectId),
    cwd: dataDir, newSessionId: id, fromTurnIndex: params.fromTurnIndex,
  });

  db.insert(directorSessions)
    .values({
      id, projectId: migrated.projectId, title: (params.title?.trim() || `${migrated.title} · 分支`).slice(0, 120),
      status: 'idle', unlockedToolsetsJson: migrated.unlockedToolsetsJson, activeSkillIdsJson: migrated.activeSkillIdsJson,
      lastPerceivedStateJson: null, pendingApprovalJson: null, activeBatchId: null,
      checkpointSummary: forked.hasCheckpoint ? (forked.checkpointSummary ?? migrated.checkpointSummary) : null,
      transcriptJson: '{"schemaVersion":1,"turns":[]}',
      piSessionFile: toPosixRelSessionPath(dataDir, forked.sessionFileAbs),
      turnCount: forked.turnCount, createdAt: now, updatedAt: now,
    })
    .run();
  return getDirectorSessionDetailById(db, dataDir, id);
}

/** 按 sessionId 隔离的轻量化串行互斥队列（防并发双击、批次写回与删库竞态） */
export class SessionKeyLock {
  private readonly tails = new Map<string, Promise<void>>();

  async runExclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const nextTail = prev.then(() => gate);
    this.tails.set(key, nextTail);
    await prev;
    try { return await fn(); } finally {
      release();
      if (this.tails.get(key) === nextTail) this.tails.delete(key);
    }
  }

  startExclusiveDetached<TReady>(
    key: string,
    starter: () => Promise<{ ready: TReady; background: Promise<void> }>,
  ): Promise<TReady> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const nextTail = prev.then(() => gate);
    this.tails.set(key, nextTail);
    const finalize = () => { release(); if (this.tails.get(key) === nextTail) this.tails.delete(key); };
    return prev.then(async () => {
      let started: { ready: TReady; background: Promise<void> };
      try { started = await starter(); } catch (err) { finalize(); throw err; }
      void started.background.finally(finalize);
      return started.ready;
    });
  }
}

/** 运行中会话实时插话：合并本轮附件、按需解码多模态垫图并透传 steer / followUp */
export async function dispatchLiveTurnSteer(
  deps: DirectorSessionRegistryDeps,
  slot: ActiveActorSlot,
  userText: string,
  mode: 'steer' | 'follow_up',
  attachments?: DirectorAttachmentRef[],
): Promise<void> {
  const steerAtts = (attachments ?? []).slice(0, 4);
  if (steerAtts.length > 0) {
    const seen = new Set<string>();
    slot.activeTurnAttachments = [...steerAtts, ...slot.activeTurnAttachments]
      .filter((item) => {
        const key = item.mediaFileId || item.url;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, 4);
  }
  const text = steerAtts.length > 0 ? [userText, formatTurnAttachmentsSummary(steerAtts)].join('\n\n') : userText;
  const images =
    steerAtts.length > 0 && slot.projectId && slot.visionSupported && deps.mediaIngest
      ? await loadAttachmentsForLlm({ db: deps.db, mediaIngest: deps.mediaIngest, projectId: slot.projectId, attachments: steerAtts })
      : undefined;
  if (mode === 'follow_up') await slot.engine.followUp(text, { images, attachments: steerAtts });
  else await slot.engine.steer(text, { images, attachments: steerAtts });
}

/** 冻结单轮不可变 TurnContext 并驱动一次完整的总导演 AgentSession 对话轮次 */
export function executeDirectorPromptTurn(params: {
  deps: DirectorSessionRegistryDeps;
  dataDir: string;
  slot: ActiveActorSlot;
  userText: string;
  attachments: DirectorAttachmentRef[] | undefined;
  startedBeacon: ClientUiBeacon | null;
  isClosed: () => boolean;
  onSaveSlot: (slot: ActiveActorSlot, turnCountOverride?: number, title?: string) => void;
  onDisposeAbortedSlot: (slot: ActiveActorSlot) => void;
  onUserPersisted?: () => void;
}): Promise<void> {
  const { deps, dataDir, slot, userText, attachments, startedBeacon, isClosed, onSaveSlot, onDisposeAbortedSlot, onUserPersisted } = params;
  const turnAttachments = slot.scope.scope === 'project' ? (attachments ?? []).slice(0, 4) : [];
  const turnId = `trn_${Date.now()}`;
  const currentEnvelope = slot.engine.exportCanonicalTranscript();
  const autoTitle = resolveAutoSessionTitle(deps.db, slot.sessionId, currentEnvelope.turns, userText);
  const publishMeta = { sessionScope: slot.scope.scope };

  slot.status = 'running';
  slot.activeTurnId = turnId;
  slot.activeTurnContext = Object.freeze({
    turnId, sessionId: slot.sessionId, scope: slot.scope,
    clientInstanceId: startedBeacon?.workspace?.clientInstanceId ?? null,
    workspaceId: startedBeacon?.workspace?.workspaceId ?? null,
    seq: startedBeacon?.workspace?.seq ?? null,
    startedBeacon: startedBeacon ? structuredClone(startedBeacon) : null,
  });
  slot.abortedTurnId = null;
  slot.activeTurnAttachments = turnAttachments;
  slot.lastActiveAtMs = Date.now();
  onSaveSlot(slot, currentEnvelope.turns.length, autoTitle);
  deps.sseHub.publish({ type: 'director.turn_start', sessionId: slot.sessionId, turnId }, slot.projectId ?? undefined, publishMeta);

  const promptText = turnAttachments.length > 0 ? [userText, formatTurnAttachmentsSummary(turnAttachments)].join('\n\n') : userText;

  const task = (async () => {
    try {
      const visionImages =
        turnAttachments.length > 0 && slot.projectId && slot.visionSupported && deps.mediaIngest
          ? await loadAttachmentsForLlm({ db: deps.db, mediaIngest: deps.mediaIngest, projectId: slot.projectId, attachments: turnAttachments })
          : undefined;
      if (slot.abortedTurnId === turnId) { slot.status = 'idle'; return; }
      const res = await slot.engine.prompt(promptText, {
        images: visionImages && visionImages.length > 0 ? visionImages : undefined,
        attachments: turnAttachments,
        onUserMessagePersisted: () => {
          if (!isClosed()) onSaveSlot(slot);
          onUserPersisted?.();
        },
      });
      const wasAborted = slot.abortedTurnId === turnId || res.aborted;
      slot.status = wasAborted ? 'idle' : slot.pendingApproval ? 'awaiting_approval' : slot.activeBatchId ? 'watching_batch' : res.suspended ? 'awaiting_approval' : 'idle';
    } catch (err) {
      slot.status = 'idle';
      const wasAborted = slot.abortedTurnId === turnId || (err instanceof Error && err.name === 'AbortError');
      if (!isClosed() && !wasAborted) {
        deps.sseHub.publish(
          { type: 'director.error', sessionId: slot.sessionId, code: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : '总导演执行异常' },
          slot.projectId ?? undefined,
          publishMeta,
        );
      }
    } finally {
      const wasAborted = slot.abortedTurnId === turnId;
      slot.runningPromise = null;
      slot.activeTurnAttachments = [];
      slot.lastActiveAtMs = Date.now();
      onUserPersisted?.();
      if (!isClosed()) {
        if (wasAborted) {
          const repaired = repairSessionJsonlOnStartup(resolveSessionAbsPath(dataDir, slot.piSessionFile));
          onSaveSlot(slot, repaired.turnCount);
          onDisposeAbortedSlot(slot);
        } else {
          onSaveSlot(slot);
          deps.sseHub.publish({ type: 'director.turn_end', sessionId: slot.sessionId, turnId, status: slot.status }, slot.projectId ?? undefined, publishMeta);
        }
      }
    }
  })();

  slot.runningPromise = task;
  return task;
}

/** 执行单次批次终态验收唤醒、状态跃迁、JSONL 写回与可选第 1/1 轮限额自愈接力 */
export async function executeBatchTerminalWakeup(input: {
  deps: DirectorSessionRegistryDeps;
  dataDir: string;
  params: WatchBatchParams;
  evictActor: (sessionId: string) => void;
  watchFollowUp: (next: WatchBatchParams) => void;
}): Promise<void> {
  const { deps, dataDir, params } = input;
  const row = deps.db.select().from(directorSessions).where(eq(directorSessions.id, params.sessionId)).get();
  if (!row) return;

  const textDef = deps.db.select().from(modalityDefaults).where(eq(modalityDefaults.modality, 'text')).get();
  const textCfg = textDef ? deps.db.select().from(providerConfigs).where(eq(providerConfigs.id, textDef.providerConfigId)).get() : undefined;
  const visionSupported = Boolean(
    textCfg?.enabled &&
      resolveModelSupportsVision({
        configId: textCfg.id, providerId: textCfg.providerId,
        modelId: textDef?.modelId || textCfg?.defaultModel || '',
        extraConfig: parseSessionJson<Record<string, unknown>>(textCfg.extraConfigJson, {}),
      }),
  );

  let result: Awaited<ReturnType<typeof runBatchPostMortemAndHandoff>> | null = null;
  let wakeupError: string | null = null;
  try {
    result = await runBatchPostMortemAndHandoff({
      db: deps.db, jobEngine: deps.jobEngine, commandDispatcher: deps.commandDispatcher, visionQa: deps.visionQa,
      approvalStore: deps.approvalStore, sseHub: deps.sseHub, projectId: params.projectId, episodeId: params.episodeId,
      sessionId: params.sessionId, batchId: params.batchId, kind: params.kind, visionSupported,
      dirtyEntityIds: deps.uiCache.getDirtyEntityIds({ sessionId: params.sessionId, projectId: params.projectId }),
      autoHealToken: params.autoHealToken, autoHealGrant: params.autoHealGrant, isHealRound: params.isHealRound,
    });
  } catch (err) {
    wakeupError = err instanceof Error ? err.message : '批次终态视觉验收异常';
    deps.logger?.error({ sessionId: params.sessionId, batchId: params.batchId, err: wakeupError }, '批次终态唤醒验收异常，已安全释放会话锁');
  }

  const summaryText = result
    ? result.assistantSummaryText
    : `《批次完成通知》批次 ${params.batchId} 任务已全部结束，但自动视觉审片发生异常（${wakeupError}），会话已恢复空闲，请在分镜栏直接核验成片。`;

  const turnId = `trn_batch_${Date.now()}`;
  deps.sseHub.publish({ type: 'director.turn_start', sessionId: params.sessionId, turnId }, params.projectId);
  deps.sseHub.publish({ type: 'director.text_delta', sessionId: params.sessionId, turnId, delta: summaryText }, params.projectId);

  const migrated = ensureSessionMigrated(deps.db, dataDir, row);
  const appended = appendBatchAssistantToJsonl({
    absPath: resolveSessionAbsPath(dataDir, migrated.piSessionFile!), cwd: dataDir,
    sessionDir: resolveSessionDir(dataDir, migrated.projectId), sessionId: params.sessionId,
    summaryText, approvalCard: result?.followUpApprovalCard ?? null,
  });

  let nextStatus: DirectorSessionStatus = 'idle';
  let nextActiveBatchId: string | null = null;
  let nextPendingApproval: PendingApprovalMeta | null = null;
  if (result?.autoHealedBatch) {
    nextStatus = 'watching_batch';
    nextActiveBatchId = result.autoHealedBatch.batchId;
  } else if (result?.followUpApprovalCard) {
    nextStatus = 'awaiting_approval';
    nextPendingApproval = { card: result.followUpApprovalCard, kind: params.kind, episodeId: params.episodeId, shotIds: result.retryShotIds };
  }

  persistDirectorSessionIndex(deps.db, {
    sessionId: params.sessionId, status: nextStatus,
    unlockedToolsets: parseSessionJson<string[]>(migrated.unlockedToolsetsJson, []),
    activeSkillIds: parseSessionJson<string[]>(migrated.activeSkillIdsJson, []),
    pendingApproval: nextPendingApproval, activeBatchId: nextActiveBatchId,
    checkpointSummary: migrated.checkpointSummary, turnCount: appended.turnCount,
    piSessionFile: toPosixRelSessionPath(dataDir, appended.sessionFileAbs),
  });
  input.evictActor(params.sessionId);

  if (result?.autoHealedBatch) {
    input.watchFollowUp({ ...params, batchId: result.autoHealedBatch.batchId, autoHealToken: null, autoHealGrant: null, isHealRound: true });
  }
  deps.sseHub.publish({ type: 'director.turn_end', sessionId: params.sessionId, turnId, status: nextStatus }, params.projectId);
}
