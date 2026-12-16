# CutDesk（导演台）仓库级开发与 AI 协作宪章

> 本文件为 `cutdesk` 仓库唯一权威开发守则（`CLAUDE.md` 为本文件软链接）。任何开发者或 AI 助手在编写或修改代码前必须完整阅读本文件。

---

## 1. 跨机接力与必读文档索引

所有顶层技术选型与架构方案均已拍板锁定，**请勿重复向用户确认已锁定的选型**。开工前请按顺序阅读：

1. [总体结构与系统架构说明书](docs/ARCHITECTURE.md)：Monorepo 包拓扑、四维影视一致性引擎、系统单源双视图与并发模型、5 层全解耦视频中转引擎、NLE 交互体系、60fps 三级媒体性能底座与全量数据库 Schema。
2. [单一 Pi Agent 引擎专项架构说明书](docs/AGENT_ARCHITECTURE.md)：全站唯一 Pi 引擎四层进程沙箱、主从上下文隔离、KV 缓存与 65%→25% 水位压缩、Baseline+Delta 全态感知、脏草稿防冲协同、代码级 B 类硬闸门、批次双档自愈与 `@cutdesk/skills` 三级渐进式单调解锁。
3. [分阶段技术落地实施方案（M0 → M3）](docs/TECHNICAL_ROADMAP.md)：按里程碑与可执行子阶段拆解的文件落点、核心实现要点、避坑清单与验收命令。

**当前阶段**：M0–M3 核心能力、Pi 原生会话内核、双向 MCP、爆款拉片工坊、Colab GPU 算力桥与桌面端双模宿主均已落地；后续演进须持续遵循架构红线与活文档同步纪律。

---

## 2. Clean-Room 合规硬红线（零容忍）

1. **零旧仓上游文件复制**：严禁从任何历史或外部仓库直接复制上游底座代码、旧 Schema、旧页面组件、旧桌面壳或图标文件；全部代码按 `docs/ARCHITECTURE.md` 新契约独立原创实现。
2. **零历史命名残留**：禁止出现 `HUOBAO_*`、`huobao.sqlite3`、`cineloom`、旧 MySQL 迁移脚本或 `builtin-config.json` 私有配置；全部环境变量统一以 `CUTDESK_*` 命名，图标统一采用开源 `lucide-vue-next` 或原创 SVG。
3. **原创能力新契约重塑**：作者原创的 8 大业务能力严格围绕 `@cutdesk/shared` 的全新 Zod 契约、关系型图谱、5 层中转引擎与统一命令内核实现。
4. **永远零密钥与私密配置**：禁止将任何真实 API Key、个人账号、GCP 服务账号 JSON、Cookie 或本地数据库文件提交入库。

---

## 3. 已锁定技术栈与包单向依赖铁律（DAG）

| 层次 | 包名 / 路径 | 锁定技术选型 | 依赖与边界硬约束 |
| :--- | :--- | :--- | :--- |
| **开源协议** | 根目录 `LICENSE` | `Apache-2.0` + `NOTICE` | 保持商业友好与完整版权声明 |
| **包管理器与运行时** | 根目录 Workspace | `pnpm 10`（`catalog:` + `onlyBuiltDependencies`）+ `Node >= 22.19.0` | 显式放行 `better-sqlite3`、`esbuild`、`sharp`、`electron` 编译脚本 |
| **共享契约层** | `@cutdesk/shared` (`packages/shared`) | TypeScript 5 + `zod@^4` | **零 `node:*`、零 `DOM` API**，作为全仓唯一事实源；Command 入参严格使用 `z.toJSONSchema()` 原生可序列化子集 |
| **模型插件层** | `@cutdesk/providers` (`packages/providers`) | 纯 TypeScript 声明式插件引擎（依赖反转 DI） | **仅依赖 `@cutdesk/shared`**，严禁耦合 Hono / Drizzle / `sharp` / `ffmpeg` 或直调全局 `fetch`，统一经 `ProviderContext` 注入端口，零商家域名硬编码 |
| **开放技能包层** | `@cutdesk/skills` (`packages/skills`) | 开放 `SKILL.md` + 模型方言 `references/` + 三层 Overlay 加载器 | **仅依赖 `@cutdesk/shared`**，承载 8 大官方内置 `mode: hybrid` 技能，页面按钮与总导演同源复用 |
| **服务端内核** | `@cutdesk/server` (`apps/server`) | `Hono` + `Drizzle ORM` + `better-sqlite3 (WAL)` + `sharp` + `pino` + `@earendil-works/pi-coding-agent@^1.10.0` + `@earendil-works/pi-agent-core@^1.10.0` + `@earendil-works/pi-ai@^1.10.0` + `@modelcontextprotocol/sdk` | 依赖 `shared`、`providers` 与 `skills`；**全站彻底禁引 `@mastra/*`、`@ai-sdk/*`、废弃 `@mariozechner/pi-*` 与 `fluent-ffmpeg`**；仅 `src/agent/pi-adapter/` 允许 import `@earendil-works/pi-*`；必须导出无副作用 `createCutDeskServer()` |
| **前端工作台** | `@cutdesk/web` (`apps/web`) | `Vite 6` + `Vue 3.5` + `Vue Router 4` + `Pinia` + `Tailwind CSS v4` + `shadcn-vue (Reka UI)` + `lucide-vue-next` + `@tanstack/vue-virtual` + `@vue-flow/core` | **仅允许依赖 `@cutdesk/shared`**，严禁引用 `server`、`providers` 或 `skills` 内部实现 |
| **桌面端宿主** | `@cutdesk/desktop` (`apps/desktop`) | `Electron` + `UtilityProcess` 双模宿主 | 生产态通过 `utilityProcess.fork()` 内嵌托管 `server` 与 `web/dist` 静态产物，不阻塞主进程 UI |

**依赖方向铁律（严禁环依赖或跨层偷引）**：
`shared` ← `providers` ← `server` ← `desktop`；`shared` ← `skills` ← `server`；`shared` ← `web` ← `desktop`。

---

## 4. 核心工程质量红线

1. **单文件 `< 400 行` 与 Pi SDK 单点防腐强门禁**：
   - 所有 `.vue` 组件与业务 `.ts` 文件严格控制在 `400 行` 以内（由 ESLint `max-lines` 强制校验；`*.test.ts`、生成迁移文件与纯静态模型能力字典文件显式豁免），复杂页面必须按垂直领域拆分为容器组件 + 独立子面板 + Composable + Pinia Store；
   - **Pi SDK 单点防腐红线**：全仓仅 `apps/server/src/agent/pi-adapter/**` 允许 import `@earendil-works/pi-*`（由 ESLint `no-restricted-imports` 强制门禁）；总导演会话采用「SQLite 轻量索引（`director_sessions.pi_session_file` 存 POSIX 相对路径 + `turn_count`）+ Pi `SessionManager` 隔离 JSONL 文件（`${CUTDESK_DATA_DIR}/sessions/{global|projects/<pid>}/...jsonl`）」双层持久化，经 `pi-adapter/session-jsonl-view.ts` 单向投影为版本化 `CanonicalTurnRecord[]` 对外输出，严格保证 SQLite 与 JSONL 双重零 base64/零未落盘草稿原文；所有 `AgentSession` 必须双保险禁用内置 coding 工具（`noTools: 'builtin'` + `excludeTools`）并配置隔离 `agentDir` 与内存态 `SettingsManager`/`AuthStorage`，严禁触碰宿主 `~/.pi/agent/`；
   - **对外 `mcp-stdio.ts` 禁直连数据库**：`mcp-stdio.ts` 仅作为读取 `server.runtime.json` 转发本机 `/api/v1/mcp` 的薄代理桥，严禁打开 SQLite 引发写锁与事件总线脑裂。
2. **严禁过度防御与跨字段猜测回退（Fail-Fast）**：
   - 仅在契约或上下文明确可能为空时使用可选链 `?.`，严禁无脑连环 `a?.b?.c`；
   - 禁止随手写 `val || ''`、`list || []`、`Number(val) || 0` 或空 `catch {}` 吞异常；涉及 `0 / false / ''` 合法值必须使用 `??`；
   - 严禁跨字段猜测 fallback 链（如 `row.a || row.b`），严格按 `@cutdesk/shared` 唯一真实契约取值；
   - 四模态渠道路由与角色 TTS 绑定必须严格按精确 `provider_config_id` 执行，渠道缺失或停用时直接 Fail-Fast 报明确中文错误，严禁静默串台。
3. **一致性、性能与交互三大底层不变量**：
   - **一致性不变量**：角色资产全面废除多格拼图式三视图，收敛为「单人正面纯净白底主定妆卡 + 造型/视角独立单图卡」，每张角色图均可安全注入生图与视频参考槽；数据库分镜只存纯净语义标签 `@角色名` / `#场景名`；所有异步写回强制经 `generation_epoch` CAS 校验与不可变 `takes` 历史表防乱序覆盖；分镜表与无限画布共享唯一归一化实体 Store。
   - **性能不变量**：列表与画布禁止直接渲染原始大图或批量挂载 `<video>`，统一走三级媒体衍生（`320px thumb` / `960px preview` / `original` 按需）与单例悬停视频解码池；SSE 接收统一经 `requestAnimationFrame` 微批合并；SQLite 仅在状态跃迁或进度每跨越 `10%` 时写盘。
   - **交互不变量**：全站所有回车提交输入框统一接入 `useImeSafeEnter`（拦截 `e.isComposing || e.keyCode === 229`）；总导演协同领航在用户近 3 秒有活跃键鼠编辑时自动退让，绝不抢夺焦点。
4. **首日安全基线**：
   - 外部出站请求统一走 `safeFetch`（DNS 解析后拦截私网/元数据 IP，仅对显式本地推理渠道放行白名单端口）；
   - API Key 落库采用 `AES-256-GCM` 加密，接口仅返掩码，`pino` 日志自动脱敏；
   - 本地文件读写必须通过 `resolveSafePath` 校验 `realpath` 防目录穿越；
   - 监听地址非 `127.0.0.1` 时强制要求配置 `CUTDESK_ACCESS_TOKEN`，否则启动直接 Fail-Fast。
5. **架构权威准绳与卡点活文档同步铁律（Living Architecture Sync）**：
   - 后续 `M0 → M3` 全周期编码落地**必须严格以 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)、[docs/AGENT_ARCHITECTURE.md](docs/AGENT_ARCHITECTURE.md) 与 [docs/TECHNICAL_ROADMAP.md](docs/TECHNICAL_ROADMAP.md) 为唯一架构准绳**，严禁私自引入文档之外的替代框架（如重新引入 `@mastra/*` / `@ai-sdk/*`）或绕开核心不变量（如跳过 `CommandDispatcher` / `beforeToolCall` B 类硬闸门 / `generation_epoch` CAS）。
   - **遇卡点同步修订规则**：若在编码或真实联调中遇到上游 API 变更、原生模块兼容坑或架构级卡点，确需调整接口契约、状态机、表结构或进程边界时，**严禁只改代码不改文档**——必须在同一修改批次同步修订对应 `docs/*.md` 正文，并在对应文档末尾「架构演进与卡点同步变更记录（ADR Log）」登记变更日期、内容与根因，确保代码与架构文档终身 100% 同步。
6. **中文注释与 Git 提交规范**：
   - 全程使用简洁中文编写代码注释、UI 文案与 Commit Message（Conventional Commits：`feat(模块): 描述`、`fix(模块): 描述`、`docs(模块): 描述`、`refactor(模块): 描述`）；
   - 函数头部仅用一句中文概括职责，边界坑点与魔法值说明就近注释，拒绝废话注释与注释掉的死代码。
