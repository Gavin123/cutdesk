/** 总导演全站工具统一中文展示名映射（前后端单源真相） */
export const DIRECTOR_TOOL_LABELS: Readonly<Record<string, string>> = {
  // 全态感知与只读审片
  inspect_workspace: '全站工作台总览',
  inspect_current_ui: '读取当前界面实时状态',
  list_projects_overview: '查看剧目列表概览',
  read_workspace_text: '读取当前工坊长文本',
  review_workspace_document: '全文审阅当前剧本草稿',
  inspect_workspace_video: '抽帧查看当前爆款原片',
  get_episode_overview: '查询剧集与分镜全貌',
  read_episode_script: '读取剧集完整剧本',
  read_shot_detail: '读取单镜详细参数',
  list_project_assets: '列出剧目资产档案',
  read_asset_detail: '读取单个资产详情',
  read_canvas_state: '读取无限画布状态',
  get_continuity_audit: '执行一致性体检报告',
  inspect_visual_continuity: '多模态锚点视觉审片',
  read_production_checklist: '读取制片任务清单',

  // 内置实用 MCP 工具（联网检索、网页阅读、维基考据与时间）
  web_search: '联网实时检索',
  web_fetch: '抓取网页正文内容',
  wiki_lookup: '维基百科考据检索',
  current_time_and_calendar: '查询当前时间与日期',
  extract_webpage_media_refs: '提取参考网页配图与元数据',

  // 系统设置与技能广场治理
  inspect_system_config: '查看系统与模型总览',
  diagnose_provider_channel: '诊断与探测模型渠道',
  update_modality_default: '切换默认模型或推理等级',
  toggle_external_mcp: '启停外部 MCP 扩展',
  list_skills_and_marketplace: '查看技能与算力广场目录',
  toggle_skill_enabled: '启停总导演专项技能',

  // 跨应用业务操作、配音、画布、风格与媒体回显
  manage_project: '剧目管理与新建',
  list_styles_and_models: '查询画风预设与模型路由',
  voice_studio_tool: '配音工坊（搜音/推荐/试听）',
  manage_background_jobs: '后台生成任务管理',
  inspect_export_readiness: '检查成片导出就绪度',
  sync_and_manage_canvas: '同步实体投影至无限画布',
  show_media_in_chat: '聊天流富媒体展示',
  generate_image_preview: '生成概念图',
  generate_video_preview: '生成视频预览',
  ask_user_options: '向您确认创作选项',
  suggest_next_actions: '整理下一步建议',

  // 协同编排、记忆、任务板与技能热解锁
  activate_skill: '热解锁专项制片技能',
  propose_production_plan: '输出批量生成审批计划卡',
  dispatch_batch_generation: '派发批量生成任务',
  save_director_memory: '记录项目长期记忆',
  manage_director_memory: '管理与修订长期记忆',
  update_production_checklist: '更新持久化制片任务板',
  navigate_ui: '切换页面或弹窗视图',
  focus_studio_entity: '聚焦分镜/资产或画布节点',
  prefill_form: '安全预填界面表单草稿',
  emit_choreography: '推送页面导航与视角协同',
  fill_ui_form: '安全预填界面表单草稿',

  // 统一命令桥接工具（CommandDispatcher）
  update_project: '修改剧目基础设定',
  create_episode: '创建剧集',
  update_episode_script: '更新剧集剧本',
  apply_episode_breakdown: '应用剧本分场拆镜',
  create_asset: '创建角色/场景/道具资产',
  update_asset: '修改资产档案设定',
  delete_asset: '删除剧目资产',
  batch_upsert_extracted_assets: '批量入库提取资产',
  upsert_asset_wardrobe: '维护角色造型单图卡',
  delete_asset_wardrobe: '删除角色造型卡',
  bind_asset_voice: '绑定角色默认音色',
  upsert_asset_relation: '维护人物关系图谱边',
  delete_asset_relation: '删除人物关系边',
  create_shot: '新增分镜',
  update_shot: '修改分镜参数与提示词',
  delete_shot: '删除分镜',
  select_shot_take: '切换分镜定版版本',
  upsert_canvas_node: '创建或更新画布节点',
  move_canvas_node: '移动画布节点坐标',
  delete_canvas_node: '删除画布节点',
  upsert_canvas_edge: '创建或更新画布连线',
  delete_canvas_edge: '删除画布连线',
  promote_take_to_shot: '晋升自由试验节点为正式分镜',
};

/** 解析工具中文名，未知扩展工具回退原名 */
export function getDirectorToolLabel(toolName: string): string {
  return DIRECTOR_TOOL_LABELS[toolName] ?? toolName;
}
