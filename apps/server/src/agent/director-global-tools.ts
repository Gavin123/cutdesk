import type { SafeHttpClientPort } from '@cutdesk/providers';
import {
  DirectorControlKeySchema,
  GLOBAL_MODAL_LABELS,
  GlobalModalIdSchema,
  SETTINGS_SECTIONS,
  isSettingsSection,
  type DirectorControlKey,
  type DirectorFormTarget,
  type GlobalModalId,
  type UiSurface,
} from '@cutdesk/shared';
import { desc, eq } from 'drizzle-orm';
import type { CutDeskDb } from '../db/client.js';
import { modalityDefaults, projects } from '../db/schema/foundation.js';
import type { SseHub } from '../engine/sse-hub.js';
import type { MediaIngestService } from '../media/ingest.js';
import type { ChoreographyAckBus } from './choreography-ack-bus.js';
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
import { buildDirectorBuiltinMcpTools } from './director-builtin-mcp-tools.js';
import { buildDirectorInteractiveTools } from './director-interactive-tools.js';
import { buildInspectSystemConfigTool } from './director-settings-tools.js';
import { buildListSkillsAndMarketplaceTool } from './director-skill-market-tools.js';
import { buildDirectorUiInspectTool, type DirectorTurnContext } from './director-ui-inspect-tool.js';
import { buildDirectorWorkspaceTextTools } from './director-workspace-text-tools.js';
import type { DirectorRuntimeHandle, EngineTool } from './pi-adapter/session-port.js';
import type { SessionUiStateCache } from './session-ui-cache.js';
import type { SkillRuntime } from './skill-runtime.js';
import { formatWorkspaceViewPath } from './state-diff-render.js';
import type { PiTaskRunner } from './task-runner.js';
import type { WorkspaceSnapshotCache } from './workspace-snapshot-cache.js';

const GLOBAL_ALLOWED_SURFACES: ReadonlySet<UiSurface> = new Set([
  'projects',
  'writer',
  'viral',
  'settings',
  'marketplace',
]);

const GLOBAL_ALLOWED_FORM_TARGETS: ReadonlySet<DirectorFormTarget> = new Set([
  'create_project',
  'writer_idea',
  'writer_script_patch',
  'viral_input',
]);

const GLOBAL_ALLOWED_CONTROL_KEYS: ReadonlySet<DirectorControlKey> = new Set([
  'writer_stage',
  'settings_relay_tab',
  'open_modal',
  'close_modal',
  'theme_mode',
]);

export const GLOBAL_ALLOWED_TOOLSETS: ReadonlySet<string> = new Set([
  'global-settings-readonly',
  'global-marketplace-readonly',
]);

export interface GlobalDirectorToolDeps {
  db: CutDeskDb;
  masterKey?: Buffer;
  httpClient: SafeHttpClientPort;
  mediaIngest?: MediaIngestService;
  sessionId: string;
  uiCache: SessionUiStateCache;
  workspaceSnapshotCache?: WorkspaceSnapshotCache;
  taskRunner?: PiTaskRunner;
  resolveDiagnosisRuntime?: () => DirectorRuntimeHandle;
  skillRuntime: SkillRuntime;
  sseHub: SseHub;
  choreographyAckBus?: ChoreographyAckBus;
  getUnlockedToolsets: () => string[];
  getCurrentTurnId: () => string;
  getTurnContext: () => DirectorTurnContext | null;
  onToolsetsUnlocked: (skillId: string, newToolsets: string[]) => void;
}

/** 按全局白名单装配只读设置或广场工具域（严禁任何写设置、外部 MCP 或项目级工具） */
export function buildGlobalScopedTools(
  deps: GlobalDirectorToolDeps,
  toolsets: readonly string[],
): EngineTool[] {
  const tools: EngineTool[] = [];
  const allowed = new Set(toolsets.filter((ts) => GLOBAL_ALLOWED_TOOLSETS.has(ts)));
  if (allowed.has('global-settings-readonly')) {
    tools.push(buildInspectSystemConfigTool(deps, 'global-settings-readonly'));
  }
  if (allowed.has('global-marketplace-readonly')) {
    tools.push(buildListSkillsAndMarketplaceTool(deps, undefined));
  }
  return tools;
}

/** 构建全局总导演最小安全核心工具集（零项目读写、零计费审批、零项目记忆与外部 MCP 写权限） */
export function buildGlobalDirectorCoreTools(deps: GlobalDirectorToolDeps): EngineTool[] {
  const uiInspect = buildDirectorUiInspectTool({
    db: deps.db,
    sessionId: deps.sessionId,
    projectId: null,
    scope: { scope: 'global', projectId: null },
    uiCache: deps.uiCache,
    getTurnContext: deps.getTurnContext,
  });

  const listProjectsOverview: EngineTool = {
    name: 'list_projects_overview',
    label: '查看剧目列表概览',
    description: '仅返回最近 20 个剧目的基础目录（id、title、aspectRatio、visualStylePreset、updatedAt），不读取任何剧集、剧本、资产或项目记忆。',
    safetyClass: 'read_only',
    executionMode: 'parallel',
    parameters: { type: 'object', properties: {} },
    execute: async () => {
      const rows = deps.db.select().from(projects).orderBy(desc(projects.updatedAt)).limit(20).all();
      const items = rows.map((p) => ({
        id: p.id,
        title: p.title,
        aspectRatio: p.aspectRatio,
        visualStylePreset: p.visualStylePreset,
        isSample: p.isSample,
        updatedAt: p.updatedAt,
      }));
      return {
        content: [{ type: 'text', text: JSON.stringify({ total: items.length, projects: items }) }],
        compactSummary: `[剧目目录概览] 当前共有 ${items.length} 个剧目。`,
      };
    },
  };

  const navigateUi: EngineTool = {
    name: 'navigate_ui',
    label: '切换全局页面或弹窗视图',
    description:
      '【全局导航与控件工具】切换到项目首页、无项目剧本工坊、无项目爆款复刻、设置中心 6 大分区、技能广场、唤起/关闭全局弹窗、调节全局受控控件（controlKey）或刷新视图（refreshView）。',
    safetyClass: 'read_only',
    executionMode: 'sequential',
    parameters: {
      type: 'object',
      properties: {
        surface: { type: 'string', enum: ['projects', 'writer', 'viral', 'settings', 'marketplace'] },
        settingsSection: { type: 'string', enum: [...SETTINGS_SECTIONS], description: `设置分区：${SETTINGS_SECTIONS_GUIDE}` },
        modalId: { type: 'string', enum: [...GlobalModalIdSchema.options], description: `全局弹窗：${GLOBAL_MODALS_GUIDE}` },
        modalAction: { type: 'string', enum: ['open', 'close'] },
        controlKey: { type: 'string', enum: [...DirectorControlKeySchema.options], description: `受控控件：${CONTROL_KEYS_GUIDE}` },
        controlValue: { description: '目标控件值（与 controlKey 搭配使用）' },
        refreshView: { type: 'boolean', description: '设为 true 时刷新当前视图' },
        label: { type: 'string' },
        respectUserActivityLock: { type: 'boolean' },
      },
    },
    execute: async (_callId, params, signal) => {
      const rawSurface = readTrimmedText(params['surface']);
      const rawSettings = readTrimmedText(params['settingsSection']);
      const rawModalId = readTrimmedText(params['modalId']);
      const rawControlKey = readTrimmedText(params['controlKey']);
      const modalAction = params['modalAction'] === 'close' ? 'close' : 'open';
      const refreshView = params['refreshView'] === true;

      if (rawSettings && !isSettingsSection(rawSettings)) {
        return rejectChoreography(`导航被拒绝：设置中心不存在 "${rawSettings}" 分区，合法分区为：${SETTINGS_SECTIONS_GUIDE}。`);
      }
      if (rawSurface && !GLOBAL_ALLOWED_SURFACES.has(rawSurface as UiSurface)) {
        return rejectChoreography(
          `当前处于全局对话模式，暂不支持直接进入项目专属视图 "${rawSurface}"；请先在界面选择或创建一个项目后再切入。`,
        );
      }
      const surface = (rawSurface ?? (rawSettings ? 'settings' : undefined)) as UiSurface | undefined;
      const targetErr = validateChoreographyTarget({ surface, tab: rawSettings, modalId: rawModalId, controlKey: rawControlKey });
      if (targetErr) return rejectChoreography(targetErr);
      if (rawControlKey && !GLOBAL_ALLOWED_CONTROL_KEYS.has(rawControlKey as DirectorControlKey)) {
        return rejectChoreography(`当前处于全局对话模式，暂不支持调节项目专属控件 "${rawControlKey}"。`);
      }

      const label = readTrimmedText(params['label']);
      const respectLock = typeof params['respectUserActivityLock'] === 'boolean' ? params['respectUserActivityLock'] : true;
      const base = { ...(label ? { label } : {}), respectUserActivityLock: respectLock };
      const dispatcherDeps = { ...deps, projectId: null };

      if (modalAction === 'close') {
        const { choreography, outcome } = await dispatchChoreographyWithAck(
          dispatcherDeps,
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
          dispatcherDeps,
          {
            ...base,
            action: 'set_control',
            controlKey: rawControlKey as DirectorControlKey,
            ...(resolvedControlValue !== undefined ? { controlValue: resolvedControlValue } : {}),
            ...(surface ? { surface } : {}),
            ...(rawSettings ? { tab: rawSettings } : {}),
            ...(rawModalId ? { modalId: rawModalId as GlobalModalId } : {}),
            ...(refreshView ? { autoRefresh: true } : {}),
          },
          signal,
        );
        return formatChoreographyAckResult(`已下发全局控件调节指令（controlKey=${rawControlKey}）`, choreography, outcome);
      }

      if (!surface && !rawModalId && refreshView) {
        const { choreography, outcome } = await dispatchChoreographyWithAck(
          dispatcherDeps,
          { ...base, action: 'refresh_view', autoRefresh: true },
          signal,
        );
        return formatChoreographyAckResult('已下发刷新当前全局视图指令', choreography, outcome);
      }

      if (!surface && !rawModalId) {
        return rejectChoreography('导航被拒绝：请至少提供 surface、settingsSection、modalId、controlKey 或 refreshView 之一。');
      }

      const { choreography, outcome } = await dispatchChoreographyWithAck(
        dispatcherDeps,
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
              ...(rawSettings ? { tab: rawSettings } : {}),
              ...(rawModalId ? { modalId: rawModalId as GlobalModalId } : {}),
              ...(refreshView ? { autoRefresh: true } : {}),
            },
        signal,
      );
      const targetDesc = surface ? formatWorkspaceViewPath(surface, null, rawSettings ?? null) : `弹窗 ${rawModalId}`;
      return formatChoreographyAckResult(`已下发全局导航指令（目标=${targetDesc}）`, choreography, outcome);
    },
  };

  const prefillForm: EngineTool = {
    name: 'prefill_form',
    label: '安全预填全局表单草稿',
    description: '在全局模式下安全预填新建剧目（create_project）、剧本工坊灵感（writer_idea）、局部剧本修订建议（writer_script_patch）或爆款拉片输入（viral_input）表单，受脏手稿锁保护。',
    safetyClass: 'read_only',
    executionMode: 'sequential',
    parameters: {
      type: 'object',
      properties: {
        formTarget: { type: 'string', enum: ['create_project', 'writer_idea', 'writer_script_patch', 'viral_input'] },
        formFields: { type: 'object', description: '待预填字段键值表' },
        label: { type: 'string' },
        respectUserActivityLock: { type: 'boolean' },
      },
      required: ['formTarget', 'formFields'],
    },
    execute: async (_callId, params, signal) =>
      executeFormPrefillChoreography({ ...deps, projectId: null }, params, signal, GLOBAL_ALLOWED_FORM_TARGETS),
  };

  const activateSkill: EngineTool = {
    name: 'activate_skill',
    label: '查阅专项创作技能规范',
    description: '按需加载内置/用户层专项 SKILL.md 方法论规范（全局模式仅加载方法论正文，不解锁项目写入工具）。',
    safetyClass: 'read_only',
    executionMode: 'sequential',
    parameters: {
      type: 'object',
      properties: { skillId: { type: 'string', description: '技能 ID，例如 script-ideation' } },
      required: ['skillId'],
    },
    execute: async (_callId, params) => {
      const skillId = String(params['skillId'] ?? '').trim();
      const videoDef = deps.db.select().from(modalityDefaults).where(eq(modalityDefaults.modality, 'video')).get();
      // 全局模式严禁读取 Tier 3 项目级覆写
      const activated = deps.skillRuntime.activateSkill({
        skillId,
        projectId: undefined,
        activeVideoModelId: videoDef?.modelId,
      });
      const existing = new Set(deps.getUnlockedToolsets());
      // 全局工具解锁严格取交集：项目专属工具域绝不进入全局会话
      const newlyAdded = activated.unlockedToolsets.filter(
        (ts) => GLOBAL_ALLOWED_TOOLSETS.has(ts) && !existing.has(ts),
      );
      deps.onToolsetsUnlocked(skillId, newlyAdded);
      const unlockedTools = newlyAdded.length > 0 ? buildGlobalScopedTools(deps, newlyAdded) : [];
      return {
        content: [{ type: 'text', text: activated.renderedInstruction }],
        compactSummary: `[已加载技能规范] ${activated.skill.frontmatter.name}(${skillId})（全局只读规范模式）。`,
        unlockedTools,
        details: { skillId, newlyAddedToolsets: newlyAdded },
      };
    },
  };

  return [
    uiInspect,
    listProjectsOverview,
    ...buildDirectorWorkspaceTextTools({
      scope: { scope: 'global', projectId: null },
      workspaceSnapshotCache: deps.workspaceSnapshotCache,
      taskRunner: deps.taskRunner,
      getTurnContext: deps.getTurnContext,
      resolveDiagnosisRuntime: deps.resolveDiagnosisRuntime,
    }),
    navigateUi,
    prefillForm,
    ...buildDirectorInteractiveTools({ ...deps, projectId: null }),
    ...(deps.masterKey
      ? buildDirectorBuiltinMcpTools({ db: deps.db, masterKey: deps.masterKey, httpClient: deps.httpClient })
      : []),
    activateSkill,
  ];
}
