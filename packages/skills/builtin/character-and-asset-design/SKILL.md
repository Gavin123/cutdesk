---
id: character-and-asset-design
name: 四维一致性角色与资产定妆设定
version: 2.0.0
mode: hybrid
summary: 提炼角色场景道具资产，执行单人纯净白底主定妆卡 + 造型/视角独立单图卡规范（严禁多格拼图），支持聊天试画一键采纳与音色绑定
triggers:
  surfaces: [pipeline, canvas]
  stages: [assets]
  keywords: [角色, 资产, 定妆, 造型, 换装, 配音]
toolsets: [episode-assets]
references:
  - file: references/portrait-and-look-guidelines.md
safetyClass: reversible_mutation
---

# 四维一致性角色与资产定妆设定规范

## 核心规范
1. **单人白底双槽铁律（零拼图污染）**：
   - **主定妆卡（`identityPortrait`）**：必须为单人正面全身纯净白底照，零拼格、零英文标注、零背景杂物，作为全剧生图与视频生成的唯一身份基准锚点；
   - **造型 / 视角独立单图卡（`wardrobes`）**：同角色换装（如战损披风装）或独立补充视角（如纯背面全身卡、侧脸近景卡）一律建为单人纯净白底独立单图，**全面禁止生成任何三合一/多格拼图设定板**，并可按场次 `Scene.defaultWardrobeMap` 锁定默认造型。
2. **双提示词分离**：
   - `portraitGenPrompt` 详写五官、发型、身形、服装廓形与面料材质，专供白底定妆图生成；
   - `continuityBrief` 仅保留 4~10 字高频身份锚定词（如 `青衣青年剑客`），供分镜提示词轻量锚定。
3. **场景空镜与声音一致**：
   - 场景参考图必须为空无一人的纯净环境空镜，明确建筑格局、时段与主光方向；
   - 凡有台词角色均须绑定精确 `providerConfigId + voiceId`，先试听再落库，严禁缺失或串台。
4. **聊天快速定妆试画与反哺**：创作者想先看角色气质或基于垫图微调时，先用 `generate_image_preview`（1~2 张）直出试画，确认满意后再采纳为主定妆卡或造型卡。

## 推荐工具 Playbook
1. **先查**：调用 `list_project_assets`、`read_asset_detail` 查看已有档案，必要时结合 `read_episode_script` 与 `list_styles_and_models` 对齐剧本出场人物及当前画风预设。
2. **再改**：
   - 角色气质、年代服化或画风未定：先调用 `ask_user_options` 轻点定调；
   - 批量提炼入库或单体维护：`batch_upsert_extracted_assets`、`create_asset`、`update_asset`（协作预填表单用 `prefill_form(formTarget='asset_create'|'asset_meta')`）；
   - 试画定妆与造型扩展：`generate_image_preview` 预览定型，`upsert_asset_wardrobe` 维护独立造型卡，`upsert_asset_relation` 补充人物关系；
   - 角色配音定音：先 `voice_studio_tool(action='search'|'recommend'|'preview')` 选音试听，满意后调用 `bind_asset_voice` 绑定。
3. **最后验**：调用 `read_asset_detail` 与 `get_continuity_audit` 核查主定妆卡、造型卡与音色是否齐备，按需用 `show_media_in_chat` 展示成图并用 `suggest_next_actions` 引导进入分镜阶段。

## 检查清单
- [ ] 角色主定妆卡与全部造型卡均为单人纯净白底独立单图，零多格拼图；
- [ ] `portraitGenPrompt` 与 `continuityBrief` 清晰分离、无英文乱码与冗余杂词；
- [ ] 场景资产均为无人空镜，时段与光影基调明确；
- [ ] 所有有台词角色均已试听并精确绑定音色。
