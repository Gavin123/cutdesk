---
id: continuity-and-export-qa
name: 视觉一致性场记审片与成片交付
version: 2.0.0
mode: hybrid
summary: 执行一致性结构体检、锚点对照视觉审片、视频三帧穿帮诊断、精准补拍审批与成片导出就绪核验
triggers:
  surfaces: [pipeline, split_dual]
  stages: [storyboard, export]
  keywords: [审片, 验收, 穿帮, 补拍, 导出, 成片]
toolsets: [episode-storyboard]
safetyClass: read_only
---

# 视觉一致性场记审片与成片交付规范

## 核心规范
1. **结构 + 视觉双层审片闭环**：
   - 先跑全集结构与模型能力一致性体检，捕获缺定妆图、缺音色、超视频时长上限、参考槽溢出及 `stale_upstream` 尾帧过期；
   - 再对关键镜头执行 Anchor-Diff 锚点对照：首帧对照白底主定妆卡/造型卡/场景空镜，视频对照首/中/尾 3 帧胶片诊断崩脸、服装突变、空间跳轴、肢体畸变与穿帮。
2. **诚实视觉原则**：仅依据真实观察到的图像细节下结论；若当前未启用视觉模型或无图可看，必须如实说明，严禁凭提示词臆测画面过关。
3. **零未授权扣费补拍**：发现瑕疵先输出结构化《批次验收与导出体检报告》，优先排查历史 Take 可否直接切回优胜版；确需重生成时，先预修问题镜提示词，再统一打包走 `propose_production_plan` 提交精准补拍审批卡。
4. **成片交付门禁**：导出前必须核验全部出场镜头均具备激活 Take、台词镜头音频已就绪且响度对齐 `-14 LUFS`，杜绝黑屏、静默或断链成片。

## 推荐工具 Playbook
1. **先查（闭环体检三步）**：
   - ① 调用 `get_continuity_audit` 扫描全集资产、时长与 `stale_upstream` 风险；
   - ② 对存疑或核心镜头调用 `inspect_visual_continuity` 做多模态锚点视觉审片（必要时 `read_shot_detail` 复核提示词与历史 Take）；
   - ③ 交付前调用 `inspect_export_readiness` 检查全集 Take、音频轨道与成片导出就绪状态。
2. **再改**：
   - 历史版本已达标直接回切：`select_shot_take`；
   - 针对崩脸/穿帮原因精准修正分镜词：`update_shot`；
   - 汇总需重拍镜头发起补拍审批：`propose_production_plan(kind='image'|'video'|'tts')`。
3. **最后验**：修补或切版后再次调用 `get_continuity_audit` 与 `inspect_export_readiness` 确认零阻断告警，并用 `suggest_next_actions` 提示进入精准补拍或一键成片导出。

## 检查清单
- [ ] 全集 `get_continuity_audit` 零阻断级错误，无悬空 `stale_upstream`；
- [ ] 所有视觉点评均基于真实检视到的图像/抽帧，绝无臆测；
- [ ] 补拍全部经 `propose_production_plan` 审批，零未授权二次扣费；
- [ ] `inspect_export_readiness` 确认镜头激活 Take、配音与 `-14 LUFS` 响度达标。
