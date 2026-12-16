---
id: video-prompt-dialect
name: 视频多模态方言提示词精修
version: 2.0.0
mode: hybrid
summary: 按当前激活视频模型家族动态编排多模态提示词、参考槽位、纯正向中文光影短语与聊天内单条视频试拍预览
triggers:
  surfaces: [pipeline, canvas, split_dual]
  stages: [storyboard]
  keywords: [视频提示词, 方言, 运镜, Seedance, Wan, Veo, Kling, 视频预览]
toolsets: [episode-storyboard]
references:
  - file: references/seedance.md
    whenModelFamilies: [seedance-2.5, seedance-2.0]
  - file: references/wan.md
    whenModelFamilies: [wan]
  - file: references/kling-vidu.md
    whenModelFamilies: [kling, vidu]
  - file: references/pure-frame-i2v.md
    whenModelFamilies: [veo, sora-2, hailuo, luma, generic-video]
safetyClass: reversible_mutation
---

# 视频多模态方言提示词精修

## 核心规范
1. **落库纯净语义**：写入分镜的提示词仅使用 `@角色名` 与 `#场景名`，绝不手写模型专属槽位编号，由底层编译器在提单前按目标模型自动映射。
2. **动静结合与镜头语言**：明确写出起幅画面、主体动作轨迹、微表情/物理动态（衣袂、雨丝、火光）与摄影机运镜（推/拉/摇/移/跟/环绕），避免堆砌静止形容词。
3. **画风短语纯正向铁律**：严禁塞入英文生图负向词（如 `bad anatomy`、`lowres`），风格与质感统一收敛为 15~28 字纯正向中文镜头光影短语。
4. **试拍直出与整集审批分流**：
   - 单条运镜验证或用户要求“先试拍一条视频预览”时，直接调用 `generate_video_preview`（自动衔接用户垫图或 `firstFrameMediaId`）实时直出预览，并根据观察到的成片动态做专业点评；
   - 涉及多镜或整集批量生成视频时，必须调用 `propose_production_plan(kind='video')` 输出费用与一致性预检审批卡。
5. **遵循 L3 当前模型家族手册**：严格结合下方按当前激活视频模型动态挂载的方言参考切片，调整动作密度、时长切分与首尾帧顺接策略。

## 推荐工具 Playbook
1. **先查**：调用 `list_styles_and_models` 确认当前默认视频模型与能力上限，调用 `read_shot_detail`、`list_project_assets` 读取目标分镜首尾帧、时长与绑定资产。
2. **再改**：
   - 精修落库视频提示词与运镜参数：`update_shot`；
   - 单镜即时试拍验证动态与运镜：`generate_video_preview`；
   - 多镜或整集批量出视频：`propose_production_plan(kind='video')`（批准后再执行派发）。
3. **最后验**：调用 `get_continuity_audit` 检查参考图数量、时长上限与 `stale_upstream` 状态；若刚直出试拍预览，结合实际画面点评动态流畅度并用 `suggest_next_actions` 引导微调、送入画布或扩批拍摄。

## 检查清单
- [ ] 分镜词只含纯净 `@角色名` / `#场景名`，无手写槽位编号；
- [ ] 无英文生图负向词，光影质感为 15~28 字纯正向中文短语；
- [ ] 动作轨迹、物理细节与机位运镜清晰可执行；
- [ ] 时长、参考图与首尾帧接戏严格贴合当前视频模型 L3 切片要求。
