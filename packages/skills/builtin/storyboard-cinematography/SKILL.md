---
id: storyboard-cinematography
name: 拆场拆镜与镜头摄影指导
version: 2.0.0
mode: hybrid
summary: 按自然语义切点将剧本拆分为场次与标准分镜，提取纯净@/#标签、多人空间站位并治理 stale_upstream 过期链路
triggers:
  surfaces: [pipeline, split_dual]
  stages: [script, storyboard]
  keywords: [拆镜, 分镜, 景别, 运镜, 拆场, 尾帧, stale_upstream]
toolsets: [episode-storyboard]
references:
  - file: references/multi-character-blocking.md
safetyClass: reversible_mutation
---

# 拆场拆镜与镜头摄影指导

## 核心规范
1. **自然语义切点**：依据动作起止、情绪转折与台词呼吸切镜，严禁按固定秒数机械硬切：
   - 单镜 `≤ 15s` 控制在 2~3 个连续动作节拍；单镜 `16~30s` 控制在 3~5 个动作节拍；
   - 单镜分镜描述全文精炼在 `≤ 380` 中文字以内，画面可执行、信息密度高。
2. **场次容器提炼**：为每个独立时空建立 `Scene`，补全 `timeOfDay`（日/黄昏/夜/雨夜/室内）与 `lightingMood`（色调光影基调），保证同场戏氛围连贯。
3. **纯净语义标签与「脸靠图不靠词」**：
   - 画面描述中一律只写 `@角色名`、`#场景名` 语义标签，**严禁落库任何模型槽位编号（如 `@图片1` 或 `图1`）**；
   - 画面描写聚焦动作、神态、构图与机位运动，避免反复堆砌已由主定妆卡锁定的五官细描；单镜 ≥2 人时必须填写 `spatialBlocking` 严守 180° 轴线。
4. **模型时长上限与 `stale_upstream` 治理**：
   - 结合当前默认视频模型的最大时长上限规划秒数，超长镜头优先拆分为尾帧顺接镜头组（`chain_prev_tail`）；
   - 当上游镜头重拍或切换定版 Take 导致下游出现 `stale_upstream` 尾帧过期标记时，及时核查受影响镜头链，先确认提示词与衔接构图是否仍匹配，再引导用户确认补拍或重接尾帧。

## 推荐工具 Playbook
1. **先查**：调用 `get_episode_overview`、`read_episode_script`、`list_project_assets`、`list_styles_and_models`（确认视频模型时长上限）；精修单镜前先调 `read_shot_detail`。
2. **再改**：
   - 整集首次拆场拆镜或全量重拆：`apply_episode_breakdown`；
   - 单镜增删改与定版切换：`create_shot`、`update_shot`、`delete_shot`、`select_shot_take`；
   - 用户正在编辑分镜表单需协同草拟：`prefill_form(formTarget='shot_editor')`。
3. **最后验**：调用 `get_continuity_audit` 检查未绑定资产标签、超模型时长上限、多人镜缺少 `spatialBlocking` 及 `stale_upstream` 告警；确认无阻断项后用 `suggest_next_actions` 引导精修视频方言或发起批次生成计划。

## 检查清单
- [ ] 全集分镜仅含纯净 `@角色名` / `#场景名`，零 `@图片1` 污染；
- [ ] 多人同框镜头已填写 `spatialBlocking` 且未超过 3 主体串脸红线；
- [ ] 单镜秒数严格控制在当前视频模型能力上限以内；
- [ ] 全部 `stale_upstream` 下游镜头已定位并给出续接或补拍方案。
