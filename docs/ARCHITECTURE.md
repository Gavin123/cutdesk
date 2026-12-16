# CutDesk（导演台）总体系统结构与架构设计说明书

> **版本**：v1.6（2026-12-14 升级 `@earendil-works/pi-coding-agent@^1.10.0` `AgentSession` + JSONL 双层存储）
> **更新日期**：2026-12-14
> **定位**：100% 自主可控、Clean-Room 全新底座、本地优先、高一致性、非线性剪辑级体验的 AI 影视 / 短剧 / 漫剧全流程制片工作台（Apache-2.0）。  
> **专项详设**：Pi Agent 进程沙箱、上下文治理、全态感知、协同、4 重 Pi SDK 升级防腐层与 Skill 规范详见 [docs/AGENT_ARCHITECTURE.md](AGENT_ARCHITECTURE.md)。

---

## 目录

1. [总体拓扑、包目录结构与双模宿主架构](#1-总体拓扑包目录结构与双模宿主架构)
2. [全维度「一致性」架构体系](#2-全维度一致性架构体系)
3. [5 层全解耦视频与多模态中转引擎](#3-5-层全解耦视频与多模态中转引擎)
4. [Agent 中心：全量感知与人机同屏协同架构](#4-agent-中心全量感知与人机同屏协同架构)
5. [非线性剪辑级（NLE）交互体验架构](#5-非线性剪辑级nle交互体验架构)
6. [百镜千图 60fps 全栈高性能底座](#6-百镜千图-60fps-全栈高性能底座)
7. [全量核心数据库 Schema 全景与安全运维基线](#7-全量核心数据库-schema-全景与安全运维基线)

---

## 1. 总体拓扑、包目录结构与双模宿主架构

### 1.1 技术栈全景

| 分层 | 核心选型 | 关键设计考量 |
| :--- | :--- | :--- |
| **工程治理** | `pnpm 10` Workspace + Node `>= 22.19.0` + TypeScript 5.8 + ESLint + Vitest | `catalog:` 统一锁定跨包版本；`onlyBuiltDependencies` 显式放行原生模块；ESLint 强制业务文件 `< 400 行`（测试/迁移/纯静态字典豁免）并封锁 Pi 单点进口 |
| **共享契约层** | `@cutdesk/shared`（`zod@^4`） | 零 `node:*` / `DOM` 依赖，前后端、插件包、桌面端唯一事实源；Command 入参严格采用 `z.toJSONSchema()` 原生可表达子集 |
| **多模态插件层** | `@cutdesk/providers`（纯 TS + 依赖反转 DI） | 仅依赖 `@cutdesk/shared`；通过 `ProviderContext` 注入 `httpClient`（`safeFetch`）与 `mediaProcessor`（`sharp` + `FFmpegProcessPool`），零原生模块与商家域名耦合 |
| **开放技能包层** | `@cutdesk/skills`（Markdown + Zod Frontmatter） | 8 大官方内置 `mode: hybrid` 技能与模型家族方言参考切片，支持三层无损热覆盖与社区纯文档 PR |
| **服务端内核** | `@cutdesk/server`（`Hono` + `Drizzle ORM` + `better-sqlite3` + `sharp` + `pino`） | 导出无副作用 `createCutDeskServer()`；同步 SQLite WAL 事务高吞吐；自研无废弃依赖的 LGPL 合规 FFmpeg 子进程池 |
| **唯一 AI 与 MCP 底座** | `@earendil-works/pi-coding-agent@^1.10.0` + `@earendil-works/pi-agent-core@^1.10.0` + `@earendil-works/pi-ai@^1.10.0` + `@modelcontextprotocol/sdk` | **全站彻底清退 `@mastra/*` 与 `@ai-sdk/*`**，所有交互式总导演与无头流水线 AI 任务统一经 `pi-adapter/` 单点防腐层收敛至 Pi 1.10 `AgentSession` 引擎 |
| **前端工作台** | `@cutdesk/web`（`Vite 6` + `Vue 3.5` + `Vue Router 4` + `Pinia` + `Tailwind CSS v4` + `shadcn-vue (Reka UI)` + `lucide-vue-next`） | 极速冷启动、影视暗色高密度组件 100% 源码可控；`@tanstack/vue-virtual` 虚拟滚动 + `@vue-flow/core` 无限画布 |
| **桌面端宿主** | `@cutdesk/desktop`（`Electron` + `UtilityProcess`） | 桌面端以受控子进程内嵌启动服务端与静态托管前端，统一 Electron ABI 且不阻塞主进程 UI |

### 1.2 Monorepo 完整包拓扑结构

```text
cutdesk/
├── LICENSE                                  # Apache-2.0 完整许可证
├── NOTICE                                   # CutDesk Contributors 版权声明
├── AGENTS.md                                # 仓库级 AI 协作与编码宪章（CLAUDE.md 软链）
├── README.md / README.en.md                 # 中英双语开源主页与文档导航
├── pnpm-workspace.yaml                      # Workspace + catalog + onlyBuiltDependencies
├── tsconfig.base.json                       # Strict TS 基线（noUncheckedIndexedAccess 等）
├── eslint.config.mjs                        # 含 max-lines: 400 门禁与跨包依赖边界检查
├── vitest.config.ts                         # 全仓统一 Vitest 4 测试配置（替代已移除的 vitest.workspace.ts）
├── docs/
│   ├── ARCHITECTURE.md                      # 本文档：总体结构与架构设计规范
│   ├── AGENT_ARCHITECTURE.md                # 单一 Pi Agent 引擎专项架构详设（进程/上下文/感知/协同/Skill）
│   └── TECHNICAL_ROADMAP.md                 # M0 → M3 分阶段技术落地实施方案
├── packages/
│   ├── shared/                              # @cutdesk/shared（唯一事实源）
│   │   └── src/
│   │       ├── errors/codes.ts              # 全站结构化错误码与 API 信封类型
│   │       ├── schemas/
│   │       │   ├── modality.ts              # 四模态枚举与模型能力矩阵 Schema
│   │       │   ├── media.ts                 # 三级媒体衍生引用（MediaAssetRef）Schema
│   │       │   ├── provider.ts              # 渠道配置、5层视频中转 Profile、市场目录、云赠金校准 Schema
│   │       │   ├── domain.ts                # Project / Episode / Scene / Shot / Asset / Take / Canvas 领域 Schema
│   │       │   ├── continuity.ts            # 四维一致性审计、槽位隔离与尾帧链状态 Schema
│   │       │   ├── job.ts                   # Durable Job 状态机、批次屏障与进度负载 Schema
│   │       │   ├── command.ts               # 统一 DomainCommand 契约、CostGuard 与 Undo 快照 Schema
│   │       │   ├── skill.ts                 # SkillFrontmatterSchema 开放技能契约
│   │       │   ├── telemetry.ts             # ClientUiBeacon / WorkspaceStateDelta / ProposedDiff / ApprovalCard Schema
│   │       │   └── sse.ts                   # 全局单通道 SSE 判别联合事件协议
│   │       └── index.ts
│   ├── skills/                              # @cutdesk/skills（官方内置 8 大混合技能包 + 模型方言参考切片）
│   │   ├── builtin/                         # core-director / storyboard-cinematography / video-prompt-dialect 等 SKILL.md
│   │   └── src/overlay-loader.ts            # 三层无损热覆盖加载器（项目 > 用户 > 内置）与 Frontmatter 校验
│   └── providers/                           # @cutdesk/providers（声明式四模态插件与中转引擎）
│       └── src/
│           ├── types.ts                     # CutDeskProviderPlugin / ProviderContext 核心接口
│           ├── registry.ts                  # 插件注册表与热扩展装载器
│           ├── capabilities/
│           │   ├── family-catalog.ts        # 内置官方模型家族能力规则库（Seedance/Wan/Sora/Kling/Veo/Vidu/Hailuo等）
│           │   └── resolver.ts              # 三层优先级能力解析器（渠道覆盖 > 动态探测 > 家族知识库）
│           ├── dialects/
│           │   ├── prompt-compiler.ts       # 一致性语义提示词方言编译器（@角色名 -> @图片N/图N + 脸靠图不靠词）
│           │   └── style-splitter.ts        # 生图/生视频画风注入分流器（视频纯正向 15~28 字中文光影词）
│           ├── transports/
│           │   ├── ports.ts                 # 依赖反转抽象端口（SafeHttpClientPort / MediaProcessorPort，零 sharp/ffmpeg 直引）
│           │   ├── inline-data-uri.ts       # 策略 A：通过注入的 mediaProcessor 压缩优化后输出 Data URI
│           │   ├── presigned-put.ts         # 策略 B：通用声明式预签名 PUT 直传（零域名硬编码 + Hash 缓存，M1.1 实网补齐）
│           │   ├── openai-files-api.ts      # 策略 C：/v1/files Multipart 上传（M1.1 实网补齐）
│           │   └── s3-staging.ts            # 策略 D：用户自配 S3/R2/OSS/COS 公网中转桶（M1.1 实网补齐）
│           ├── wire-profiles/
│           │   ├── openai-videos-v1.ts      # /v1/videos (input/parameters)
│           │   ├── newapi-generations.ts    # /v1/videos/generations (扁平参数)
│           │   ├── volcengine-ark.ts        # /api/v3/contents/generations/tasks
│           │   ├── dashscope-video.ts       # 阿里百炼/万相透传规范
│           │   ├── custom-template.ts       # 万能 JSON 模板与路径映射器
│           │   ├── dry-run.ts               # 不扣费协议报文干跑预检器
│           │   └── extractor.ts             # 通用响应提取、状态归一化与深层错误/HTML 解包器
│           ├── pricing/
│           │   ├── aggregator-discovery.ts  # NewAPI/OneAPI/Veloera/VoAPI /api/pricing 与 /v1/models 探测
│           │   └── cost-estimator.ts        # 同步单价/总价预估与云赠金预算计算器
│           ├── market/
│           │   └── catalog-loader.ts        # 可热更新「模型与算力市场」远端 JSON 加载与离线回退
│           └── plugins/
│               ├── mock-studio.ts           # 零密钥全模态确定性模拟插件（用于联调、测试与新手演练）
│               ├── openai-compat.ts         # 通用 OpenAI 兼容四模态插件（内置 5 层视频中转引擎）
│               ├── gemini-vertex.ts         # Gemini / GCP Vertex（含赠金校准直达与 TTS）
│               ├── fish-audio.ts            # Fish Audio 一等 TTS 插件
│               └── comfyui-colab.ts         # 开源 Colab OAuth + ComfyUI 弹性 GPU 算力桥
├── apps/
│   ├── server/                              # @cutdesk/server（可嵌入 Hono 服务内核）
│   │   └── src/
│   │       ├── config/env.ts                # CUTDESK_* 环境变量解析与 Fail-Fast 校验
│   │       ├── security/
│   │       │   ├── crypto.ts                # AES-256-GCM 凭据加密与掩码工具
│   │       │   ├── ssrf.ts                  # safeFetch DNS 解析后 IP 拦截器
│   │       │   ├── path-guard.ts            # resolveSafePath 防目录穿越
│   │       │   ├── auth-middleware.ts       # CUTDESK_ACCESS_TOKEN 鉴权中间件
│   │       │   └── logger.ts                # pino 全局自动脱敏日志器
│   │       ├── db/
│   │       │   ├── client.ts                # better-sqlite3 WAL + 256MB mmap 高性能连接
│   │       │   ├── migrate.ts               # 启动自动迁移 + 变更前自动 .bak 快照备份
│   │       │   ├── schema/                  # 模块化 Drizzle Schema（M0 基础表 + M1/M2 业务表）
│   │       │   └── repositories/            # Repository 抽象层（预留未来 PostgreSQL 适配）
│   │       ├── media/
│   │       │   ├── ingest.ts                # 三级媒体衍生管线（320px thumb / 960px preview / original）
│   │       │   ├── ffmpeg-runner.ts         # 零第三方废弃包封装：硬件编码探测、尾帧抽取、3帧胶片、切片缓存
│   │       │   └── export-formats.ts        # MP4 (-14 LUFS + BGM 闪避 + ASS) / 剪映草稿 / FCPXML / SRT
│   │       ├── engine/
│   │       │   ├── sse-hub.ts               # 全局单通道 SSE 总线 + 15s 心跳 + Last-Event-ID 环形缓冲
│   │       │   ├── job-engine.ts            # Durable Job Engine（崩溃续轮询/渠道并发/429 退避/AbortController/Epoch CAS）
│   │       │   ├── batch-barrier.ts         # 精确 batch_id 事件监工屏障（零轮询唤醒总导演接力）
│   │       │   ├── continuity-auditor.ts    # Pre-Flight 一致性预检雷达引擎
│   │       │   ├── command-dispatcher.ts    # 统一命令内核（Zod + CostGuard + Undo 快照 + SSE Delta）
│   │       │   └── tool-exporter.ts         # 1份 Zod Command 自动导出 REST / Pi AgentTool / MCP Tool
│   │       ├── agent/
│   │       │   ├── pi-adapter/              # 全仓唯一允许 import @earendil-works/pi-* 的防腐隔离层（单文件 < 400 行）
│   │       │   │   ├── session-port.ts      # + tool-bridge.ts：稳定业务契约、BUILTIN_CODING_TOOLS、prepareArguments/annotations/promptGuidelines 桥接
│   │       │   │   ├── director-session.ts  # AgentSession 封装（双保险禁 coding 工具 + 原生 Auto Retry/Compaction + finishTurn 混合批强停）
│   │       │   │   ├── director-extension.ts # + context-lifecycle.ts / context-projection-hook.ts：B 类闸门、零失忆基线、滚动压缩、context_edit 去噪、CacheStats
│   │       │   │   ├── session-jsonl-view.ts # + session-jsonl-ops.ts：SessionManager 读写、原生 createBranchedSession Fork 与 CanonicalTurnRecord[] 单向投影
│   │       │   │   ├── provider-bridge.ts   # + provider-relays.ts / relay-helpers.ts：ModelRuntime 原生多协议路由与认证缓存（含 Anthropic /v1 剥离与三协议 400 视觉降级）
│   │       │   │   ├── headless-runner.ts   # 态 B 内存态无头运行原语（SessionManager.inMemory() + 原生 Auto Retry）
│   │       │   │   ├── event-mapper.ts      # Pi AgentSessionEvent ➔ 稳定 CutDeskDirectorSseEvent（含重试防抖桥）
│   │       │   │   └── index.ts             # 统一对外稳定出口门面
│   │       │   ├── session-store.ts         # SQLite 轻量索引（pi_session_file + turn_count）+ 老库迁移 + 磁盘 JSONL 清理
│   │       │   ├── session-actor.ts         # 态 A：DirectorSessionRegistry 有状态主循环（15m LRU dispose）
│   │       │   ├── task-runner.ts           # 态 B：PiTaskRunner 无头隔离子实例（runSkillTaskWithChannel 收口 6 处入口）
│   │       │   ├── context-governor.ts      # 前缀冻结 + 3轮固化摘要老化 + (input+cacheRead+cacheWrite) 65%→25% 水位压缩
│   │       │   ├── state-diff-pulse.ts      # 零页面 Adapter 信标融合 + Baseline/State-Diff 增量感知脉冲
│   │       │   ├── skill-runtime.ts         # L1/L2/L3 渐进技能加载与会话内单调工具热解锁
│   │       │   └── vision-qa.ts             # Anchor-Diff 定妆对照 + 视频 3 帧胶片（Pi 原生 ImageContent 回传）
│   │       ├── mcp/
│   │       │   ├── server.ts                # @modelcontextprotocol/sdk 对外 Streamable HTTP / SSE
│   │       │   └── sandbox-client.ts        # 外部 Stdio MCP 沙箱子进程管理（剥离敏感 env + 30s 超时 + PATH 补全）
│   │       ├── mcp-stdio.ts                 # 对外 Stdio ↔ 本机 HTTP (/api/v1/mcp) 薄代理桥（严禁直连 SQLite！）
│   │       ├── routes/                      # 语义化 REST API（health / events / providers / jobs / projects / commands / director / mcp）
│   │       ├── app.ts                       # 导出无副作用 createCutDeskServer(options)
│   │       └── index.ts                     # 独立 Node / Docker 启动入口
│   ├── web/                                 # @cutdesk/web（仅依赖 @cutdesk/shared）
│   │   └── src/
│   │       ├── api/                         # 强类型 HTTP 客户端 + rAF 微批 SSE 连接器
│   │       ├── stores/                      # 领域 Pinia Stores（system / providers / jobs / projectGraph / canvas / history / telemetry / director）
│   │       ├── composables/                 # useEventStream / useImeSafeEnter / useKeyboardShortcuts / useHoverVideoPool / useCostGuard
│   │       ├── components/
│   │       │   ├── ui/                      # shadcn-vue (Reka UI + Tailwind v4) 原子原语
│   │       │   ├── layout/                  # Cinema Neutral Dark 三栏 AppShell（顶栏快切 + 主区 + Inspector/总导演分屏）
│   │       │   └── shared/                  # CommandPalette(⌘K) / MentionEditor(@/#) / CostContinuityGuard / TakeFilmstrip / MediaLightbox
│   │       └── features/                    # 垂直业务切片（每个 .vue 严格 < 400 行）
│   │           ├── onboarding/              # 3 分钟开拍向导 + 内置演示样片
│   │           ├── projects/                # 剧目管理
│   │           ├── studio-pipeline/         # 四步流水线（剧本 / 一致性资产与TTS / 虚拟滚动分镜 / 硬件导出）
│   │           ├── studio-canvas/           # 同源 Vue Flow 无限画布（三级 LOD）+ 人物关系图谱
│   │           ├── director/                # 常驻/悬浮总导演面板（Entity Chips / 审批卡 / 行内 Diff 回执 / 跟随切换）
│   │           ├── writer/                  # 四阶段金字塔 AI 剧本工坊
│   │           ├── viral/                   # 爆款拉片与复刻工坊
│   │           ├── settings/                # 2×2 控制台 + 5 层中转与 Dry-Run 预检 + 云赠金校准 + MCP
│   │           └── marketplace/             # 透明开源「模型与算力市场」面板
│   └── desktop/                             # @cutdesk/desktop（Electron 双模宿主）
│       └── src/
│           ├── main/                        # 窗口管理、系统托盘保活、跨盘迁移向导、自动更新、脱敏诊断包打包
│           ├── preload/                     # 最小权限 contextBridge IPC 暴露
│           └── utility/server-host.ts       # UtilityProcess 内嵌拉起 createCutDeskServer() + 托管 web/dist
└── .github/workflows/
    ├── ci.yml                               # 三平台 Lint(<400行) + Typecheck + Vitest + Build
    └── release.yml                          # M3 Tag 触发 macOS/Windows 安装包 + SHA256 发布
```

### 1.3 跨包单向依赖拓扑（DAG）

```mermaid
flowchart TD
    Shared["@cutdesk/shared<br/>纯 Zod 契约 / 状态机 / SSE / Skill 契约"]
    Providers["@cutdesk/providers<br/>声明式插件 / 5 层视频中转 / 一致性编译"]
    Skills["@cutdesk/skills<br/>8 大内置 SKILL.md / 模型方言切片 / 三层热覆盖"]
    Server["@cutdesk/server<br/>可嵌入 Hono 内核 / 单一 Pi 引擎 / SQLite WAL / Job Engine / MCP"]
    Web["@cutdesk/web<br/>Vite 6 + Vue 3.5 + Pinia + shadcn-vue + Vue Flow"]
    Desktop["@cutdesk/desktop<br/>Electron Main + UtilityProcess 内嵌托管"]

    Providers --> Shared
    Skills --> Shared
    Server --> Shared
    Server --> Providers
    Server --> Skills
    Web --> Shared
    Desktop --> Server
    Desktop --> Web
```

### 1.4 `createCutDeskServer()` 双模宿主架构

服务端业务内核与进程启动器彻底解耦：
- **模式 A（开发 / Docker / 自部署独立服务）**：`apps/server/src/index.ts` 调用 `createCutDeskServer(config)` 并挂载至 `@hono/node-server` 监听 `CUTDESK_HOST:CUTDESK_PORT`。
- **模式 B（Electron 桌面端内嵌托管）**：`apps/desktop` 主进程通过 `utilityProcess.fork('server-host.js')` 在独立受控子进程中直接加载打包后的 `createCutDeskServer({ staticWebDir, dataDir, port: 0 })`：
  1. 复用 Electron 内置 Node 运行时，无需让终端用户额外安装 Node.js；
  2. **原生模块双 ABI 严格隔离与 `asarUnpack`**：开发态 `pnpm dev` 使用本机 Node 22 ABI，打包态严禁在根 `node_modules` 直接运行 `@electron/rebuild`（避免顶坏本地开发环境）；构建桌面包时必须经 `pnpm --filter @cutdesk/desktop deploy --prod apps/desktop/.stage` 在独立 staging 目录编译 Electron ABI，并在 `electron-builder.yml` 中显式配置 `asarUnpack` 解压 `better-sqlite3`、`sharp` 与 `@img/*` 原生动态库；
  3. `better-sqlite3` 同步查询与 `sharp` / `ffmpeg` 重任务在 `UtilityProcess` 内执行，**主进程窗口拖拽、菜单与系统托盘永远保持零卡顿**；
  4. 窗口关闭最小化至系统托盘时，`UtilityProcess` 与后台长视频/成片渲染任务持续保活运行；
  5. 启动成功后写入 `${CUTDESK_DATA_DIR}/server.runtime.json`（含 `pid / port / localHandshakeToken`，供对外 `mcp-stdio.ts` 薄转发桥对接，防双进程 SQLite 脑裂），并通过 IPC `MessagePort` 将实际监听端口与握手 Token 返回主进程 `BrowserWindow`。

### 1.5 统一环境变量清单（`CUTDESK_*`）

| 环境变量 | 默认值 | 必填约束 | 用途说明 |
| :--- | :--- | :--- | :--- |
| `CUTDESK_DATA_DIR` | 开发态 `./data`；桌面端 `userData` | 可选 | 本地 SQLite、分桶媒体库、缓存切片与备份根目录（支持桌面端跨盘无损迁移） |
| `CUTDESK_DB_PATH` | `${CUTDESK_DATA_DIR}/cutdesk.db` | 可选 | SQLite WAL 主数据库文件路径 |
| `CUTDESK_HOST` | `127.0.0.1` | 可选 | 服务绑定网卡地址，默认仅限本机回环防未授权局域网暴露 |
| `CUTDESK_PORT` | `3456`（桌面端 `0` 动态探测） | 可选 | HTTP 与单通道 SSE 监听端口 |
| `CUTDESK_ACCESS_TOKEN` | 无 | **非 `127.0.0.1` 绑定时强制必填** | 局域网/远程访问 Bearer 鉴权密钥；对外暴露却未配置时启动直接 **Fail-Fast 拒绝启动** |
| `CUTDESK_SECRET_KEY` | 自动生成 `${CUTDESK_DATA_DIR}/secret.key`（桌面端优先联合 `safeStorage`） | 可选 | API Key 落库 `AES-256-GCM` 加密派生主密钥 |
| `CUTDESK_MARKET_REGISTRY_URL` | 空（内置中立基线目录） | 可选 | 远端「模型与算力市场」JSON 目录地址，支持离线静默回退 |

---

## 2. 全维度「一致性」架构体系

CutDesk 将「一致性」提升为横跨数据库、提示词编译、任务写回与前端渲染的第一公民能力，拆分为 **影视内容四维一致性** 与 **系统状态并发一致性** 两层架构防线。

### 2.1 影视生成四维一致性引擎（4D Filmmaking Continuity Engine）

#### ① 角色视觉一致性：单人白底双槽（零拼图） + 场次造型锁 + “脸靠图不靠词”
1. **单人纯净白底双槽规范（全面废除三合一拼图三视图）**：角色资产彻底取消极易引发视频人物分裂/分格污染的多格三视图设定板，收敛为两类全部可直接安全进入生图与视频参考槽的单人独立单图：
   - **`identity_portrait_media_id`（主定妆卡）**：严格生成/上传 **单人正面全身纯净白底照**（零多视角拼格、零英文标注文字），作为视频参考槽的**默认角色视觉锚点**；
   - **`asset_wardrobes[]`（造型 / 视角独立单图卡）**：一个角色可挂多套单人纯净白底独立单图（既可用于换装如常服、战损装、夜行服，也可按需生成“纯背面单人图 / 侧脸近景图”等单人独立视角），支持按场次 `Scene` 锁定默认造型或单镜覆写，彻底杜绝拼图污染与同场串衣服。
2. **纯净语义落库与“脸靠图不靠词”编译铁律**：
   - `shots.visual_prompt` 永远只存语义引用标签（`@陆小凡`、`#青云大殿`），**严禁在数据库硬编码特定模型的 `@图片1`**，随时切换任意视频模型无需修改存量分镜；
   - 角色数据区分 `portrait_gen_prompt`（仅用于初次生成角色白底定妆图时的五官/发型细描）与 `continuity_brief`（镜头内极简身份锚定词如 `青年剑客`）；
   - 当镜头绑定了角色定妆图时，`ContinuityPromptCompiler` **自动剥离可能与定妆图冲突的外貌形容词**，在提交期注入一对一槽位声明头（如：`参考设定：场景「青云大殿」环境空间与光影参考@图片1；角色「陆小凡」五官外貌与服装严格参考@图片2`），并将行内引用替换为带清晰分词边界的 `陆小凡（@图片2）`。

#### ② 空间与画风一致性：场次环境容器 + 模态分流画风注入
- **场次（`Scene`）升级为一致性容器**：`scenes` 表持有 `scene_asset_id`（空镜环境参考图）、`time_of_day`（日/黄昏/夜/雨夜）、`lighting_mood`（色调光影描述）及 `default_wardrobe_map_json`（本场各出场角色的默认造型映射）。场内所有 `shots` 默认继承该场次的空间环境与角色造型，修改场次设定全场景自动联动。
- **生图 / 生视频画风分流（`style-splitter.ts`）**：
  - 生图任务允许注入完整艺术介质、构图与负向质量控制词；
  - 生视频任务**严禁塞入冗长英文生图负向词**（既避免挤占 500 字注意力窗口，又防止把 3D/古风/漫剧角色强行拉成写实真人），统一改为 **15~28 字纯正向中文镜头光影短语**（如 `高清电影级镜头质感，统一冷暖光影与自然景深`）。

#### ③ 时序接戏与空间站位一致性：尾帧依赖链 + 自动标脏 + 同框站位护栏
- **尾帧接首帧依赖链（`Tail-Frame Chaining`）**：镜头 `N+1` 开启 `continuity_mode = 'chain_prev_tail'` 后，当镜头 `N` 选定激活视频 `Take` 时，本地 FFmpeg 毫秒级抽取镜头 `N` 最末清晰帧绑定为镜头 `N+1` 首帧参考。**一旦导演后续将镜头 `N` 切换为新的 `Take` 或重新生成，数据库事务同步将镜头 `N+1` 标记为 `continuity_status = 'stale_upstream'`**，前端立刻显示琥珀色“上游尾帧已变更”徽标，一键刷新接戏首帧，杜绝跳切穿帮。
- **同框空间站位校验**：单镜绑定角色 `≥ 2` 人时，结构化字段 `spatial_blocking` 记录人物左右/前后站位，若缺失或单镜人数 `> 3`（超出主流模型多主体稳定上限），一致性审计器立刻发出预警。

#### ④ 声音响度一致性 + 生成前 `Pre-Flight 一致性预检雷达`
- 角色在项目级强绑定精确 `tts_provider_config_id + voice_id + base_speed`，多集台词生成严格按 `config_id` 路由并 Fail-Fast；最终成片合成强制执行 `-14 LUFS` 响度标准化与 BGM 人声闪避。
- 批量生图/生视频入队前，服务端 `ContinuityAuditor` 毫秒级静态扫描全批镜头，与费用预估同屏输出检查清单：
  - 是否有出镜角色缺失 `identity_portrait` 主定妆卡；
  - 单镜参考图总数是否超过当前激活视频模型上限；
  - 单镜设定秒数是否超过当前视频模型最大支持时长（明确提示截断秒数）；
  - 是否存在 `stale_upstream` 未同步尾帧的顺接镜头；
  - 是否有台词角色未绑定有效 TTS 渠道/音色。

### 2.2 系统状态、单源双视图与并发写回一致性

```mermaid
flowchart LR
    subgraph Actors["三端统一写入口"]
        UI["Web 工作台"]
        Dir["Pi SDK 总导演"]
        MCP["外部 MCP 客户端"]
    end

    Cmd["CommandDispatcher<br/>Zod 校验 · CostGuard · Undo 事务快照 · Epoch 递增"]
    DB[("SQLite WAL<br/>唯一关系型事实源 + 不可变 takes 表")]
    SSE["SseHub 单通道总线<br/>(归一化 Delta Patch)"]

    subgraph Views["前端单一归一化 Pinia Entity Store"]
        Table["四步流水线 · 虚拟滚动分镜表"]
        Canvas["Vue Flow · 同源无限画布"]
        Inspector["右侧原地 Inspector / 多 Take 胶片条"]
    end

    UI & Dir & MCP --> Cmd --> DB --> SSE --> Views
```

1. **分镜表 ↔ 无限画布 100% 单源双投影（Zero-Drift Dual Views）**：
   - 关系型表（`assets / scenes / shots / shot_asset_refs / takes`）与前端归一化 `projectGraphStore` 是全站唯一业务事实源；
   - `canvas_nodes` 对正式业务实体采用 `node_kind = 'entity_projection'`，仅存 `(ref_entity_type, ref_entity_id, x, y, width, collapsed)` 布局投影，业务内容与当前激活画面 100% 响应式派生自实体字典；画布中拖线将角色连向镜头直接写入 `shot_asset_refs`；
   - 画布空白区自由探索的草稿与多模型扇出对比节点存为 `node_kind = 'freeform'`，试出满意画面后执行 `PromoteTakeToShot` 命令即可零拷贝晋升为指定镜头的正式候选 `Take`。
2. **`generation_epoch` 代次乐观并发锁（CAS Writeback，根治异步慢任务乱序覆盖）**：
   - 每个可异步生成槽位（资产主图、分镜首帧、分镜视频、台词音频）均维护单调递增整数 `generation_epoch`；
   - 每次触发新生成前先将对应槽位 `epoch + 1` 并写入任务记录 `expected_epoch`；
   - 所有生成产物先作为**不可变（Append-Only）版本**写入 `takes` 表；自动设为当前激活版本时执行原子 CAS SQL：
     ```sql
     UPDATE shots
     SET active_video_take_id = :newTakeId, updated_at = :now
     WHERE id = :shotId AND video_epoch = :expectedEpoch;
     ```
   - 若慢返回的旧任务发现 `changes === 0`（期间用户已改词重拍或手动选定了新版 Take），**产物仍安全保存在该镜历史 `takes` 胶片条中供随时找回，但绝不倒退篡改当前激活画面**。
3. **统一命令内核（Unified Command Kernel）**：
   - 所有状态写操作必须抽象为基于 `@cutdesk/shared` Zod Schema 的 `DomainCommand`，统一经过 `CommandDispatcher`：`Zod 输入校验 → 精确 config_id 启停校验 → CostGuard 费用预估拦截 → 按 undoScope 采集 before/after 快照入 command_history → 事务提交与 revision 递增 → SSE Delta 广播`。

---

## 3. 5 层全解耦视频与多模态中转引擎

彻底摒弃「按特定中转商域名写 `if/else`」的紧耦合反模式，将任意合规视频中转与官方 API 拆解为 **5 层完全正交、声明式组合的处理流水线**（位于 `@cutdesk/providers`）。

```mermaid
flowchart LR
    IR["CanonicalVideoRequest<br/>语义 Prompt + 场景/角色/首尾帧/音视频槽位"]
    L1["L1 · 模型能力收敛层<br/>CapabilityResolver<br/>时长 / 分辨率 / 参考槽上限 / I2V 模式"]
    L2["L2 · 槽位与方言编译层<br/>PromptDialectCompiler<br/>@图片N / 图N / @image_N / 首尾帧去重重排"]
    L3["L3 · 媒体投递策略层<br/>MediaTransportStrategy<br/>压缩Base64 / 通用预签名 / /v1/files / S3·R2·OSS"]
    L4["L4 · 网关报文协议层<br/>VideoWireProfile<br/>/v1/videos · /v1/videos/generations · Ark · DashScope · 自定义模板"]
    L5["L5 · 响应与错误解包层<br/>UniversalTaskExtractor<br/>多级状态归一化 / 嵌套错误解包 / HTML 524 转中文"]

    IR --> L1 --> L2 --> L3 --> L4 --> L5
```

### 3.1 五层正交职责详解

| 层级 | 核心组件 | 职责与解耦设计要点 |
| :--- | :--- | :--- |
| **L1 能力收敛层** | `CapabilityResolver` | 只认模型家族与动态描述，不认网关域名。优先级：`渠道手动覆写 > 中转站实时接口探测（NewAPI/OneAPI /api/pricing 或 /v1/models description 动态提取时长/分辨率，自动过滤“300s出”耗时噪声） > 内置官方模型家族规则库（Seedance 2.5 4-30s / Seedance 2.0 4-15s / Wan 3-15s / Sora 2 4-20s / Kling 5,10s / Veo 4,6,8s / Vidu 4-8s / Hailuo 6,10s）`。 |
| **L2 方言编译层** | `PromptDialectCompiler` | 将数据库标准语义 IR 编译为目标模型方言：`seedance-native`（保留原生 `@图片1..N/@音频1..N/@视频1..N` + 角色声明头；若模型要求参考模式下不混发 `first_frame`，自动将首尾帧并入参考图末尾去重并同步重排提示词序号）、`wan-native`（`图1..N`）、`indexed-en`（`@image_1..N`）、`pure-frame-i2v`（剥离多图标签，严锁首尾帧）。 |
| **L3 媒体投递层** | `MediaTransportStrategy`（依赖反转 DI） | `@cutdesk/providers` 保持 100% 纯 TS，**不直接 import `sharp`、不自建 `ffmpeg` 子进程、不直接调全局 `fetch`**；通过 `ProviderContext` 注入服务端提供的 `mediaProcessor`（封装 `sharp` 大图 `>512KB -> ≤1920px q=88 JPEG` 与 `FFmpegProcessPool` 超限视频码率收敛）与 `httpClient`（强制经过 `safeFetch` SSRF 校验）。提供 4 种可插拔策略：<br/>1) **`inline-data-uri`（M0 默认）**：优化后 Data URI 直传，零外部存储依赖；<br/>2) **`presigned-put`（M1.1）**：声明式 `{ signUrlTemplate, authHeader, uploadUrlPath, viewUrlPath, maxUploadBytes }` 预签名直传 + `(文件Hash+mtime)` TTL 缓存（零商家域名硬编码）；<br/>3) **`openai-files-api`（M1.1）**：先调 `POST /v1/files` Multipart 上传换取 `file_id`/URL；<br/>4) **`s3-compatible-staging`（M1.1）**：支持用户全局自配通用 S3 / Cloudflare R2 / 阿里云 OSS / 腾讯云 COS 临时桶，打通只收公网 `https://` URL 的严苛中转站。 |
| **L4 网关报文层** | `VideoWireProfile` | 抽象 5 种独立报文协议规范，与媒体投递层任意正交组合：<br/>1) **`openai-videos-v1`**：`POST /v1/videos`（`{ model, input: { prompt, media: [{ type, url }] }, parameters: { duration, resolution, ratio } }`）+ `GET /v1/videos/{taskId}`；<br/>2) **`newapi-video-generations`**：`POST /v1/videos/generations`（扁平参数，严禁把场景空镜误填进 `image_url` 首帧槽）+ `GET /v1/videos/generations/{taskId}`；<br/>3) **`volcengine-ark-tasks`**：`POST /api/v3/contents/generations/tasks`（`content[]` 携带 `role: first_frame/last_frame/reference_image`）；<br/>4) **`dashscope-video-synthesis`**：阿里百炼/万相透传协议；<br/>5) **`custom-json-template`**：万能自定义 `submitPath` / `pollPathTemplate` / Header / JSON 模板变量替换，小众非标中转站零代码适配。 |
| **L5 解包与预检层** | `UniversalTaskExtractor` & `DryRunInspector` | 统一兼容同步直返与异步 `task_id/id`；多路径提取视频 URL/Base64；归一化 `queued / polling / succeeded / failed` 状态；递归解包 `"FAILED: 敏感词"` 与 JSON-in-string 嵌套错误；自动将 Cloudflare `502/504/524` 整页 HTML 报错转为简洁中文。设置页提供 **Dry-Run 协议干跑预检器**，不扣费一键查看编译后的真实 URL、脱敏 Headers、JSON Body 与轮询端点。 |

### 3.2 核心 TypeScript 接口契约

```ts
export type Modality = 'text' | 'image' | 'video' | 'tts';

export interface VideoRelayChannelProfile {
  /** 网关报文协议规范（支持标准内置规范或万能自定义 JSON 模板） */
  wireProfileId:
    | 'openai-videos-v1'
    | 'newapi-video-generations'
    | 'volcengine-ark-tasks'
    | 'dashscope-video-synthesis'
    | 'custom-json-template';
  /** 可选自定义路径覆盖与自定义模板映射 */
  endpointOverrides?: {
    submitPath?: string;
    pollPathTemplate?: string;
    cancelPathTemplate?: string;
    extraHeaders?: Record<string, string>;
    customBodyTemplate?: Record<string, unknown>;
  };
  /** 本地素材投递策略（与网关报文协议完全正交解耦） */
  mediaTransport:
    | { mode: 'inline-data-uri'; maxImagePx?: number; maxVideoBytes?: number }
    | {
        mode: 'presigned-put';
        signUrlTemplate: string;
        uploadUrlField?: string;
        viewUrlField?: string;
        maxUploadBytes?: number;
      }
    | { mode: 'openai-files-api'; filesPath?: string }
    | { mode: 's3-compatible-staging'; bucketProfileId: string };
  /** 可选强制指定提示词方言（默认 auto 按模型家族匹配） */
  promptDialectOverride?: 'auto' | 'seedance-native' | 'wan-native' | 'indexed-en' | 'pure-frame-i2v';
}

/** 依赖反转端口：由 @cutdesk/server 注入，保证 @cutdesk/providers 100% 纯 TS 且强制收口 SSRF 与进程池 */
export interface ProviderContext {
  readonly config: ProviderRuntimeConfig;
  /** 服务端注入的 safeFetch 封装（强制 DNS 解析后拦截私网/云元数据 IP） */
  readonly httpClient: SafeHttpClientPort;
  /** 服务端注入的 sharp + FFmpegProcessPool 压缩端口（单测注入轻量内存桩） */
  readonly mediaProcessor: MediaProcessorPort;
  readonly signal?: AbortSignal;
}

export interface CutDeskProviderPlugin {
  readonly id: string;
  readonly displayName: string;
  readonly supportedModalities: readonly Modality[];
  readonly authSchema: AuthFieldSpec[];

  probeConnection(ctx: ProviderContext): Promise<ProbeResult>;
  discoverModels?(ctx: ProviderContext): Promise<DiscoveredModelSpec[]>;

  text?: TextModalityAdapter;
  image?: ImageModalityAdapter;
  video?: VideoModalityAdapter; // 含 dryRunRequest / submitTask / pollTask / cancelTask
  tts?: TtsModalityAdapter;     // 含 listVoices / synthesize

  estimateCost(req: CostEstimateInput, pricing: PricingSettings): CostEstimateResult;
}
```

### 3.3 中立「模型与算力市场」及云赠金预算校准
- **合规商业化底座**：核心 100% 开源中立，用户可自由接入官方 API、任意兼容网关、本地 Ollama 或开源 Colab；同时内置可配置的 `MarketCatalogService` 读取远端轻量 JSON 目录（含推荐算力伙伴的模型覆盖、参考单价、并发速度、对应 `VideoRelayChannelProfile` 一键预填配置与注册引导），离线自动回退中立空/基础模板，零用户隐私上报。
- **Colab 控制中心**：同一时刻仅允许一个申请或预热计划。网关异常先复查实例，明确无库存才允许同轮尝试下一候选。内核查询与 WebSocket 握手分别限时 60 秒，提交前的暂时性连接故障最多重试两次，间隔 5 秒。创建内核或执行指令后丢失响应时禁止自动重放。预热复用已分配实例，云端限时进程与日志连接分离，断线仅按偏移恢复读取。脚本成功、ComfyUI 探活通过且选定权重齐全才可标记预热就绪，生成能力由渠道另行实现。仅真实预热期间发送心跳，手动暂停只影响本地闲置关机，释放仅针对当前绑定实例。
- **云赠金实测校准（含 GCP Vertex）**：在渠道 `budget_json` 中支持 `{ budget_usd, calibrated_spent_usd, calibrated_at, billing_account_id }`，结合 `usage_ledger` 自动累计增量消耗，并支持拼装 `/billing/<billing_account_id>/credits` 精准直达账单赠金页，规避通用入口多账号分流页。

---

## 4. Agent 中心：单一 Pi 引擎、全态感知与人机同屏协同架构

主会话和子任务共用 `pi-adapter/provider-bridge.ts`（配合 `provider-relays.ts` / `relay-helpers.ts`）的 `ModelRuntime` 多协议选择与 `security/sdk-fetch.ts`（`createResilientSdkFetch` + `SafeHttpClientPort` 防 SSRF），原生支持 `anthropic-messages`（自动剥除 `/v1` 与 `/v1/messages` 并开启 Prompt Caching）、`openai-completions` / `openai-responses`、`google-generative-ai` / Vertex SA JWT、Grok Build、OAuth 订阅与 `mock-studio` / `faux`，详见 Agent 专项说明第 1.4 节。

> **完整接口契约、进程沙箱边界、KV 缓存与水位压缩算法、状态机及 Skill 规范详见专项文档**：[docs/AGENT_ARCHITECTURE.md](AGENT_ARCHITECTURE.md)。

全站彻底清退 `@mastra/*` 与 `@ai-sdk/*`，统一收敛至官方活跃包 **`@earendil-works/pi-coding-agent@^1.10.0` + `@earendil-works/pi-agent-core@^1.10.0` + `@earendil-works/pi-ai@^1.10.0`**，以 7 大已定型机制实现代际跃升与长周期可演进性：

1. **四层进程边界与主从双态上下文隔离**：
   - Pi 宿主内嵌于 `Core Server Process`（桌面端运行于 `Electron UtilityProcess`），与 `CommandDispatcher` / SQLite WAL 同进程 `<0.5ms` 内存直通；重 CPU 编解码走 `FFmpegProcessPool` 隔离，第三方本地 `stdio` MCP Client 走环境变量白名单清洗沙箱（剥离 `CUTDESK_SECRET_KEY` 等机密），对外 `mcp-stdio.ts` 严格做读取 `server.runtime.json` 的零 SQLite 薄 HTTP 转发桥。
   - **主从隔离（Orchestrator + Ephemeral Sub-Run）**：UI 面向唯一常驻总导演（`DirectorSessionRegistry` + `DirectorSessionHandle`）；整集拆镜、长剧本重写、批量多图视觉审片等重吞吐任务及页面「一键按钮」统一通过短生命周期隔离子实例 **`PiTaskRunner`**（底层 `headless-runner.ts` + `runSkillTaskWithChannel()` 收口 6 处业务入口）执行，落库即 `dispose()` 销毁子上下文并仅向主会话回传 `≤ 500 tokens` 结构化 `ExecutionDigest`，永不撑爆主会话。
2. **Pi `1.10.0` 单点防腐层、零宿主污染与双层持久化（`pi-adapter/`）**：
   - ESLint `no-restricted-imports` 强制全仓仅 `apps/server/src/agent/pi-adapter/**`（19 文件，单文件 `< 400 行`）允许引用 `@earendil-works/pi-*`；所有 `AgentSession` 强制双保险屏蔽内置 coding 工具（`noTools: 'builtin'` + `excludeTools`）并配置隔离 `agentDir` 与内存态 `SettingsManager`/`AuthStorage`，零触碰宿主 `~/.pi/agent/`；
   - 采用方案一双层持久化：SQLite `director_sessions` 存轻量索引（`0004_pi_session_jsonl.sql` 新增 `pi_session_file` 纯 POSIX 相对路径 + `turn_count`），树形消息交由 Pi `SessionManager` 落盘 `${CUTDESK_DATA_DIR}/sessions/{global|projects/<pid>}/...jsonl` 并由 `session-jsonl-view.ts` 单向无损投影为 `CanonicalTranscriptEnvelope (schemaVersion: 1)` 零破坏前端契约；老库 `transcript_json` 启动幂等迁移，Fork 经独立临时 `SessionManager.open` 防活跃实例就地突变；
   - 配套零网络 `faux` 契约测试套件（`pi-sdk-contract.test.ts`）与 Electron `stage-build.mjs` 裁剪防雷基线（保留 `pi-coding-agent/package.json`，剔除非目标架构 `pi-tui` `.node` 与 `quickjs-wasi/**/*.so`）。
3. **高 KV Prompt Cache 命中率的上下文窗口治理与活记忆热同步**：
   - 日常严格冻结历史前缀（保 85%~95% `cacheRead`，Anthropic 原生 `cache_control` 自动生效）；长期记忆运行期变更经 `memory-diff.ts` 在 `<workspace_delta>` 中以 `[memory_sync]` 增量热同步并广播 `director.memories_updated` SSE，零前缀缓存击穿；
   - `director-extension.ts` 在 `message_end` 落盘前脱敏 `__persistText` 与剥离 base64（保障 SQLite + JSONL 双重零泄漏），通过 `context` 钩子实行 **3 轮双向图片水合与老化降级**（同时覆盖 `toolResult` 大图/长输出、`user` 参考垫图与瞬时 `<workspace_delta>` 折叠，永久保留 `[model_route]`/`[memory_sync]` 与 `<workspace_baseline>`，零 JSONL 污染）；
   - 由 `AgentSession` 原生压缩 + `session_before_compact` / `session_compact` 钩子按 **`(usage.input + usage.cacheRead + usage.cacheWrite) >= model.contextWindow * 0.65`** 与 `isContextOverflow` 触发断点压缩（LLM 四段式语义纪要，失败确定性回退，同步刷新长期记忆并经 `setActiveToolsByName` 回收冷门工具域）。
4. **单源 UI 注册表、零页面 Adapter 全态感知与真多模态视觉闭环**：
   - `@cutdesk/shared` 固化 `director-ui-registry.ts`（设置 6 大分区、画布页签、全局弹窗、8 类受控控件与 6 态 `DirectorChoreographyAckSchema`）；前端 `WorkspaceTelemetryStore` 自动上报轻量 `ClientUiBeacon`（含 `activeTab / activeModal / formSummary / pageContextSummary`、脏草稿锁、3 秒键鼠活跃锁），配套 `inspect_current_ui` 只读实证工具；
   - 首轮注入 `<workspace_baseline>`，后续轮次做服务端内存状态 Diff：**无变化 `0 token` 零冗余注入，有变化仅在 `context` 临时视图新 `user` 队尾追加 8 类结构化 `<workspace_delta>`**；
   - 经统一有界视觉媒体管线（`≤768px / 260KB JPEG`）贯通用户垫图、聊天直出图/视频 3 帧胶片条自看自审及锚点对照审片，由 `pi-ai@1.10.0` 原生协议栈与 `sdk-fetch.ts` 统一承接多模态转换与按 `configId` 隔离的运行期 400 视觉剥图降级。
5. **防冲手稿协同、Choreography ACK 闭环、活 Checklist 与代码级 B 类硬闸门**：
   - 无冲突 A 类可逆修改乐观直写落库并记入 `command_history`（支持单步精确回滚），用户近 3 秒有活跃键鼠操作时自动静默退让绝不抢焦点；命中前端 `dirtyEntityIds` 或并发 `revision` 冲突时自动降级为持久化 **`proposed_diffs`**；
   - 界面导航/聚焦/安全填表收敛为高内聚三剑客（`navigate_ui` 已吸收 `set_control`/`refresh_view`、`focus_studio_entity`、`prefill_form`）+ `ChoreographyAckBus` 等待前端真实渲染态 ACK 回执（`POST /api/v1/director/choreography-ack`），杜绝幻觉导航与假宣称切换；持久化制片任务板（`read/update_production_checklist`）支持增量合并并即时广播 `director.checklist_updated` SSE；
   - 在 `director-extension.ts` `pi.on('tool_call')` 中对 B 类计费/高危操作实施代码级硬拦截；在 `director-session.ts` 包装 `session.agent.finishTurn` 判断 `toolResults.some(...)` 命中 `suspendSession` / `haltTurn` 或 `aborted` 即返回 `{ action: 'end' }`，彻底堵住混合批次下 `.every()` 漏拦漏洞。
6. **`JobBatchBarrier` 批次完片双档接力**：
   - 精确 `batch_id` 终态零轮询唤醒；默认自动拉起 `PiTaskRunner` 完成视觉审片、预修穿帮提示词并挂出精准补拍确认卡停下（零未授权二次扣费）；批量审批卡提供显式可选复选框 `allowAutoHealOnce` 授权预算上限内最多 1 次自动补拍。
7. **`@cutdesk/skills` 总导演 3.0 人格宪章与按需分层工具域**：
   - 8 大内置技能（`core-director` v3.0.0 人格宪章 + 7 项专项技能 v2.0.0）支持 `项目 > 用户 > 官方内置` 三层无损热覆盖，页面按钮与总导演 100% 同源；
   - L1 ~30 tokens 摘要常驻 → L2 按视图分层首挂并跨页/激活技能单调追加解锁（含门控专属域 `workspace-settings` 与 `skill-marketplace`，清退空壳域，双写同步 `context.tools` 经 `declareToolChanges` 保 KV Cache 与 `agent.state.tools`）→ L3 按当前激活视频模型家族精准挂载单份 `references/<family>.md`。

---

## 5. 非线性剪辑级（NLE）交互体验架构

1. **无色偏影视暗色基准（`Cinema Neutral Dark`）与三栏原地工作流**
   - 采用低饱和中性深灰色彩 Token（`#0B0C10` / `#12141A` / `#1A1D26`），防止背景色偏干扰导演对镜头冷暖色温的判断。
   - **三栏可伸缩布局（Zero Modal Hell）**：`44px 紧凑顶栏`（项目面包屑 / Undo-Redo / 流水线·画布·双屏秒切 / 2×2 四模态快切与时长徽标 / 任务环形胶囊 / `⇧⌘D` 总导演）+ `主创作区` + `右侧上下文 Inspector 检视器 / 可拖拽悬浮双态总导演分屏`。点选任何镜头、资产或节点原地调参、对比多 Take、实时预览编译后实际下发给目标模型的方言 Prompt，告别层层弹窗。
2. **全键盘优先与 `@/#` 语义自动补全**
   - 全局快捷键：`⌘K` 命令与秒跳镜头面板、`⌘Z / ⇧⌘Z` 全局操作级撤销重做（附 2 秒动作摘要 Toast）、`⇧⌘D` 唤起/聚焦总导演；审片模式支持 `↑/↓` 切镜、`←/→` 切同镜不同 Take、`Space` 原地播放/暂停、`Enter` 星标采纳定版。
   - **语义资产自动补全编辑器**：输入 `@` 弹出角色主定妆小头像列表、输入 `#` 弹出场景列表，选中自动写入纯净语义标签并同步建立 `shot_asset_refs` 绑定；底层原语统一封装 `useImeSafeEnter` 拦截中文输入法 `isComposing || keyCode === 229`。
3. **0ms 乐观非阻塞创作流与渐进式复杂度披露**
   - 点击任何生成动作瞬间 `0ms` 乐观插入骨架占位卡片（展示排队位次、实时进度百分比与随时取消按钮），全站零阻断转圈；
   - 单镜底部内嵌 **胶片条（Take Filmstrip）** 支持悬停静音快览（Hover Scrubbing）与单次生成参数/编译 Prompt 快照溯源；
   - 新用户通过 **3 分钟开拍向导 + 内置可交互演示样片**零门槛上手，高阶参数收纳至「导演专家模式」折叠区。

---

## 6. 百镜千图 60fps 全栈高性能底座

| 性能维度 | 核心架构方案 | 预期收益 |
| :--- | :--- | :--- |
| **三级媒体衍生管线** | `MediaIngestService`（`sharp` + `ffmpeg`）对入库媒体自动产出内容哈希命名的 `thumb`（`320px` WebP ~15KB）、`preview`（`960px` WebP ~70KB / 视频首帧海报）与 `original`（原片按需加载），响应附 `Cache-Control: public, max-age=31536000, immutable` | 彻底消灭百张 10MB PNG 撑爆浏览器内存，二次打开零网络重拉 |
| **单例/双缓冲 `<video>` 解码池** | 列表与画布默认仅渲染静态 `preview` WebP 海报；仅在悬停（Hover Scrub）或按 `Space` 激活当前镜头时动态挂载 `<video>` 解码器，移开立即释放句柄 | 同屏 300 镜活跃视频解码器恒定 `≤ 2`，GPU 显存占用下降 **85%+** |
| **虚拟滚动与无限画布三级 LOD** | 分镜表采用 `@tanstack/vue-virtual`（活跃 DOM 恒定 ~20 项）；Vue Flow 开启 `onlyRenderVisibleElements` + 三级缩放 LOD（`<0.4x` 极简色块标题 / `0.4~0.85x` `thumb` 缩略图 / `≥0.85x` 完整交互卡片）；节点大对象使用 `shallowRef / markRaw` 规避深层响应式代理 | 100+ 镜头长剧滚动与大画布拖拽稳居 **60fps** |
| **SSE `rAF` 帧对齐微批合并** | 前端 `useEventStream` 将同一动画帧（`~16ms`）内的高频 `job.progress` / `director.stream` 合并为单次 Pinia `$patch`；服务端随 `entity.updated` 直接下发归一化 Delta Payload | 10 路并发任务 + 总导演流式输出并发下零主线程掉帧，告别全量重拉大接口 |
| **SQLite WAL 内存映射与写放大抑制** | 强制启用 `journal_mode=WAL`, `synchronous=NORMAL`, `temp_store=MEMORY`, `cache_size=-64000` (64MB), `mmap_size=268435456` (256MB)；高频进度由内存状态机直推 SSE，SQLite 仅在**状态跃迁**或进度每跨越 `10%` 关口落盘；媒体按 `data/media/<projectId>/<hash前2位>/` 分桶存储 | 磁盘写放大减少 **90%**，`.db` 保持轻量且自动备份/Undo 毫秒级完成 |
| **FFmpeg LGPL 硬件加速与切片缓存** | 优先复用宿主机 PATH `ffmpeg` 或使用 **LGPL 合规构建版独立二进制**（macOS `VideoToolbox` / Windows `NVENC · QSV · AMF` 硬编 + Cisco `libopenh264` 软编兜底，不含 GPL `libx264`，零许可证传染风险）；成片合成按镜头内容哈希缓存已归一化的中间切片 | 单镜微调后重新导出整集直接复用未改镜头切片，重导出提速 **5~10 倍**，且 100% 商业友好合规 |

---

## 7. 全量核心数据库 Schema 全景与安全运维基线

### 7.1 ID 规范与自动备份迁移
- **语义前缀有序 ID**：全表主键统一采用带语义前缀的 ULID（`prj_`, `ep_`, `scn_`, `sht_`, `tak_`, `ast_`, `wdb_`, `med_`, `cfg_`, `job_`, `cmd_`, `dir_`, `mem_`, `mcp_`），按创建时间天然有序且天然兼容未来迁移 PostgreSQL。
- **单源自动备份迁移**：仅由 `apps/server/src/db/schema/` + `drizzle-kit generate` 生成版本化 SQL 迁移；服务启动时若检测到待执行的新迁移，自动将 `cutdesk.db` 备份至 `${CUTDESK_DATA_DIR}/backups/cutdesk.<timestamp>.db.bak` 后再执行原子迁移。

### 7.2 全量核心数据表规划（M0 → M2）

| 阶段 | 表名 | 主键与核心列设计 | 关键约束与索引 |
| :--- | :--- | :--- | :--- |
| **M0** | `media_files` | `id (med_)`, `project_id`, `sha256`, `media_kind (image\|video\|audio)`, `mime_type`, `byte_size`, `width`, `height`, `duration_ms`, `original_rel_path`, `preview_rel_path`, `thumb_rel_path`, `created_at` | `UNIQUE(project_id, sha256)` 内容去重；**业务删除仅解绑引用，物理 `unlink` 严禁随单行删除直删，须由零引用计数校验 / 孤儿 GC 任务安全回收** |
| **M0** | `provider_configs` | `id (cfg_)`, `provider_id`, `name`, `modality`, `base_url`, `encrypted_api_key`, `is_local_service`, `default_model`, `enabled`, `concurrency_limit`, `relay_profile_json`（5层视频中转配置）, `pricing_settings_json`, `budget_json`（赠金校准）, `extra_config_json` | `INDEX(modality, enabled)` |
| **M0** | `modality_defaults` | `modality (PK: text\|image\|video\|tts)`, `provider_config_id (FK)`, `model_id`, `default_params_json`, `updated_at` | 强外键约束防悬空默认渠道 |
| **M0** | `system_settings` | `key (PK)`, `value_json`, `updated_at` | 存储 Onboarding 进度、S3 临时桶、视觉审片小模型、FFmpeg 硬编配置 |
| **M0** | `projects` | `id (prj_)`, `title`, `aspect_ratio`, `visual_style_preset`, `story_bible_json`, `is_sample`, `revision`, `created_at`, `updated_at` | `INDEX(updated_at DESC)` |
| **M0** | `jobs` | `id (job_)`, `project_id`, `episode_id`, `job_type`, `status (queued\|running\|polling\|succeeded\|failed\|cancelled)`, `initiator (user\|director\|mcp)`, `director_session_id`, `batch_id`, `target_entity_type`, `target_entity_id`, `expected_epoch`, `provider_config_id`, `model_id`, `external_task_id`, `payload_json`, `result_json`, `progress_pct`, `progress_msg`, `estimated_cost_usd`, `actual_cost_usd`, `attempts`, `max_attempts`, `next_run_at`, `error_code`, `error_message` | 复合索引 `(status, next_run_at)`、`(provider_config_id, status)`、`(batch_id, status)` |
| **M0** | `command_history` | `id (cmd_)`, `project_id`, `episode_id`, `actor (user\|director\|mcp)`, `director_session_id`, `command_type`, `undo_scope`, `label`, `before_snapshot_json`, `after_snapshot_json`, `is_undone`, `created_at` | `INDEX(project_id, created_at DESC)` |
| **M0** | `proposed_diffs` | `id (dif_)`, `project_id`, `director_session_id (可空)`, `entity_type`, `entity_id`, `base_revision`, `before_payload_json`, `proposed_payload_json`, `rationale`, `status (pending\|accepted\|rejected)`, `created_at` | 人机脏草稿/并发版本冲突降级建议卡（提前归属 M0，确保 `CommandDispatcher` 首日闭环可测） |
| **M0** | `usage_ledger` | `id`, `job_id`, `provider_config_id`, `modality`, `model_id`, `unit_type`, `unit_count`, `cost_usd`, `created_at` | `INDEX(provider_config_id, created_at)` |
| **M1** | `assets` | `id (ast_)`, `project_id`, `asset_type (character\|scene\|prop\|voice_profile)`, `name`, `semantic_tag`, `portrait_gen_prompt`, `continuity_brief`, `identity_portrait_media_id`, `portrait_epoch`, `voice_binding_json` (`provider_config_id + voice_id + base_speed`), `meta_json` | `UNIQUE(project_id, semantic_tag)`；单人白底主定妆卡（物理表残留 `turnaround_sheet_media_id` 列已废弃不读写） |
| **M1** | `asset_wardrobes` | `id (wdb_)`, `asset_id (FK)`, `name`, `wardrobe_media_id`, `prompt_text`, `epoch`, `is_default` | 角色造型 / 独立视角单人白底单图卡 |
| **M1** | `asset_relations` | `id`, `project_id`, `source_asset_id`, `target_asset_id`, `relation_label`, `meta_json` | 人物关系与叙事图谱边 |
| **M1** | `episodes` | `id (ep_)`, `project_id`, `episode_no`, `title`, `raw_script`, `status`, `revision` | `UNIQUE(project_id, episode_no)` |
| **M1** | `scenes` | `id (scn_)`, `episode_id`, `scene_no`, `title`, `scene_asset_id`, `time_of_day`, `lighting_mood`, `default_wardrobe_map_json` | 场次级空间光影与默认造型一致性容器 |
| **M1** | `shots` | `id (sht_)`, `episode_id`, `scene_id`, `shot_no`, `duration_sec`, `shot_size`, `camera_move`, `spatial_blocking`, `visual_prompt`（仅存纯净 `@/#` 语义标签）, `dialogue_lines_json`, `continuity_mode`, `continuity_status (ok\|stale_upstream)`, `tail_frame_from_shot_id`, `active_image_take_id`, `active_video_take_id`, `active_audio_take_id`, `image_epoch`, `video_epoch`, `audio_epoch` | `INDEX(episode_id, shot_no)`；支持 CAS 防乱序写回与尾帧脏追踪 |
| **M1** | `shot_asset_refs` | `id`, `shot_id`, `asset_id`, `wardrobe_id`, `slot_role (scene_env\|character_look\|prop\|voice\|first_frame)` | `UNIQUE(shot_id, asset_id, slot_role)`；同时驱动分镜标签与无限画布实体连线 |
| **M1** | `takes` | `id (tak_)`, `owner_type (shot\|asset\|wardrobe\|canvas_node)`, `owner_id`, `modality`, `version_no`, `media_file_id`, `provider_config_id`, `model_id`, `compiled_prompt_snapshot`, `job_id`, `is_starred`, `created_at` | Append-Only 不可变多版本历史表 |
| **M2** | `canvas_nodes` / `canvas_edges` | `canvas_nodes`: `id`, `project_id`, `episode_id`, `node_kind (entity_projection\|freeform)`, `ref_entity_type`, `ref_entity_id`, `x`, `y`, `width`, `collapsed`, `freeform_payload_json`；`canvas_edges`: 仅存自由节点连线 | 正式实体仅存坐标投影，零冗余业务副本 |
| **M2** | `director_sessions` / `director_memories` | `director_sessions`: `id (dir_)`, `project_id`, `title`, `status (idle\|running\|awaiting_approval\|watching_batch)`, `unlocked_toolsets_json`, `active_skill_ids_json`, `last_perceived_state_json`, `pending_approval_json`, `active_batch_id`, `checkpoint_summary`, `transcript_json`（版本化 `CanonicalTurnRecord[]`）；`director_memories`: `id (mem_)`, `project_id`, `category`, `content`, `source`, `enabled` | 支撑 LRU 卸载水合、Pi 跨版本无坏档升级、单调工具集恢复与 L1 长期记忆 |
| **M2** | `production_checklists` | `id (chk_)`, `project_id`, `episode_id`, `director_session_id`, `items_json`, `updated_at` | 持久化制片任务板（Todo Board） |
| **M2** | `mcp_servers` | `id (mcp_)`, `name`, `transport (streamable_http\|sse\|stdio)`, `config_json`, `enabled`, `last_probe_at` | 外部 MCP Client 持久化配置 |

### 7.3 首日安全基线（M0 一步到位）
1. **SSRF 防护网关（`safeFetch`）**：所有向用户自定义 `base_url`、参考媒体 URL、远端市场 JSON 发起的出站请求，统一经 DNS 解析后校验目标 IP，默认封禁云元数据地址（`169.254.169.254` / `fd00::/8`）及环回/私网网段；**仅当渠道显式标记 `is_local_service = true`（如本地 Ollama / 本地 ComfyUI）时放行本机白名单回环地址**。
2. **凭据加密与全链路脱敏**：API Key 入库强制走 `AES-256-GCM`（每条记录独立随机 IV + AuthTag），REST 接口仅返回脱敏掩码（如 `sk-****9a2f`）；`pino` 全局启用 `redact` 脱敏规则，天然支撑 M3 一键导出脱敏诊断包。
3. **本地文件防越权穿越**：所有媒体读写与静态资源托管强制经过 `resolveSafePath(CUTDESK_DATA_DIR, relPath)`（比对 `fs.realpathSync` 前缀），彻底封死 `../` 与符号链接越权访问。
4. **远端暴露 Fail-Fast 鉴权**：`CUTDESK_HOST !== '127.0.0.1'` 且未配置 `CUTDESK_ACCESS_TOKEN` 时服务拒绝启动，防止用户误暴露本地制片台与 API Key 余额到局域网或公网。

---

## 架构演进与卡点同步变更记录（ADR Log）

| 日期 | 版本 | 变更摘要 | 决策依据 |
| :--- | :--- | :--- | :--- |
| 2026-12-09 | v1.0 | 初始架构定稿：Monorepo 拓扑、四维一致性引擎、5 层解耦视频中转、NLE 交互与 60fps 三级媒体底座 | Clean-Room 架构规划与 4 项基础选型拍板 |
| 2026-12-10 | v1.1 | 新增 `@cutdesk/skills` 独立包，清退 `@mastra/*` 与 `@ai-sdk/*` 全站统一为单一 Pi 引擎；拆出专项详设 [AGENT_ARCHITECTURE.md](AGENT_ARCHITECTURE.md) 固化 4 层进程沙箱、主从上下文隔离、KV 缓存水位压缩、Baseline+Delta 态势脉冲、脏草稿降级与单调工具解锁 | `/grill-me` 7 项 Agent 架构核心决策定型 |
| 2026-12-10 | v1.2 | 合入外部架构审计 P0/P1 全部修正与 Pi SDK 升级防腐设计：① 迁移至 `@earendil-works/pi-*@^1.9.0`（`Node >= 22.19.0`）并设立 `pi-adapter/` 单点防腐层与 `CanonicalTurnRecord[]` 版本化落库；② 修正 `prepareNextTurnWithContext` 双写解锁、`finishTurn` 强制挂起与 `input+cacheRead+cacheWrite` 65% 水位公式；③ `@cutdesk/providers` 通过 `ProviderContext` DI 解耦 `safeFetch` 与媒体压缩；④ `proposed_diffs` 提前纳入 M0 基表；⑤ 明确 `mcp-stdio.ts` 薄 HTTP 转发桥、LGPL FFmpeg 合规策略、Electron `pnpm deploy` staging 双 ABI 隔离与 `asarUnpack`、`media_files` 零引用 GC 删除守卫 | 外部架构审计 + Pi 1.9.0 源码核实 + Pi SDK 平滑升级设计 |
| 2026-12-10 | v1.2.1 | M0.1 落地同步：Vitest 4（`^4.1.12`）已移除 `vitest.workspace.ts`，统一改用根级 `vitest.config.ts`；`catalog:` 锁定 `typescript@~5.8.3` 匹配 `typescript-eslint@8.75.0` 的 `<6.1.0` 约束 | M0.1 真实依赖安装与 Vitest 4 迁移规范实证 |
| 2026-12-10 | v1.2.2 | M1 实战演进：全面废除「多视角三合一拼图三视图（turnaround_sheet）」概念，角色资产收敛为「单人正面纯净白底主定妆卡 + 造型/视角独立单图卡（wardrobes）」；`CharacterMediaSlot` 收敛为 `identity_portrait \| wardrobe`、错误码更新为 `INVALID_VIDEO_REF_SLOT`、Pre-Flight 审计规则收敛为 8 类、`takes.owner_type` 扩展 `episode` 保护成片防 GC 误删（数据库 `assets.turnaround_sheet_media_id` 列保留 nullable 兼容初始迁移、应用层全面停止读写） | AI 视频实战中拼图三视图易导致人物分裂/分格污染且对出片零收益，改为每张单人独立单图均可安全入参考槽 |
| 2026-12-10 | v1.3 | M3+ 全栈增强与 Design System v2：① `ProviderContext` 新增 `gcpAuthProvider` 依赖反转端口，`gemini-vertex` 扩展为四模态（新增纯 TS Gemini TTS + PCM→WAV 封装、Gemini 原生生图、Veo `:fetchPredictOperation` 与 RS256 Service Account JWT 换票缓存），配套 `/api/v1/providers/:id/gcp-quota` 0 扣费云端账单/监控探查与同项目四模态用量聚合校准；② 落地纯 TS Google Colab 开源 OAuth 2.0（Loopback+PKCE）与直连 GPU 算力桥（`apps/server/src/colab/` + `/api/v1/colab/*` + `colab-bridge` 插件 + `0o600` 本地保险箱）；③ 落地双模安全打包隔离（公开构建默认空 `optional-seed/`；私有构建经 `--with-private` / `CUTDESK_PRIVATE_SEED_FILE` 注入外部 `private-seed.json` 并由服务端幂等加密入库，同时移除 `electron-builder.yml` 硬编码双 arch 与 `@cutdesk/web` 运行期冗余依赖）；④ 全站前端升级为 `Obsidian Cinema Dark` + `Editorial Light` 双主题 Design System v2（52px 毛玻璃顶栏、4 模态统一模型中枢、项目启动台首页、可折叠步骤轨与拖拽 `StudioSplitter`、三栏 NLE 制片台、GCP 额度校准卡与 Colab 算力弹窗） | 全面承接高成熟度制片交互体验、GCP/Colab 生产级配置与安全隔离的双模私有打包需求，同时坚守 100% Clean-Room 开源合规 |
| 2026-12-11 | v1.3.1 | M3++ 全渠道实网协议加固与 Design System v2.5：① 新增 **Grok Build (SuperGrok OAuth)** 一等三模态插件（`grok-build`）与 `ProviderContext.grokAuthProvider` DI 端口、RFC 8628 设备码登录、`~/.grok/auth.json` 只读导入、`0o600` 保险箱与单飞自动续期，一键建齐 `text`/`image`/`video` 渠道；② 升级 **GCP Vertex AI** 双区实网模型发现（`global` + 区域 `publishers/google/models`，剔除非生成式检测/遥感模型，实时拉取 `gemini-nano-banana-3` / `gemini-omni-1.2-flash` / `veo-3.1-*` / `gemini-3.8-flash-tts`），补全 Vertex `/publishers/google` 自动归一化、`gemini-omni-*` global Interactions API、以及 `joinBaseUrl` 多版本前缀去重与 Fish Audio 路径归一化；③ 扩展 **Colab 直连算力桥** 为 14 套内置 + 自定义工作流规范（`colab-vault/workflows/custom/<id>.meta.json` + ComfyUI API `.json` + 9 项标准占位符 + REST CRUD），并全站落地「所热即所得」热模型禁选联动（仅 `comfyReady` 且已预热模型进入视频/生图选择器）；④ 升级 Design System v2.5 大字号高质感电影视觉体系（14px 正文基准、星云微光 Hero、设置中心 SuperGrok 授权卡 + GCP 实网模型速选芯片栏 + Colab 自定义模型规范 Tab） | 基于真实多厂商实网调用自测与界面巡检，补齐 Grok Build 订阅接入、Nano Banana 3 实网拉模与生图、Colab 自定义模型规范与热模联动的最后一公里 |
| 2026-12-11 | v1.3.2 | M3+++ 全站体验精雕与总导演底层真流式重构：① **AI 总导演真流式与跨重启持久化**：`SafeHttpClientPort` 与 `ssrf.ts` 新增防 SSRF 流式端口 `requestStream`，OpenAI/GLM/DeepSeek/Grok 启用 `stream: true`、Gemini/Vertex 启用 `:streamGenerateContent?alt=sse` 逐字推送 `thinking_delta` + `text_delta`，修复 `event-mapper.ts` 多跳早产 `turn_end`；前端发送强制 `waitForTurn: false` + 0ms 乐观用户气泡 + 实时思考耗时/打字光标；后端 0ms 立落库用户消息与首句摘要标题、`GET /api/v1/director/sessions` 支持无 `projectId` 查询全站历史 + 新增 `PATCH /:id` 重命名，前端新增 `DirectorHistoryDrawer` 与 `localStorage` 会话记忆彻底解决重启历史消失；② **渠道模型精选搭配与使用侧严格收口**：新增 `extraConfig.enabledModels` 精选契约与设置页内联「模型精选搭配工作台」，全站四模态选择器与顶栏模型枢纽严格只出已选模型（Colab 叠加已预热交集）；③ **无限画布深度移植升级**：扩展 `CanvasFreeformPayloadSchema` 支持 `nodeRole: image/video/text/group`、8 色分组容器与宽高持久化，落地底部饱和毛玻璃 Controls Dock、选区动态浮条（含「问总导演」一键移交）、多模 PK 扇出克隆入边、连通分量 Kahn 分层整理+撤销整理、右键建节点菜单与 `⌘K` 搜索；④ **即梦级资产页、高清关系星图与全局微动效（Design System v2.6）**：新增 `animations.css`（页面/抽屉/弹窗/流光骨架/聚光灯脉冲/减弱动效降级）、4:5 柔白光主定妆舞台 + 毛玻璃沉浸灯箱 + 64×64 圆形头像交互关系星图（支持悬停聚焦与画布拖线建边） | 吸收作者前期高成熟度原创交互设计精华，彻底根治总导演发送卡顿与重启丢历史痛点，并将画布、模型搭配、资产创作与关系图谱统一抬升至商业级水准 |
| 2026-12-11 | v1.3.3 | LLM 推理等级全栈贯通、开拍向导重塑与细节精雕：① **LLM 四档推理等级 (`off / low / medium / high`) 全链路落地**：新增 `pi-adapter/reasoning-effort.ts`，精准映射 GLM (`thinking.type: disabled|enabled`)、Grok/OpenAI/DeepSeek (`reasoning_effort`)、Gemini 3/4 (`thinkingBudget: 0` / `thinkingLevel: LOW|MEDIUM|HIGH`) 与 Gemini 2.5 (`thinkingBudget`) 并内置 HTTP 400 阶梯自动降级；`PUT /defaults/text` 与文本渠道更新时通过 `directorRegistry.invalidateIdleActors()` 0 秒热刷新总导演运行期；同步升级 `sanitizeGeminiToolParameters` 剥离 Zod v4 `exclusiveMinimum` 等 Draft 2020-12 关键字保障 Vertex AI 全量工具零 400 调用；前端统一设置弹窗、卡片徽标、2×2 控制台、顶栏模型中枢与总导演输入框底栏 4 处实时切换入口；② **3 分钟开拍向导动效重塑**：结合私有/开源真实剧组现状升级为三步电影场记板向导（实时四模态引擎雷达 + SuperGrok/Colab 快捷接入 → 全通道并发体检扫描光束 + 推理强度快调 → 30 秒题材灵感打板建剧）；③ **资产舞台底部动作坞优化**：重构 `AssetCardSlots.vue` 主定妆自适应纯白画框与常驻单行影棚动作底栏，彻底消除窄容器折行与遮挡 | 解决 LLM 推理等级无法配置及实际生效问题，提升新手与老用户开拍向导实用度与视觉质感，补齐 Vertex AI 工具 Schema 实网兼容性 |
| 2026-12-11 | v1.3.4 | 全站图片二次编辑、Colab Drive 直连同步与 18+ 分级、Skill 管理、18 套影视画风双轨引擎与实景蒙层指引：① **顶栏全局推理收口**：将 LLM 推理级别提至顶部模型中枢首行与收起徽标，从总导演抽屉移除独立开关；② **Colab 自定义模型与 Google Drive API v3 直连**：新增纯 TS `colab-drive.ts`（免 `rclone` 二进制、零 GPU 消耗同步 `workflows/custom` 与扫描 `models/` 权重就绪度），`colab-workflows.ts` 兼容双目录（`custom-workflows/` + `workflows/custom/`）与 `adult_level`（`nsfw / capable / general`）、`strengths`、`tips`，私有打包 `stage-build.mjs` 新增 `--vault-dir` 挂载自定义工作流；③ **方案 A 全站 AI 图片二次精修工作台**：`ImageGenerateRequest` 扩展 `sourceImage / maskImage / editMode`，打通 `gemini-nano-banana-3`、`grok-imagine-image-2.0`、`openai-compat` 与 `mock-studio`，新增 `image_edit` 任务、不可变 Take 对比采纳、资产本地上传换图与全站四大舞台入口；④ **Skill 三层覆盖可视化管理台**：新增 `/api/v1/skills` 全套 CRUD/导入/导出/L3 切片编辑/破坏自动回滚与 `disabled_skills` 启停联动总导演运行期；⑤ **18 套影视画风双轨引擎**：新增 `StylePresetSchema`、18 套内置画风色板目录与 `/api/v1/style-presets`，角色定妆三轨防 CG 漂移（真人 85mm 棚拍 / 非人微距器物 / 动漫单图），视频通道直出精确 15~28 字纯中文光影短语，制片台顶栏支持随时切换；⑥ **实景页面 SVG 聚光灯蒙层指引**：新增零依赖 `<SpotlightTourOverlay />`、后端 `GET/PUT /api/v1/onboarding/tours-seen` 持久化防桌面端随机端口丢失、`?` 帮助重播菜单与总导演协同礼让 | 补齐高频创作核心体验：免重抽高精度改图、免依赖同步 Drive 私有工作流与 18+ 分级检索、可视化治理 Skill 与画风双轨防漂移、以及结合真实界面的聚光灯指引 |
| 2026-12-11 | v1.3.5 | 角色配音引擎升级、全站页面导航栈与 AI 总导演全应用工具链及富媒体回显：① **角色配音三大核心升级**：新增 Fish Audio 社区实网搜索与 Gemini/OpenAI/Mock 本地检索（`GET /tts/voices/search` 10 分钟缓存 + SSRF 白名单样本音频代理 `GET /tts/sample-audio` + `?token=` 鉴权兼容）、防关系宾语污染性别推断与 10 大中文影视音色原型自动配音（`voice-matcher.ts`、`GET /assets/:id/voice-suggest`、`POST /projects/:id/assets/auto-assign-voices` 与提炼/新建角色自动绑定）、FFmpeg 级联保音高 `atempo` + `apad/atrim` 精准控时（`audio-duration-control.ts`、`VoiceBinding`/`DialogueLine` 扩展 `targetDurationSec` 与 `durationMode`），前端上线音色搜索器、AI 剧本推荐条、一键全剧配音与逐句台词控时/对齐镜长；② **全站页面导航栈**：新增 `navigation.store.ts`（同页 query 折叠、40 条栈深、`⌘[` / `Alt+←` 返回、`/studio/:id?stage=` 与 `?assetId=` 双向同步），彻底消除设置中心/技能市集/演练台死胡同；③ **总导演全应用工具链、驱动填表与富媒体回显**：详见 `docs/AGENT_ARCHITECTURE.md` v1.3 | 解决角色配音无法搜音色/无剧本默认推荐/无法控时、二级页面无法回退原工作面、以及总导演无法贯穿全应用操控填表与回显 Markdown/图/视频/音频的核心痛点 |
| 2026-12-11 | v1.3.6 | 下线独立「3 分钟开拍向导」页面，将实景蒙层指引升级为 **12 步跨 6 大工作面的全流程闭环漫游**：① 删除 `apps/web/src/features/onboarding/` 及 `/onboarding` 路由与所有旧入口；② 新增 `tour-navigator.ts` 并升级 `tour-registry.ts` / `tour.store.ts` / `SpotlightTourOverlay.vue`，用户首次进入自动触发跨页闭环（首页启动台 → 设置中心 → 自动载入演示样片/进入剧目 → 剧本拆镜 → 资产定妆与配音 → 分镜与视频 → 无限画布 → 拼接导出与 AI 总导演收官），支持跨页双向回退、DOM 就绪等待与 `?` 菜单随时重播 | 告别割裂的独立向导页与孤立首页提示，让新用户在真实工作界面内通过一条连贯蒙层闭环走通完整影视创作链路 |
| 2026-12-11 | v1.3.7 | AI 总导演智能体验 2.0 升级：结果优先极简视图（默认隐藏思考/工具轨迹、单行状态胶囊、顶栏开关可切回）、聊天直出图片/视频/音频 0 延迟等比流光骨架预占与原位替换、LLM 自主结构化决策卡（`ask_user_options`）与自主跟进建议（`suggest_next_actions`）、去机械语法的多模态垫图输入框（粘贴/拖拽/剧目素材）及一键「垫图再改 / 投画布 / 采纳为主定妆或分镜首帧」反哺闭环，完整保留可插拔三层 Skill 体系与全态感知/跨页填表零回归（详见 `docs/AGENT_ARCHITECTURE.md` v1.4） | 消除聊天框工程师机械感与等待黑盒，让 LLM 真正参与创作决策与多模态闭环 |
| 2026-12-12 | v1.4 | AI 总导演 3.0 四层全面升级：① **单源 UI 契约与 Choreography ACK 闭环**：`@cutdesk/shared` 固化 `director-ui-registry.ts`（设置 6 分区/画布页签/全局弹窗/8 类控件/6 态 ACK 协议），服务端新增 `ChoreographyAckBus` + `POST /api/v1/director/choreography-ack`（1.5s 落位确认回写信标）与 `inspect_current_ui` 只读实证工具，根绝幻觉导航与假宣称切换；② **真多模态视觉闭环与双协议拆雷**：落地有界 JPEG 媒体管线（`≤768px/260KB`）贯通用户垫图、聊天直出概念图与视频 3 帧胶片条自看自审及锚点对照审片，补齐视觉能力判定 + 运行期 400 自动剥图单次重试以及 OpenAI 连续 `tool[]` 批次末合图 / Gemini 并行 `functionResponse` 合并与 `thoughtSignature` 保护；③ **跨轮语义压缩、双向 TTL 老化与活记忆零击穿热同步**：新增跨轮 `prepareRequest` 65% 预检 + `isContextOverflow` 紧急压缩续跑 + LLM 四段式语义纪要（15s 硬超时/确定性回退/实体 ID 守卫），3 轮 TTL 老化扩展至 `user` 垫图剥离与瞬时 `<workspace_delta>` 折叠（保 `[model_route]`/`[memory_sync]`），活记忆变更经 `[memory_sync]` 增量脉冲与 `director.memories_updated` SSE 零缓存击穿热同步；④ **高内聚按需分层工具面、活 Checklist 实时 SSE 与总导演 3.0 人格宪章**：上线高内聚导航填表三剑客（`navigate_ui / focus_studio_entity / prefill_form`）与门控专属工具域 `workspace-settings` / `skill-marketplace`（清退空壳域），制片任务板支持 `merge` 增量合并与 `director.checklist_updated` 实时 SSE，全套 8 大内置 `SKILL.md` 升级至总导演 3.0 人格宪章与 v2.0 专项规范（详见 [docs/AGENT_ARCHITECTURE.md](AGENT_ARCHITECTURE.md) v1.5） | 彻底补齐感知可信度、跨协议多模态自审、长会话跨轮压缩/活记忆一致性与高内聚按需工具治理四大核心短板，推动 AI 总导演迈入 3.0 生产级全链路闭环 |
| 2026-12-12 | v1.4.1 | 统一主从模型决策并将两条标准文本流接入 Pi，保留 Vertex 和无密钥等差异路径。未改变存档格式、对外接口和审批边界 | 避免重复解析上游事件，兼顾现有网关的工具图片顺序、推理选项和认证要求 |
| 2026-12-12 | v1.4.2 | 适配层与业务边界收敛（对应 `AGENT_ARCHITECTURE.md` v1.5.2）：① 外部 MCP 调用方统一由 `apps/server/src/mcp/external-client.ts` 通过 `@modelcontextprotocol/sdk@1.32.2` 官方 `Client` + `StreamableHTTPClientTransport`/`SSEClientTransport` + 受控 `sdk-fetch.ts` 接入，彻底移除手拼 HTTP JSON-RPC；② 共享单源表 `DIRECTOR_FORM_TARGET_ROUTES` 落地 `@cutdesk/shared`，前后端统一编排分发器与真实消费者执行回执闭环，服务端 `/choreography-ack` 严格按在途归属校验；③ `CommandDispatcher` 新增仅服务端内部受控入口可见的同步事务命令通道 `registerInternalSync`/`dispatchInternalSync`（零扩大公开工具面与通用 REST 命令面），画布投影同步（`canvas.sync_projections`，单事务且不污染 ⌘Z 栈）与工作区四模态默认设置（`services/modality-defaults.ts`）实现页面与总导演同源复用 | 保持单一 Pi 引擎、单一受控出站边界、零新增运行时依赖与零数据库迁移，同时消除外部 MCP 协议脆弱点、前端假成功回执及跨入口重复写入 |
| 2026-12-12 | v1.4.3 | LLM 订阅统一接入架构（复用 `@earendil-works/pi-ai` 原厂 OAuth 与 `Models` 协议栈，零重复造轮子）：① `@cutdesk/shared` 新增统一订阅契约 `schemas/subscription.ts`，`@cutdesk/providers` 新增通用纯 TS 文本订阅插件工厂 `subscription-text.ts` 与 `SubscriptionAuthPort` 注入端口；② `apps/server/src/providers/subscription-vault.ts` 复用 `system_settings`（`_internal_subscription_cred:*` + `AES-256-GCM` + 按 provider 串行锁）实现零迁移加密凭据库与本机 CLI（`~/.codex/auth.json`、`~/.claude/.credentials.json`、`~/.grok/auth.json`）只读导入；③ `apps/server/src/agent/pi-adapter/subscription-bridge.ts` 与 `subscription-login-session.ts` 保持 Pi SDK 单点防腐，桥接 `openai-codex`、`openai-chatgpt`、`claude-oauth` 原厂 OAuth 登录/自动续期与 `openai-codex-responses` / `openai-responses` / `anthropic-messages` 原生流驱动并接入 `createUnifiedRealTextRuntime`；④ 保留 `grok-build` 文/图/视三模态复用，对外统一暴露 `/api/v1/subscriptions/*` 与前端 `SubscriptionHubPanel.vue` + `SubscriptionLoginModal.vue`（同步内置 `CLIProxyAPI` 本地代理网关一键预设与 Claude 第三方订阅风险提示） | 避免为每家 LLM 订阅手写多套 OAuth 状态机与流式协议，最大化复用 `pi-ai` 原厂成熟能力，兼顾 Clean-Room 单点防腐与零破坏升级 |
| 2026-12-12 | v1.4.4 | Colab 申请与预热共用实例，预热改用限时进程及可重读日志，区分心跳与本地闲置释放 | 避免网关异常重复申请、长连接中断误判、权重缺失误报就绪及误释放其他实例 |
| 2026-12-12 | v1.4.5 | 分离内核发现、握手与指令回执，支持取消连接等待 | 解决冷启动查询过早超时、查询失败误建内核以及丢失回执后误中断共享内核的问题 |
| 2026-12-13 | v1.5 | 全局总导演与工作区感知架构升级（Wave 1 已落地，Wave 2 长剧本分片读取与爆款视觉真证列入下一阶段计划）：`director_sessions.project_id` 无损迁移可空（`0003_steep_vector.sql` + `PRAGMA foreign_key_check`）、服务端全局/项目双作用域与 8 处跨项目硬守卫、窗口级信标/SSE/ACK 隔离、以及前端 `useDirectorWorkspace` 零隐式项目跟随与按作用域内存草稿箱（详见 [AGENT_ARCHITECTURE.md](AGENT_ARCHITECTURE.md) v1.6） | 实现独立页面（首页/设置/广场/无项目剧本与爆款工坊）零项目可用总导演、跨项目严格记忆与工具隔离、以及多窗口零串台编排 |
| 2026-12-13 | v1.5.1 | 全局总导演与工作区感知架构升级（Wave 2 已落地）：新增单窗口纯内存 `WorkspaceSnapshotCache` 与 `persistText`/`sseSummary` 零落盘脱敏门禁，上线长剧本分片读取 `read_workspace_text`、全篇 Map-Reduce 审稿 `review_workspace_document`（同步解除 `/writer/diagnose` 6000 字截断）与 `writer_script_patch` 非破坏性局部修订条；爆款拉片彻底移除 `SAMPLE_CUTS` 假切点，上线 `viral-frame-extractor.ts` 有界关键帧抽取、真实视觉证据分级与 `inspect_workspace_video` 逐镜检视，并修复 `ViralStudioView` 原片混源缺陷（详见 [AGENT_ARCHITECTURE.md](AGENT_ARCHITECTURE.md) v1.7） | 贯通剧本工坊长草稿深度共创与爆款拉片真实视觉实证闭环，补齐零原文落盘隐私护栏与媒体单源防混源红线 |
| 2026-12-14 | v1.6 | 升级 `@earendil-works/pi-coding-agent@^1.10.0` `AgentSession` + Extension + SQLite/JSONL 双层存储与 Electron 打包防雷：`pi-adapter/` 下线 15 个手写旧文件收敛为 19 个 `< 400` 行防腐模块，启用双保险禁用内置 coding 工具与隔离 `agentDir`；新增 `0004_pi_session_jsonl.sql`（`pi_session_file` + `turn_count`）与 `session-store.ts`；下线 `director-collab-tools.ts` 并标注 7 大域 `defaultActive: false` 工具；`apps/desktop/scripts/stage-build.mjs` 与 `electron-builder.yml` 落地 `pi-coding-agent` 死重裁剪（保留 `package.json`）、非目标 `pi-tui` `.node` 剔除与 `quickjs-wasi` 清理（详见 [AGENT_ARCHITECTURE.md](AGENT_ARCHITECTURE.md) v2.0） | 全面复用 Pi 1.10 原生会话、压缩、Anthropic 缓存与多协议栈，净删 20 个旧模块并实现桌面端打包零雷点 |
| 2026-12-14 | v1.6.1 | Pi `1.10.0` 原生能力深度收敛与上下文/稳定性强化（对应 `AGENT_ARCHITECTURE.md` v2.1）：① 修复 15m 重载/重启后 `<workspace_baseline>` 失忆与长剧二次压缩丢 `previousSummary` / 实体 ID 截断断层；② 启用 Pi 原生 `settings.retry`（含 SSE 防抖与 `_omitRecoveryAttempt` 清理脏帧），彻底清理 `director-session.ts` 自研 `runFallbackCompaction`、`prepareNextTurnWithContext` 与 `appendMessage` Monkey-Patch，极端短历史压缩改走官方 `turn_end` `CompactionEntryDraft`；③ `forkSessionJsonl` 收敛至 Pi 原生 `SessionManager.createBranchedSession`，落地基于 `context_edit` 的过时只读工具结果去噪与 Prompt Cache 未命中诊断日志；④ 收口 `ModelRuntime` 缓存与 Vertex/Grok 认证、为 `EngineTool` 补齐 `prepareArguments` 宽容归一化 / `annotations` / `promptGuidelines`，明确 `@cutdesk/skills` 归属影视业务适配层并清理死代码 | 彻底消除 Pi 与自研双轨兜底，补齐长会话零失忆、过时上下文去噪与高可用自动重试闭环 |
| 2026-12-16 | v1.6.2 | 导演台内置实用 MCP 工具套件（对应 `AGENT_ARCHITECTURE.md` v2.2）：新增零子进程、100% SSRF 受控的内置联网搜索/网页正文提取/维基百科考据（`web_search` / `web_fetch` / `wiki_lookup`，零密钥 Bing RSS + DuckDuckGo 回退，支持可选加密 Tavily/Brave Key 增强）与实时时间/参考图提取工具，全局与项目总导演直通可用，并在设置中心 `McpBuiltinSection.vue` 提供可视化启停、实网探测与社区 MCP 预设一键填充 | 补齐总导演联网检索最新趋势、阅读参考文章与考据历史服化道的高频实用能力 |
