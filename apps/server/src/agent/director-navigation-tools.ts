import {
  CanvasTabSchema,
  DirectorControlKeySchema,
  DirectorFormTargetSchema,
  GLOBAL_MODAL_LABELS,
  GlobalModalIdSchema,
  PipelineStageSchema,
  SETTINGS_SECTIONS,
  UiSurfaceSchema,
  isSettingsSection,
  type DirectorControlKey,
  type GlobalModalId,
  type PipelineStage,
  type UiSurface,
} from '@cutdesk/shared';
import {
  CONTROL_KEYS_GUIDE,
  GLOBAL_MODALS_GUIDE,
  SETTINGS_SECTIONS_GUIDE,
  dispatchChoreographyWithAck,
  executeFormPrefillChoreography,
  formatChoreographyAckResult,
  readTrimmedText,
  rejectChoreography,
  validateChoreographyTarget,
} from './director-choreography-dispatcher.js';
import { resolveDirectorEpisodeId } from './director-read-tools.js';
import type { DirectorToolBuildDeps } from './director-tools.js';
import type { EngineTool } from './pi-adapter/session-port.js';
import { formatWorkspaceViewPath } from './state-diff-render.js';

const FOCUS_ENTITY_TYPES = ['shot', 'asset', 'canvas_node', 'episode'] as const;

/** 构建高内聚、强枚举、带真实前端 ACK 闭环的总导演导航与协同填表工具三剑客 */
export function buildDirectorNavigationTools(deps: DirectorToolBuildDeps): EngineTool[] {
  const navigateUi: EngineTool = {
    name: 'navigate_ui',
    label: '切换页面或弹窗视图',
    description:
      '【首选导航与控件协同工具】精准切换页面（surface）、流水线阶段（pipelineStage）、设置中心 6 大分区（settingsSection）、画布页签（canvasTab）、唤起/关闭全局弹窗（modalId/modalAction）、调节受控视图控件（controlKey/controlValue）或刷新视图（refreshView），遵守 3 秒编辑退让并返回前端真实 ACK。',
    safetyClass: 'read_only',
    executionMode: 'sequential',
    parameters: {
      type: 'object',
      properties: {
        surface: { type: 'string', enum: [...UiSurfaceSchema.options] },
        pipelineStage: { type: 'string', enum: [...PipelineStageSchema.options] },
        settingsSection: { type: 'string', enum: [...SETTINGS_SECTIONS], description: `设置 6 大分区：${SETTINGS_SECTIONS_GUIDE}` },
        canvasTab: { type: 'string', enum: [...CanvasTabSchema.options] },
        modalId: { type: 'string', enum: [...GlobalModalIdSchema.options], description: `全局弹窗：${GLOBAL_MODALS_GUIDE}` },
        modalAction: { type: 'string', enum: ['open', 'close'], description: '默认 open；传 close 关闭弹窗' },
        controlKey: {
          type: 'string',
          enum: [...DirectorControlKeySchema.options],
          description: `受控视图控件标识（${CONTROL_KEYS_GUIDE}）`,
        },
        controlValue: { description: '受控控件目标值（与 controlKey 搭配使用）' },
        refreshView: { type: 'boolean', description: '设为 true 时刷新目标工作台视图（可单独传或随导航/控件附带）' },
        projectId: { type: 'string' },
        episodeId: { type: 'string' },
        label: { type: 'string' },
        respectUserActivityLock: { type: 'boolean' },
      },
    },
    execute: async (_callId, params, signal) => {
      const rawSurface = readTrimmedText(params['surface']);
      const rawStage = readTrimmedText(params['pipelineStage']);
      const rawSettings = readTrimmedText(params['settingsSection']);
      const rawCanvasTab = readTrimmedText(params['canvasTab']);
      const rawModalId = readTrimmedText(params['modalId']);
      const rawControlKey = readTrimmedText(params['controlKey']);
      const modalAction = params['modalAction'] === 'close' ? 'close' : 'open';
      const refreshView = params['refreshView'] === true;

      if (rawSettings && !isSettingsSection(rawSettings)) {
        return rejectChoreography(
          `导航被拒绝：设置中心不存在 "${rawSettings}" 分区，合法分区为：${SETTINGS_SECTIONS_GUIDE}。打开 Colab 请用 modalId="colab_compute"。`,
          { validSettingsSections: SETTINGS_SECTIONS },
        );
      }
      if (rawCanvasTab && !CanvasTabSchema.safeParse(rawCanvasTab).success) {
        return rejectChoreography(`导航被拒绝：非法画布页签 "${rawCanvasTab}"。`);
      }
      if (rawSettings && rawSurface && rawSurface !== 'settings') {
        return rejectChoreography('导航被拒绝：settingsSection 仅适用于 settings 页面。');
      }
      if (rawCanvasTab && rawSurface && rawSurface !== 'canvas' && rawSurface !== 'split_dual') {
        return rejectChoreography('导航被拒绝：canvasTab 仅适用于 canvas 或 split_dual 页面。');
      }

      const surface = (rawSurface ?? (rawSettings ? 'settings' : rawCanvasTab ? 'canvas' : rawStage ? 'pipeline' : undefined)) as UiSurface | undefined;
      const tab = rawSettings ?? rawCanvasTab;
      const targetErr = validateChoreographyTarget({
        surface,
        pipelineStage: rawStage,
        tab,
        modalId: rawModalId,
        controlKey: rawControlKey,
      });
      if (targetErr) return rejectChoreography(targetErr, { validSettingsSections: SETTINGS_SECTIONS });

      const requestedPid = readTrimmedText(params['projectId']);
      if (requestedPid && requestedPid !== deps.projectId) {
        return rejectChoreography(`导航被拒绝：当前会话归属剧目 "${deps.projectId}"，禁止越界导航至其他剧目 "${requestedPid}"。`);
      }
      const projectId = deps.projectId;
      const episodeId = readTrimmedText(params['episodeId']);
      const label = readTrimmedText(params['label']);
      const respectLock = typeof params['respectUserActivityLock'] === 'boolean' ? params['respectUserActivityLock'] : true;
      const base = { projectId, ...(label ? { label } : {}), respectUserActivityLock: respectLock };

      if (modalAction === 'close') {
        const { choreography, outcome } = await dispatchChoreographyWithAck(
          deps,
          {
            ...base,
            action: 'set_control',
            controlKey: 'close_modal',
            controlValue: rawModalId ?? 'all',
            ...(rawModalId ? { modalId: rawModalId as GlobalModalId } : {}),
          },
          signal,
        );
        const modalText = rawModalId ? GLOBAL_MODAL_LABELS[rawModalId as GlobalModalId] : '全部全局弹窗';
        return formatChoreographyAckResult(`已下发关闭「${modalText}」指令`, choreography, outcome);
      }

      if (rawControlKey) {
        const resolvedControlValue =
          params['controlValue'] !== undefined
            ? params['controlValue']
            : rawControlKey === 'open_modal' && rawModalId
              ? rawModalId
              : rawControlKey === 'close_modal'
                ? (rawModalId ?? 'all')
                : undefined;
        const { choreography, outcome } = await dispatchChoreographyWithAck(
          deps,
          {
            ...base,
            action: 'set_control',
            controlKey: rawControlKey as DirectorControlKey,
            ...(resolvedControlValue !== undefined ? { controlValue: resolvedControlValue } : {}),
            ...(surface ? { surface } : {}),
            ...(rawStage ? { pipelineStage: rawStage as PipelineStage } : {}),
            ...(tab ? { tab } : {}),
            ...(rawModalId ? { modalId: rawModalId as GlobalModalId } : {}),
            ...(episodeId ? { episodeId } : {}),
            ...(refreshView ? { autoRefresh: true } : {}),
          },
          signal,
        );
        return formatChoreographyAckResult(
          `已下发控件调节指令（controlKey=${rawControlKey}${resolvedControlValue !== undefined ? `, value=${String(resolvedControlValue)}` : ''}）`,
          choreography,
          outcome,
        );
      }

      if (!surface && !rawModalId && refreshView) {
        const { choreography, outcome } = await dispatchChoreographyWithAck(
          deps,
          {
            ...base,
            action: 'refresh_view',
            autoRefresh: true,
            ...(episodeId ? { episodeId } : {}),
          },
          signal,
        );
        return formatChoreographyAckResult('已下发刷新当前工作台视图指令', choreography, outcome);
      }

      if (!surface && !rawModalId) {
        return rejectChoreography('导航被拒绝：请至少提供 surface、pipelineStage、settingsSection、canvasTab、modalId、controlKey 或 refreshView 之一。');
      }

      const { choreography, outcome } = await dispatchChoreographyWithAck(
        deps,
        !surface && rawModalId
          ? {
              ...base,
              action: 'set_control',
              controlKey: 'open_modal',
              modalId: rawModalId as GlobalModalId,
              controlValue: rawModalId,
              ...(refreshView ? { autoRefresh: true } : {}),
            }
          : {
              ...base,
              action: 'navigate',
              surface,
              ...(rawStage ? { pipelineStage: rawStage as PipelineStage } : {}),
              ...(tab ? { tab } : {}),
              ...(rawModalId ? { modalId: rawModalId as GlobalModalId } : {}),
              ...(episodeId ? { episodeId } : {}),
              ...(refreshView ? { autoRefresh: true } : {}),
            },
        signal,
      );
      const targetDesc = surface
        ? formatWorkspaceViewPath(surface, (rawStage as PipelineStage | undefined) ?? null, tab ?? null)
        : `弹窗 ${rawModalId}`;
      return formatChoreographyAckResult(
        `已下发导航指令（目标=${targetDesc}${surface && rawModalId ? `，附开弹窗=${rawModalId}` : ''}${refreshView ? '，附刷新视图' : ''}）`,
        choreography,
        outcome,
      );
    },
  };

  const focusStudioEntity: EngineTool = {
    name: 'focus_studio_entity',
    label: '聚焦分镜/资产或画布节点',
    description:
      '【首选聚焦工具】精准定位并高亮聚焦 shot/asset/canvas_node/episode，自动切至对应阶段，可选 openInspector 与 refreshView，返回前端真实 ACK。',
    safetyClass: 'read_only',
    executionMode: 'sequential',
    parameters: {
      type: 'object',
      properties: {
        entityType: { type: 'string', enum: [...FOCUS_ENTITY_TYPES] },
        entityId: { type: 'string', description: '目标实体 ID（sht_/ast_/cnd_/ep_ 开头）' },
        pipelineStage: { type: 'string', enum: [...PipelineStageSchema.options] },
        openInspector: { type: 'boolean', description: '聚焦分镜时是否打开检视器，默认 true' },
        refreshView: { type: 'boolean', description: '聚焦后是否刷新视图数据，默认 false' },
        episodeId: { type: 'string' },
        label: { type: 'string' },
        respectUserActivityLock: { type: 'boolean' },
      },
      required: ['entityType', 'entityId'],
    },
    execute: async (_callId, params, signal) => {
      const entityType = readTrimmedText(params['entityType']);
      const entityId = readTrimmedText(params['entityId']);
      if (!entityType || !(FOCUS_ENTITY_TYPES as readonly string[]).includes(entityType)) {
        return rejectChoreography(`聚焦被拒绝：非法实体类型 "${entityType ?? ''}"。`);
      }
      if (!entityId) return rejectChoreography('聚焦被拒绝：必须提供非空 entityId。');
      const rawStage = readTrimmedText(params['pipelineStage']);
      if (rawStage && !PipelineStageSchema.safeParse(rawStage).success) {
        return rejectChoreography(`聚焦被拒绝：非法流水线阶段 "${rawStage}"。`);
      }

      const mapped = entityType === 'shot'
        ? { action: (params['openInspector'] === false ? 'focus_shot' : 'open_inspector') as 'focus_shot' | 'open_inspector', surface: 'pipeline' as const, pipelineStage: 'storyboard' as const }
        : entityType === 'asset'
          ? { action: 'focus_asset' as const, surface: 'pipeline' as const, pipelineStage: 'assets' as const }
          : entityType === 'canvas_node'
            ? { action: 'focus_canvas_node' as const, surface: 'canvas' as const }
            : { action: 'navigate' as const, surface: 'pipeline' as const, pipelineStage: (rawStage as PipelineStage | undefined) ?? 'storyboard' };
      const episodeId = entityType === 'episode' ? entityId : (readTrimmedText(params['episodeId']) ?? resolveDirectorEpisodeId(deps) ?? undefined);
      const { choreography, outcome } = await dispatchChoreographyWithAck(
        deps,
        {
          ...mapped,
          projectId: deps.projectId,
          ...(episodeId ? { episodeId } : {}),
          entityType: entityType as 'shot' | 'asset' | 'canvas_node' | 'episode',
          entityId,
          ...(params['refreshView'] === true ? { autoRefresh: true } : {}),
          ...(readTrimmedText(params['label']) ? { label: readTrimmedText(params['label']) } : {}),
          respectUserActivityLock: typeof params['respectUserActivityLock'] === 'boolean' ? params['respectUserActivityLock'] : true,
        },
        signal,
      );
      return formatChoreographyAckResult(`已下发聚焦 ${entityType}(${entityId}) 指令`, choreography, outcome);
    },
  };

  const prefillForm: EngineTool = {
    name: 'prefill_form',
    label: '安全预填界面表单草稿',
    description:
      '【首选填表工具】按强类型表单目标安全预填界面草稿（formTarget + formFields + entityId?），自动检测未保存手稿脏锁并等待前端真实 ACK。',
    safetyClass: 'read_only',
    executionMode: 'sequential',
    parameters: {
      type: 'object',
      properties: {
        formTarget: { type: 'string', enum: [...DirectorFormTargetSchema.options] },
        formFields: { type: 'object', description: '待安全预填的字段键值表' },
        surface: { type: 'string', enum: [...UiSurfaceSchema.options] },
        pipelineStage: { type: 'string', enum: [...PipelineStageSchema.options] },
        tab: { type: 'string' },
        entityId: { type: 'string', description: '可选目标实体 ID（用于脏手稿锁精确检测）' },
        episodeId: { type: 'string' },
        label: { type: 'string' },
        respectUserActivityLock: { type: 'boolean' },
      },
      required: ['formTarget', 'formFields'],
    },
    execute: async (_callId, params, signal) => executeFormPrefillChoreography(deps, params, signal),
  };

  return [navigateUi, focusStudioEntity, prefillForm];
}
