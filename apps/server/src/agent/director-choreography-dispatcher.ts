import {
  CanvasTabSchema,
  DIRECTOR_FORM_TARGET_ROUTES,
  DirectorChoreographyEventSchema,
  DirectorControlKeySchema,
  DirectorFormTargetSchema,
  GLOBAL_MODAL_LABELS,
  GlobalModalIdSchema,
  PipelineStageSchema,
  SETTINGS_SECTIONS,
  SETTINGS_SECTION_META,
  UiSurfaceSchema,
  isSettingsSection,
  type DirectorChoreographyAck,
  type DirectorChoreographyEvent,
  type DirectorFormTarget,
  type PipelineStage,
  type UiSurface,
} from '@cutdesk/shared';
import { resolveDirectorEpisodeId } from './director-read-tools.js';
import type { DirectorToolBuildDeps } from './director-tools.js';
import type { DirectorTurnContext } from './director-ui-inspect-tool.js';
import type { EngineToolResult } from './pi-adapter/session-port.js';
import { formatWorkspaceViewPath } from './state-diff-render.js';

export type ChoreographyDispatcherDeps = Pick<
  DirectorToolBuildDeps,
  'sessionId' | 'sseHub' | 'uiCache' | 'choreographyAckBus'
> & {
  projectId: string | null;
  getTurnContext?: () => DirectorTurnContext | null;
};

export const SETTINGS_SECTIONS_GUIDE = SETTINGS_SECTIONS.map(
  (s) => `${s}（${SETTINGS_SECTION_META[s].label}）`,
).join('、');
export const GLOBAL_MODALS_GUIDE = GlobalModalIdSchema.options
  .map((id) => `${id}（${GLOBAL_MODAL_LABELS[id]}）`)
  .join('、');
export const CANVAS_TABS_GUIDE = CanvasTabSchema.options.join(' | ');
export const CONTROL_KEYS_GUIDE = DirectorControlKeySchema.options.join(' | ');

export interface ChoreographyDispatchOutcome {
  ack: DirectorChoreographyAck | null;
  waitMode: 'no_subscribers' | 'received' | 'timeout';
}

export function readTrimmedText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function rejectChoreography(text: string, details?: Record<string, unknown>): EngineToolResult {
  return { isError: true, content: [{ type: 'text', text }], ...(details ? { details } : {}) };
}

/** 统一校验协同编排目标枚举（设置分区、画布页签、全局弹窗与受控控件） */
export function validateChoreographyTarget(params: {
  surface?: string;
  pipelineStage?: string;
  tab?: string;
  modalId?: unknown;
  controlKey?: unknown;
}): string | null {
  if (params.surface && !UiSurfaceSchema.safeParse(params.surface).success) {
    return `编排被拒绝：非法页面 "${params.surface}"。`;
  }
  if (params.pipelineStage && !PipelineStageSchema.safeParse(params.pipelineStage).success) {
    return `编排被拒绝：非法流水线阶段 "${params.pipelineStage}"。`;
  }
  if (params.surface === 'settings' && params.tab !== undefined && !isSettingsSection(params.tab)) {
    return `编排被拒绝：设置中心不存在 "${params.tab}" 分区。合法的 6 个设置分区为：${SETTINGS_SECTIONS_GUIDE}。如需打开 Google Colab 云端算力中枢，请传 modalId="colab_compute"（勿用设置页 tab）。`;
  }
  if ((params.surface === 'canvas' || params.surface === 'split_dual') && params.tab !== undefined && !CanvasTabSchema.safeParse(params.tab).success) {
    return `编排被拒绝：无限画布不存在 "${params.tab}" 标签页。合法画布标签页为：${CANVAS_TABS_GUIDE}。`;
  }
  if (params.modalId !== undefined && params.modalId !== null && params.modalId !== '' && !GlobalModalIdSchema.safeParse(params.modalId).success) {
    return `编排被拒绝：非法全局弹窗标识 "${String(params.modalId)}"。合法弹窗/抽屉为：${GLOBAL_MODALS_GUIDE}。`;
  }
  if (params.controlKey !== undefined && params.controlKey !== null && params.controlKey !== '' && !DirectorControlKeySchema.safeParse(params.controlKey).success) {
    return `编排被拒绝：非法控件标识 "${String(params.controlKey)}"。合法受控控件为：${CONTROL_KEYS_GUIDE}。`;
  }
  return null;
}

/** 格式化前端回执上报的真实界面渲染位置 */
export function describeActualUiState(state: DirectorChoreographyAck['actualState']): string {
  const viewPath = formatWorkspaceViewPath(state.surface, state.pipelineStage, state.activeTab);
  const sectionLabel =
    state.surface === 'settings' && state.activeTab && isSettingsSection(state.activeTab)
      ? `（${SETTINGS_SECTION_META[state.activeTab].label}）`
      : '';
  const modalPart = state.activeModal
    ? `，弹窗：${state.activeModal}（${GLOBAL_MODAL_LABELS[state.activeModal]}）`
    : '';
  return `${viewPath}${sectionLabel}${modalPart}`;
}

/** 统一创建 actionId、先注册带会话/项目/窗口归属的 ACK 等待再发布 SSE 编排事件 */
export async function dispatchChoreographyWithAck(
  deps: ChoreographyDispatcherDeps,
  draft: Omit<DirectorChoreographyEvent, 'actionId'> & { actionId?: string },
  signal?: AbortSignal,
): Promise<{ choreography: DirectorChoreographyEvent; outcome: ChoreographyDispatchOutcome }> {
  const actionId = draft.actionId ?? deps.choreographyAckBus?.createActionId();
  const choreography = DirectorChoreographyEventSchema.parse({
    ...draft,
    ...(actionId ? { actionId } : {}),
  });

  const turnCtx = deps.getTurnContext?.() ?? null;
  const targetClientInstanceId = turnCtx?.clientInstanceId ?? undefined;
  const targetWorkspaceId = turnCtx?.workspaceId ?? undefined;
  const targetProjectId = choreography.projectId ?? deps.projectId ?? undefined;
  const sessionScope: 'global' | 'project' = deps.projectId ? 'project' : 'global';

  const mayChangeWorkspace = choreography.action === 'navigate' || Boolean(choreography.surface);
  const shouldWait = Boolean(
    choreography.actionId &&
      deps.choreographyAckBus &&
      deps.sseHub.hasSubscribers(targetProjectId, targetClientInstanceId),
  );
  const pending = shouldWait
    ? deps.choreographyAckBus!.waitForAck(choreography.actionId!, {
        sessionId: deps.sessionId,
        ...(targetProjectId ? { projectId: targetProjectId } : {}),
        ...(targetClientInstanceId ? { clientInstanceId: targetClientInstanceId } : {}),
        // 跨页面/跨作用域导航会合法推进前端 workspaceId，此时按 actionId + sessionId + clientInstanceId 强绑定即可
        ...(!mayChangeWorkspace && targetWorkspaceId ? { workspaceId: targetWorkspaceId } : {}),
        signal,
      })
    : null;

  deps.sseHub.publish(
    {
      type: 'director.choreography',
      sessionId: deps.sessionId,
      ...(targetClientInstanceId ? { targetClientInstanceId } : {}),
      ...(targetWorkspaceId ? { targetWorkspaceId } : {}),
      choreography,
    },
    targetProjectId,
    { sessionScope, ...(targetClientInstanceId ? { targetClientInstanceId } : {}) },
  );

  if (!pending) {
    return { choreography, outcome: { ack: null, waitMode: 'no_subscribers' } };
  }
  const ack = await pending;
  return { choreography, outcome: { ack, waitMode: ack ? 'received' : 'timeout' } };
}

/** 基于真实前端 ACK 回执构造诚实结果，禁止在未确认时假称界面已切换 */
export function formatChoreographyAckResult(
  summary: string,
  choreography: DirectorChoreographyEvent,
  outcome: ChoreographyDispatchOutcome,
  extra?: Record<string, unknown>,
): EngineToolResult {
  const details = { choreography, ...extra, ack: outcome.ack, ackWaitMode: outcome.waitMode };
  if (outcome.waitMode === 'no_subscribers') {
    return {
      content: [{ type: 'text', text: `${summary}；当前无活跃前端 SSE 连接，未收到前端落位确认，请勿假定界面已切换。` }],
      details,
    };
  }
  const { ack } = outcome;
  if (!ack || ack.status === 'timeout') {
    return {
      content: [{ type: 'text', text: `${summary}；等待 1.5 秒未收到前端确认回执（timeout），请勿宣称已完成切换。` }],
      details,
    };
  }
  const actual = describeActualUiState(ack.actualState);
  const note = ack.message ? `（${ack.message}）` : '';
  if (ack.status === 'applied') {
    return { content: [{ type: 'text', text: `${summary}；前端已真实执行并确认落位至 ${actual}${note}。` }], details };
  }
  if (ack.status === 'queued_by_user_lock') {
    return {
      content: [{
        type: 'text',
        text: `${summary}；前端检测到用户近 3 秒正在编辑或已关闭跟随，已暂存到页面顶部确认条（已暂存顶部待确认条，尚未切换），当前停留在 ${actual}${note}。`,
      }],
      details,
    };
  }
  if (ack.status === 'dirty_blocked') {
    return {
      content: [{
        type: 'text',
        text: `${summary}；目标表单或实体存在未保存手稿，前端已拦截以防覆盖（dirty_blocked${note}），当前停留在 ${actual}。`,
      }],
      details,
    };
  }
  if (ack.status === 'invalid_target') {
    return {
      isError: true,
      content: [{
        type: 'text',
        text: `${summary}；前端校验目标无效，未能执行（invalid_target${note}），当前停留在 ${actual}。`,
      }],
      details,
    };
  }
  return {
    content: [{
      type: 'text',
      text: `${summary}；目标页面控件或表单尚未挂载（not_mounted${note}），当前停留在 ${actual}。`,
    }],
    details,
  };
}

/** 统一表单预填校验、脏锁检测、路由推导与编排分发（支持项目与全局表单白名单） */
export async function executeFormPrefillChoreography(
  deps: ChoreographyDispatcherDeps & { db?: DirectorToolBuildDeps['db'] },
  params: Record<string, unknown>,
  signal?: AbortSignal,
  allowedTargets?: ReadonlySet<DirectorFormTarget>,
): Promise<EngineToolResult> {
  const targetCheck = DirectorFormTargetSchema.safeParse(params['formTarget']);
  if (!targetCheck.success) {
    return rejectChoreography(`预填被拒绝：非法表单目标 "${String(params['formTarget'] ?? '')}"。`);
  }
  const formTarget: DirectorFormTarget = targetCheck.data;
  if (allowedTargets && !allowedTargets.has(formTarget)) {
    return rejectChoreography(`当前全局模式仅支持预填全局/工坊表单（${Array.from(allowedTargets).join('、')}），修改剧目内部表单请先选择或创建项目。`);
  }
  const rawFields = params['formFields'];
  if (!rawFields || typeof rawFields !== 'object' || Array.isArray(rawFields)) {
    return rejectChoreography('预填被拒绝：formFields 必须为 JSON 键值对象。');
  }
  const route = DIRECTOR_FORM_TARGET_ROUTES[formTarget];
  const surface = (readTrimmedText(params['surface']) ?? route.surface) as UiSurface;
  const pipelineStage = (readTrimmedText(params['pipelineStage']) ?? route.pipelineStage) as PipelineStage | undefined;
  const tab = readTrimmedText(params['tab']);
  const validationErr = validateChoreographyTarget({ surface, pipelineStage, tab });
  if (validationErr) return rejectChoreography(validationErr, { rejected: true });

  const formFields = rawFields as Record<string, unknown>;
  const entityId = readTrimmedText(params['entityId']);
  const isDirtyProtected = Boolean(
    entityId &&
      deps.uiCache
        .getDirtyEntityIds({
          sessionId: deps.sessionId,
          projectId: deps.projectId,
          clientInstanceId: deps.getTurnContext?.()?.clientInstanceId ?? null,
        })
        .includes(entityId),
  );
  const episodeId = deps.projectId && deps.db
    ? (readTrimmedText(params['episodeId']) ?? resolveDirectorEpisodeId(deps as DirectorToolBuildDeps) ?? undefined)
    : undefined;

  const { choreography, outcome } = await dispatchChoreographyWithAck(
    deps,
    {
      action: 'fill_form',
      surface,
      ...(deps.projectId ? { projectId: deps.projectId } : {}),
      ...(episodeId ? { episodeId } : {}),
      ...(pipelineStage ? { pipelineStage } : {}),
      ...(tab ? { tab } : {}),
      ...(entityId ? { entityId } : {}),
      label: readTrimmedText(params['label']) ?? `预填${route.label}`,
      formTarget,
      formFields,
      respectUserActivityLock: typeof params['respectUserActivityLock'] === 'boolean' ? params['respectUserActivityLock'] : true,
    },
    signal,
  );
  const fieldNames = Object.keys(formFields).join(', ') || '空';
  const dirtyNote = isDirtyProtected ? '（检测到目标实体存在未保存手稿，前端将触发防覆盖保护）' : '';
  const summary = `已向「${route.label}」（${formTarget}）推送表单预填（字段：${fieldNames}）${dirtyNote}`;
  return formatChoreographyAckResult(summary, choreography, outcome, { isDirtyProtected });
}
