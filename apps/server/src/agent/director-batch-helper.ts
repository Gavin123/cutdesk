import {
  AutoHealGrantSchema,
  ID_PREFIXES,
  type AutoHealGrant,
  type BatchApprovalCard,
  type JobType,
  type VisionQaBatchReport,
} from '@cutdesk/shared';
import { asc, eq } from 'drizzle-orm';
import { createEntityId, type CutDeskDb } from '../db/client.js';
import { jobs, modalityDefaults, providerConfigs } from '../db/schema/foundation.js';
import { shots } from '../db/schema/production.js';
import type { CommandDispatcher } from '../engine/command-dispatcher.js';
import { auditEpisodeContinuity } from '../engine/continuity-auditor.js';
import type { DurableJobEngine } from '../engine/job-engine.js';
import type { SseHub } from '../engine/sse-hub.js';
import type { ApprovalTokenStore } from './safety-gate.js';
import type { VisionQaService } from './vision-qa.js';

export interface DispatchedBatchInfo {
  batchId: string;
  kind: 'video' | 'image' | 'tts';
  episodeId: string;
  shotIds: string[];
  estimatedCostUsd: number;
}

/** 为总导演安全投递一批分镜生成任务（递增对应模态 epoch CAS 并绑定 director_session_id 与 batch_id） */
export function enqueueShotBatchForDirector(params: {
  db: CutDeskDb;
  jobEngine: DurableJobEngine;
  projectId: string;
  episodeId: string;
  sessionId: string;
  kind: 'video' | 'image' | 'tts';
  shotIds?: string[];
}): DispatchedBatchInfo {
  const epShots = params.db
    .select()
    .from(shots)
    .where(eq(shots.episodeId, params.episodeId))
    .orderBy(asc(shots.shotNo))
    .all();
  const targetShots =
    params.shotIds && params.shotIds.length > 0
      ? epShots.filter((s) => params.shotIds!.includes(s.id))
      : epShots;
  if (targetShots.length === 0) {
    throw new Error('目标剧集无匹配的可执行分镜。');
  }

  // 仅 video / image 依赖全局默认模态渠道；tts 严格按每个台词发言角色的精确 voiceBinding 路由
  let resolvedProviderConfigId: string | undefined;
  let resolvedModelId: string | undefined;
  if (params.kind !== 'tts') {
    const def = params.db
      .select()
      .from(modalityDefaults)
      .where(eq(modalityDefaults.modality, params.kind))
      .get();
    const cfg = def
      ? params.db
          .select()
          .from(providerConfigs)
          .where(eq(providerConfigs.id, def.providerConfigId))
          .get()
      : undefined;
    if (!cfg || !cfg.enabled) {
      throw new Error(`未绑定或已停用 ${params.kind.toUpperCase()} 默认渠道，无法派发批量生成任务。`);
    }
    resolvedProviderConfigId = cfg.id;
    resolvedModelId = def?.modelId ?? cfg.defaultModel ?? undefined;
  }

  const audit = auditEpisodeContinuity(params.db, {
    episodeId: params.episodeId,
    kind: params.kind,
    shotIds: targetShots.map((s) => s.id),
  });
  const batchId = createEntityId(ID_PREFIXES.batch);
  const jobType: JobType =
    params.kind === 'image'
      ? 'image_generate'
      : params.kind === 'tts'
        ? 'tts_synthesize'
        : 'video_generate';
  const perShotCost =
    targetShots.length > 0 ? audit.estimatedCostUsd / targetShots.length : 0;

  for (const s of targetShots) {
    const nextEpoch =
      params.kind === 'image'
        ? s.imageEpoch + 1
        : params.kind === 'tts'
          ? s.audioEpoch + 1
          : s.videoEpoch + 1;
    if (params.kind === 'image') {
      params.db.update(shots).set({ imageEpoch: nextEpoch }).where(eq(shots.id, s.id)).run();
    } else if (params.kind === 'tts') {
      params.db.update(shots).set({ audioEpoch: nextEpoch }).where(eq(shots.id, s.id)).run();
    } else {
      params.db.update(shots).set({ videoEpoch: nextEpoch }).where(eq(shots.id, s.id)).run();
    }

    params.jobEngine.enqueue({
      projectId: params.projectId,
      episodeId: params.episodeId,
      jobType,
      initiator: 'director',
      directorSessionId: params.sessionId,
      batchId,
      targetEntityType: 'shot',
      targetEntityId: s.id,
      expectedEpoch: nextEpoch,
      ...(resolvedProviderConfigId ? { providerConfigId: resolvedProviderConfigId } : {}),
      ...(resolvedModelId ? { modelId: resolvedModelId } : {}),
      estimatedCostUsd: perShotCost,
      payload:
        params.kind === 'image'
          ? { slot: 'shot_first_frame', prompt: s.visualPrompt || `镜头 #${s.shotNo}` }
          : params.kind === 'tts'
            ? { shotNo: s.shotNo }
            : { shotId: s.id },
    });
  }

  return {
    batchId,
    kind: params.kind,
    episodeId: params.episodeId,
    shotIds: targetShots.map((s) => s.id),
    estimatedCostUsd: audit.estimatedCostUsd,
  };
}

export interface BatchPostMortemResult {
  report: VisionQaBatchReport;
  retryShotIds: string[];
  promptFixesApplied: number;
  autoHealedBatch: DispatchedBatchInfo | null;
  followUpApprovalCard: BatchApprovalCard | null;
  assistantSummaryText: string;
}

/**
 * JobBatchBarrier 终态唤醒后的双档接力处理器：
 * 1. 执行 Anchor-Diff 视觉审片；
 * 2. 对穿帮/告警镜执行 A 类无损提示词预修（记入 Undo 栈且受脏草稿保护）；
 * 3. 默认标准档挂出仅勾选问题/失败镜的精准补拍确认卡（零未授权二次扣费）；
 * 4. 老手显式勾选 allowAutoHealOnce 时经 ApprovalTokenStore 核销最多 1 轮封顶自动补拍。
 */
export async function runBatchPostMortemAndHandoff(params: {
  db: CutDeskDb;
  jobEngine: DurableJobEngine;
  commandDispatcher: CommandDispatcher;
  visionQa: VisionQaService;
  approvalStore: ApprovalTokenStore;
  sseHub: SseHub;
  projectId: string;
  episodeId: string;
  sessionId: string;
  batchId: string;
  kind: 'video' | 'image' | 'tts';
  visionSupported: boolean;
  dirtyEntityIds: string[];
  autoHealToken?: string | null;
  autoHealGrant?: AutoHealGrant | null;
  isHealRound?: boolean;
}): Promise<BatchPostMortemResult> {
  const batchJobs = params.db.select().from(jobs).where(eq(jobs.batchId, params.batchId)).all();
  const shotIds = Array.from(
    new Set(batchJobs.map((j) => j.targetEntityId).filter((id): id is string => Boolean(id))),
  );
  const failedShotIds = Array.from(
    new Set(
      batchJobs
        .filter((j) => j.status === 'failed')
        .map((j) => j.targetEntityId)
        .filter((id): id is string => Boolean(id)),
    ),
  );

  const report = await params.visionQa.inspectBatch({
    projectId: params.projectId,
    batchId: params.batchId,
    shotIds,
    failedShotIds,
    visionSupported: params.visionSupported,
  });

  // A 类无损预修穿帮镜提示词（走 CommandDispatcher，严格服从脏草稿防冲与 Undo 栈）
  let promptFixesApplied = 0;
  for (const v of report.verdicts) {
    if ((v.verdict === 'fail' || v.verdict === 'warn') && v.suggestedPromptFix) {
      try {
        const res = await params.commandDispatcher.dispatch(
          'shot.update',
          { shotId: v.shotId, visualPrompt: v.suggestedPromptFix },
          {
            actor: 'director',
            projectId: params.projectId,
            episodeId: params.episodeId,
            directorSessionId: params.sessionId,
            dirtyEntityIds: params.dirtyEntityIds,
          },
        );
        if (res.receipt.status === 'applied') promptFixesApplied += 1;
      } catch {
        // 单镜预修失败不阻断批次验收
      }
    }
  }

  const retryShotIds = report.verdicts
    .filter((v) => v.verdict === 'fail' || v.verdict === 'warn')
    .map((v) => v.shotId);

  if (retryShotIds.length === 0) {
    return {
      report,
      retryShotIds: [],
      promptFixesApplied,
      autoHealedBatch: null,
      followUpApprovalCard: null,
      assistantSummaryText: `《批次验收报告》${report.summary} 全部镜头已达标，可直接推进下一步（生视频或成片导出）。`,
    };
  }

  const retryAudit = auditEpisodeContinuity(params.db, {
    episodeId: params.episodeId,
    kind: params.kind,
    shotIds: retryShotIds,
  });

  // 显式老手挂机档：未曾自愈过且核销限额令牌通过，自动派发最多 1 轮精准补拍
  if (!params.isHealRound && params.autoHealToken && params.autoHealGrant?.enabled) {
    const check = params.approvalStore.consumeAutoHealRound(
      params.autoHealToken,
      params.batchId,
      retryShotIds.length,
      retryAudit.estimatedCostUsd,
    );
    if (check.allowed) {
      const healed = enqueueShotBatchForDirector({
        db: params.db,
        jobEngine: params.jobEngine,
        projectId: params.projectId,
        episodeId: params.episodeId,
        sessionId: params.sessionId,
        kind: params.kind,
        shotIds: retryShotIds,
      });
      return {
        report,
        retryShotIds,
        promptFixesApplied,
        autoHealedBatch: healed,
        followUpApprovalCard: null,
        assistantSummaryText: `《批次验收报告》${report.summary} 已预修 ${promptFixesApplied} 镜提示词，并依据已授权限额自动发起第 1/1 轮精准补拍（批次 ${healed.batchId}，共 ${retryShotIds.length} 镜，补拍完片后立即封顶停下）。`,
      };
    }
  }

  // 默认标准档或已达自愈封顶：挂精准补拍确认卡停下等待用户确认（零未授权二次扣费）
  const perShot =
    retryShotIds.length > 0
      ? Math.round((retryAudit.estimatedCostUsd / retryShotIds.length) * 10000) / 10000
      : 0;
  const verdictMap = new Map(report.verdicts.map((v) => [v.shotId, v]));
  const card: BatchApprovalCard = {
    approvalId: createEntityId(ID_PREFIXES.batch),
    sessionId: params.sessionId,
    title: `精准补拍确认（${retryShotIds.length} 镜）`,
    summary: params.isHealRound
      ? '限额自动补拍已达 1 轮封顶，请人工审核剩余异常镜后决定是否再次补拍。'
      : '审片发现部分异常或失败镜头，已为您预修提示词，请确认精准补拍。',
    commandType: 'dispatch_batch_generation',
    items: retryShotIds.map((id) => {
      const v = verdictMap.get(id);
      return {
        itemId: id,
        label: `镜头 #${v?.shotNo ?? id}（得分 ${v?.score ?? 0}）`,
        estimatedCostUsd: perShot,
        selected: true,
        ...(v && v.issues.length > 0 ? { warning: v.issues.join('；') } : {}),
      };
    }),
    estimatedTotalCostUsd: retryAudit.estimatedCostUsd,
    currency: 'USD',
    continuityReport: retryAudit.report,
    allowAutoHealOnce: AutoHealGrantSchema.parse({ enabled: false }),
    expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
  };

  params.sseHub.publish(
    { type: 'director.approval_required', sessionId: params.sessionId, card },
    params.projectId,
  );

  return {
    report,
    retryShotIds,
    promptFixesApplied,
    autoHealedBatch: null,
    followUpApprovalCard: card,
    assistantSummaryText: `《批次验收报告》${report.summary} 已预修 ${promptFixesApplied} 镜提示词，并为您挂出仅勾选 ${retryShotIds.length} 个问题镜的精准补拍确认卡（零未授权扣费）。`,
  };
}
