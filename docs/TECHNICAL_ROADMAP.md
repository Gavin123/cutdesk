# CutDesk（导演台）分阶段技术落地实施方案（M0 → M3）

> **关联架构文档**：[docs/ARCHITECTURE.md](ARCHITECTURE.md) · [docs/AGENT_ARCHITECTURE.md](AGENT_ARCHITECTURE.md)  
> **执行守则**：[AGENTS.md](../AGENTS.md)（严格按文档执行，遇卡点须同步修订架构文档）  
> **当前进度**：总体架构与单一 Pi Agent 专项架构已全部拍板定型，下一步直接从 **`M0.1`** 开始编码落地。

---

## 里程碑全景总览

| 里程碑 | 阶段主题 | 核心交付目标 | 验收门禁 |
| :--- | :--- | :--- | :--- |
| **M0** | **干净底座、核心引擎与全链路基建** | `pnpm` Monorepo、共享契约、`@cutdesk/skills` 技能底座、5 层全解耦视频中转与一致性编译内核、SQLite WAL + Durable Job + `PiTaskRunner` + SSE + 三级媒体衍生、Cinema Dark 前端外壳与真端联调 | `pnpm lint / typecheck / test / build` 全绿，真端 SSE 零轮询联调通过 |
| **M1** | **核心四步制片流水线与四维一致性闭环** | 3 分钟开拍向导 + 内置样片、基于 `PiTaskRunner + @cutdesk/skills` 的剧本拆镜与资产/分镜提炼、单人白底主定妆/造型独立单图资产与动态 TTS、虚拟滚动分镜与多 Take 尾帧链、FFmpeg 硬件加速与剪映/FCPXML/SRT 导出 | 零配置新用户在 Chrome 跑通建剧 → 资产 → 分镜/视频 → 成片全闭环 |
| **M2** | **单一 Pi 全量感知协同 Agent 中心与高阶工坊** | `DirectorSessionActor`（主从隔离 + KV 缓存与 65%→25% 水位压缩 + Baseline/Delta 感知 + 脏草稿防冲 + B 类硬闸门 + 批次双档自愈 + 单调工具解锁）、沙箱化双向 MCP、同源 Vue Flow 无限画布（三级 LOD）、AI 剧本工坊、爆款拉片、Colab OAuth 算力桥 | 核心模块单测 + E2E 全绿，总导演四模态精确路由零串台 |
| **M3** | **Electron 双模桌面端与开源首发** | `UtilityProcess` 内嵌托管桌面壳、系统托盘保活、跨盘无损迁移、一键脱敏诊断包、双端 GitHub Actions Release 自动打包与 Clean-Room 终检 | `v1.0.0` 自动产出 macOS / Windows 安装包与 `SHA256SUMS.txt` |

---

## 阶段 M0 · 干净底座、核心引擎与全链路基建（首站立即执行）

> **M0 设计原则**：一致性、5 层中转解耦、Agent 全量感知埋点、60fps 三级媒体管线与 NLE 快捷键原语必须从 M0 第一天落入底座，绝不留债给 M1/M2 返工。

### M0.1 · Monorepo 工程底座与质量门禁初始化
- **精确落盘文件**：
  - `package.json`（锁定 `"engines": { "node": ">=22.19.0" }`；根脚本：`dev`, `build`, `lint`, `typecheck`, `test`, `db:generate`, `clean`）
  - `pnpm-workspace.yaml`（启用 `catalog:` 统一锁定 `typescript`, `zod@^4`, `hono`, `@hono/node-server`, `drizzle-orm`, `drizzle-kit`, `better-sqlite3`, `sharp`, `pino`, `@earendil-works/pi-agent-core@^1.9.0`, `@earendil-works/pi-ai@^1.9.0`, `@modelcontextprotocol/sdk`, `vue`, `vue-router`, `pinia`, `vite`, `tailwindcss`, `reka-ui`, `lucide-vue-next`, `vitest`；显式声明 `onlyBuiltDependencies: ["better-sqlite3", "esbuild", "sharp", "electron"]` 适配 pnpm 10）
  - `tsconfig.base.json`（开启 `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: false`, `moduleResolution: "bundler"`）
  - `eslint.config.mjs`（① `max-lines: ["error", { max: 400, skipBlankLines: true, skipComments: true }]` 严控全部业务 `.ts` 与 `.vue`，显式豁免 `*.test.ts`、生成的数据库迁移与纯静态模型能力字典；② `no-restricted-imports` 强制全仓仅 `apps/server/src/agent/pi-adapter/**` 可引入 `@earendil-works/pi-*`；③ 禁止 `@cutdesk/web` 引入服务端/插件/技能包，禁止全仓引入 `@mastra/*` 或 `@ai-sdk/*`）
  - `vitest.config.ts`（Vitest 4 移除 `vitest.workspace.ts`，改用根级 `vitest.config.ts` 统一调度测试）
- **关键避坑点**：
  - 本机与 CI 均使用 `pnpm 10`，必须提前配置 `onlyBuiltDependencies`，否则 `better-sqlite3` 与 `sharp` 会跳过原生编译导致运行期加载失败。
  - Node 22（`>= 22.19.0`）环境下统一采用 ESM（`"type": "module"`），避免 CJS/ESM 互操作坑。

### M0.2 · `@cutdesk/shared` 单一共享契约层
- **精确落盘文件**：
  - `packages/shared/package.json`、`packages/shared/tsconfig.json`
  - `packages/shared/src/errors/codes.ts`（统一错误码枚举 `CutDeskErrorCode` 与 `ApiResponse<T>` 响应信封）
  - `packages/shared/src/schemas/modality.ts`（四模态、模型时长/分辨率/多模态能力矩阵 Schema）
  - `packages/shared/src/schemas/media.ts`（三级媒体引用 `MediaAssetRef { id, mediaKind, thumbUrl, previewUrl, originalUrl, width, height, durationMs }`）
  - `packages/shared/src/schemas/provider.ts`（`VideoRelayChannelProfile` 5 层配置、`PricingSettings`、云赠金校准 `BudgetCalibration`、市场目录 `MarketPartnerCatalog`）
  - `packages/shared/src/schemas/domain.ts`（带 `generationEpoch` 与 `revision` 的 `Project`、`Shot`、`Take`、`Asset` 基础契约）
  - `packages/shared/src/schemas/continuity.ts`（四维一致性预检报告 `ContinuityAuditReport`、尾帧脏态 `stale_upstream`、角色单人白底双槽白名单枚举）
  - `packages/shared/src/schemas/job.ts`（任务类型、状态机、`initiator / batchId / directorSessionId`、`expectedEpoch`）
  - `packages/shared/src/schemas/command.ts`（`DomainCommandDefinition`、`CostGuardRequirement`、`UndoScope`、`MutationReceipt`、`ExecutionDigest`；**硬约束：所有 Command 入参仅使用 `zod@^4` `z.toJSONSchema()` 纯 JSON 可序列化子集，禁用 `z.date()` / `z.custom()` / 不可逆 `.transform()`**）
  - `packages/shared/src/schemas/skill.ts`（`SkillFrontmatterSchema` 开放技能包 Frontmatter 契约）
  - `packages/shared/src/schemas/telemetry.ts`（`ClientUiBeacon`、`WorkspaceStateBaseline`、`WorkspaceStateDelta`、`ProposedDiffCard`、`CanonicalTurnRecord` [版本化对话落库信封]、`CutDeskDirectorSseEvent`、`EntityChip`、`DirectorChoreographyEvent`、`BatchApprovalCard` [含 `allowAutoHealOnce` 限额自愈授权]）
  - `packages/shared/src/schemas/sse.ts`（全局单通道 SSE 判别联合事件 `CutDeskSseEvent`）
  - `packages/shared/tests/contracts.test.ts`
- **关键实现要点**：严格保持零 `node:*`、零浏览器 API；全部导出同时提供 Zod Schema 与 `z.infer<>` 类型。

### M0.3 · `@cutdesk/providers` 声明式插件与 5 层解耦视频中转内核（DI 纯净架构 + 黄金闭环聚焦）
- **精确落盘文件**：
  - `packages/providers/src/types.ts`、`packages/providers/src/registry.ts`（通过 `ProviderContext` 依赖反转注入 `httpClient: SafeHttpClientPort` 与 `mediaProcessor: MediaProcessorPort`，**零直接 import `sharp`、零自建 `ffmpeg`、零直接调全局 `fetch`**）
  - `packages/providers/src/capabilities/{family-catalog,resolver}.ts`（内置 Seedance / Wan / Sora / Kling / Veo / Vidu / Hailuo / MiniMax / Luma 官方规则库 + 动态解析描述中 `4-15s` / `5s/10s` 并过滤 `300s出` 耗时噪声）
  - `packages/providers/src/dialects/{prompt-compiler,style-splitter}.ts`（`@角色名` / `#场景名` 编译为 `@图片N` / `图N` / `@image_N` / 纯首尾帧；角色参考槽仅限单人白底主定妆或造型单图白名单硬断言；参考模式下首尾帧合并去重与 `@图片N` 序号重排；生图/生视频画风分流）
  - `packages/providers/src/transports/{ports,inline-data-uri}.ts`（M0 先完整定义 4 策略接口槽位并打透默认 `inline-data-uri`；`presigned-put / openai-files-api / s3-staging` 留待 M1.1 结合真实网关联调补齐，避免盲写返工）
  - `packages/providers/src/wire-profiles/{openai-videos-v1,newapi-generations,dry-run,extractor}.ts`（M0 完整定型 `VideoWireProfile` 扩展接口并优先打透黄金闭环 `/v1/videos` + `/v1/videos/generations` + 不扣费 Dry-Run 预检器 + 通用响应/深层嵌套错误/Cloudflare HTML 解包器；`volcengine-ark / dashscope-video / custom-template` 延后至 M1.1 实网补齐）
  - `packages/providers/src/pricing/{aggregator-discovery,cost-estimator}.ts`（NewAPI/OneAPI/Veloera/VoAPI `/api/pricing` 兼容与同步费用预估）
  - `packages/providers/src/plugins/{mock-studio,openai-compat}.ts`
  - `packages/providers/tests/{capability-resolver,dialect-compiler,video-relay-profiles,extractor}.test.ts`
- **关键避坑点**：
  - 严禁出现任何特定中转站域名的硬编码正则判断；任何中转商差异全部表达为 `VideoRelayChannelProfile` 数据配置；严禁直接依赖原生包或绕过 `ctx.httpClient`（`safeFetch`）。
  - `newapi-video-generations` 绝不可把空镜 `refImages[0]` 填入 `image_url` 首帧槽。

### M0.3b · `@cutdesk/skills` 开放技能包骨架与三层无损热覆盖加载器
- **精确落盘文件**：
  - `packages/skills/package.json`、`packages/skills/tsconfig.json`
  - `packages/skills/builtin/core-director/SKILL.md` 及核心 `mode: hybrid` 技能骨架（`storyboard-cinematography`、`character-and-asset-design`、`video-prompt-dialect` 含 `references/{seedance,wan,kling-vidu,pure-frame-i2v}.md`）
  - `packages/skills/src/{frontmatter-parser,overlay-loader,index}.ts`（实现 `项目剧组层 > 用户全局层 > 官方内置层` 三层虚拟路径叠加、零 `"workspace"` 宿主机路径泄露、以及按视频模型家族筛选单一参考切片）
  - `packages/skills/tests/overlay-loader.test.ts`（校验全部内置 `SKILL.md` Frontmatter 合法性、三层覆盖与删除上层恢复官方默认）

### M0.4 · `@cutdesk/server` 可嵌入高性能内核与引擎层
- **精确落盘文件**：
  - `apps/server/src/config/env.ts`（解析全量 `CUTDESK_*` 变量；非 `127.0.0.1` 无 `CUTDESK_ACCESS_TOKEN` 时启动 Fail-Fast）
  - `apps/server/src/security/{crypto,ssrf,path-guard,auth-middleware,logger}.ts`（`AES-256-GCM`、`safeFetch`、`resolveSafePath`、鉴权中间件、`pino` 自动脱敏）
  - `apps/server/src/db/{client,migrate}.ts`、`apps/server/drizzle.config.ts`、`apps/server/src/db/schema/foundation.ts`（落地 M0 **9 张基表**：`media_files`, `provider_configs`, `modality_defaults`, `system_settings`, `projects`, `jobs`, `command_history`, **`proposed_diffs`**, `usage_ledger`；连接启用 `WAL + 256MB mmap + 64MB cache`；迁移前自动备份 `.bak`）
  - `apps/server/src/media/{ingest,gc}.ts`（`sharp` 自动生成内容哈希分桶 `320px thumb` / `960px preview` WebP + 静态路由 `immutable` 缓存头 + **`media_files` 零引用计数物理删除守卫**，禁止删业务记录时盲删共享 `sha256` 磁盘文件）
  - `apps/server/src/engine/sse-hub.ts`（单通道 SSE、15s 心跳、`Last-Event-ID` 500 条环形缓冲补发）
  - `apps/server/src/engine/batch-barrier.ts`（精确 `batch_id` 终态事件监听屏障）
  - `apps/server/src/engine/job-engine.ts`（崩溃自动恢复 `polling` 任务、渠道级并发信号量、429 指数退避、`AbortController` 实时取消、进度 `10%` 关口节流写盘、`generation_epoch` CAS 防乱序写回校验）
  - `apps/server/src/engine/{command-dispatcher,tool-exporter}.ts`（统一命令执行、CostGuard 拦截、脏草稿 `dirtyEntityIds` / `revision` 冲突落库 `proposed_diffs` 协议、Undo 快照入栈，以及 1 份 Zod v4 Command 自动导出 REST / Pi `AgentTool` / MCP Tool 描述符）
  - `apps/server/src/agent/pi-adapter/{runtime-port,transcript-codec,tool-and-model-bridge,event-mapper}.ts`（**全仓唯一允许引用 `@earendil-works/pi-*` 的防腐隔离层**：收口 `streamFn`、`finishTurn`、`prepareNextTurnWithContext` + `agent.state.tools` 双写同步、`CanonicalTurnRecord[]` 水合编解码与稳定 SSE 事件映射）
  - `apps/server/src/agent/{task-runner,safety-gate}.ts`（基于 `pi-adapter/` 的无头 `PiTaskRunner` 基础执行器与 `beforeToolCall` B 类硬拦截闸门）
  - `apps/server/src/routes/{health,events,providers,jobs,projects,commands,media}.ts`
  - `apps/server/src/{app,index}.ts`（`app.ts` 导出无副作用 `createCutDeskServer(options)` 支持静态 Web 托管并写出 `${CUTDESK_DATA_DIR}/server.runtime.json` 运行时锁文件）
  - `apps/server/tests/{db-migration,security,media-ingest,job-engine,command-exporter,pi-sdk-contract,api-e2e}.test.ts`（含 `0.5s` 8 项 `pi-sdk-contract.test.ts` 升级冒烟契约测试）

### M0.5 · `@cutdesk/web` 影视暗色工作台骨架、`apps/desktop` 占位与 CI
- **精确落盘文件**：
  - `apps/web/`（Vite 6 + Vue 3.5 + Vue Router 4 + Pinia + Tailwind CSS v4 + Reka UI + `lucide-vue-next`）
  - `apps/web/src/styles/theme.css`（`Cinema Neutral Dark` 无色偏深灰设计 Token）
  - `apps/web/src/api/{http,sse}.ts` 与 `apps/web/src/composables/{useEventStream,useImeSafeEnter,useKeyboardShortcuts}.ts`（`requestAnimationFrame` 帧对齐微批 SSE 合并 + 全局中文 IME 回车保护 + `⌘K / ⌘Z / ⇧⌘D` 快捷键引擎）
  - `apps/web/src/stores/{system,providers,jobs,history,telemetry}.ts`（含用户键鼠活跃 3 秒防抢焦点状态锁）
  - `apps/web/src/components/layout/AppShell.vue`（44px 紧凑顶栏：Undo/Redo、2×2 四模态快切、SSE 在线指示灯、后台任务环形进度抽屉 + 右侧可拖拽/悬浮 `⇧⌘D` 总导演容器槽位）
  - `apps/web/src/features/m0-workbench/`（M0 联调视图：渠道加密配置 + 连通性探针 + **视频中转 Dry-Run 报文预检** + 并发异步 `mock-studio` 任务实时 SSE 进度与中途取消 + Undo/Redo 验证）
  - `apps/desktop/package.json`、`apps/desktop/src/placeholder.ts`（对齐 Workspace 拓扑与 `UtilityProcess` 宿主契约）
  - `.github/workflows/ci.yml`（Linux / macOS / Windows 矩阵：`pnpm install --frozen-lockfile` → `pnpm lint` → `pnpm typecheck` → `pnpm test` → `pnpm build`）

### M0 验收命令与标准
```bash
pnpm install
pnpm db:generate
pnpm lint          # 校验语法与全仓单文件 < 400 行
pnpm typecheck     # 验证 shared -> providers / server / web 类型 100% 贯通
pnpm test          # 契约、5 层视频中转、方言编译、SQLite WAL 备份迁移、Job 崩溃续跑/429 退避/取消/Epoch CAS、SSRF、三级缩略图、Tool 三端导出全绿
pnpm build         # 全包生产构建通过
```
**真端验证**：运行 `pnpm dev`，打开 Web 工作台确认：① 顶栏 SSE 绿灯且 Network 面板零轮询；② 添加 `openai-compat` 渠道后数据库密钥为密文、界面仅见掩码、点击「协议 Dry-Run 预览」可切换 `/v1/videos` / `/v1/videos/generations` 规范并实时看到对应请求报文；③ 连发 3 个并发模拟任务观察单通道 SSE 平滑推进并成功中途取消其中 1 个；④ 模拟重启 Server 后 `polling` 状态任务自动续跑至 `succeeded`。

---

## 阶段 M1 · 核心四步制片流水线与四维一致性闭环

### M1.1 · 3 分钟开拍向导、内置样片、全功能设置中心与扩展中转协议补齐
- **落盘模块**：
  - `apps/server/src/db/schema/production.ts` + 迁移 `0001_production_graph.sql`（落地 `assets`, `asset_wardrobes`, `asset_relations`, `episodes`, `scenes`, `shots`, `shot_asset_refs`, `takes`）
  - `packages/providers/src/transports/{presigned-put,openai-files-api,s3-staging}.ts` 与 `packages/providers/src/wire-profiles/{volcengine-ark,dashscope-video,custom-template}.ts`（结合真实中转网关实测联调补齐其余扩展投递与报文规范）
  - `apps/web/src/features/onboarding/`（3 步开拍向导：选主力通道 → 连通性一键体检 → 一键载入内置演示样片剧目体验全流程）
  - `apps/web/src/features/settings/`（2×2 四模态默认路由控制台 + 5 层中转可视化表单与 Dry-Run 报文预检 + 通用 S3/R2/OSS 临时桶配置 + GCP/云厂商赠金预算校准与 `/billing/<id>/credits` 直达）
  - `apps/web/src/features/marketplace/`（中立开源「模型与算力市场」面板，支持远端 JSON 热更新一键填入中转 Profile 引导填 Key）

### M1.2 · Step 1：剧本管理与智能拆场拆镜引擎（`PiTaskRunner + @cutdesk/skills` 同源）
- **落盘模块**：`apps/server/src/engine/commands/script-commands.ts`、`apps/web/src/features/studio-pipeline/ScriptStage.vue`
- **关键要点**：
  - 统一通过 `PiTaskRunner` 加载 `@cutdesk/skills` 的 `storyboard-cinematography`（`mode: hybrid`）执行拆镜（绝不另起第二套 LLM SDK，与 M2 总导演 100% 共用同一份技能规范）；
  - 拆镜强制按自然语义切点分镜（`≤15s` 2~3 段、`16~30s` 3~5 段，全文精炼 `≤380` 字），自动提取 `scenes`（含时间段与光影基调）、角色 `@标签`、场景 `#标签` 及多人同框 `spatial_blocking` 左右/前后站位；
  - 拆镜与批量改剧本走 `CommandDispatcher` 自动落 `command_history`，支持一键 `⌘Z` 无损回退。

### M1.3 · Step 2：四维一致性资产工坊与动态 TTS 绑定
- **落盘模块**：`apps/server/src/engine/commands/asset-commands.ts`、`packages/providers/src/plugins/{fish-audio,gemini-vertex}.ts`、`apps/web/src/features/studio-pipeline/AssetStage.vue`
- **关键要点**：
  - 资产提炼与定妆提示词精修统一经 `PiTaskRunner` 装载 `character-and-asset-design` 技能执行；
  - 角色卡片全面废除拼图三视图，收敛为双槽：**主定妆卡（单人正面全身纯净白底，无文字无分格无拼图）**、**造型 / 视角独立单图卡**（支持换装与单人背面/侧脸独立视角，按场次锁定默认造型，每张均可安全进生图与视频参考槽）；
  - 角色配音面板动态读取设置中心所有已启用的 TTS 渠道与音色列表，支持实时试听并强绑定精确 `provider_config_id + voice_id`。

### M1.4 · Step 3：高性能虚拟滚动分镜表、多 Take 审片与一致性雷达
- **落盘模块**：`apps/server/src/engine/{continuity-auditor,commands/shot-commands}.ts`、`apps/web/src/composables/useHoverVideoPool.ts`、`apps/web/src/components/shared/{MentionEditor,TakeFilmstrip,CostContinuityGuard}.vue`、`apps/web/src/features/studio-pipeline/StoryboardStage.vue`
- **关键要点**：
  - `@tanstack/vue-virtual` 虚拟滚动 + 三级 WebP 缩略渲染 + **单例悬停 `<video>` 解码池**（百镜滚动稳居 60fps）；
  - `@/#` 头像自动补全编辑器同步维护 `shot_asset_refs`；右侧 Inspector 原地查看实时编译后的目标模型方言提示词预览；
  - 尾帧接首帧自动抽帧 + 上游 Take 切换自动标脏 `stale_upstream`；批量生成前弹出「费用预估 + Pre-Flight 一致性雷达（含模型时长上限截断警告）」二合一确认条。

### M1.5 · Step 4：LGPL 合规硬件加速成片合成与多格式工业交付
- **落盘模块**：`apps/server/src/media/{ffmpeg-runner,export-formats}.ts`、`apps/web/src/features/studio-pipeline/ExportStage.vue`
- **关键要点**：
  - 纯原生 `child_process.spawn` 封装 `ffmpeg`/`ffprobe`（支持 `AbortSignal` 实时取消与 stderr 百分比解析，零废弃 `fluent-ffmpeg` 依赖）；
  - **LGPL 合规编码策略**：优先使用宿主机 PATH `ffmpeg` 或 LGPL 构建版（启用 macOS `h264_videotoolbox` / Windows `h264_nvenc · h264_qsv · h264_amf` 硬编 + Cisco `libopenh264` 软编兜底，不静态捆绑 GPL `libx264`）；实现**镜头级内容哈希归一化切片缓存**（单镜重拍后重导出整集提速 5~10 倍）；
  - 主线交付标准工业格式：**MP4 成片（`-14 LUFS` 响度统一 + BGM 人声闪避 + ASS 字幕烧录）/ FCPXML（Premiere · DaVinci Resolve）/ SRT 字幕**；
  - **可选扩展模块**：剪映草稿导出（因属非官方易变格式）封装为独立可插拔 Exporter 插件，按需维护，绝不阻塞 M1 标准交付主线。

### M1 验收标准
- 零配置新用户通过开拍向导载入样片或配置渠道，在真实 Chrome 中流畅跑完「建剧 → 拆镜 → 单人白底资产与 TTS 绑定 → 多 Take 视频生成（含尾帧接戏与超长拦截提醒）→ 硬件加速 MP4 + FCPXML/SRT/剪映导出」，100 镜头压测下滚动与悬停播放内存平稳不卡顿。

---

## 阶段 M2 · 全量感知协同 Agent 中心与高阶原创工作台

### M2.1 · 单一 Pi 引擎全量感知 AI 总导演（严格按 `docs/AGENT_ARCHITECTURE.md` 实施）
- **落盘模块**：
  - `apps/server/src/db/schema/agent.ts` + 迁移 `0002_canvas_director_mcp.sql`（落地 `canvas_nodes`, `canvas_edges`, `director_sessions`, `director_memories`, `production_checklists`, `mcp_servers`；注：`proposed_diffs` 已于 M0.4 建表）
  - `apps/server/src/agent/{session-actor,context-governor,state-diff-pulse,skill-runtime,vision-qa}.ts`（全部通过 `pi-adapter/` 防腐层调用 `@earendil-works/pi-*`）
  - `apps/web/src/features/director/`（停靠/悬浮双态总导演面板、框选 Entity Chips 投喂、内嵌批量费用与一致性审批卡 [含 `allowAutoHealOnce` 可选勾选]、脏草稿冲突 `ProposedDiffCard` 对比采纳、行内 Diff 回执单步撤销、跟随导演视角切换与 3 秒防抢焦点退让 HUD）
- **关键要点**：
  - **主从上下文隔离与跨版本无坏档落库**：`DirectorSessionActor`（LRU 15m 闲置卸载，经 `transcript-codec.ts` 存取版本化 `CanonicalTurnRecord[]`）遇整集拆镜/批量审片等重任务内部派生 `PiTaskRunner`，仅回传 `≤500 tokens` `ExecutionDigest`；
  - **KV 缓存与上下文治理**：前缀字节冻结 + `convertToLlm` 3 轮固化摘要老化 + `prepareNextTurnWithContext` 中按 `(usage.input + usage.cacheRead + usage.cacheWrite) >= 0.65 * contextWindow` 触发 65%→25% 断点压缩与 `isContextOverflow` 自动自愈；
  - **零页面 Adapter 全态感知**：`Baseline + State-Diff Pulse` 无变化 `0 token` 零注入、有变化追加精准 `<workspace_delta>`；
  - **协同与批次自治**：`beforeToolCall` B 类代码级硬拦截 + `finishTurn` `.some()` 返回 `{ action: 'end' }` 防多工具并调漏拦 + 脏草稿自动降级 `proposed_diffs` + `JobBatchBarrier` 终态唤醒默认执行 Anchor-Diff 视觉审片（Pi 原生 `ImageContent` / 视频 3 帧胶片）并挂精准补拍确认卡（显式勾选支持最多 1 次限额自愈）；
  - **Skill 渐进解锁**：`activate_skill` 在 `prepareNextTurnWithContext` 中**双写 `context.tools`（via `declareToolChanges` 尾部声明保缓存）与 `agent.state.tools`**，视频技能按当前激活模型家族精准挂载单份 `references/<family>.md`。

### M2.2 · 沙箱化双向标准 MCP 生态
- **落盘模块**：`apps/server/src/mcp/{server,sandbox-client}.ts`、`apps/server/src/mcp-stdio.ts`、`apps/web/src/features/settings/McpSettingsPanel.vue`
- **关键要点**：
  - **MCP Server（Streamable HTTP / SSE）**：基于 `@modelcontextprotocol/sdk` 在唯一 `Core Server` 内暴露 `UnifiedToolExporter` 全部能力（`/api/v1/mcp`），供外部客户端直接指挥导演台；
  - **本地 `mcp-stdio.ts` 薄 HTTP 转发桥（严禁直连 SQLite！）**：当 Claude Code / Cursor / OpenCode 以子进程拉起 `mcp-stdio.ts` 时，**绝不打开 `cutdesk.db` 跑第二套引擎**，而是读取 `${CUTDESK_DATA_DIR}/server.runtime.json` 中的端口与握手 Token，将 Stdio JSON-RPC 透明转发至本机唯一活跃的 `http://127.0.0.1:<port>/api/v1/mcp`，彻底杜绝 SQLite 写锁冲突与 SSE/并发信号量脑裂；
  - **MCP Client（最小权限沙箱）**：支持可视化表单 + 粘贴 `mcpServers` JSON 一键批量导入，桌面端启动自动补全 `nvm` / Homebrew / `uvx` 工具链 `PATH`；本地 `stdio` 子进程强制白名单清洗环境变量（**硬性剥离 `CUTDESK_SECRET_KEY` / `CUTDESK_ACCESS_TOKEN`**）并施加 `30s` 超时与 `24KB` 输出截断。

### M2.3 · 单源双视图 Vue Flow 无限画布与人物关系图谱
- **落盘模块**：`apps/web/src/stores/canvas.store.ts`、`apps/web/src/features/studio-canvas/`（`InfiniteCanvasView.vue`、三级 LOD 节点组件、`CharacterRelationGraph.vue`）
- **关键要点**：
  - 实体投影节点（`entity_projection`）直接消费 `projectGraphStore`，切视图 0ms 零延迟同步；开启 `onlyRenderVisibleElements` + 三级缩放 LOD（`<0.4x / 0.4~0.85x / ≥0.85x`）+ `shallowRef` 隔离；
  - 自由节点（`freeform`）支持多模型扇出对比，满意结果一键执行 `PromoteTakeToShot` 晋升正式分镜 Take。

### M2.4 · 独立 AI 剧本工坊（Writer Studio）
- **落盘模块**：`apps/web/src/features/writer/`、`apps/server/src/routes/writer.ts`
- **关键要点**：四阶段金字塔互动编剧（灵感选项 → 故事圣经 → 分集大纲 → 直拍标准剧本），内置剧本冲突诊断审稿，支持一键转入剧集生产管线并写入项目长期记忆。

### M2.5 · 爆款拉片工坊（Viral Studio）与开源 Colab OAuth 算力桥（可选扩展模块）
- **落盘模块**：`apps/server/src/media/shot-detector.ts`、`packages/providers/src/plugins/comfyui-colab.ts`、`apps/web/src/features/viral/`
- **关键要点**：
  - **Viral Studio**：FFmpeg 自动切点检测 + 逐镜景别/节奏/运镜/台词结构化拆解，一键套用配方生成新剧分镜骨架；
  - **Colab 弹性算力桥（独立可插拔扩展模块，不阻塞 M2 主线验收）**：零硬编码密钥的浏览器 **Google OAuth 2.0（Loopback + PKCE S256）** 登录 + 本机凭据导入，ComfyUI 热预热同步顶栏中枢，生成产物拉回本地后立即清理云端临时文件（隐私零残留），无网盘自动走 HuggingFace 直拉。

### M2 验收标准
- `pi-sdk-contract.test.ts` 8 项升级契约单测全绿（含多工具并发下 `finishTurn` 强制挂起、`prepareNextTurnWithContext` + `state.tools` 双写解锁、`input+cacheRead+cacheWrite` 65% 水位压缩与 `CanonicalTurnRecord[]` 落盘水合）；
- 总导演全模态按精确 `config_id` 路由零误发；运行中 `steer()` 插话转向生效；命中用户未保存手稿自动转 `proposed_diffs` 零覆写；无令牌调用 B 类扣费工具被 `beforeToolCall` 100% 拦截；后台批次完片自动触发 Anchor-Diff 视觉审片并按授权档位停在补拍审批卡或限额自愈 1 轮封顶；
- 分镜表与画布双屏并行操作时 3 秒防抢焦点退让生效；外部 Claude Code/Cursor 通过 `mcp-stdio.ts` 薄转发桥与 `/api/v1/mcp` 成功编排建剧且无 SQLite 写锁脑裂，第三方 Stdio MCP Client 沙箱环境变量清洗测试全绿。

---

## 阶段 M3 · Electron 双模桌面端、自动化发布与开源首发

### M3.1 · 全新 Electron `UtilityProcess` 桌面壳
- **落盘模块**：
  - `apps/desktop/src/utility/server-host.ts`（在受控子进程中加载 `createCutDeskServer({ staticWebDir, dataDir, port: 0 })` 并经 `MessagePort` 回传端口与握手密钥）
  - `apps/desktop/src/main/{window,tray,storage-migration,diagnostics,updater}.ts`
  - `apps/desktop/src/preload/index.ts`
- **关键要点**：
  - **系统托盘后台保活**：关闭主窗口时若仍有运行中的视频生成或 FFmpeg 渲染任务，提醒并最小化至托盘保活，绝不误杀长任务；
  - **跨磁盘无损存储迁移**：向导式将 `CUTDESK_DATA_DIR`（含 SQLite WAL checkpoint 后单文件与分桶媒体库）安全迁移至大容量外置盘/数据盘并校验 SHA256；
  - **一键导出脱敏诊断包**：自动打包 `pino` 脱敏日志、系统环境与 FFmpeg 探测摘要、脱敏后的渠道协议配置（零 Key、零用户隐私剧本与素材），大幅降低社区排障成本。

### M3.2 · 跨平台自动化构建、双 ABI 隔离与 LGPL FFmpeg 合规发布流水线
- **落盘文件**：`.github/workflows/release.yml`、`apps/desktop/electron-builder.yml`
- **关键要点**：
  - **原生模块双 ABI 隔离（不破坏本地 `pnpm dev`）**：打包前严禁在根 Workspace 直接运行 `@electron/rebuild`；必须先通过 `pnpm --filter @cutdesk/desktop deploy --prod apps/desktop/.stage` 拷贝独立生产依赖树，仅在 `.stage` 目录内按目标平台编译 Electron ABI 的 `better-sqlite3` 与 `sharp`；
  - **`asarUnpack` 强制解包**：`electron-builder.yml` 显式配置 `asarUnpack: ["**/node_modules/better-sqlite3/**", "**/node_modules/sharp/**", "**/node_modules/@img/**"]`，防止生产态 `UtilityProcess` 无法 `dlopen` 归档内原生动态库；
  - **FFmpeg LGPL 合规分发**：桌面端默认优先复用宿主机 PATH `ffmpeg`；若缺失则随附 LGPL 构建版（硬件编码 + `libopenh264` 兜底，零 GPL `libx264`）或在首次启动向导一键下载独立二进制至 `${CUTDESK_DATA_DIR}/bin/`，以独立进程调用实现 100% 开源合规；
  - Tag（如 `v1.0.0`）推送触发 GitHub Actions 矩阵构建 macOS（`x64` / `arm64`）与 Windows（`x64` NSIS 安装包），清理冗余产物并生成 `SHA256SUMS.txt` 附于 GitHub Release。

### M3.3 · 开源社区文档与 Clean-Room 终检发布
- **落盘文件**：中英双语 `README.md` / `README.en.md`、`CONTRIBUTING.md`（含新增 `CutDeskProviderPlugin` 插件开发 5 分钟指南）、`SECURITY.md`
- **Clean-Room 终检门禁**：
  1. 全仓正则扫描零 `huobao` / `cineloom` / 私有密钥 / 硬编码商家域名；
  2. 全仓依赖许可证合规审计（无 GPL/CC-NC 传染性依赖）；
  3. 桌面端安装包真机冷启动验收（零外部 Node 依赖、开箱即用），正式公开仓库并发布 `v1.0.0`。

---

### M3.4 · 全站 Design System v2 视觉重塑、GCP/Colab 生产级接入与双模私有打包（2026-12-10 追加落地）
- **安全构建隔离**：开源构建（`pnpm run dist:intel` / `dist:arm64` / `dist:win`）始终保持 `optional-seed/` 为空目录（零私密配置）；支持通过环境变量 `CUTDESK_PRIVATE_SEED_FILE` 在私有部署启动时由 `apps/server/src/security/private-seed.ts` 幂等加密落库（AES-256-GCM + `0o600` Colab 保险箱），并移除 `electron-builder.yml` 硬编码双 arch 与 `@cutdesk/web` 运行期冗余依赖。
- **GCP Vertex AI 四模态与 0 扣费额度校准**：通过 `ProviderContext.gcpAuthProvider` 注入纯 `node:crypto` RS256 Service Account JWT 认证，`gemini-vertex` 覆盖 Text / Image（原生生图 + Imagen） / Video（Veo `:fetchPredictOperation`） / TTS（Gemini TTS + PCM→WAV），配套 `/api/v1/providers/:id/gcp-quota` 与 `/gcp-calibration`。
- **Google Colab 开源直连算力桥**：纯 TS 实现 Loopback + PKCE OAuth 2.0、本机凭据一键导入、Official/Tunnel 双协议 GPU 调度、安全排队熔断与多模型 ComfyUI 目录（`/api/v1/colab/*` + `ColabComputeModal`）。
- **Design System v2 全页面升级**：支持 `Obsidian Cinema Dark` + `Editorial Light` 双主题切换、52px 毛玻璃顶栏 + 4 模态统一模型中枢、`ProjectsHomeView` 项目启动台（原研发联调页移至 `/dev-workbench`）、带 `StudioSplitter` 与垂直步骤轨的四步 NLE 制片台、升级版总导演/无限画布/剧本工坊/爆款拉片与设置中心。

---

### M3.5 · 全局总导演与工作区感知架构升级（2026-12-13）
- **Wave 1（已落地：阶段 A + B + C）**：
  - **共享契约与无损迁移**：`DirectorSessionSummary/Detail` 升级为 `scope: 'global' | 'project'` 判别联合，新增窗口工作区元数据 `ClientWorkspaceMetaSchema`；`director_sessions.project_id` 通过 6 步事务内无损重建迁移（`0003_steep_vector.sql` + `PRAGMA foreign_key_check`）变为可空。
  - **服务端双作用域与 8 处跨项目硬守卫**：新增 `scope-guard.ts`、`session-ui-cache.ts`、`session-query-store.ts`、`director-global-tools.ts`，全局会话零项目读写/零记忆污染且自带只读 `list_projects_overview`；窗口级信标单调 `seq`、60s 在线态、`patchWindowStateFromAck`、定向 SSE（实时 + `Last-Event-ID` 补发）与异窗口运行中 `steer` 409 拦截全面落地。
  - **前端零隐式绑定与透明协作**：`useDirectorWorkspace` 成为唯一路由→作用域驱动；独立工坊接入按作用域隔离的内存草稿箱（`workshop-draft.store.ts`）、三选一草稿防丢守卫（`WorkshopProjectSelect`）与显式沉淀弹窗（`DirectorPromoteToProjectModal`）；总导演面板升级 `DirectorContextBar` 双徽标与可展开「导演视野」快照；`SkillsManagementPanel` 改用显式作用域下拉框。
- **Wave 2（已落地：阶段 D + 阶段 E）**：
  - **阶段 D**：新增单窗口纯内存 `WorkspaceSnapshotCache`、`POST /api/v1/director/workspace-snapshot`、`persistText`/`sseSummary` 零落盘脱敏门禁、`read_workspace_text`（大纲/区间/检索/选区）、`review_workspace_document` 与共用的 `writer-long-text.ts` 全篇分片审稿引擎（根治 `/writer/diagnose` 6,000 字静默截断），前端接入 `useWorkshopSnapshotSync` 预发送刷新与 `<WriterDraftProposalBanner>` 非破坏性局部修订建议（支持版本校验与单步本地撤销）；
  - **阶段 E**：彻底移除 `routes/viral.ts` `SAMPLE_CUTS` 假切点、修复 `ViralStudioView.vue` `activeRecipe?.mediaFileId ?? uploadedMediaId` 原片混源缺陷，新增 `media/viral-frame-extractor.ts` 受控有界 JPEG 抽帧（≤6 帧/140KB）贯通 `/api/v1/viral/analyze` 真实视觉证据分级，以及项目总导演 `inspect_workspace_video` 逐镜抽帧检视工具（跨项目拦截、无视觉诚实降级、零 base64 落盘）。
