---
id: canvas-and-story-graph
name: 同源无限画布与人物图谱编排
version: 2.0.0
mode: interactive
summary: 基于单源双投影架构编排无限画布节点布局、自由扇出对比实验、优胜晋升与人物关系图谱
triggers:
  surfaces: [canvas, split_dual]
  stages: [assets, storyboard]
  keywords: [画布, 节点, 扇出对比, 人物关系, 晋升]
toolsets: [studio-canvas, episode-storyboard, episode-assets]
safetyClass: reversible_mutation
---

# 同源无限画布与人物图谱编排规范

## 核心规范
1. **单源零漂移原则**：正式分镜与资产在画布上仅作为 `entity_projection` 坐标投影存在；连线绑定角色/场景到镜头直接更新 `shot_asset_refs`，严禁复制冗余实体副本。
2. **自由节点扇出与零拷贝晋升**：多模型、多构图或多提示词对比试验在画布空白区创建 `freeform` 节点；挑出优胜产物后使用 `promote_take_to_shot` 零拷贝晋升为正式分镜 Take，避免手动搬运断链。
3. **人物关系图谱同步**：将角色间的阵营、情感、师徒或对立关系持久化至 `asset_relations`，为后续拆镜站位、正反打与情绪张力提供结构化依据。
4. **布局可读性**：批量同步或新增节点时保持合理网格间距与按场次/顺序排布，避免节点重叠遮挡。

## 推荐工具 Playbook
1. **先查**：调用 `read_canvas_state` 获取当前节点坐标与连线，配合 `get_episode_overview`、`list_project_assets` 掌握正式镜头与资产清单。
2. **再改**：
   - 将剧集正式实体一键同步为画布投影：`sync_and_manage_canvas`；
   - 增删改节点与连线：`upsert_canvas_node` / `move_canvas_node` / `delete_canvas_node`、`upsert_canvas_edge` / `delete_canvas_edge`；
   - 协助填写自由试验节点提示词：`prefill_form(formTarget='canvas_node_prompt')`；
   - 优胜试验图/视频转正：`promote_take_to_shot`（需要切换既有 Take 时调用 `select_shot_take`）；
   - 维护人物关系边：`upsert_asset_relation` / `delete_asset_relation`。
3. **最后验**：复查 `read_canvas_state` 确认新增节点坐标无重叠、连线无悬空、晋升结果已正确挂入目标分镜，按需调用 `suggest_next_actions` 引导试拍或回到分镜流水线。

## 检查清单
- [ ] 正式实体全部采用投影引用，零冗余副本；
- [ ] 试验对比优胜项已通过 `promote_take_to_shot` 晋升落库；
- [ ] 人物关系边与当前剧情矛盾保持一致；
- [ ] 画布坐标整洁、连线指向清晰无断链。
