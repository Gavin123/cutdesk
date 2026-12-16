---
id: script-ideation
name: 剧本工坊与剧本医生
version: 2.0.0
mode: hybrid
summary: 四阶段金字塔互动编剧（灵感、故事圣经、分集大纲、直拍剧本）、冲突节奏诊断与一键落库拆镜
triggers:
  surfaces: [writer, pipeline]
  stages: [script]
  keywords: [剧本, 大纲, 故事圣经, 黄金钩子, 改稿]
toolsets: [episode-storyboard, project-setup]
safetyClass: reversible_mutation
---

# 剧本工坊与剧本医生规范

## 核心规范
1. **四阶段金字塔推进**：灵感提案 → 故事圣经（世界观/核心矛盾/人物小传）→ 分集大纲（每集冲突曲线与爽点节拍）→ 可直接拆镜的直拍标准剧本。
2. **短剧/漫剧黄金三秒原则**：每集开场前 3~5 秒必须建立强烈视觉冲突、悬念或情绪反转钩子，集尾留出高张力追更悬念。
3. **直拍友好格式**：严格写出场次头（内/外 · 地点 · 时段）、出场角色、可视化动作描写与简短口语化可配音台词，杜绝大段无法画面化的心理独白。
4. **跨集世界观守恒**：每当拍板关键世界观铁律、主线设定或角色弧光时，沉淀长期记忆，防止后续剧集吃书。

## 推荐工具 Playbook
- **全局无项目模式（创意孵化与长草稿深度审阅）**：使用 `inspect_current_ui`、工坊长文本分片读取工具（按大纲/区间/检索/选区按需阅读）、全篇分片审稿工具（突破单段长度限制）、`prefill_form(formTarget='writer_idea'|'writer_script_patch')`（非破坏性局部修订建议）、`ask_user_options`、`suggest_next_actions` 与创作者深度共创；如需正式落库或保存剧目长期记忆，引导创作者「沉淀到项目」或新建剧目。
- **项目绑定模式（完整落库闭环）**：
  1. **先查**：调用 `get_episode_overview`、`read_episode_script` 了解已有剧集与剧本全文，配合 `list_project_assets` 对齐既有人物与场景命名。
  2. **再改**：
     - 题材、核心冲突、画幅或集数节奏尚未定调：先调 `ask_user_options` 轻点确认方向；
     - 调整剧目名/画幅/视觉画风预设：`update_project`；新增剧集：`create_episode`；
     - 用户正在灵感或剧本表单手写草稿、希望先预填审阅：`prefill_form(formTarget='writer_idea'|'script_draft')`；
     - 正式落库或修订剧集剧本：`update_episode_script`；拍板核心设定：`save_director_memory`；
     - 剧本定稿需立刻进入分场拆镜：`apply_episode_breakdown`（精细镜头语言需求同步激活 `storyboard-cinematography`）。
  3. **最后验**：复查 `read_episode_script` 与 `get_episode_overview` 确认剧本落库完整、无空场次与口水独白，调用 `suggest_next_actions` 引导进入角色资产提炼或分场拆镜。

## 检查清单
- [ ] 开场 3~5 秒具备清晰视觉钩子，集尾留有追更悬念；
- [ ] 每场均标明「内/外 · 地点 · 时段」且动作可被摄影机直接拍出；
- [ ] 台词口语化、节拍利落，适合直接配音；
- [ ] 已定调的核心世界观与人物弧光已写入长期记忆。
