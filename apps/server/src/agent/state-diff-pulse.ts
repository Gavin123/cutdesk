import { resolveVideoCapabilities } from '@cutdesk/providers';
import {
  type ClientUiBeacon,
  type ContinuityIssue,
  type GlobalModalId,
  type Modality,
  type ModalityRouteHealth,
  type WorkspaceStateBaseline,
} from '@cutdesk/shared';
import { asc, eq } from 'drizzle-orm';
import type { CutDeskDb } from '../db/client.js';
import { jobs, modalityDefaults, projects, providerConfigs } from '../db/schema/foundation.js';
import { assets, episodes, shots } from '../db/schema/production.js';
import { auditEpisodeContinuity } from '../engine/continuity-auditor.js';
import { captureProjectChecklistState } from './director-checklist-tools.js';
import { captureProjectMemoryFingerprints, type MemoryFingerprint } from './memory-diff.js';
import {
  DEFAULT_WINDOW_OFFLINE_MS,
  SessionUiStateCache,
  type BeaconUpdateResult,
  type WindowBeaconRecord,
  type WindowStateLookupResult,
} from './session-ui-cache.js';
import {
  buildSelectionChips,
  renderGlobalWorkspaceBaselineXml,
  renderWorkspaceBaselineXml,
} from './state-diff-render.js';
export { computeWorkspaceStateDelta } from './state-diff-delta.js';

export {
  DEFAULT_WINDOW_OFFLINE_MS,
  SessionUiStateCache,
  type BeaconUpdateResult,
  type WindowBeaconRecord,
  type WindowStateLookupResult,
};

const MODALITIES: readonly Modality[] = ['text', 'image', 'video', 'tts'];

export interface PerceivedStateSnapshot {
  seq: number;
  scope?: 'global' | 'project';
  projectId: string | null;
  clientInstanceId?: string | null;
  windowOnline?: boolean;
  episodeId: string | null;
  surface: ClientUiBeacon['surface'];
  pipelineStage: ClientUiBeacon['activeIds']['pipelineStage'];
  activeTab: string | null;
  activeModal: GlobalModalId | null;
  formSummary: string | null;
  pageContextSummary: string | null;
  selectionKey: string;
  dirtyEntityIds: string[];
  recentClientErrorKey: string;
  routeSignature: string;
  videoModelId: string | null;
  videoCapsSummary: string;
  continuitySignature: string;
  continuityIssues: ContinuityIssue[];
  activeBatchIds: string[];
  checklistPendingCount: number;
  checklistDigest: string;
  checklistOpenPreview: string[];
  shotStatsSummary: string;
  memoryFingerprints: MemoryFingerprint[];
  baseline: WorkspaceStateBaseline;
}

function resolveRemainingBudgetUsd(budgetJson: string | null): number | null {
  if (!budgetJson) return null;
  try {
    const parsed = JSON.parse(budgetJson) as { budgetUsd?: number; calibratedSpentUsd?: number };
    if (typeof parsed.budgetUsd !== 'number') return null;
    const spent = typeof parsed.calibratedSpentUsd === 'number' ? parsed.calibratedSpentUsd : 0;
    return Math.max(0, Math.round((parsed.budgetUsd - spent) * 100) / 100);
  } catch {
    return null;
  }
}

function captureModalityRouteHealth(
  db: CutDeskDb,
  activeJobs: ReadonlyArray<typeof jobs.$inferSelect>,
): {
  modalityRoutes: ModalityRouteHealth[];
  activeVideoModelId: string | null;
  activeVideoCapabilities: ReturnType<typeof resolveVideoCapabilities> | null;
  videoCapsSummary: string;
} {
  const modalityRoutes: ModalityRouteHealth[] = [];
  let activeVideoModelId: string | null = null;
  for (const modality of MODALITIES) {
    const def = db.select().from(modalityDefaults).where(eq(modalityDefaults.modality, modality)).get();
    const cfg = def
      ? db.select().from(providerConfigs).where(eq(providerConfigs.id, def.providerConfigId)).get()
      : undefined;
    const queuedJobs = cfg ? activeJobs.filter((j) => j.providerConfigId === cfg.id).length : 0;
    const modelId = def?.modelId ?? cfg?.defaultModel ?? null;
    if (modality === 'video') activeVideoModelId = modelId;
    modalityRoutes.push({
      modality,
      providerConfigId: cfg?.id ?? null,
      modelId,
      healthy: Boolean(cfg && cfg.enabled),
      queuedJobs,
      remainingBudgetUsd: cfg ? resolveRemainingBudgetUsd(cfg.budgetJson) : null,
    });
  }
  const activeVideoCapabilities = activeVideoModelId
    ? resolveVideoCapabilities({ modelId: activeVideoModelId })
    : null;
  const videoCapsSummary = activeVideoCapabilities
    ? `${activeVideoModelId}(family=${activeVideoCapabilities.family},mode=${activeVideoCapabilities.mode},maxRefImg=${activeVideoCapabilities.maxRefImages},dur=${
        activeVideoCapabilities.duration.kind === 'range'
          ? `${activeVideoCapabilities.duration.minSec}-${activeVideoCapabilities.duration.maxSec}s`
          : activeVideoCapabilities.duration.valuesSec.join('/') + 's'
      },refAudio=${activeVideoCapabilities.supportsRefAudio})`
    : '未绑定视频模型';
  return { modalityRoutes, activeVideoModelId, activeVideoCapabilities, videoCapsSummary };
}

/** 采集全局作用域感知基线（零项目表/剧集/资产/记忆/任务板查询，仅输出脱敏路由与当前页面摘要） */
export function captureGlobalPerceivedWorkspaceState(
  db: CutDeskDb,
  params: { beacon: ClientUiBeacon | null; seq: number; clientInstanceId?: string | null; windowOnline?: boolean },
): PerceivedStateSnapshot {
  const surface = params.beacon?.surface ?? 'projects';
  const activeTab = params.beacon?.activeTab ?? null;
  const activeModal = params.beacon?.activeModal ?? null;
  const formSummary = params.beacon?.formSummary ?? null;
  const pageContextSummary = params.beacon?.pageContextSummary ?? null;
  const recentErr = params.beacon?.recentClientError ?? null;
  const windowOnline = params.windowOnline ?? Boolean(params.beacon);
  const { modalityRoutes, activeVideoModelId, activeVideoCapabilities, videoCapsSummary } =
    captureModalityRouteHealth(db, []);

  const renderedXml = renderGlobalWorkspaceBaselineXml({
    seq: params.seq,
    surface,
    activeTab,
    activeModal,
    formSummary,
    pageContextSummary,
    windowOnline,
    modalityRoutes,
    videoCapsSummary,
    recentErr,
  });

  const baseline: WorkspaceStateBaseline = {
    seq: params.seq,
    capturedAt: new Date().toISOString(),
    projectId: null,
    episodeId: null,
    surface,
    dirtyEntityIds: [],
    selectionChips: [],
    modalityRoutes,
    activeVideoCapabilities,
    continuityIssues: [],
    activeBatchIds: [],
    renderedXml,
  };

  return {
    seq: params.seq,
    scope: 'global',
    projectId: null,
    clientInstanceId: params.clientInstanceId ?? params.beacon?.workspace?.clientInstanceId ?? null,
    windowOnline,
    episodeId: null,
    surface,
    pipelineStage: null,
    activeTab,
    activeModal,
    formSummary,
    pageContextSummary,
    selectionKey: '',
    dirtyEntityIds: [],
    recentClientErrorKey: recentErr ? `${recentErr.code ?? ''}:${recentErr.message}` : '',
    routeSignature: modalityRoutes
      .map((r) => `${r.modality}:${r.providerConfigId ?? '-'}:${r.modelId ?? '-'}:${r.healthy}`)
      .join('|'),
    videoModelId: activeVideoModelId,
    videoCapsSummary,
    continuitySignature: '',
    continuityIssues: [],
    activeBatchIds: [],
    checklistPendingCount: 0,
    checklistDigest: '',
    checklistOpenPreview: [],
    shotStatsSummary: '',
    memoryFingerprints: [],
    baseline,
  };
}

/** 采集服务端四维真实雷达并生成紧凑 <workspace_baseline>（含剧集列表与资产名录） */
export function capturePerceivedWorkspaceState(
  db: CutDeskDb,
  params: {
    projectId: string;
    beacon: ClientUiBeacon | null;
    seq: number;
    clientInstanceId?: string | null;
    windowOnline?: boolean;
  },
): PerceivedStateSnapshot {
  const project = db.select().from(projects).where(eq(projects.id, params.projectId)).get();
  const epRows = db
    .select()
    .from(episodes)
    .where(eq(episodes.projectId, params.projectId))
    .orderBy(asc(episodes.episodeNo))
    .all();
  const projAssets = db
    .select()
    .from(assets)
    .where(eq(assets.projectId, params.projectId))
    .orderBy(asc(assets.assetType), asc(assets.createdAt))
    .all();

  const surface = params.beacon?.surface ?? 'pipeline';
  const activeEpisodeId = surface === 'writer' || surface === 'viral'
    ? null
    : params.beacon?.activeIds.episodeId && epRows.some((e) => e.id === params.beacon?.activeIds.episodeId)
      ? params.beacon.activeIds.episodeId
      : (epRows[0]?.id ?? null);

  const activeJobs = db
    .select()
    .from(jobs)
    .where(eq(jobs.projectId, params.projectId))
    .all()
    .filter((j) => j.status === 'queued' || j.status === 'running' || j.status === 'polling');

  const activeBatchIds = Array.from(
    new Set(activeJobs.map((j) => j.batchId).filter((b): b is string => Boolean(b))),
  );
  const { modalityRoutes, activeVideoModelId, activeVideoCapabilities, videoCapsSummary } =
    captureModalityRouteHealth(db, activeJobs);

  let shotStatsSummary = '暂无剧集分镜';
  let continuityIssues: ContinuityIssue[] = [];
  if (activeEpisodeId) {
    const shotRows = db.select().from(shots).where(eq(shots.episodeId, activeEpisodeId)).all();
    const imgDone = shotRows.filter((s) => Boolean(s.activeImageTakeId)).length;
    const vidDone = shotRows.filter((s) => Boolean(s.activeVideoTakeId)).length;
    const ttsDone = shotRows.filter((s) => Boolean(s.activeAudioTakeId)).length;
    shotStatsSummary = `共${shotRows.length}镜（首帧${imgDone}/${shotRows.length}，视频${vidDone}/${shotRows.length}，配音${ttsDone}/${shotRows.length}）`;
    try {
      const audit = auditEpisodeContinuity(db, { episodeId: activeEpisodeId, kind: 'video' });
      continuityIssues = audit.report.issues.slice(0, 12);
    } catch {
      continuityIssues = [];
    }
  }

  const checklistState = captureProjectChecklistState(db, params.projectId);
  const pipelineStage = surface === 'pipeline' ? (params.beacon?.activeIds.pipelineStage ?? null) : null;
  const activeTab = params.beacon?.activeTab ?? null;
  const activeModal = params.beacon?.activeModal ?? null;
  const formSummary = params.beacon?.formSummary ?? null;
  const pageContextSummary = params.beacon?.pageContextSummary ?? null;
  const dirtyEntityIds = params.beacon?.dirtyEntityIds ?? [];
  const selectionChips = buildSelectionChips(db, params.beacon, params.projectId);
  const recentErr = params.beacon?.recentClientError ?? null;

  const renderedXml = renderWorkspaceBaselineXml({
    seq: params.seq,
    projectId: params.projectId,
    project,
    surface,
    pipelineStage,
    activeTab,
    activeModal,
    formSummary,
    pageContextSummary,
    activeEpisodeId,
    epRows,
    projAssets,
    shotStatsSummary,
    checklistPendingCount: checklistState.pendingCount,
    checklistOpenPreview: checklistState.openPreview,
    activeBatchIds,
    modalityRoutes,
    videoCapsSummary,
    selectionChips,
    dirtyEntityIds,
    continuityIssues,
    recentErr,
  });

  const baseline: WorkspaceStateBaseline = {
    seq: params.seq,
    capturedAt: new Date().toISOString(),
    projectId: params.projectId,
    episodeId: activeEpisodeId,
    surface,
    dirtyEntityIds,
    selectionChips,
    modalityRoutes,
    activeVideoCapabilities,
    continuityIssues,
    activeBatchIds,
    renderedXml,
  };

  return {
    seq: params.seq,
    scope: 'project',
    projectId: params.projectId,
    clientInstanceId: params.clientInstanceId ?? params.beacon?.workspace?.clientInstanceId ?? null,
    windowOnline: params.windowOnline ?? Boolean(params.beacon),
    episodeId: activeEpisodeId,
    surface,
    pipelineStage,
    activeTab,
    activeModal,
    formSummary,
    pageContextSummary,
    selectionKey: selectionChips.map((c) => `${c.entityType}:${c.entityId}`).join(','),
    dirtyEntityIds,
    recentClientErrorKey: recentErr ? `${recentErr.code ?? ''}:${recentErr.message}` : '',
    routeSignature: modalityRoutes
      .map((r) => `${r.modality}:${r.providerConfigId ?? '-'}:${r.modelId ?? '-'}:${r.healthy}`)
      .join('|'),
    videoModelId: activeVideoModelId,
    videoCapsSummary,
    continuitySignature: continuityIssues
      .map((i) => `${i.code}:${i.entityId}:${i.severity}`)
      .sort()
      .join('|'),
    continuityIssues,
    activeBatchIds,
    checklistPendingCount: checklistState.pendingCount,
    checklistDigest: checklistState.digest,
    checklistOpenPreview: checklistState.openPreview,
    shotStatsSummary,
    memoryFingerprints: captureProjectMemoryFingerprints(db, params.projectId),
    baseline,
  };
}
