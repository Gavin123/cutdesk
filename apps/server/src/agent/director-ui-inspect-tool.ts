import {
  CanvasTabSchema,
  GLOBAL_MODAL_LABELS,
  PipelineStageSchema,
  SETTINGS_SECTION_META,
  UiSurfaceSchema,
  type ClientUiBeacon,
  type DirectorScope,
  type EntityChip,
} from '@cutdesk/shared';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { CutDeskDb } from '../db/client.js';
import { canvasNodes } from '../db/schema/agent.js';
import { assets, episodes, shots, takes } from '../db/schema/production.js';
import type { EngineTool } from './pi-adapter/session-port.js';
import { validateBeaconForSessionScope } from './scope-guard.js';
import type { SessionUiStateCache } from './session-ui-cache.js';
import { buildSelectionChips, formatWorkspaceViewPath } from './state-diff-render.js';

const USER_ACTIVITY_LOCK_MS = 3_000;

export interface DirectorTurnContext {
  turnId: string;
  sessionId: string;
  scope: DirectorScope;
  clientInstanceId: string | null;
  workspaceId: string | null;
  seq: number | null;
  startedBeacon: ClientUiBeacon | null;
}

export interface UiInspectToolDeps {
  db: CutDeskDb;
  sessionId: string;
  projectId: string | null;
  scope?: DirectorScope;
  uiCache: SessionUiStateCache;
  getTurnContext?: () => DirectorTurnContext | null;
}

interface EnrichedSelectionChip extends EntityChip {
  mediaFileId: string | null;
  videoMediaFileId?: string;
}

/** 批量为当前框选实体补充关联的 mediaFileId（严格限定在当前 projectId 内） */
function enrichSelectionChipsWithMedia(
  db: CutDeskDb,
  chips: readonly EntityChip[],
  projectId: string | null,
): EnrichedSelectionChip[] {
  if (chips.length === 0 || !projectId) return [];
  const shotIds = new Set<string>();
  const assetIds = new Set<string>();
  const takeIds = new Set<string>();
  const canvasNodeIds: string[] = [];
  for (const c of chips) {
    if (c.entityType === 'shot') shotIds.add(c.entityId);
    else if (c.entityType === 'asset') assetIds.add(c.entityId);
    else if (c.entityType === 'take') takeIds.add(c.entityId);
    else if (c.entityType === 'canvas_node') canvasNodeIds.push(c.entityId);
  }

  const nodeMap = new Map<string, typeof canvasNodes.$inferSelect>();
  const freeformNodeIds: string[] = [];
  if (canvasNodeIds.length > 0) {
    for (const n of db
      .select()
      .from(canvasNodes)
      .where(and(inArray(canvasNodes.id, canvasNodeIds), eq(canvasNodes.projectId, projectId)))
      .all()) {
      nodeMap.set(n.id, n);
      if (n.nodeKind === 'freeform') freeformNodeIds.push(n.id);
      else if (n.refEntityType === 'shot' && n.refEntityId) shotIds.add(n.refEntityId);
      else if (n.refEntityType === 'asset' && n.refEntityId) assetIds.add(n.refEntityId);
    }
  }

  const shotMap = new Map<string, typeof shots.$inferSelect>();
  if (shotIds.size > 0) {
    for (const r of db
      .select({ shot: shots })
      .from(shots)
      .innerJoin(episodes, eq(shots.episodeId, episodes.id))
      .where(and(inArray(shots.id, Array.from(shotIds)), eq(episodes.projectId, projectId)))
      .all()) {
      shotMap.set(r.shot.id, r.shot);
      if (r.shot.activeImageTakeId) takeIds.add(r.shot.activeImageTakeId);
      if (r.shot.activeVideoTakeId) takeIds.add(r.shot.activeVideoTakeId);
    }
  }
  const assetMediaMap = new Map(
    assetIds.size > 0
      ? db
          .select()
          .from(assets)
          .where(and(inArray(assets.id, Array.from(assetIds)), eq(assets.projectId, projectId)))
          .all()
          .map((a) => [a.id, a.identityPortraitMediaId])
      : [],
  );
  const takeMediaMap = new Map(
    takeIds.size > 0
      ? db.select().from(takes).where(inArray(takes.id, Array.from(takeIds))).all().map((t) => [t.id, t.mediaFileId])
      : [],
  );
  const freeformMediaMap = new Map<string, string>();
  if (freeformNodeIds.length > 0) {
    for (const t of db
      .select()
      .from(takes)
      .where(inArray(takes.ownerId, freeformNodeIds))
      .orderBy(desc(takes.versionNo))
      .all()) {
      if (!freeformMediaMap.has(t.ownerId)) freeformMediaMap.set(t.ownerId, t.mediaFileId);
    }
  }

  const resolveShot = (id: string): { mediaFileId: string | null; videoMediaFileId?: string } => {
    const s = shotMap.get(id);
    if (!s) return { mediaFileId: null };
    const img = s.activeImageTakeId ? (takeMediaMap.get(s.activeImageTakeId) ?? null) : null;
    const vid = s.activeVideoTakeId ? (takeMediaMap.get(s.activeVideoTakeId) ?? null) : null;
    const primary = img ?? vid;
    return vid && vid !== primary ? { mediaFileId: primary, videoMediaFileId: vid } : { mediaFileId: primary };
  };

  return chips.map((c) => {
    if (c.entityType === 'shot') return { ...c, ...resolveShot(c.entityId) };
    if (c.entityType === 'asset') return { ...c, mediaFileId: assetMediaMap.get(c.entityId) ?? null };
    if (c.entityType === 'take') return { ...c, mediaFileId: takeMediaMap.get(c.entityId) ?? null };
    if (c.entityType === 'canvas_node') {
      const n = nodeMap.get(c.entityId);
      if (n?.nodeKind === 'freeform') return { ...c, mediaFileId: freeformMediaMap.get(n.id) ?? null };
      if (n?.refEntityType === 'shot' && n.refEntityId) return { ...c, ...resolveShot(n.refEntityId) };
      if (n?.refEntityType === 'asset' && n.refEntityId) return { ...c, mediaFileId: assetMediaMap.get(n.refEntityId) ?? null };
    }
    return { ...c, mediaFileId: null };
  });
}

function summarizeBeaconView(beacon: ClientUiBeacon | null) {
  if (!beacon) return null;
  const pipelineStage = beacon.surface === 'pipeline' ? beacon.activeIds.pipelineStage : null;
  return {
    surface: beacon.surface,
    ...(beacon.surface === 'pipeline' ? { pipelineStage } : {}),
    activeTab: beacon.activeTab ?? null,
    activeModal: beacon.activeModal ?? null,
    viewPath: formatWorkspaceViewPath(beacon.surface, pipelineStage, beacon.activeTab ?? null),
    formSummary: beacon.formSummary ?? null,
    pageContextSummary: beacon.pageContextSummary ?? null,
    workspaceId: beacon.workspace?.workspaceId ?? null,
    seq: beacon.workspace?.seq ?? null,
    focus: beacon.workspace?.focus ?? null,
  };
}

/** 构建读取当前前端来源窗口实时状态信标与全站导航字典的只读感知工具（原生支持全局与项目双作用域） */
export function buildDirectorUiInspectTool(deps: UiInspectToolDeps): EngineTool {
  const sessionScope: DirectorScope =
    deps.scope ?? (deps.projectId ? { scope: 'project', projectId: deps.projectId } : { scope: 'global', projectId: null });

  return {
    name: 'inspect_current_ui',
    label: '读取当前界面实时状态',
    description:
      '返回本轮来源窗口的最新界面实时快照（连接态、在线态、真实视图/子标签/弹窗、表单与页面摘要、近期报错、脏草稿锁、3 秒编辑锁与框选实体）及全站导航字典。',
    safetyClass: 'read_only',
    executionMode: 'parallel',
    parameters: { type: 'object', properties: {} },
    execute: async () => {
      const turnCtx = deps.getTurnContext?.() ?? null;
      const winState = deps.uiCache.getWindowState({
        sessionId: deps.sessionId,
        projectId: deps.projectId,
        clientInstanceId: turnCtx?.clientInstanceId ?? null,
      });

      const currentBeacon = winState.beacon;
      const startedBeacon = turnCtx?.startedBeacon ?? null;

      // 若来源窗口已跨项目/离开原作用域，绝不返回他项目内容，明确提示已离开
      if (currentBeacon && !validateBeaconForSessionScope(sessionScope, currentBeacon).ok) {
        const leftPayload = {
          connected: true,
          online: winState.online,
          lastSeenAgoMs: winState.lastSeenAgoMs,
          scopeChanged: true,
          message: '来源窗口已切换至其他项目或工作区，当前会话仅保留提问时的快照上下文，不能读取目标工作区数据。',
          atTurnStart: summarizeBeaconView(startedBeacon),
          current: null,
        };
        return {
          content: [{ type: 'text', text: JSON.stringify(leftPayload) }],
          compactSummary: '[已老化界面状态] 来源窗口已切换至其他作用域（scopeChanged=true）。',
        };
      }

      const activeBeacon = currentBeacon ?? startedBeacon;
      const surface = activeBeacon?.surface ?? null;
      const pipelineStage = surface === 'pipeline' ? (activeBeacon?.activeIds.pipelineStage ?? null) : null;
      const activeTab = activeBeacon?.activeTab ?? null;
      const activeModal = activeBeacon?.activeModal ?? null;
      const dirtyEntityIds = activeBeacon?.dirtyEntityIds ?? [];
      const selectionChips = enrichSelectionChipsWithMedia(
        deps.db,
        buildSelectionChips(deps.db, activeBeacon, deps.projectId),
        deps.projectId,
      );
      const viewPath = surface ? formatWorkspaceViewPath(surface, pipelineStage, activeTab) : null;

      const userActivity = activeBeacon
        ? {
            isEditingLocked:
              activeBeacon.userActivity.isComposingOrTyping ||
              activeBeacon.userActivity.lastInteractionAgoMs < USER_ACTIVITY_LOCK_MS,
            isComposingOrTyping: activeBeacon.userActivity.isComposingOrTyping,
            lastInteractionAgoMs: activeBeacon.userActivity.lastInteractionAgoMs,
            followDirectorEnabled: activeBeacon.userActivity.followDirectorEnabled,
          }
        : null;

      const startedView = summarizeBeaconView(startedBeacon);
      const currentView = summarizeBeaconView(currentBeacon);
      const pageChangedSinceTurnStart = Boolean(
        startedView && currentView && (startedView.viewPath !== currentView.viewPath || startedView.workspaceId !== currentView.workspaceId),
      );

      const payload = {
        connected: Boolean(activeBeacon),
        online: winState.online,
        lastSeenAgoMs: winState.lastSeenAgoMs,
        clientInstanceId: winState.clientInstanceId ?? turnCtx?.clientInstanceId ?? null,
        scope: sessionScope.scope,
        surface,
        ...(surface === 'pipeline' ? { pipelineStage } : {}),
        activeTab,
        activeModal,
        viewPath,
        formSummary: activeBeacon?.formSummary ?? null,
        pageContextSummary: activeBeacon?.pageContextSummary ?? null,
        focus: activeBeacon?.workspace?.focus ?? null,
        recentClientError: activeBeacon?.recentClientError ?? null,
        dirtyEntityIds,
        userActivity,
        selectionChips,
        ...(pageChangedSinceTurnStart ? { pageChangedSinceTurnStart: true, atTurnStart: startedView, current: currentView } : {}),
        navigationDictionary: {
          surfaces: UiSurfaceSchema.options,
          pipelineStages: PipelineStageSchema.options,
          canvasTabs: CanvasTabSchema.options,
          settingsSections: SETTINGS_SECTION_META,
          globalModals: GLOBAL_MODAL_LABELS,
        },
      };

      const compactSummary = activeBeacon
        ? `[已老化界面状态] 视图=${viewPath}${winState.online ? '' : '(已离线)'}${activeModal ? `，弹窗=${activeModal}` : ''}，框选=${selectionChips.length}项，脏草稿=${dirtyEntityIds.length}项。`
        : '[已老化界面状态] 尚未收到前端界面信标（connected=false）。';
      return { content: [{ type: 'text', text: JSON.stringify(payload) }], compactSummary };
    },
  };
}
