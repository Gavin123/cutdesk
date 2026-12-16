---
id: viral-deconstruction
name: 爆款拉片拆解与换壳复刻
version: 2.0.0
mode: hybrid
summary: 基于镜头切点逐镜拆解爆款节奏、景别、运镜与情绪曲线，协同填表并原创换壳映射为当前剧目分镜骨架
triggers:
  surfaces: [viral]
  stages: [script, storyboard]
  keywords: [拉片, 爆款, 复刻, 节拍, 拆解]
toolsets: [episode-storyboard, episode-assets]
safetyClass: reversible_mutation
---

# 爆款拉片拆解与换壳复刻规范

## 核心规范
1. **结构化逐镜拉片**：基于镜头切点时间戳提炼每镜时长、景别、运镜方式、视觉注意力焦点、信息增量与情绪张力曲线，定位前 3 秒留存钩子与中后段反转节拍。
2. **合法原创换壳红线**：只抽象镜头节奏、剪辑结构与叙事公式，**严禁照搬原片受版权保护的人物设定、具体台词或独特美术画面**；全部剧情与视觉元素须替换为当前剧目原创设定。
3. **资产与语义标签对齐**：换壳生成的剧本与分镜骨架一律使用当前剧目纯净 `@角色名` / `#场景名`，若新剧本引入缺口角色/场景/道具，及时补齐资产档案。

## 推荐工具 Playbook
- **全局无项目模式（参考方向探讨与参数预填）**：仅使用 `inspect_current_ui`、`prefill_form(formTarget='viral_input')`、`ask_user_options` 与 `suggest_next_actions` 帮助确定拆解目标与切点阈值；正式上传视频或套用配方落库前，引导创作者先显式选择或创建剧目。
- **项目绑定模式（完整拉片与换壳闭环）**：
  1. **先查**：调用 `inspect_current_ui` 确认用户当前拉片页状态，调用爆款原片受控抽帧检视工具按全片/单镜/时间区间抽取真实关键帧观察画面（若文本模型未开启视觉，如实说明仅看切点时长，绝不臆测画面），配合 `list_project_assets`、`get_episode_overview`、`list_styles_and_models` 掌握当前剧目资产与目标视频模型时长约束。
  2. **再改**：
     - 协助用户填写拉片任务链接、目标风格或改编参数：`prefill_form(formTarget='viral_input')`；
     - 改编题材、节奏紧缩度或主角定位未定：先调用 `ask_user_options` 确认换壳方向；
     - 补齐换壳新增的原创角色、场景或道具：`batch_upsert_extracted_assets` 或 `create_asset`；
     - 换壳成稿与拆镜落地：`update_episode_script` 写入改编直拍剧本，再用 `apply_episode_breakdown`（或逐镜 `create_shot` / `update_shot`）生成完整分镜骨架。
  3. **最后验**：调用 `get_continuity_audit` 检查换壳后分镜的 `@/#` 资产绑定、时长上限与多人站位完整性，通过 `suggest_next_actions` 引导进入角色定妆试画或首帧生成。

## 检查清单
- [ ] 已拆清原片切点时长、景别、运镜、钩子与情绪曲线；
- [ ] 100% 原创换壳，零原片受版权保护人设、台词或标志画面照搬；
- [ ] 换壳分镜骨架已正确落地并使用当前剧目纯净 `@角色名` / `#场景名`；
- [ ] 新增角色与场景资产已入库并完成一致性核验。
