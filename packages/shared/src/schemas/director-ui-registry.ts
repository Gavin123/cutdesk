import { z } from 'zod';
import { NonEmptyStringSchema } from './primitives.js';
import {
  PipelineStageSchema,
  UiSurfaceSchema,
  type DirectorFormTarget,
  type PipelineStage,
  type UiSurface,
} from './telemetry.js';

/** 设置中心全部 6 个一级分区枚举（前后端与总导演工具唯一事实源） */
export const SettingsSectionSchema = z.enum([
  'ai_models',
  'skills',
  'styles',
  'agent_mcp',
  'relay_storage',
  'general_desktop',
]);
export type SettingsSection = z.infer<typeof SettingsSectionSchema>;

/** 设置中心各分区中文名与说明（供前端导航与总导演工具共享） */
export const SETTINGS_SECTION_META: Readonly<Record<SettingsSection, { label: string; summary: string }>> = {
  ai_models: { label: 'AI 服务与模型中枢', summary: '2×2 四模态默认路由、SuperGrok 与模型渠道配置' },
  skills: { label: 'Skill 技能管理', summary: '内置与自定义技能三层热覆盖、L3 方言切片与启停' },
  styles: { label: '影视画风预设', summary: '18 套双轨影视画风预设与双通道提示词预览' },
  agent_mcp: { label: 'Agent 与 MCP 扩展', summary: '本机对外 MCP Server 与外部沙箱化 MCP Client 治理' },
  relay_storage: { label: '中转与存储桶', summary: '5 层视频中转协议 Dry-Run 与 S3/R2/OSS 临时桶' },
  general_desktop: { label: '通用、主题与桌面诊断', summary: '明暗双主题、FFmpeg 检测、跨盘迁移与诊断导出' },
};

export const SETTINGS_SECTIONS: readonly SettingsSection[] = SettingsSectionSchema.options;

/** 校验是否为合法设置中心一级分区 */
export function isSettingsSection(value: unknown): value is SettingsSection {
  return typeof value === 'string' && SETTINGS_SECTIONS.includes(value as SettingsSection);
}

/** 无限画布视图标签页枚举 */
export const CanvasTabSchema = z.enum(['canvas', 'split_dual', 'graph']);
export type CanvasTab = z.infer<typeof CanvasTabSchema>;

/** 全站可由总导演直接唤起或感知的全局弹窗/抽屉标识 */
export const GlobalModalIdSchema = z.enum([
  'colab_compute',
  'job_drawer',
  'command_palette',
]);
export type GlobalModalId = z.infer<typeof GlobalModalIdSchema>;

export const GLOBAL_MODAL_LABELS: Readonly<Record<GlobalModalId, string>> = {
  colab_compute: 'Google Colab 云端算力中枢弹窗',
  job_drawer: '后台任务队列抽屉',
  command_palette: '全局命令面板',
};

/** 表单目标到页面/阶段的唯一静态路由表（前后端与总导演工具共享，杜绝多处重复映射） */
export const DIRECTOR_FORM_TARGET_ROUTES: Readonly<
  Record<DirectorFormTarget, { surface: UiSurface; pipelineStage?: PipelineStage; label: string }>
> = {
  create_project: { surface: 'projects', label: '新建剧目表单' },
  script_draft: { surface: 'pipeline', pipelineStage: 'script', label: '剧本草稿编辑器' },
  asset_create: { surface: 'pipeline', pipelineStage: 'assets', label: '新建资产表单' },
  asset_meta: { surface: 'pipeline', pipelineStage: 'assets', label: '资产档案属性表单' },
  shot_editor: { surface: 'pipeline', pipelineStage: 'storyboard', label: '分镜参数编辑器' },
  voice_binding: { surface: 'pipeline', pipelineStage: 'assets', label: '角色音色绑定面板' },
  writer_idea: { surface: 'writer', label: '剧本工坊灵感表单' },
  writer_script_patch: { surface: 'writer', label: '剧本草稿修订建议' },
  viral_input: { surface: 'viral', label: '爆款拉片输入表单' },
  canvas_node_prompt: { surface: 'canvas', label: '画布自由节点提示词' },
};

/** 前端页面支持的受控视图控件标识（前后端单源真相） */
export const DirectorControlKeySchema = z.enum([
  'asset_filter',
  'asset_tab',
  'canvas_tab',
  'writer_stage',
  'settings_relay_tab',
  'open_modal',
  'close_modal',
  'theme_mode',
]);
export type DirectorControlKey = z.infer<typeof DirectorControlKeySchema>;

/** 总导演协同编排动作前端真实执行回执状态 */
export const ChoreographyAckStatusSchema = z.enum([
  'applied',
  'queued_by_user_lock',
  'invalid_target',
  'dirty_blocked',
  'not_mounted',
  'timeout',
]);
export type ChoreographyAckStatus = z.infer<typeof ChoreographyAckStatusSchema>;

/** 前端执行完导航/填表/控件编排后回传服务端的真实渲染态回执 */
export const DirectorChoreographyAckSchema = z.object({
  actionId: NonEmptyStringSchema.max(80),
  sessionId: NonEmptyStringSchema.max(80).optional(),
  clientInstanceId: NonEmptyStringSchema.max(80).optional(),
  workspaceId: NonEmptyStringSchema.max(80).optional(),
  status: ChoreographyAckStatusSchema,
  message: z.string().max(300).optional(),
  actualState: z.object({
    surface: UiSurfaceSchema,
    pipelineStage: PipelineStageSchema.nullable(),
    activeTab: z.string().max(64).nullable(),
    activeModal: GlobalModalIdSchema.nullable(),
    routeFullPath: z.string().max(260).optional(),
  }),
  occurredAt: z.string().optional(),
});
export type DirectorChoreographyAck = z.infer<typeof DirectorChoreographyAckSchema>;
