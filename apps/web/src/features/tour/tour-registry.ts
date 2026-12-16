export type TourPageId = 'home' | 'studio' | 'canvas' | 'settings';
export type TourId = 'journey' | TourPageId;
export type TourRouteKind =
  | 'home' | 'settings' | 'studio_script' | 'studio_assets' | 'studio_storyboard' | 'canvas' | 'studio_export';
export type TourPlacement = 'top' | 'bottom' | 'left' | 'right' | 'center';

export interface TourStepDef {
  id: string;
  title: string;
  description: string;
  badge?: string;
  stageLabel?: string;
  routeKind?: TourRouteKind;
  needsProject?: boolean;
  targetSelector: string | null;
  placement?: TourPlacement;
  padding?: number;
  tip?: string;
}

export interface TourScriptDef {
  id: TourPageId;
  label: string;
  steps: readonly TourStepDef[];
}

export const ALL_TOUR_IDS: readonly TourId[] = ['journey', 'home', 'studio', 'canvas', 'settings'];

/** 全流程 12 步跨页实景闭环引导剧本（自动串行穿行全站 6 大核心工作面） */
export const CLOSED_LOOP_JOURNEY_STEPS: readonly TourStepDef[] = [
  {
    id: 'journey-welcome',
    stageLabel: '阶段 1/6 · 项目启动台',
    badge: 'WELCOME · CUTDESK',
    routeKind: 'home',
    title: '欢迎来到 CutDesk · 全流程实景闭环引导',
    description: '接下来将自动带你依次穿行项目启动台、设置中心、剧本拆镜、资产定妆配音、分镜视频、无限画布与成片导出 6 大核心工作面，全程约 1 分钟。',
    targetSelector: null, placement: 'center',
    tip: '支持键盘 ← / → 切换步骤，按 Esc 可随时退出，后续仍可在顶栏帮助菜单重播。',
  },
  {
    id: 'journey-model-hub',
    stageLabel: '阶段 1/6 · 项目启动台',
    badge: 'MODEL HUB',
    routeKind: 'home',
    title: '顶栏四模态模型中枢 & 全局 LLM 推理档位',
    description: '一键热切文本、生图、视频与语音四模态默认模型，并统一调节全局 LLM 推理档位，配置更改即刻同步至所有制片工作台。',
    targetSelector: '[data-tour="shell-model-hub"]', placement: 'bottom', padding: 8,
    tip: '中枢仅呈现你在设置中心勾选启用的精选模型，保持切换清爽无干扰。',
  },
  {
    id: 'journey-home-actions',
    stageLabel: '阶段 1/6 · 项目启动台',
    badge: 'LAUNCHPAD',
    routeKind: 'home',
    title: '项目启动台 · 新建剧目或一键样片',
    description: '从这里可直接新建影视剧目、接入最新创作项目或一键载入内置四维一致性演示样片《青云问剑》。点击「下一步」将自动进入「设置中心」。',
    targetSelector: '[data-tour="home-create-actions"]', placement: 'bottom', padding: 10,
  },
  {
    id: 'journey-settings-nav',
    stageLabel: '阶段 2/6 · 模型与系统配置',
    badge: 'SETTINGS NAV',
    routeKind: 'settings',
    title: '设置中心全站治理',
    description: '统一管理模型渠道、影视画风预设、Agent Skill 技能、MCP 工具扩展、Colab 云端算力与对象存储配置，一站掌控全站底座能力。',
    targetSelector: '[data-tour="settings-nav"]', placement: 'right', padding: 8,
  },
  {
    id: 'journey-settings-matrix',
    stageLabel: '阶段 2/6 · 模型与系统配置',
    badge: 'ROUTING MATRIX',
    routeKind: 'settings',
    title: '四模态路由与精选模型配置',
    description: '在路由矩阵中配置文本、生图、视频与 TTS 默认通道并勾选常用精选模型。点击「下一步」将自动进入或载入样片剧目，开启四步制片流水线。',
    targetSelector: '[data-tour="settings-main-canvas"]', placement: 'left', padding: 8,
  },
  {
    id: 'journey-studio-rail',
    stageLabel: '阶段 3/6 · 剧本与拆镜',
    badge: 'PIPELINE RAIL',
    routeKind: 'studio_script', needsProject: true,
    title: '四步制片流水线轨',
    description: '沿「剧本 → 资产 → 视频 → 导出」四步清晰递进，实时汇总各阶段产出计数与就绪状态，窄屏下可一键折叠为紧凑图标栏。',
    targetSelector: '[data-tour="studio-step-rail"]', placement: 'right', padding: 6,
  },
  {
    id: 'journey-script-stage',
    stageLabel: '阶段 3/6 · 剧本与拆镜',
    badge: 'STEP 01 · SCRIPT',
    routeKind: 'studio_script', needsProject: true,
    title: 'Step 1 剧本编辑与 AI 一键拆镜',
    description: '支持直接输入或拖入 .txt/.md 剧本，用纯净 @角色 / #场景 语义标签锚定实体，点击 AI 智能拆镜一键生成结构化分镜表，全程支持单步撤销。',
    targetSelector: '[data-tour="script-workspace"]', placement: 'center', padding: 6,
  },
  {
    id: 'journey-assets-stage',
    stageLabel: '阶段 4/6 · 资产定妆与配音',
    badge: 'STEP 02 · ASSETS',
    routeKind: 'studio_assets', needsProject: true,
    title: 'Step 2 资产定妆、局部 AI 精修与智能配音',
    description: '从剧本一键提取角色/场景/道具并批量生成定妆主图，支持局部 AI 精修，以及角色一键智能配音（搜音色、按剧本自动分配音色与保音高控时）。',
    targetSelector: '[data-tour="asset-toolbar"]', placement: 'bottom', padding: 8,
  },
  {
    id: 'journey-storyboard-stage',
    stageLabel: '阶段 5/6 · 分镜视频与画布',
    badge: 'STEP 03 · STORYBOARD',
    routeKind: 'studio_storyboard', needsProject: true,
    title: 'Step 3 分镜视频、尾帧接戏与台词控时',
    description: '三栏 NLE 制片台支持批量首帧出图、尾帧接戏连拍与逐句台词对齐镜长控时，批量计费前自动运行费用与连续性 Pre-Flight 体检。',
    targetSelector: '[data-tour="storyboard-workspace"]', placement: 'center', padding: 6,
  },
  {
    id: 'journey-canvas-stage',
    stageLabel: '阶段 5/6 · 无限画布与星图',
    badge: 'CANVAS & GRAPH',
    routeKind: 'canvas', needsProject: true,
    title: '无限画布与人物关系星图',
    description: '底层共享唯一单源剧目图谱并毫秒级同步；可在无限画布中自由实验多版本生图/视频、连线编排并一键晋升为主镜，或切至人物关系星图统筹羁绊。',
    targetSelector: '[data-tour="canvas-viewport"]', placement: 'center', padding: 6,
    tip: '双击空白画布可添加自由创作节点，框选节点可直接点击「问总导演」。',
  },
  {
    id: 'journey-export-stage',
    stageLabel: '阶段 6/6 · 合成交付与总导演',
    badge: 'STEP 04 · EXPORT',
    routeKind: 'studio_export', needsProject: true,
    title: 'Step 4 成片拼接与多格式交付',
    description: '硬件加速一键合成 MP4 成片（支持字幕烧录、响度归一化与 BGM 人声闪避），同步导出剪映草稿、FCPXML 时间线及 SRT / ASS 字幕。',
    targetSelector: '[data-tour="export-workspace"]', placement: 'center', padding: 6,
  },
  {
    id: 'journey-director-finish',
    stageLabel: '阶段 6/6 · 合成交付与总导演',
    badge: 'AI DIRECTOR · FINISH',
    routeKind: 'studio_export', needsProject: true,
    title: 'AI 制片总导演 · 全站闭环协同',
    description: '贯穿全站的 AI 制片总导演具备全态页面感知、安全填表预填、批量审批确认与富媒体（Markdown / 图 / 视频 / 音频）回显能力。全流程闭环已完成，立即开拍吧！',
    targetSelector: '[data-tour="shell-director-btn"]', placement: 'bottom', padding: 8,
    tip: '随时按 ⇧⌘D 唤出总导演侧栏；点击下方按钮即可回到剧本制片台开始创作。',
  },
];

/** CutDesk 单页实景聚光灯导览剧本注册表（供「仅导览当前页」按需重播） */
export const TOUR_REGISTRY: Record<TourPageId, TourScriptDef> = {
  home: {
    id: 'home',
    label: '项目启动台',
    steps: [
      {
        id: 'home-welcome', badge: 'WELCOME · CUTDESK',
        title: '欢迎来到导演台 CutDesk · 一站式 AI 影视制片工坊',
        description: '这里融合了四维角色一致性引擎、四步影视制片流水线、自由无限画布与 AI 制片总导演协同。跟着聚光灯快速熟悉首页布局。',
        targetSelector: null, placement: 'center',
        tip: '导览过程中支持键盘 ← / → 切换步骤，按 Esc 可随时退出。',
      },
      {
        id: 'home-model-hub', badge: 'MODEL HUB',
        title: '顶栏统一模型中枢 & 全局 LLM 推理级别',
        description: '随时一键切换文本、生图、视频与语音四模态默认模型，并统一调控全局 LLM 思考强度，所选配置即刻在全站同步生效。',
        targetSelector: '[data-tour="shell-model-hub"]', placement: 'bottom', padding: 8,
      },
      {
        id: 'home-toolbar-tools', badge: 'QUICK TOOLS',
        title: '顶部快捷工具矩阵',
        description: '集中收纳 AI 制片总导演抽屉、Colab 云端 GPU 算力桥、后台异步任务队列、暗/亮双主题切换与系统设置入口，一站掌控全局状态。',
        targetSelector: '[data-tour="shell-toolbar-tools"]', placement: 'bottom', padding: 8,
      },
      {
        id: 'home-create-actions', badge: 'GET STARTED',
        title: '新建剧目与快速进入创作台',
        description: '点击「新建影视剧目」即刻开启四步流水线或自由无限画布；也可以一键载入演示样片或开启全流程实景闭环引导快速上手。',
        targetSelector: '[data-tour="home-create-actions"]', placement: 'bottom', padding: 10,
      },
    ],
  },

  studio: {
    id: 'studio',
    label: '四步影视制片台',
    steps: [
      {
        id: 'studio-step-rail', badge: 'STEP 01 — 04',
        title: '左侧四步制片轨',
        description: '沿「剧本拆镜 → 资产定妆 → 分镜出片 → 拼接导出」四步递进，实时显示每步产出数与就绪进度，窄屏下可一键折叠为紧凑图标栏。',
        targetSelector: '[data-tour="studio-step-rail"]', placement: 'right', padding: 6,
      },
      {
        id: 'studio-mode-tabs', badge: 'SINGLE SOURCE',
        title: '顶栏三视图无缝切换',
        description: '在四步流水线、自由无限画布与角色关系星图之间瞬时切换，底层共享唯一单源剧目图谱，任意一端编辑都会毫秒级同步。',
        targetSelector: '[data-tour="shell-mode-tabs"]', placement: 'bottom', padding: 8,
      },
      {
        id: 'studio-model-hub', badge: 'MODEL HUB',
        title: '全局模型与 LLM 推理中枢',
        description: '角色定妆、局部 AI 改图、分镜视频出片与总导演推理等级统一收口于此，无需跳离制片台即可按镜头需求随时热切模型。',
        targetSelector: '[data-tour="shell-model-hub"]', placement: 'bottom', padding: 8,
      },
      {
        id: 'studio-director', badge: 'AI DIRECTOR',
        title: 'AI 制片总导演',
        description: '具备实时流式响应与全态页面感知，能读懂您当前选中的镜头与资产；涉及批量计费生成前强制弹出审批清单，先确认后执行。',
        targetSelector: '[data-tour="shell-director-btn"]', placement: 'bottom', padding: 8,
        tip: '随时按 ⇧⌘D 快速唤出或收起总导演协同侧栏。',
      },
      {
        id: 'studio-help', badge: 'TOUR & HELP',
        title: '随时重播全流程闭环引导或单页指引',
        description: '点击顶栏帮助图标，可随时开启全流程实景闭环引导、仅导览当前页，或一键重置全站导览记录。',
        targetSelector: '[data-tour="shell-help-btn"]', placement: 'bottom', padding: 8,
      },
    ],
  },

  canvas: {
    id: 'canvas',
    label: '自由无限画布',
    steps: [
      {
        id: 'canvas-viewport', badge: 'INFINITE CANVAS',
        title: '自由无限画布编排舞台',
        description: '将角色主定妆卡、空镜场景、分镜节点与自由生图/视频节点自由连线编排，支持多版本分叉对比与局部 AI 二次精修。',
        targetSelector: '[data-tour="canvas-viewport"]', placement: 'center', padding: 4,
        tip: '双击空白画布或右键可唤出节点创作菜单，按住 Space 可拖拽平移。',
      },
      {
        id: 'canvas-controls-dock', badge: 'CONTROLS DOCK',
        title: '底部悬浮操控坞',
        description: '集结添加节点、撤销/重做、指针三模切换、⌘K 节点搜索、一键拓扑自动布局与撤销布局，复杂创作图谱也能保持整洁有序。',
        targetSelector: '[data-tour="canvas-controls-dock"]', placement: 'top', padding: 10,
      },
      {
        id: 'canvas-director', badge: 'ASK DIRECTOR',
        title: '框选节点即可「问总导演」',
        description: '框选画布中的任意资产或分镜节点后点击「问总导演」，总导演会直接结合选中节点上下文为您提供构图、连戏与补镜建议。',
        targetSelector: '[data-tour="shell-director-btn"]', placement: 'bottom', padding: 8,
      },
      {
        id: 'canvas-mode-tabs', badge: 'VIEW SWITCH',
        title: '随时切回四步流水线或关系星图',
        description: '顶部三视图导航让您自由往返于无限画布、四步流水线与角色关系星图，所有单源实体与成片版本实时联动。',
        targetSelector: '[data-tour="shell-mode-tabs"]', placement: 'bottom', padding: 8,
      },
    ],
  },

  settings: {
    id: 'settings',
    label: '设置中心',
    steps: [
      {
        id: 'settings-nav', badge: 'SETTINGS NAV',
        title: '系统配置分类导航',
        description: '模型中枢、Skill 技能、影视画风、Agent 与 MCP 扩展、视频中转与存储桶、通用主题与桌面诊断六大分区清晰归类，快速定位每项系统偏好。',
        targetSelector: '[data-tour="settings-nav"]', placement: 'right', padding: 8,
      },
      {
        id: 'settings-main-canvas', badge: 'ROUTING MATRIX',
        title: '四模态路由与模型精选主配置区',
        description: '在「服务商管理」中配置渠道、订阅和算力，展开「管理」精选模型。在「默认模型」中切换文本、图像、视频和语音模型。',
        targetSelector: '[data-tour="settings-main-canvas"]', placement: 'left', padding: 8,
      },
      {
        id: 'settings-model-hub', badge: 'INSTANT SYNC',
        title: '精选模型实时同步至顶部模型中枢',
        description: '您在设置中心勾选启用的所有精选模型会立即同步到顶栏模型中枢，杜绝未启用模型干扰日常制片切换。',
        targetSelector: '[data-tour="shell-model-hub"]', placement: 'bottom', padding: 8,
      },
      {
        id: 'settings-help', badge: 'REPLAY ANYTIME',
        title: '随时重播全流程闭环引导或单页指引',
        description: '点击顶栏帮助图标即可随时重启全流程实景闭环引导、仅导览当前页，或重置全部导览记录。',
        targetSelector: '[data-tour="shell-help-btn"]', placement: 'bottom', padding: 8,
      },
    ],
  },
};

/** 根据当前路由路径解析对应的单页实景指引页面 ID */
export function resolveTourPageFromPath(path: string): TourPageId | null {
  if (path === '/') return 'home';
  if (path.startsWith('/studio')) return 'studio';
  if (path.startsWith('/canvas')) return 'canvas';
  if (path.startsWith('/settings')) return 'settings';
  return null;
}
