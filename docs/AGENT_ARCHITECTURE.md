# CutDesk 单一 Pi Agent 引擎专项架构说明书

> **版本**：v2.1（2026-12-14 Pi `1.10.0` 原生能力深度收敛：零失忆基线、滚动压缩、Auto Retry、`context_edit` 去噪与工具原生增强）
> **更新日期**：2026-12-14
> **关联总纲**：[docs/ARCHITECTURE.md](ARCHITECTURE.md) · [docs/TECHNICAL_ROADMAP.md](TECHNICAL_ROADMAP.md) · [AGENTS.md](../AGENTS.md)  
> **核心原则**：全站彻底清退 `@mastra/*` 与 `@ai-sdk/*`，**统一收敛至 `@earendil-works/pi-coding-agent@^1.10.0` + `@earendil-works/pi-agent-core@^1.10.0` + `@earendil-works/pi-ai@^1.10.0`（要求 `Node >= 22.19.0`）作为全站唯一 AI Agent、会话引擎与多模态流式协议栈**，并通过单一防腐层 `apps/server/src/agent/pi-adapter/` 实现零宿主污染、零业务泄露与跨版本平滑演进。

---

## 目录

1. [单一 Pi 底座与四层物理进程隔离拓扑](#1-单一-pi-底座与四层物理进程隔离拓扑)
2. [DirectorSessionActor 状态机、并发消除与混合工具调度](#2-directorsessionactor-状态机并发消除与混合工具调度)
3. [高 KV Prompt Cache 命中率的上下文窗口治理工程](#3-高-kv-prompt-cache-命中率的上下文窗口治理工程)
4. [全态感知架构：零页面 Adapter 信标与「基线 + 语义增量脉冲」](#4-全态感知架构零页面-adapter-信标与基线--语义增量脉冲)
5. [人机同屏防冲突协同、代码级 B 类硬闸门与批次自治边界](#5-人机同屏防冲突协同代码级-b-类硬闸门与批次自治边界)
6. [@cutdesk/skills：三级渐进披露、三层热覆盖与单调工具解锁](#6-cutdeskskills三级渐进披露三层热覆盖与单调工具解锁)
7. [持久化 Schema 细化、核心单测验收矩阵与架构变更记录（ADR Log）](#7-持久化-schema-细化核心单测验收矩阵与架构变更记录adr-log)

---

## 1. 单一 Pi 底座与四层物理进程隔离拓扑

### 1.1 为什么全站统一收敛至 Pi `1.10.0`（`@earendil-works/pi-coding-agent@^1.10.0`）
`@earendil-works/pi-ai@^1.10.0` 原生内建全部主流 LLM 流式协议驱动（`anthropic-messages` 原生 Prompt Caching 与 Adaptive/Budget Thinking、`openai-completions`、`openai-responses`、`google-generative-ai`、`google-vertex`、`openai-codex-responses` 及零网络单测桩 `faux`），原生接管 OpenAI 连续 `tool[]` 图像合并、Gemini `thoughtSignature` 同模型保留/跨模型剥离与 `isContextOverflow` 溢出识别；`@earendil-works/pi-coding-agent@^1.10.0` 在 `pi-agent-core@^1.10.0` 之上提供完整的 `createAgentSession`、`SessionManager`（树形 JSONL 持久化与分支）、`ModelRuntime`（多协议注册与统一 `options.fetch` 透传）、`DefaultResourceLoader` 与轻量 `InlineExtension` 钩子（`before_agent_start / tool_call / message_end / context / session_before_compact / session_compact`）。

因此，CutDesk **彻底移除 `@mastra/*`、`@ai-sdk/*` 以及自研手写 SSE/上下文转换/手写 Transcript 编解码层**，全站所有智能能力——无论是交互式全站总导演、四阶段剧本工坊，还是页面点击按钮触发的拆场拆镜、资产提炼、视频方言提示词编排、爆款拉片与锚点对照视觉审片——**100% 统一运行在同一套 Pi `1.10.0` `AgentSession` 底座之上**。

> **运行时版本锁**：`@earendil-works/pi-coding-agent@^1.10.0`、`@earendil-works/pi-agent-core@^1.10.0` 与 `@earendil-works/pi-ai@^1.10.0` 要求 `engines.node >= 22.19.0`（根目录 `package.json` 与 `pnpm-workspace.yaml` `catalog:` 强制锁定）。`@earendil-works/pi-schema` 仅作为底层依赖封装在防腐层内部，不暴露给业务域。

### 1.2 四层物理进程边界与沙箱隔离

```mermaid
flowchart TB
    subgraph P1["进程 1 · Electron Main Process（仅桌面端 · 极轻 UI 宿主）"]
        Main["BrowserWindow / 系统托盘保活 / 原生文件对话框 / 跨盘停服迁移 / 更新检测"]
    end

    subgraph P2["进程 2 · Web Renderer（@cutdesk/web · Chromium / Browser）"]
        WebUI["Vue 3.5 + Pinia 归一化图谱 + Vue Flow 画布 + WorkspaceTelemetryStore"]
    end

    subgraph P3["进程 3 · Core Server Process（@cutdesk/server · 桌面端跑在 UtilityProcess）"]
        subgraph PiHost["单一 Pi 1.10.0 宿主 (经唯一防腐层 pi-adapter/ 接入 pi-coding-agent)"]
            Actor["态 A · DirectorSessionRegistry + DirectorSessionHandle<br/>有状态 AgentSession + InlineExtension (15m LRU dispose)"]
            Runner["态 B · PiTaskRunner + runHeadlessPiSession<br/>无头内存态 AgentSession (SessionManager.inMemory)"]
        end
        Kernel["CommandDispatcher + UnifiedToolRegistry + SkillRegistry"]
        DB[("SQLite WAL (索引/业务表) + 隔离 JSONL<br/>${dataDir}/sessions/{global|projects/&lt;pid&gt;}/...jsonl")]
    end

    subgraph P4["进程 4 · 受控隔离子进程池（Child Process Sandboxes）"]
        FFmpeg["FFmpegProcessPool<br/>受信号量限流 · AbortSignal 级联 SIGTERM/SIGKILL"]
        McpStdio["SandboxedMcpStdioHost (Client)<br/>环境变量白名单清洗 (剥离 CUTDESK_SECRET_KEY 等) · 30s 超时 · 24KB 截断"]
        McpBridge["对外 mcp-stdio.ts (薄转发桥)<br/>严禁直连 SQLite · 读 server.runtime.json 转发本机 /api/v1/mcp"]
    end

    Main <-->|"IPC MessagePort (启动端口/握手 Token/托盘态)"| P3
    WebUI <-->|"HTTP Action + Beacon ◀══▶ 单通道 SSE (rAF 16ms 微批)"| P3
    Actor & Runner <-->|"同进程内存直通 (<0.5ms 零 IPC 序列化)"| Kernel <--> DB
    P3 -->|"受控 spawn"| FFmpeg & McpStdio
    McpBridge -->|"本机 HTTP + 握手 Token"| P3
```

**4 条物理边界硬红线**：
1. **Electron 主进程零重负载**：严禁在主进程加载 SQLite、Pi Agent 或 FFmpeg；整个 `@cutdesk/server` 托管在 `utilityProcess.fork()` 中，同步 SQLite 查询与 `sharp`（底层 libuv C++ 线程池）绝不阻塞主窗口拖拽与菜单响应。
2. **Renderer 零 Agent、零密钥、零代跑**：前端仅做状态展示、信标采集与乐观交互，API Key 永不出服务端内存；用户关页面、刷浏览器或最小化桌面主窗口至托盘，服务端 Pi 循环与 `JobBatchBarrier` 后台完片自动接力**零中断持续执行**，重连 SSE 瞬间从快照与环形缓冲无缝接轨。
3. **Pi 与业务内核同进程内存直通**：Pi 本质是异步网络 SSE I/O + 极轻状态机（`<2MB/会话`），不另拆独立 Agent 微服务进程；与 `CommandDispatcher`、SQLite `mmap` 同进程可实现 `<0.5ms` 读取一致性病灶雷达，并与外部 MCP Server 共享同一套数据库事务锁和 `generation_epoch` CAS，绝无跨进程脑裂。
4. **重 CPU 与第三方脚本严格子进程沙箱**：
   - `FFmpegProcessPool` 隔离所有视频抽帧、3 帧胶片生成、参考视频压缩与成片渲染，强绑定 `AbortSignal` 级联清理，绝不残留僵尸进程；
   - `SandboxedMcpStdioHost` 拉起用户配置的本地 `stdio` MCP 工具时，**必须构造全新白名单 `env`**（仅透传自动补全后的 `PATH`、`HOME`、系统 locale 及用户在该 MCP 显式声明的变量），**绝对剥离 `CUTDESK_SECRET_KEY`、`CUTDESK_ACCESS_TOKEN` 与一切渠道密钥**；
   - **对外 `mcp-stdio.ts` 严禁直连 SQLite（防双进程脑裂）**：Claude Code / Cursor 以子进程拉起 `mcp-stdio.ts` 时，绝不允许其直接打开 `cutdesk.db` 跑第二套引擎（否则会引发 SQLite 写锁冲突、SSE 无法推到 Web UI、并发信号量与 `JobBatchBarrier` 彻底脑裂）。`mcp-stdio.ts` 严格作为**零 DB 依赖的薄 Stdio ↔ 本机 HTTP (`/api/v1/mcp`) 代理桥**，读取活跃主服务写入的 `${CUTDESK_DATA_DIR}/server.runtime.json`（含 `pid / port / localHandshakeToken`）透明转发请求，保证全机永远只有**唯一一个 Core Server** 持有写权与内存总线。

### 1.3 主从双态上下文隔离拓扑（Orchestrator + Ephemeral Sub-Run）

为防止万字小说拆镜、整集剧本重写、批量 12 镜视觉对比大图塞进总导演主会话引发 Token 爆炸与 Lost-in-the-Middle，单一 Pi 引擎采用**主从双态隔离**：

| 运行态 | 承载类 | 适用场景 | 生命周期与上下文边界 |
| :--- | :--- | :--- | :--- |
| **态 A：主编排会话** | `DirectorSessionRegistry` + `DirectorSessionHandle` | 常驻总导演统筹对话、轻量单点修改（改台词/切模型/画布连线）、意图澄清、计划审批与批次接力 | 长驻可水合（SQLite 轻量索引 + Pi `SessionManager` 树形 JSONL）；闲置 15 分钟 `dispose()` 释放内存；UI 上用户始终面对唯一总导演 |
| **态 B：无头隔离子实例** | `PiTaskRunner` (`runHeadlessPiSession` + `runSkillTaskWithChannel`) | ① 页面点击「一键拆镜」「提取资产」「剧本工坊」「爆款拉片」按钮；<br/>② 总导演调用长剧本 Map-Reduce 审稿与批量 Anchor-Diff 视觉审片（6 处入口统一收口） | 短生命周期（`SessionManager.inMemory()`，禁用压缩与内置 coding 工具，`imageAutoResize: false`）；执行落库后立即 `dispose()`，仅向主总导演回传 **`≤ 500 tokens` `ExecutionDigest`** |

```ts
/** 重负载隔离子实例回传给主总导演会话的紧凑摘要契约（严格 ≤ 500 tokens） */
export interface ExecutionDigest {
  taskRunId: string;
  skillId: string;
  status: 'succeeded' | 'partial' | 'failed';
  summary: string;                      // 1~3 句精炼中文结论
  affectedEntities: Array<{
    entityType: 'episode' | 'scene' | 'shot' | 'asset' | 'take';
    ids: string[];
    count: number;
  }>;
  warnings: string[];                   // 如超长镜头/缺失定妆/视觉穿帮摘要
  commandId?: string;                   // 关联 command_history 单步 Undo ID
  tokenUsage: { input: number; output: number; cacheRead: number; cacheWrite: number; costUsd: number };
}
```

### 1.4 Pi `1.10.0` 单点防腐层、零宿主污染沙箱与打包防雷架构（Pi Upgrade-Proof ACL v2.0）

为确保业务域、前端与数据库彻底免疫底层 Pi SDK 升级与桌面端运行环境风险，全站仅允许 `apps/server/src/agent/pi-adapter/**` 直接导入 `@earendil-works/pi-*`（由 `eslint.config.mjs` `PI_SDK_FORBIDDEN_IMPORTS` 通配封锁），对外收敛为极薄稳定门面：

```mermaid
flowchart LR
    subgraph Biz["CutDesk 稳定业务域（零 @earendil-works/pi-* 依赖）"]
        Tools["精简高内聚 Tools & @cutdesk/skills<br/>(纯 @cutdesk/shared Zod v4 + defaultActive 域门控)"]
        Actor["DirectorSessionRegistry / PiTaskRunner<br/>(仅面向 pi-adapter/session-port.ts & index.ts 编程)"]
        Store[("SQLite director_sessions 轻量索引<br/>(pi_session_file + turn_count) + 隔离 JSONL")]
        SSE["前端 16 类稳定 SSE<br/>(CutDeskDirectorSseEvent)"]
    end

    subgraph ACL["唯一防腐隔离带 apps/server/src/agent/pi-adapter/ (19 文件，单文件 < 400 行)"]
        Port["session-port.ts / index.ts<br/>稳定类型契约 + EngineTool 桥接 + BUILTIN_CODING_TOOLS"]
        Bridge["provider-bridge.ts + provider-relays.ts + relay-helpers.ts + security/sdk-fetch.ts<br/>ModelRuntime 原生多协议路由 + 400/401 有界降级与 SSRF"]
        Session["director-session.ts + director-extension.ts<br/>AgentSession + InlineExtension + finishTurn 混合批强停"]
        View["session-jsonl-view.ts + session-jsonl-ops.ts + transcript-projection.ts<br/>SessionManager 读写 / Fork / 老库迁移 / 单向 DTO 投影"]
        Headless["headless-runner.ts / event-mapper.ts / faux-harness.ts<br/>态 B 内存运行器 + SSE 映射 + 零网络单测桩"]
    end

    PiSDK["@earendil-works/pi-coding-agent@^1.10.0<br/>@earendil-works/pi-agent-core@^1.10.0<br/>@earendil-works/pi-ai@^1.10.0"]

    Biz <--> ACL <--> PiSDK
```

**5 条防腐与桌面端防雷硬基线**：
1. **单点进口封锁 + 单文件 `< 400 行` 强门禁**：
   - 全仓仅 `apps/server/src/agent/pi-adapter/**` 允许 import `@earendil-works/pi-*`；业务工具文件统一仅导入 `pi-adapter/session-port.js`；`event-mapper.ts` 将 `AgentSessionEvent` 映射为 `@cutdesk/shared` 16 类稳定 SSE 事件（多跳 `toolUse` 绝不早发 `director.turn_end`，用户中止 `aborted` 永不发 `director.error`）。
2. **双保险禁用 Pi 内置 Coding 工具（实测铁律）**：
   - `pi-coding-agent@1.10.0` 仅传 `noTools: 'builtin'` 时 `getAllTools()` 仍保留 8 个编程工具注册项；CutDesk 创建全部 `AgentSession`（含态 A 与态 B）时强制同时传 **`noTools: 'builtin'` + `excludeTools: BUILTIN_CODING_TOOLS`**（`read/bash/powershell/edit/write/grep/find/ls`），使 `getAllTools()` 100% 清零且后续 `setActiveToolsByName` 无法重新激活。
3. **零宿主 `~/.pi/agent/` 污染与零 `app.asar` Worker 雷点**：
   - 严禁依赖 `pi-coding-agent` 默认 `getAgentDir()`（指向 `~/.pi/agent/`）：统一使用隔离 `agentDir`（`${CUTDESK_DATA_DIR}/pi-agent-isolated`）、`ModelRuntime.create({ credentials: cutdeskCredStore, modelsPath: null, refreshOnCreate: false })`、`SettingsManager.inMemory({ images: { autoResize: false }, retry: { enabled: false }, cacheWarming: 'off', ... })`、`AuthStorage.inMemory()` 与 `DefaultResourceLoader({ noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, extensionFactories: [...] })`；
   - 彻底杜绝读写用户本机 CLI 凭据、`jiti` 加载宿主全局扩展、受限目录 `proper-lockfile` 写锁失败及 `app.asar` 内触发 `photon-node` / `worker_threads`。
4. **双层持久化 + 无损单向 DTO 投影（方案一：SQLite 轻量索引 + 隔离 JSONL）**：
   - SQLite `director_sessions` 仅存查询/状态索引（`pi_session_file` 存 POSIX 相对路径、`turn_count` 供列表 O(1) 读取，免扫描 JSONL）；会话树形消息流交由 Pi `SessionManager` 持久化于 `${CUTDESK_DATA_DIR}/sessions/{global|projects/<pid>}/${isoTimestamp}_${sessionId}.jsonl`；
   - 对外 `GET /api/v1/director/sessions/:id` 仍由 `session-jsonl-view.ts` 单向无损投影为前端不可变契约 `CanonicalTranscriptEnvelope (schemaVersion: 1)`；历史老库 `transcript_json` 在启动阶段由 `migrateLegacyDirectorTranscripts` 幂等迁入 JSONL；`pi_session_file` 严格存 POSIX 相对路径并经 `resolveSafePath` 解析，100% 兼容桌面端 `storage-migration.ts` 跨磁盘存储迁移。
5. **Electron 桌面端打包裁剪与原生二进制防雷（`apps/desktop/scripts/stage-build.mjs` + `electron-builder.yml`）**：
   - 裁剪 `@earendil-works/pi-coding-agent` 约 19.8 MB 死重（`dist/bundle`、`docs`、`examples`、`CHANGELOG.md`、`dist/modes/interactive/assets` 及全量 `**/*.map`），同时**强校验保留 `pi-coding-agent/package.json`**（`config.js` 在模块导入期同步 `readFileSync` 强依赖）；
   - 剔除 `@earendil-works/pi-tui/native` 非目标 `${platform}-${arch}` 的原生 `.node` prebuilds 与 C++ 源码，防止单架构 DMG 触发 Apple `codesign` 异常；
   - 移除 `quickjs-wasi/extensions`（内含 5 个伪装 `.so` 后缀的 WebAssembly 模块）与 `quickjs.wasm`（CutDesk 禁 codemode），根绝 `electron-builder` / `codesign` / Linux `strip` 误判；
   - 同步刷新 `apps/server/dist/db/migrations` 并逐条校验 `meta/_journal.json` 对应的 `.sql` 迁移文件完整落盘。

---

## 2. `DirectorSessionActor` 状态机、并发消除与混合工具调度

### 2.1 会话生命周期状态机

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> running : 用户发消息 / 快捷芯片提交
    running --> running : 收到新消息 => agent.steer() 实时插话转向
    running --> awaiting_approval : propose_production_plan (finishTurn 返回 action="end")
    running --> watching_batch : 投递异步批次挂载 JobBatchBarrier(batchId)
    running --> idle : 本轮回复完成 / 用户手动中止 abort()

    awaiting_approval --> running : 用户点击批准 (携带 approvalToken) 或驳回改口
    awaiting_approval --> idle : 用户取消计划

    watching_batch --> running : JobBatchBarrier 整批终态零轮询自动唤醒接力
    watching_batch --> running : 等待期间用户主动发消息插话
    watching_batch --> idle : 用户取消整批任务

    idle --> evicted : 闲置超过 15 分钟 (LRU 淘汰调用 handle.dispose() 释放内存与监听)
    awaiting_approval --> evicted : 挂起超过 15 分钟 (索引与 JSONL 全量落盘)
    watching_batch --> evicted : 长视频等待期间可安全卸载，终态唤醒瞬间水合
    evicted --> running : 收到新消息或批次终态唤醒 => 毫秒级 SQLite 索引 + JSONL 水合恢复
```

### 2.2 并发消除与混合工具调度策略
1. **单会话严格单 Actor 互斥**：`DirectorSessionRegistry`（`session-actor.ts`）经 `SessionKeyLock` 按 `director_session_id` 维护唯一活跃 `DirectorSessionHandle`。当状态为 `running` 时，同窗口新消息直接穿透调用 Pi 原生 `handle.steer(text, opts)`（实时插话，当前工具批次结束后立刻重规划）或 `handle.followUp(text, opts)`（排在当前回合后顺延执行），绝不启动第二个并发 Loop；异窗口运行中插话直接返回 `409`。
2. **读并行、写串行（Pi `ToolDefinition.executionMode`）**：
   - **只读感知工具（`QueryTools`）**：如 `get_episode_overview`、`read_shot_detail`、`inspect_visual_continuity`、`inspect_system_config`，统一声明 `executionMode: 'parallel'`，多路并发拉取压缩等待延迟；
   - **状态变更命令工具（`DomainCommands`）**：如 `update_shot`、`upsert_canvas_node`、`activate_skill`，统一声明 `executionMode: 'sequential'`，确保 SQLite WAL 短事务顺序确定、`revision` 递增不碰撞、`command_history` Undo 栈严格有序。

---

## 3. 高 KV Prompt Cache 命中率的上下文窗口治理工程

大模型（Anthropic / OpenAI / DeepSeek / Gemini）的 KV Prompt Cache 严格要求**从 Token 0 起的前缀字节完全一致**。日常逐轮滑动删除首部旧消息会彻底击穿缓存，导致输入成本飙升 4~10 倍。

### 3.1 缓存友好的消息前缀布局

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ [段 1] 首条 SystemMessage（core-director 铁律 + L1 技能目录 + 初始工具声明）│ ◀─ 缓存锚点 0 (Pi 1.10.0 原生承载)
├────────────────────────────────────────────────────────────────────────────┤
│ [段 2] 历史 Transcript（含首轮 <workspace_baseline>、各轮 <workspace_delta> │ ◀─ 跨轮字节冻结
│        及跨模块解锁时由 declareToolChanges 追加在尾部的增量工具声明帧）      │
├────────────────────────────────────────────────────────────────────────────┤
│ [段 3] 当前最新轮次输入 + 本轮变更 <workspace_delta>（无变化时 0 token）      │ ◀─ 增量计算区
└────────────────────────────────────────────────────────────────────────────┘
```

### 3.2 三段式上下文治理算法（基于 Pi `1.10.0` `InlineExtension` 钩子与 `AgentSession` 原生压缩）

1. **段 A · 日常前缀字节冻结与活记忆 `[memory_sync]` 零缓存击穿热同步（保 85%~95% `cacheRead`）**：
   - 未触达压缩高水位前，**严禁修改或删除历史消息文本与段 1 静态系统提示词**；`pi.on('before_agent_start')` 按需刷新最新 L1 提示词，Anthropic 协议通道天然开启原生 `cache_control` Prompt Caching；
   - 首轮 L1 冻结区按需挂载最多 30 条带 ID 生效长期记忆（`MAX_L1_PROMPT_MEMORIES = 30`）；运行期无论用户经记忆抽屉增删改停，还是总导演调用 `save_director_memory`（支持 `supersedesMemoryId` 取代旧规则）或 `manage_director_memory(list|update|revoke|restore)`，均即时广播 `director.memories_updated` SSE 并由 `memory-diff.ts` 对比 `MemoryFingerprint` 指纹，在下轮 `<workspace_delta>` 尾部以 `- [memory_sync] 新增/修订/恢复/已作废记忆 ...` 增量热同步——**零前缀缓存击穿且新旧规则绝不打架**；触发断点压缩时再一次性刷新段 1 最新记忆快照。
2. **段 B · 落盘前脱敏剥图（`message_end`）+ 3 轮双向图片水合与老化（`context`）**：
   - **双重零泄漏落盘铁律**：利用 `pi-coding-agent` 实测顺序 **`message_end` 扩展改写严格早于 `sessionManager.appendMessage` 落盘**——用户垫图调用 `session.prompt(userText)` 仅传入纯文本并写入 `cutdesk:turn_attachments` CustomEntry；工具返回的未落盘草稿（`__persistText`）或图像块（`ImageContent`）在 `pi.on('message_end')` 中截获，原文本与图片仅暂存每会话内存 `VolatileToolPayloadMap`（超 3 轮自动淘汰），落盘前替换为脱敏文本并清除全部 base64、另写 `cutdesk:tool_artifacts`（含 `compactSummary / mediaFileIds / richMedia / questionCard / nextActions`），确保 **SQLite 与 JSONL 文件双重 0 字节 base64、0 字节未落盘草稿原文**；
   - **临时 LLM 视图投影（`pi.on('context')` + `pi-adapter/transcript-projection.ts`）**：统计距离当前最新 User Turn 的轮数差 `turnAge`，且**严禁污染 JSONL 磁盘文件**：
     - **`turnAge <= 3`**：按需从 `VolatileToolPayloadMap` 或本地媒体（`loadMediaImageForLlmSync`）懒水合用户参考垫图与工具对照审片图/未落盘草稿片段，方便连续追问与多跳推理；
     - **`turnAge > 3`**：
       1) **`toolResult` 老化**：自动投影替换为落库时已固化的不可变 `compactSummary`（`≤ 150 字`）；
       2) **`user` 图像老化**：不再注入旧参考垫图并追加固定提示 `[历史参考图已自动老化，原 mediaFileId 见上文记录]`；
       3) **瞬时 `<workspace_delta>` 确定性折叠**：剥离瞬时高噪行（`[surface_selection]` / `[dirty_draft]` / `[batch]` / `[client_error]` / `[continuity]` / `[checklist]`），保留 `[model_route]`、`[memory_sync]` 与最新视图变化，绝不触碰 `<workspace_baseline>`；前端聊天区依然从 `session-jsonl-view.ts` 投影的高清媒体引用永久渲染原图。
3. **段 C · `65% → 25%` `AgentSession` 原生压缩 + `session_before_compact` 四段式纪要 + Overflow 自愈**：
   - **真实上下文窗口占用公式（必含 `cacheRead + cacheWrite`）**：
     ```ts
     // Anthropic / OpenAI / DeepSeek / Pi faux 高缓存命中下，usage.input 仅含未命中新 token，
     // 必须叠加 cacheRead 与 cacheWrite 才能反映真实上下文窗口占用（对齐 pi-ai overflow.js）
     const effectivePromptTokens =
       lastAssistantUsage.input + lastAssistantUsage.cacheRead + lastAssistantUsage.cacheWrite;
     const shouldCompact = effectivePromptTokens >= model.contextWindow * 0.65;
     ```
   - **Pi 原生压缩接管与四步收尾（`director-extension.ts` + `context-governor.ts` + `context-compactor.ts`）**：
     - 由 Pi `AgentSession` 结合 `session_before_compact` / `session_compact` 统一承接高水位阈值压缩与 `isContextOverflow` 溢出紧急压缩（向 JSONL 追加 `type: "compaction"` 节点并裁剪活跃上下文，无需手写 `compaction-runner.ts`）：
       1) 经 `pi-adapter/single-shot-completion.ts`（委托 `provider-bridge.ts`，15s 硬超时零工具单发补全，Mock/Faux 跳过）提炼 **LLM 四段式语义纪要**（核心目标与风格铁律 / 已完成产物与实体 ID / 未决分支与待办 / 否决雷区），失败自动回退确定性四段摘要；
       2) 自动抽取本阶段新拍板规则写入 `director_memories`（项目作用域幂等去重；全局作用域跳过）；
       3) 重置感知基线快照，下轮在 `context` 钩子自动重新注入最新 `<workspace_baseline>`；
       4) 在 `session_compact` 中调用 `session.setActiveToolsByName(coreRetainedNames)` 回收本阶段不再使用的冷门工具域，并在之后数十轮再次锁定高命中率的新 KV Cache 前缀！

---

## 4. 全态感知架构：零页面 Adapter 信标与「基线 + 语义增量脉冲」

彻底废除旧版每个 `.vue` 页面手写 `DirectorPageAdapter` 与 `onRefresh / onExecutePlan` 的脆弱耦合，构建 **前端零侵入信标 + 服务端真实四维雷达 + 增量状态 Diff 脉冲**。

### 4.1 前端轻量焦点信标（`ClientUiBeacon`）与 `@cutdesk/shared` 单源 UI 注册表

在 `@cutdesk/shared/src/schemas/director-ui-registry.ts` 中固化全站唯一的界面目标枚举与回执契约（前后端路由、导航控件与总导演工具 100% 同源，杜绝模型胡编设置分区或控件名）：
- `SettingsSectionSchema`：设置中心全部 6 大一级分区（`ai_models / skills / styles / agent_mcp / relay_storage / general_desktop`）；
- `CanvasTabSchema`：画布视图标签页（`canvas / split_dual / graph`）；
- `GlobalModalIdSchema`：全站受控弹窗/抽屉（`colab_compute / job_drawer / command_palette`）；
- `DirectorControlKeySchema`：8 类受控页面控件（`asset_filter / asset_tab / canvas_tab / writer_stage / settings_relay_tab / open_modal / close_modal / theme_mode`）；
- `DirectorChoreographyAckSchema`：前端真实渲染态 6 态回执协议（`applied / queued_by_user_lock / dirty_blocked / invalid_target / not_mounted / timeout`）。

轻量焦点信标由 `@cutdesk/web` 全局唯一 `workspaceTelemetryStore` 自动从 Vue Router、Pinia 归一化实体 Store、选区状态与全局错误拦截器派生——**业务页面 0 行 Adapter 代码**：
- **工坊感知**：会话归属于项目，当前工作面由最新信标确定。剧本工坊同步阶段、灵感及当前草稿节选，爆款复刻同步输入、报告和所选镜头。两者均不推断活跃剧集。页面与会话项目冲突时拒绝写入，历史投影保留最近一条页面变化，其余旧页面按三轮规则折叠。
- **同步通道**：用户发消息 / `steer` 时随 HTTP 请求体捎带；当总导演在后台运行或 `watching_batch` 态时，路由/选区/弹窗/草稿脏态/键鼠活跃态变化按 **`500ms` 防抖**异步上报至服务端纯内存 `SessionUiStateCache`（零 SQLite 写盘开销）；配套只读工具 `inspect_current_ui` 供总导演在收到用户质疑或需要核实时毫秒级直读前端连接态、真实视图路径、3 秒编辑锁、框选实体关联 `mediaFileId` 与全站导航字典。

```ts
export interface ClientUiBeacon {
  surface: 'projects' | 'pipeline' | 'canvas' | 'split_dual' | 'writer' | 'viral' | 'settings' | 'marketplace';
  activeIds: {
    projectId: string | null;
    episodeId: string | null;
    pipelineStage: 'script' | 'assets' | 'storyboard' | 'export' | null;
  };
  selection: {
    shotIds: string[];
    assetIds: string[];
    canvasNodeIds: string[];
    activeTakeId: string | null;
  };
  viewport: {
    visibleShotRange?: [number, number]; // 分镜表虚拟滚动当前可视镜号起止
    canvasZoom?: number;                 // 无限画布当前缩放倍数
  };
  /** 当前前端有未保存手敲草稿的实体 ID 集合（用于协同防冲手稿硬保护） */
  dirtyEntityIds: string[];
  /** 近 60 秒内前端捕获的最近一条报错提示（用户问“怎么报错了”即可直读原因） */
  recentClientError: { code?: string; message: string; occurredAt: string } | null;
  /** 当前页面子标签（设置 6 大分区 / 画布标签等）、活跃全局弹窗、表单及轻量页面状态摘要 */
  activeTab?: string | null;
  activeModal?: 'colab_compute' | 'job_drawer' | 'command_palette' | null;
  formSummary?: string | null;
  pageContextSummary?: string | null;
  /** 防抢焦点与视角跟随协同控制信号 */
  userActivity: {
    isComposingOrTyping: boolean;
    lastInteractionAgoMs: number;
    followDirectorEnabled: boolean;
  };
}
```

### 4.2 服务端四维雷达融合与「Baseline + State-Diff Pulse」算法

```mermaid
sequenceDiagram
    participant UI as WorkspaceTelemetryStore
    participant Cache as SessionUiStateCache (内存)
    participant Gov as ContextGovernor + Extension(context)
    participant DB as SQLite WAL & ContinuityAuditor
    participant LLM as Pi 1.10.0 ModelRuntime

    UI->>Cache: 对话捎带 / 500ms 防抖静默上报 ClientUiBeacon
    Gov->>Cache: 1. 读取最新前端焦点信标
    Gov->>DB: 2. <1ms 读取服务端四维真实状态 (完片度/一致性病灶/模型硬能力/记忆指纹/任务板)
    Gov->>Gov: 3. 与 session.lastPerceivedStateSnapshot 结构化 Diff
    alt 首轮或断点压缩后
        Gov->>LLM: 注入紧凑 <workspace_baseline> (~500 tokens)
    else 状态与上轮完全一致
        Gov->>LLM: 0 token 零冗余注入，直接复用前缀缓存
    else 发生视图/选区/模型/病灶/报错/记忆/任务板变更
        Gov->>LLM: 仅在新 user 消息末尾追加 <workspace_delta> (40~150 tokens)
    end
```

**服务端四维雷达核心字段（精准控制总基线 ≤ 550 tokens）**：
1. **空间与焦点**：剧目 ID/画幅/风格预设 + 当前视图路径（仅 `pipeline` 拼接阶段防误导）、活跃弹窗、表单与页面摘要 + 框选实体摘要 + 未保存手稿脏实体；
2. **制片拓扑与一致性病灶雷达**：`<episodes>` 剧集列表 + `<asset_roster>` 资产名录（含 `[有图/缺图, 有音色/缺音色]`）+ 当前集完片计数 + `ContinuityAuditor` 实时病灶（`missing_portrait`、`stale_upstream` 尾帧过期、`duration_exceeds_model_cap` 超长镜、`missing_tts_binding`）；
3. **2×2 四模态路由与当前视频模型硬能力契约**：精确 `provider_config_id + model_id` + 连通健康态 + **当前视频模型能力边界**（`mode: omni_reference | frame_i2v`, `durationCap`, `maxRefImages`, `supportsRefAudio`, `supportsRefVideo`）+ 队列拥堵数 + Colab 预热态 + 云赠金/预算余额；
4. **活跃任务、制片任务板与活记忆指纹**：运行中 `batch_id` + `ProductionChecklist` 未完数与前 6 条未完明细 + 长期记忆轻量指纹（`MemoryFingerprint`）。

**8 类结构化增量通道与零 JSONL 污染约束**：`<workspace_delta>` 按固定类别输出 `[surface_selection]`、`[model_route]`、`[continuity]`、`[dirty_draft]`、`[batch]`、`[client_error]`、`[memory_sync]`、`[checklist]`。单轮启动或运行期 `steer / follow_up` 时由 `ContextGovernor.computeNextPulseXml()` 计算并按 `userEntryTimestamp` 缓存在内存 `turnPulseMap`，仅在 `pi.on('context')` 临时发往 LLM 的消息视图中追加（同轮多跳读取同一缓存值，100% 保护 KV Cache 前缀；JSONL 磁盘完全纯净零 XML 污染）。

**真实增量脉冲示例（`<workspace_delta>`，仅 ~75 tokens）**：
```xml
<workspace_delta seq="4">
- [surface_selection] 视图切至 split_dual（剧集 ep_01），框选：[镜头#4[sht_04]、镜头#5[sht_05]]
- [model_route] 模型路由变化，当前视频能力：veo-3(family=veo,mode=frame_i2v,maxRefImg=2,dur=4/6/8s,refAudio=false)
- [continuity] 进度：共6镜（首帧6/6，视频2/6，配音4/6）；病灶：[warn]stale_upstream(sht_04)、[error]duration_exceeds_model_cap(sht_05)
- [memory_sync] 修订记忆 [mem_02|style_decree] 全剧统一冷调雨夜胶片质感
</workspace_delta>
```

### 4.3 Pi 原生真多模态视觉闭环与跨协议拆雷
- **统一有界视觉媒体管线（`apps/server/src/media/vision-media-helper.ts`）**：所有送交多模态 LLM 的图像均经 `encodeBoundedJpeg` 阶梯迭代压缩为高兼容有界 JPEG（默认 `≤768px / ≤260KB`），贯通四大视觉闭环：
  1) **用户垫图真看图**：发送或 `steer / follow_up` 携带的参考图附件（最多 4 张）经 `loadAttachmentsForLlm` 原生注入 Pi `UserMessage` 图像块，重启水合时同步按 3 轮 TTL 窗口无损重挂；
  2) **聊天直出图/视频自看自审**：`generate_image_preview` 成图后经 `buildPreviewImagesForVision` 将最多 4 张成品图随工具结果回传主循环；`generate_video_preview` 经 `FFmpegProcessPool` 抽取 **`首帧 + 中间帧 + 尾帧`** 拼接 3 格 JPEG 胶片条（`buildVideoPreviewFrameForVision`）回传 LLM，实现“先看真实画面再做专业点评与精修建议”；
  3) **单镜锚点对照审片**：调用 `inspect_visual_continuity` 时，服务端用 `sharp` 毫秒级将 **`[左：角色标准白底主定妆卡 + 场次图]` 与 `[右：待审镜头画面]`** 拼成高兼容对比 JPEG（`buildAnchorComparisonJpeg`），经 Pi `AgentToolResult.content` 原生回传主总导演（批量 >2 镜仍走 `PiTaskRunner` 隔离子实例输出《批次验收报告》防爆窗）；
  4) **多协议原生路由与有界降级（`pi-adapter/provider-bridge.ts` + `security/sdk-fetch.ts` + `pi-adapter/vision-capability.ts`）**：
     - 彻底下线手写 SSE 解析器与上下文转换器，全部文本与多模态通道统一接入 `pi-ai@1.10.0` 原生协议栈（`anthropic-messages` 自动剥除 `baseUrl` 尾缀 `/v1` 与 `/v1/messages` 防双 `/v1/v1` 大坑并开启原生 Prompt Caching、`openai-completions` / `openai-responses` 原生完成连续 `tool[]` 图像批尾合并、`google-generative-ai` / Vertex 原生完成 `thoughtSignature` 同模型保留与跨模型剥离、`pi-native-subscription` 原厂 OAuth 订阅复用加密 `SubscriptionVault`、`mock-studio` 与单测 `faux` 经 `registerNativeProvider` 零假 Key 共存）；
     - 所有外部出站请求 100% 经 `security/sdk-fetch.ts`（`createResilientSdkFetch` + `SafeHttpClientPort` 防 SSRF），在单次 SDK 调用内有界承接 `400/422` 单次剥字段重试（`stream_options`、`reasoning_effort`/`thinking`、视觉剥图并按 `configId` 隔离写降级缓存；视觉审片强制 `allowVisionDowngrade: false` 严禁盲判）与 `401` Grok/Vertex 令牌单飞刷新；工具 Schema 经 `provider-bridge.ts` 内 `sanitizeGeminiToolParameters` 剥离 `additionalProperties`。

---

## 5. 人机同屏防冲突协同、代码级 B 类硬闸门与批次自治边界

### 5.1 并发编辑协同、「防冲手稿」自动降级与 Choreography ACK 真实落位闭环

| 场景类型 | 判定条件 | 引擎行为 | 前端体验 |
| :--- | :--- | :--- | :--- |
| **无冲突 A 类可逆修改**（95% 场景） | 目标实体不在 `dirtyEntityIds` 且 `expectedRevision === currentRevision` | `CommandDispatcher` 原子落库 + 写入 `command_history` 前后快照 + 推送 SSE Delta + 返回 `MutationReceipt` | 若用户近 3 秒无键鼠操作且开启「跟随视角」，平滑聚焦高亮；若用户正在打字或近 3 秒内拖画布，**静默退让不抢焦点**，仅亮 `✨ 导演已更新` 微徽标，随时可 `⌘Z` 或单步撤销 |
| **命中手稿锁或并发修改冲突**（5% 场景） | 目标实体在前端 `dirtyEntityIds` 中 **OR** SQLite `revision` 已递增不等 | **严禁静默覆盖！** `CommandDispatcher` 自动将修改转为持久化 `ProposedDiffCard`（记录原值、导演建议值与修改理由），并告知 Pi 工具“已转为待采纳建议卡” | 在被编辑镜头旁与总导演聊天流内同步浮现行内对比建议卡：`[采纳导演修改]` / `[保留我的手稿]`，**100% 永不丢用户一字手稿** |
| **界面协同编排与 ACK 闭环** | 总导演调用高内聚三剑客（`navigate_ui` / `focus_studio_entity` / `prefill_form`，原 `emit_choreography` 的 `set_control` / `refresh_view` 已并入 `navigate_ui`，`fill_ui_form` 已去重下线，`DIRECTOR_TOOL_LABELS` 保留旧键名兼容历史气泡） | 前置校验 `@cutdesk/shared` 单源 UI 枚举，经 `ChoreographyAckBus` 先挂起 `1.5s` 等待再广播 `director.choreography` SSE（防回执竞态）；收到 `POST /api/v1/director/choreography-ack` 即唤醒工具并同步修正服务端信标缓存 | 前端 `useGlobalDirectorBridge` 真实执行路由/弹窗/控件/刷新/焦点/安全预填后立刻回传 6 态回执（`applied / queued_by_user_lock / dirty_blocked / invalid_target / not_mounted / timeout`）；若被 3 秒编辑锁暂存或手稿拦截，工具如实汇报当前真实落位，绝不假称“已切换” |
| **活制片任务板（Live Checklist）** | 总导演调用 `read_production_checklist` / `update_production_checklist`（默认 `mode="merge"` 按 `id` 增量合并保护用户手加待办，支持 `removeIds` 与 `replace`） | 写入 `production_checklists` 即时广播 `director.checklist_updated` SSE，并进入下轮 `<workspace_delta>` `[checklist]` 通道 | 前端 `DirectorChecklistCard.vue` 零轮询实时联动更新进度与状态，跨重启/跨会话可无缝续跑核对 |
| **B 类计费或高危操作** | 批量生图/生视频/TTS、运行画布生成节点、整集重拆、删资产、成片合成 | 走下方 **Pi `beforeToolCall` 代码级硬闸门** | 对话内弹出交互式「费用预估 + Pre-Flight 一致性预检」审批卡，可勾选剔除镜头后一键批准 |

### 5.2 Pi `1.10.0` `AgentSession` + `InlineExtension` 安全硬闸门与混合批次强停契约

基于 `@earendil-works/pi-coding-agent@1.10.0` 实机探针结论（封装在唯一防腐层 `apps/server/src/agent/pi-adapter/director-session.ts` 与 `director-extension.ts` 内部），规避核心底层陷阱：
1. **B 类审批与 `ask_user_options` 混合批次 100% 强停（规避 `shouldTerminateToolBatch` `.every()` 坑）**：
   - `pi.on('tool_call')` 校验 `safetyClass === 'billable_confirm'`，缺少有效 `approvalToken` 或信号已中止时立即返回 `{ block: true, reason }`（零副作用、不消费令牌）；
   - 实测在同 turn 混合批次 `[A 类工具, B 类工具]` 下，单靠 `tool_call` 返回 `{ terminate: true }` 会因 `pi-agent-core` `shouldTerminateToolBatch` 要求 `finalizedCalls.every(f => f.result.terminate === true)` 而漏停并多发一跳 LLM → **`director-session.ts` 在创建 `session` 后包装 `session.agent.finishTurn`（保留原 `origFinishTurn`）**，用 `.some()` 判定任意 `toolResult` 携带 `suspendSession` / `haltTurn` 或 `signal?.aborted` 时 100% 返回 `{ action: 'end' }` 强制终止循环；
2. **动态工具单调激活（`session.setActiveToolsByName`）**：
   - 预注册带 `defaultActive: false` 的域工具，切页或 `activate_skill` 触发 `handle.activateTools(names)` / `handle.appendMonotonicTools(incoming)`，经 Pi 原生按序追加并通过 `declareToolChanges` 在消息流尾部增量声明，彻底消除旧版手动双写 `agent.state.tools` 的复杂性与前缀缓存击穿；
3. **落盘前脱敏（`message_end`）与零污染上下文投影（`context`）**：
   - `pi.on('message_end')` 严格早于 `sessionManager.appendMessage` 执行，统一剥离 `__persistText` 原文与 base64 图片；`pi.on('context')` 仅操作发给模型的临时视图，确保磁盘 JSONL 100% 纯净。

```ts
// apps/server/src/agent/pi-adapter/director-session.ts + director-extension.ts 核心拓扑（Pi 1.10.0）
const loader = new DefaultResourceLoader({
  cwd,
  agentDir: isolatedAgentDir, // 严禁触碰 ~/.pi/agent/
  settingsManager,            // SettingsManager.inMemory({ images: { autoResize: false }, retry: { enabled: false }, ... })
  noExtensions: true,
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true,
  extensionFactories: [{ name: 'cutdesk-director', factory: createCutDeskDirectorExtension(extDeps) }],
  systemPrompt: opts.systemPrompt,
});
await loader.reload();

const { session } = await createAgentSession({
  cwd,
  agentDir: isolatedAgentDir,
  sessionManager,
  modelRuntime,
  settingsManager,
  resourceLoader: loader,
  noTools: 'builtin',
  excludeTools: [...BUILTIN_CODING_TOOLS], // 双保险清零 getAllTools() 内置编程工具
  customTools: opts.tools.map((t) => toPiToolDefinition(t, onUnlockTools)),
});

// 包装 session.agent.finishTurn：解决混合批次 [A类, B类/ask_user] 下 .every() 漏停问题
const origFinishTurn = session.agent.finishTurn?.bind(session.agent);
session.agent.finishTurn = async (turn, signal) => {
  if (signal?.aborted || turn.toolResults.some((r) => r.details?.suspendSession === true || r.details?.haltTurn === true)) {
    return { action: 'end' };
  }
  return origFinishTurn ? origFinishTurn(turn, signal) : undefined;
};
```

### 5.3 `JobBatchBarrier` 批次完片双档接力边界
批量生图/生视频/成片任务携带 `initiator = 'director'`、`director_session_id`、`batch_id` 入队并挂载 `JobBatchBarrier(batchId)`。当整批任务全部到达终态（`succeeded | failed | cancelled`）那一毫秒，服务端事件总线零轮询精确唤醒对应会话（若已 LRU 卸载则自动水合）：
1. **默认标准档（`review_and_propose` —— 零未授权二次扣费）**：
   - 唤醒后自动调用隔离 `PiTaskRunner` 执行 **Anchor-Diff 多模态视觉审片**（定妆对照 / 视频 3 帧胶片）；
   - 向用户输出结构化《批次验收报告》（标出通过镜、崩脸/服装穿帮镜、上游超时失败镜）；
   - 自动对穿帮镜预修优化提示词（A 类无损操作，记入 Undo 栈），并**直接挂出一张仅勾选了“问题镜 + 失败镜”的精准补拍确认卡停下待命**（若全部通过则提示一键推进下一步如生成视频/成片导出）。
2. **老手可选挂机档（`bounded_auto_heal_once` —— 显式勾选限额授权）**：
   - 在初始批量审批卡底部提供默认关闭的显式勾选项：`□ 审片穿帮或网络失败镜头允许自动补拍最多 1 次（上限 ≤ N 镜 / ¥X.XX）`；
   - 仅当用户主动勾选签发了 `autoHealGrantToken` 时，批次唤醒阶段才自动放行**最多 1 轮**精准补拍；补拍完成立即封顶停下输出终审报告，绝不出现失控烧钱死循环。

---

## 6. `@cutdesk/skills`：三级渐进披露、三层热覆盖与单调工具解锁

### 6.1 独立技能包 `packages/skills`、8 大官方内置技能与总导演 3.0 人格宪章

将内置官方技能包抽离为 Monorepo 独立包 **`packages/skills`（`@cutdesk/skills`，仅依赖 `@cutdesk/shared` 校验 Frontmatter）**，让社区创作者无需触碰服务端 TS 代码即可纯改 Markdown 提 PR 贡献新视频模型提示词手册或短剧编剧范式。全部内置技能已彻底清退早期空壳幽灵域，严格对齐真实可执行的分层工具域：

| Skill ID | 中文名 | 版本 | 执行模式 (`mode`) | 绑定真实工具域 (`toolsets`) | 是否有模型/场景条件切片 (`references/`) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `core-director` | 总导演统筹根规范 | `3.0.0` | `interactive` | `project-setup` | 无（总导演 3.0 人格与协同宪章，常驻精炼） |
| `script-ideation` | 剧本工坊与剧本医生 | `2.0.0` | `hybrid` | `episode-storyboard`, `project-setup` | 无（内置四阶段金字塔与冲突节奏规范） |
| `storyboard-cinematography` | 拆场拆镜与镜头摄影指导 | `2.0.0` | `hybrid` | `episode-storyboard` | 有：`references/multi-character-blocking.md` |
| `character-and-asset-design` | 四维一致性角色与资产定妆设定 | `2.0.0` | `hybrid` | `episode-assets` | 有：`references/portrait-and-look-guidelines.md`（单人白底主定妆与独立造型单图规范） |
| `video-prompt-dialect` | 视频多模态方言提示词精修 | `2.0.0` | `hybrid` | `episode-storyboard` | **有**：按当前激活视频模型家族动态单选 `seedance.md` / `wan.md` / `kling-vidu.md` / `pure-frame-i2v.md` |
| `canvas-and-story-graph` | 同源无限画布与人物图谱编排 | `2.0.0` | `interactive` | `studio-canvas`, `episode-storyboard`, `episode-assets` | 无 |
| `viral-deconstruction` | 爆款拉片拆解与换壳复刻 | `2.0.0` | `hybrid` | `episode-storyboard`, `episode-assets` | 无 |
| `continuity-and-export-qa` | 视觉一致性场记审片与成片交付 | `2.0.0` | `hybrid` | `episode-storyboard` | 无 |

> **总导演 3.0 人格宪章（`core-director` v3.0.0 七大行为铁律）**：
> 1. **导演审美思维主线**：按「故事钩子 → 视觉母题/光影色调 → 角色造型锚点 → 镜头语言与节奏 → 模型能力与成本取舍」推进，主动给出默认主推方案与取舍理由，并隐式按需调用 `activate_skill`；
> 2. **沟通纪律与禁工程黑话**：全程专业影视制片中文，严禁暴露内部协议名词、XML 状态标签、路由代号、工具集术语或“刚刚调用了某工具”等调试腔；
> 3. **怀疑优先与实证闭环**：遭用户质疑页面/画面/数据时严禁拿历史反驳，立即调用 `inspect_current_ui` 或只读工具重新查证并以真实 ACK 回执为准；严格区分「纯查询」与「界面操控」，纯查询绝不擅自跳页；
> 4. **真多模态自看自审与零重复贴图**：基于真实观察到的用户垫图/成品图/视频 3 帧细节做点评与精修建议；已下发 `richMedia` 卡片时严禁正文重复手写 `![...](url)`；
> 5. **活记忆与主动制片统筹**：多阶段任务主动经 `update_production_checklist` 建项推进；拍板/推翻规则及时经 `save_director_memory` / `manage_director_memory` 更新作废，以 `[memory_sync]` 最新态为准；
> 6. **分级审批与交互卡边界**：A 类可逆修改果断直做、小规模预览（1~4 图 / 单视频 / 音色试听）免弹窗直出、开放分支用 `ask_user_options`、阶段收尾用 `suggest_next_actions`、批量计费严守 `propose_production_plan` B 类硬闸门；
> 7. **四维影视一致性红线**：分镜仅存纯净 `@角色名` / `#场景名`、角色定妆坚持单人白底零拼图、实时校验视频模型能力上限与 `stale_upstream` 尾帧过期。

> **双模同源（DRY）铁律**：所有 `mode: hybrid` 技能被 **页面一键按钮（`PiTaskRunner`）** 与 **总导演统筹（`DirectorSessionActor`）** 100% 共用。用户在设置页或项目目录微调一次 `storyboard-cinematography/SKILL.md`，全站按钮与总导演行为即刻同步生效。

### 6.2 强类型 `SKILL.md` Frontmatter 契约

```ts
// packages/shared/src/schemas/skill.ts
export const SkillFrontmatterSchema = z.object({
  id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  name: z.string().min(1).max(60),
  version: z.string().default('1.0.0'),
  mode: z.enum(['interactive', 'task', 'hybrid']),
  summary: z.string().min(10).max(200), // 用于 L1 常驻目录索引 (~30 tokens)
  triggers: z.object({
    surfaces: z.array(z.string()).default([]),
    stages: z.array(z.string()).default([]),
    keywords: z.array(z.string()).default([]),
  }).default({}),
  toolsets: z.array(z.string()).default([]),
  references: z.array(z.object({
    file: z.string(),                  // 相对技能目录的虚拟安全路径，如 'references/seedance.md'
    whenModelFamilies: z.array(z.string()).optional(),
    whenTag: z.string().optional(),
  })).default([]),
  safetyClass: z.enum(['read_only', 'reversible_mutation', 'billable_confirm']).default('reversible_mutation'),
});
```

### 6.3 三层无损热覆盖加载器（3-Tier Virtual Overlay）

纯 TypeScript 轻量加载器（零 `@mastra/core/workspace` 依赖），严格屏蔽宿主机绝对路径与 `"workspace"` 字样（根绝部分模型将其误判为 Google Workspace 政策拒答的隐患）：

```text
解析优先级（同名 Skill ID 高层覆盖低层，删除高层文件即自动透出官方最新版）：
Tier 3 · 单项目专属剧组层 : ${CUTDESK_DATA_DIR}/projects/<projectId>/skills/<skill-id>/SKILL.md
Tier 2 · 用户全局自定义层 : ${CUTDESK_DATA_DIR}/skills/<skill-id>/SKILL.md
Tier 1 · 官方内置只读基线 : packages/skills/builtin/<skill-id>/SKILL.md （随应用版本安全升级，永不冲掉用户自定义）
```

### 6.4 三级渐进披露、按需分层工具域与「会话内单调热解锁」防缓存抖动机制

由于 LLM KV Cache 中 `tools[]` 位于最前端，若每次切换页面 Tab 都增删 `tools[]` 会导致整段缓存从 Token 0 起反复击穿。CutDesk 采用 **按需分层工具域 + Session-Sticky Monotonic Unlock**：
1. **L1 常驻极简目录**：`systemPrompt` 仅挂载 `core-director` v3.0.0 人格宪章 + 全部已启用技能的 `{ id, name, summary }` 一行摘要（约 30 tokens/个，总计 `<300 tokens`）+ 最多 30 条带 ID 生效长期记忆。
2. **L2 `defaultActive: false` 域工具门控 + 切页/激活技能单调追加解锁（首轮工具面收敛 + 零删旧）**：
   - **碎片工具瘦身**：删除 `director-collab-tools.ts`（下线与 `prefill_form` 重复的 `fill_ui_form`，并将 `emit_choreography` 剩余的 `set_control` / `refresh_view` 合并入 `navigate_ui`）；
   - **7 大域工具 `defaultActive: false` + `toolset` 精细门控**：将 `studio-canvas`（`read_canvas_state` / `sync_and_manage_canvas` 及 6 个画布命令工具）、`viral-studio`（`inspect_workspace_video`）、`writer-studio`（`read_workspace_text` / `review_workspace_document`）、`export-qa`（`inspect_export_readiness`）、`workspace-settings`（`inspect_system_config` / `diagnose_provider_channel` / `update_modality_default` / `toggle_external_mcp`）、`skill-marketplace`（`list_skills_and_marketplace` / `toggle_skill_enabled`）与 `external-mcp`（`call_external_mcp_tool` 仅在数据库存在至少 1 个已启用外部 MCP 时激活）统一标记 `defaultActive: false` 与所属 `toolset`，由 `session-actor-context.ts` 按当前 `scope + surface` 传入精确 `initialActiveToolNames`（首轮活跃工具面从 ~55 个收敛至 **~22 个**，大幅降低小上下文与弱推理模型选错工具概率）；
   - 切页或调用 `activate_skill(skillId)` 时，经 `handle.activateTools(names)` / `handle.appendMonotonicTools(incoming)`（底层调用 `session.setActiveToolsByName`）**单调追加激活**，由 Pi 原生 `declareToolChanges` 在消息流尾部增量声明（**绝不破坏前置 KV Cache**）；直到触发 65% 水位压缩时再在 `session_compact` 钩子调用 `session.setActiveToolsByName(coreRetainedNames)` 回收冷门工具域。
3. **L3 模型条件参考切片**：当激活 `video-prompt-dialect` 等带 `references` 的技能时，加载器自动读取全态感知中的**当前默认视频模型家族**（直接复用 `@cutdesk/providers` 唯一能力字典 `resolveVideoCapabilities`），仅精准注入匹配的 1 份 `references/<family>.md`，绝不混入其他模型规则污染注意力。

---

## 7. 持久化 Schema 细化、核心单测验收矩阵与架构变更记录（ADR Log）

### 7.1 Agent 核心持久化表细化

| 表名 | 落地阶段 | 核心列定义 | 用途与约束 |
| :--- | :--- | :--- | :--- |
| **`proposed_diffs`** | **M0.4** | `id (dif_)`, `project_id`, `director_session_id (可空)`, `entity_type`, `entity_id`, `base_revision`, `before_payload_json`, `proposed_payload_json`, `rationale`, `status (pending\|accepted\|rejected)`, `created_at` | 人机并发冲突或命中 `dirtyEntityIds` 时保存待采纳对比建议，零丢手稿（提前至 M0.4 建表，确保 `CommandDispatcher` 首日闭环可测） |
| **`director_sessions`** | **M2.1 / v1.6 / v2.0 升级** | `id (dir_)`, `project_id`（可空：`NULL` 为全局总导演，`prj_*` 为项目专属，经 `0003_steep_vector.sql` 无损重建）, `title`, `status (idle\|running\|awaiting_approval\|watching_batch)`, `unlocked_toolsets_json`, `active_skill_ids_json`, `last_perceived_state_json`, `pending_approval_json`, `active_batch_id`, `checkpoint_summary`, **`pi_session_file`**（`0004_pi_session_jsonl.sql` 新增，**严格存 POSIX 相对路径**如 `sessions/global/...jsonl` 或 `sessions/projects/<pid>/...jsonl`）, **`turn_count`**（`0004_pi_session_jsonl.sql` 新增，`NOT NULL DEFAULT 0`，O(1) 供历史列表展示免读磁盘 JSONL）, `transcript_json`（降级为老库兼容迁移列，启动时由 `migrateLegacyDirectorTranscripts` 幂等迁入 JSONL 后置空信封）, `updated_at`, `created_at` | SQLite 仅承接轻量索引与状态机，树形对话流由 Pi `SessionManager` 持久化至隔离 JSONL 并经 `session-jsonl-view.ts` 单向投影为 `CanonicalTranscriptEnvelope (schemaVersion: 1)`；删会话/删项目（`cleanupProjectSessions`）同步清盘 JSONL；Fork 强制使用独立临时 `SessionManager.open` 执行 `createBranchedSession` 防活跃实例就地突变；POSIX 相对路径 100% 兼容跨盘 `storage-migration.ts` |
| **`director_memories`** | **M2.1** | `id (mem_)`, `project_id`, `category (world_rule\|style_decree\|character_arc\|user_preference)`, `content`, `source (user\|auto_extracted)`, `enabled`, `created_at`, `updated_at` | 项目级跨会话 L1 长期记忆，面板支持可视化增删与启停开关 |
| **`production_checklists`** | **M2.1** | `id (chk_)`, `project_id`, `episode_id`, `director_session_id`, `items_json`, `updated_at` | 持久化制片任务板（Todo Board），跨中断可续跑核对 |

### 7.2 Pi `1.10.0` 升级契约冒烟测试与核心验收矩阵（`pi-sdk-contract.test.ts` + 打包 Sign-Off）

以下核心生命周期契约测试基于 `@earendil-works/pi-ai` 内置零网络 `faux` 桩运行，同时作为**日常 CI 门禁**与**未来升级 Pi SDK 版本的快速回归护栏**：

1. **单点防腐门禁与双保险屏蔽 Coding 工具**：验证 `pi-adapter/director-session.ts` 与 `headless-runner.ts` 正确传入 `noTools: 'builtin'` + `excludeTools: BUILTIN_CODING_TOOLS`（`getAllTools()` 零内置 coding 工具），使用隔离 `agentDir` 零触碰宿主 `~/.pi/agent/`，且 ESLint `no-restricted-imports` 阻止业务目录直接 import `@earendil-works/pi-*`。
2. **进程与沙箱隔离单测**：验证 `SandboxedMcpStdioHost` 子进程环境变量中绝对不含 `CUTDESK_SECRET_KEY` / `CUTDESK_ACCESS_TOKEN`，超时与 `24KB` 截断可靠生效；验证对外 `mcp-stdio.ts` 零 SQLite 依赖且通过 `server.runtime.json` 透明转发本机 HTTP。
3. **B 类代码级硬闸门与混合批次强停**：
   - 验证无 `approvalToken` 调用 B 类扣费工具被 `pi.on('tool_call')` 100% 拦截；
   - 验证模型**同一轮并发调用 `[A 类工具, B 类/propose_production_plan/ask_user_options]`** 时，`session.agent.finishTurn` 包装器用 `.some()` 100% 返回 `{ action: 'end' }` 立即中止循环（杜绝 `shouldTerminateToolBatch` `.every()` 漏拦）。
4. **单调工具解锁与 `defaultActive: false` 域门控**：验证预注册的 `defaultActive: false` 工具首轮不暴露给模型，`activate_skill` / 切页经 `handle.activateTools()` + `appendMonotonicTools()`（`session.setActiveToolsByName`）追加后当轮下一跳与后续新 `prompt()` 均可用，且前置消息字节不重写。
5. **实时插话转向（Steering）与用户中止零误报**：验证 `running` 态同窗口 `handle.steer()` 排入下一工具步后执行、异窗口返回 `409`；验证 `handle.abort()` 物理秒断 `sdk-fetch` 流、驱逐脏槽位且绝不发 `director.error`。
6. **SQLite + JSONL 双重零泄漏脱敏与 3 轮双向图片老化**：验证 `message_end` 在落盘前剥离 `__persistText` 与全部 base64 图片（SQLite 与 JSONL 文件双重 0 字节泄漏），`context` 钩子前 3 轮按需水合原图与草稿片段、第 4 轮确定性老化为固化 `compactSummary` 且零 `<workspace_delta>` 落盘污染。
7. **原生多协议路由、Anthropic `/v1` 剥离与 65%→25% 压缩自愈**：验证 `provider-bridge.ts` 接入 `anthropic-messages`（自动剥除 `/v1` 与 `/v1/messages`）、`openai-completions`/`openai-responses`、`google-generative-ai`/Vertex、Grok 401 续期与 `createResilientSdkFetch` 400 单次剥字段重试；验证 `(input + cacheRead + cacheWrite) >= 0.65 * contextWindow` 与 `isContextOverflow` 触发 `AgentSession` 原生压缩、`session_before_compact` 四段式纪要与冷门工具回收。
8. **JSONL 持久化、老库迁移、无突变 Fork 与 Electron 打包防雷**：
   - 验证 `0004_pi_session_jsonl.sql` 与 `migrateLegacyDirectorTranscripts` 将历史 `transcript_json` 无损迁入 JSONL、`projectSessionFileToCanonical` 100% 满足前端 `CanonicalTranscriptEnvelope (schemaVersion: 1)` 契约；
   - 验证 `forkSessionJsonl` 经独立临时 `SessionManager.open` 生成分支文件且绝不突变活跃会话实例，删会话/删项目同步清理磁盘 JSONL；
   - 验证 `apps/desktop/scripts/stage-build.mjs` + `electron-builder.yml` 裁剪死重同时保留 `pi-coding-agent/package.json`，剔除非目标架构 `pi-tui` `.node` 与 `quickjs-wasi/**/*.so`，打包态冷启动与跨盘存储迁移全绿。

---

## 架构演进与卡点同步变更记录（ADR Log）

> **活文档铁律**：后续 M0 → M3 研发过程严格以本文档为准绳执行；凡遇上游接口变化、Pi SDK 版本演进或运行期真实卡点需微调设计，必须在同一修改批次同步修订正文对应章节并在下表登记。

| 日期 | 版本 | 变更摘要 | 触发原因 / 决策依据 |
| :--- | :--- | :--- | :--- |
| 2026-12-10 | v1.0 | 初版定稿：确立全站单一 Pi 引擎、4 层进程沙箱、主从双态上下文隔离、KV 缓存与 65%→25% 水位压缩、Baseline+Delta 全态感知、脏草稿降级协同、批次双档接力、`@cutdesk/skills` 独立包与单调工具热解锁 | 经 `/grill-me` 7 项核心架构决策逐一拍板定型 |
| 2026-12-10 | v1.1 | ① 迁移废弃旧包至 `@earendil-works/pi-agent-core@^1.9.0` + `@earendil-works/pi-ai@^1.9.0`（锁定 `Node >= 22.19.0`）；② 修正 Pi 1.9 钩子 3 处源码级陷阱（`prepareNextTurnWithContext` + `state.tools` 双写解锁、`finishTurn -> { action: 'end' }` 防多工具漏拦、`input + cacheRead + cacheWrite` 真实水位公式）；③ 新增 §1.4 4 重 Pi SDK 无痛升级防腐层（`pi-adapter/` 单点进口 + `CanonicalTurnRecord[]` 版本化落库水合 + 0.5s 契约冒烟单测）；④ 明确 `mcp-stdio.ts` 薄 HTTP 代理桥防脑裂与 `proposed_diffs` 前移至 M0.4 | 外部架构审计 + Pi 1.9.0 真实编译源码取证 + Pi SDK 平滑升级设计诉求 |
| 2026-12-10 | v1.2 | 同步 M1 架构演进：`character-and-asset-design` 技能废除多视角三视图拼图规范，全面切换为「单人正面纯净白底主定妆卡 + 造型/视角独立单图卡（`references/portrait-and-look-guidelines.md`）」；`pi-adapter/` 补充 `gemini-stream.ts` 兼容 Google AI Studio / Vertex 原生多模态与函数 Schema 净化 | 消除视频生成拼图污染源并确保 Gemini/Vertex 实网 Function Calling 兼容 |
| 2026-12-11 | v1.3 | AI 总导演全应用工具链、全态感知、驱动操作/填表与富媒体回显深度升级：① **共享契约与工具单源**：新增 `DirectorRichMediaItemSchema`、`CanonicalTurnContentPartSchema(kind:'rich_media')`、`director.rich_media` 实时 SSE 事件、`DIRECTOR_TOOL_LABELS` 统一中文工具名，扩展 `DirectorChoreographyEventSchema`（10 类动作含 `fill_form / set_control / switch_stage / focus_asset / focus_canvas_node`）与 `ClientUiBeaconSchema`（`activeTab / formSummary`）；② **贯穿全应用的工具集与动态解锁**：修复 `project.update` 工具域错配与压缩硬编码 `'pipeline'`，新增跨页单调自动补齐初始工具域，补齐 `inspect_workspace / read_episode_script / list_project_assets / read_asset_detail / read_canvas_state / get_continuity_audit / manage_project / list_styles_and_models / voice_studio_tool / manage_background_jobs / inspect_export_readiness / sync_and_manage_canvas / show_media_in_chat / fill_ui_form`，所有涉图/视频/音频工具自动回显并持久化 `rich_media`；③ **全态感知升级**：Baseline 注入 `<episodes>`、`<asset_roster>`（含 `[有图/缺图, 有音色/缺音色]`）、画布节点与当前 Take 选区；前端在 `AppShell` 全局挂载 `useGlobalDirectorBridge`（闭抽屉仍保活）与 3 秒活跃输入退让 `DirectorTransitionHud`，7 大页面接入脏草稿保护的安全预填；④ **富媒体聊天回显**：新增零依赖 XSS 安全流式 GFM Markdown（未闭合代码块自动闭合 + `prompt` 折行 + 一键复制 + 防图文重复去重）、自适应图片画廊、遵循性能不变量的懒挂载视频播放器、TTS 音频播放器与全屏灯箱 | 打造总导演为贯穿 CutDesk 全应用的实时创作中枢，同时守住 Pi 单点防腐、60fps 视频解码不变量、3 秒退让与脏草稿零覆盖铁律 |
| 2026-12-11 | v1.4 | AI 总导演智能体验 2.0 升级（结果优先 + 0 延迟骨架预占 + LLM 主动决策 + 多模态垫图反哺）：① **结果优先极简呈现**：`director.store` 新增默认关闭的持久化开关 `showProcessDetails`，聊天区默认隐藏深度思考长文与工具明细、运行中仅显示单行动态状态胶囊，顶栏一键可切回排查态；② **聊天直出与 0 延迟等比流光骨架预占**：新增 `generate_image_preview`（1~4 张）与 `generate_video_preview` 并升级 `voice_studio_tool(preview)`，工具启动即广播 `director.rich_media (status='processing')` 预占流，成片后按同 `id` 原位无缝替换为高清图/懒播视频/音轨，单次小规模创作免弹窗直出、批量任务仍严守 B 类闸门；③ **LLM 自主决策与跟进建议**：新增 `ask_user_options`（`director.question` + `finishTurn` `haltTurn` 挂起 + 持久化 `question_card`）与 `suggest_next_actions`（`director.next_actions` + 持久化 `next_actions`）及空态项目真实缺口动态建议；④ **去机械语法与多模态垫图反哺闭环**：彻底移除输入框 `@skill:`、`[sht_xxx]` 与 `Pi 引擎` 技术标签，保留可插拔三层 Skill 后台隐式自动激活与顶栏技能库管理；支持 `⌘V` 粘贴/拖拽上传/选剧目素材垫图（`POST /sessions/:id/attachments` + 用户气泡 `attachments` 持久化）及一键「垫图再改 / 投画布 / 采纳为主定妆或分镜首帧」（`POST /director/media/adopt`） | 解决推理刷屏、生成干等无预占、工程师式机械语法等体验痛点，让 LLM 深度参与交互决策与多模态闭环，同时保持全态感知、跨页驱动填表与可插拔 Skill 体系 100% 零回归 |
| 2026-12-12 | v1.4.1 | 真机实测 3 项关键加固：① **前端 SSE 穷尽订阅与多跳防误清**：`apps/web/src/api/sse.ts` 改为 `Record<CutDeskSsePayload['type'], true>` 编译期穷尽校验并补全 `director.rich_media / director.question / director.next_actions` 监听，`director-sse-handler.ts` 在同回合多跳 `turn_start` 时保留已生成富媒体并补段间隔；② **方案 A 行内柔光呼吸点 + 骨架卡耗时融合去重**：废除块外独立换行蓝色方块光标，改为仅在纯吐字阶段于末段行尾呈现轻盈呼吸点，进入工具/出图骨架时自动熄灭并收敛顶部重复转圈胶囊，双列 16:9 骨架卡采用角标比例 + 单行不折行耗时胶囊；③ **「停止生成」四环硬中断**：`ssrf.ts` `readTextStream` 全程绑定 `AbortSignal` 物理秒断流，`pi-adapter/runtime-port.ts` 在 `beforeToolCall / finishTurn / prepareNextTurnWithContext` 拦截已中止信号杜绝第 2 跳死而复生，`sse-stream-parser.ts / live-runtime.ts / gemini-stream.ts / event-mapper.ts` 严格区分 `aborted` 与 `error` 永不误发 `director.error`，`session-actor.ts` 记录 `abortedTurnId` 静音残余 SSE 并在收尾驱逐脏 Actor 防悬空 `toolCall` 污染下轮对话 | 解决真机实测中出图未见骨架预占、等图期孤立蓝块持续闪烁，以及中途点击停止后出现残余重启假象与延迟红框报错问题 |
| 2026-12-12 | v1.5 | AI 总导演 3.0 四层全面升级：① **单源 UI 注册表与 Choreography ACK 真实落位闭环**：`@cutdesk/shared` 新增 `director-ui-registry.ts` 统一定义设置 6 大分区、画布标签、全局弹窗、8 类控件与 6 态 `DirectorChoreographyAckSchema`；服务端新增 `ChoreographyAckBus` + `POST /api/v1/director/choreography-ack`（先挂 1.5s ACK 等待再发 SSE 防竞态并回写信标缓存）及 `inspect_current_ui` 只读实证工具，前端全页面执行编排后回传真实渲染态，彻底杜绝幻觉导航与假宣称切换；② **真多模态视觉闭环与双协议拆雷**：新增 `media/vision-media-helper.ts`（`encodeBoundedJpeg` 阶梯压缩 ≤768px/260KB），贯通用户垫图（含 `steer/follow_up` 与重启水合）、聊天直出概念图与视频 3 帧胶片条自看自审及锚点对照审片；新增 `pi-adapter/vision-capability.ts`（精准判定+运行期 400/422 视觉拒收自动剥图单次降级重试）与 `openai-context-converter.ts` / `gemini-context-converter.ts`（保障 OpenAI 连续 `tool[]` 批次末合并图像帧、Gemini 合并并行 `functionResponse` 与 `inlineData` 并保留 `thoughtSignature`/防空 `parts`）；③ **上下文治理与活记忆零击穿热同步**：`runtime-port.ts` + `compaction-runner.ts` 补齐跨轮 `prepareRequest` 65% 预检、单轮长工具链安全裁剪与 `isContextOverflow` 紧急压缩自愈（`keepRecentTurns=2` 封顶 1 次自动续跑），`context-compactor.ts` + `single-shot-completion.ts` 落地 LLM 四段式语义摘要（15s 硬超时+确定性回退+实体 ID 守卫）；`transcript-projection.ts` 将 3 轮 TTL 老化扩展至 `user` 垫图剥离与瞬时 `<workspace_delta>` 折叠（永久保留 `[model_route]`/`[memory_sync]`）；新增 `memory-diff.ts` + `director-memory-tools.ts`（`save_director_memory(supersedesMemoryId)` / `manage_director_memory`）经 `[memory_sync]` 增量脉冲与 `director.memories_updated` SSE 实现零缓存击穿活记忆同步；④ **高内聚按需分层工具面、活 Checklist 与总导演 3.0 人格宪章**：新增高内聚导航填表三剑客（`navigate_ui / focus_studio_entity / prefill_form`）、门控专属域 `workspace-settings`（`inspect_system_config / diagnose_provider_channel / update_modality_default / toggle_external_mcp`）与 `skill-marketplace`（`list_skills_and_marketplace / toggle_skill_enabled`），清退历史空壳工具域并按需注入 `call_external_mcp_tool`；新增 `director-checklist-tools.ts`（`mode="merge"` 增量合并 + `director.checklist_updated` 实时 SSE）；全部 8 大内置 `SKILL.md` 升级（`core-director` v3.0.0 人格宪章 + 7 专项技能 v2.0.0） | 全面解决跨页幻觉导航、多模态协议 400 与盲目点评、跨轮长会话压缩盲区/老化不彻底/记忆滞后打架、工具面膨胀与工程腔等深层架构短板，将 AI 总导演全面推升至 3.0 生产级闭环 |
| 2026-12-12 | v1.5.1 | 统一主从模型决策并将两条标准文本流接入 Pi，保留 Vertex 和无密钥等差异路径。未改变存档格式、对外接口和审批边界 | 避免重复解析上游事件，兼顾现有网关的工具图片顺序、推理选项和认证要求 |
| 2026-12-12 | v1.5.2 | 总导演适配层收敛（阶段 B 执行侧 + C/D/E 全量落地）：① **阶段 B 执行侧加固**：`gemini-context-converter.ts` 区分工具结果后插话与独立用户轮次并按 `{ provider, modelId }` 剥离跨模型旧签名，端到端验证混合并行非法/缺参工具零副作用零审批消费、Grok/Google 有界降级与上下文超限单次压缩续跑；② **外部 MCP 官方 SDK 远端客户端**：新增 `mcp/external-client.ts` 统一 `stdio`/`streamable_http`/`sse` 探测与调用（官方 `Client` + `StreamableHTTPClientTransport` / `SSEClientTransport` + 受控 `sdkFetch` + 分页重复游标保护 + 正常结束 `DELETE` 终止会话），移除手拼 `callRemoteHttpMcpJsonRpc`，加固 `truncateMcpOutputBytes` UTF-8 字符边界；③ **统一编排分发与前端真实执行回执**：`@cutdesk/shared` 导出唯一 `DIRECTOR_FORM_TARGET_ROUTES`，`ChoreographyAckBus` 与 `/choreography-ack` 严格校验在途记录与会话归属（拒绝错误会话/重复/过期回执与裸 `projectId` 覆写），新建 `director-choreography-dispatcher.ts` 收口 5 个编排/填表工具；前端以 `director-bridge.store.ts` 为唯一排队与执行回执所有者，导航异常/守卫重定向/缺失实体统一报 `invalid_target`，表单/控件真正等待页面消费者上报 `applied`/`dirty_blocked`/`invalid_target`，超时自动撤销挂起项并报 `not_mounted`；④ **业务同源样本**：`CommandDispatcher` 新增仅服务端受控调用的 `registerInternalSync`/`dispatchInternalSync`（不进入 `listDefinitions`/MCP/通用 REST 命令入口），抽离 `canvas.sync_projections`（单 SQLite 事务原子写盘、跨项目 `episodeId` 拦截、`recordHistory:false` 不污染 ⌘Z）与 `services/modality-defaults.ts`（REST 与导演工具同源），并修正 `buildCommandBridgeTools` 按 `receipt.canUndo` 如实反馈。说明：仅在本地离线夹具与演练渠道验证，未发起外部真实厂商付费联调 | 消除外部 MCP 手拼 JSON-RPC、前端虚假 `applied` 回执、多入口重复写库与不准确撤销承诺等工程风险，在不扩大公开工具面和零新增依赖的前提下完成适配层全面收敛 |
| 2026-12-12 | v1.5.3 | 两个工坊同步有界摘要，项目切换隔离会话，保留最新视图变化 | 修复未入库草稿不可见、默认剧集误导和多轮对话退回初始视图 |
| 2026-12-13 | v1.6 | 全局总导演与工作区感知架构升级（Wave 1：阶段 A + B + C 已落地；Wave 2 阶段 D 长剧本分片读取与阶段 E 爆款视觉真证列入下一阶段计划）：① **全局/项目双作用域契约与无损迁移**：`@cutdesk/shared` 升级 `DirectorSessionSummary/Detail` 为 `z.discriminatedUnion('scope', [global, project])`，新增 `ClientWorkspaceMetaSchema`（`clientInstanceId / workspaceId / seq / scope / focus`）；`director_sessions.project_id` 通过 6 步事务内无损重建迁移 `0003_steep_vector.sql` 变为可空并在 `migrate.ts` 增加 `PRAGMA foreign_key_check` 强校验；② **全局运行时与 8 处跨项目硬守卫**：新增 `scope-guard.ts` 与 `director-global-tools.ts`（最小安全工具集含只读 `list_projects_overview`、全局白名单 `navigate_ui`/`prefill_form` 与交集式 `activate_skill`），修复 8 处跨项目越权读/写/选区/导航漏洞，全局上下文压缩跳过项目记忆提取；③ **窗口级信标、SSE 与 ACK 严格隔离**：新增 `session-ui-cache.ts`（单调 `seq` 拒过期、60s 在线判定、同 `seq` 幂等续期与不篡改 `seq` 的 `patchWindowStateFromAck`），`sse-hub.ts` 与 `/events?clientInstanceId=...` 实现实时与 `Last-Event-ID` 补发双路窗口级定向隔离，同会话异窗口运行中插话返回 `409`；④ **前端零隐式绑定与透明协作体验**：新增 `useDirectorWorkspace` 唯一路由→作用域驱动、`workshop-draft.store.ts` 内存草稿箱、`DirectorContextBar` 透明双徽标与「导演视野」面板、`DirectorPromoteToProjectModal` 显式沉淀弹窗、`WorkshopProjectSelect` 三选一草稿防丢守卫与 `SkillsManagementPanel` 显式作用域选择，并修正内置 `SKILL.md` 工具名与双作用域规范 | 彻底解决总导演被单一项目绑定、无项目时无法对话、跨窗口串台及独立工坊隐式继承旧项目等架构缺陷，在不引入第二 Agent 的前提下实现全局总导演、项目独立记忆与实时工作区感知 |
| 2026-12-13 | v1.7 | Wave 2（阶段 D 长剧本分片读审 + 阶段 E 爆款视觉真证与视频检视）全面落地：① **内存级工作区快照与零落盘脱敏**：新增纯内存 `WorkspaceSnapshotCache`（`POST /api/v1/director/workspace-snapshot`，10 分钟 TTL + 窗口/作用域双校验）并在 `pi-adapter` 层引入 `EngineToolResult.persistText` / `sseSummary`，保障 `read_workspace_text` / `review_workspace_document` / `inspect_workspace_video` 返回给模型当轮推理后，SQLite `transcript_json`、快照表与 SSE 事件均不落盘未保存长文与 base64 图片帧；② **长剧本分片读审与无损修订**：新增 `read_workspace_text`（`outline/range/search/selection` + `<untrusted_workspace_excerpt>` 注入隔离）与 `review_workspace_document`（基于 `writer-long-text.ts` Map-Reduce 引擎，消除 `/api/v1/writer/diagnose` 6,000 字静默截断），全局与项目作用域双挂并打通 `prefill_form('writer_script_patch')` + `WriterDraftProposalBanner` 版本号防冲与一步撤销；③ **爆款真实视觉抽帧与单源防混**：移除 `/api/v1/viral/analyze` 假样例 `SAMPLE_CUTS` 改为强校验真实 `mediaFileId`，接入 `viral-frame-extractor.ts` 有界抽帧并诚实上报 `evidenceLevel`；新增项目态核心工具 `inspect_workspace_video`（最多 4 帧、跨项目 `assertMediaInProject` 校验与无视觉模型诚实降级）；前端 `ViralStudioView` 改用严格单源 `resolveViralPreviewMediaId` 根治配方/上传视频混源 | 补齐总导演对未保存长剧本全文与爆款参考视频真实画面的按需深度感知与安全协作能力，在零膨胀 KV 缓存、零越权落盘隐私文本的前提下实现真正可信的全态创作接管 |
| 2026-12-14 | v2.0 | 全面升级至 `@earendil-works/pi-coding-agent@^1.10.0` `AgentSession` + Extension + SQLite/JSONL 双层持久化与工具/打包深度瘦身：① **底座与单点防腐收敛**：`pi-adapter/` 删除 15 个手写流驱动、上下文转换器、SSE 解析器、自建压缩与 Transcript 编解码/修复模块，收敛为 `session-port.ts`、`provider-bridge.ts`、`provider-relays.ts`、`relay-helpers.ts`、`director-session.ts`、`director-extension.ts`、`session-jsonl-view.ts`、`session-jsonl-ops.ts`、`headless-runner.ts` 与统一门面 `index.ts`（共 19 文件，全部 `< 400` 行）；全站强制双保险屏蔽内置 coding 工具（`noTools: 'builtin'` + `excludeTools`）、隔离 `agentDir` 与内存态 `SettingsManager`/`AuthStorage` 防触碰宿主 `~/.pi/agent/`；包装 `session.agent.finishTurn` 根治混合批次 B 类审批/`ask_user_options` 漏停坑；② **原生多协议栈与 `sdk-fetch` 有界降级**：接入 `pi-ai@1.10.0` 原生 `anthropic-messages`（强制剥除 `baseUrl` 尾缀 `/v1` 与 `/v1/messages` 防 `/v1/v1` 大坑并开启原生 Prompt Caching）、`openai-completions`/`openai-responses`、`google-generative-ai`/Vertex 与 OAuth 订阅，`security/sdk-fetch.ts` 新增 `createResilientSdkFetch` 承接 400/422 剥字段单次重试与 401 令牌刷新；③ **方案一双层持久化与 `PiTaskRunner` 统一收口**：新增迁移 `0004_pi_session_jsonl.sql`（`director_sessions.pi_session_file` 存 POSIX 相对路径 + `turn_count`），删除 `session-actor-{hydrator,turn-helper,store}.ts` 与 `session-query-store.ts` 合并为 `session-store.ts`；树形对话交由 `SessionManager` 落盘隔离 JSONL 并单向投影为 `CanonicalTranscriptEnvelope (schemaVersion: 1)` 零破坏前端契约；启动自动迁移老 `transcript_json`，`message_end` 落盘前脱敏确保 SQLite + JSONL 双重零 base64/零草稿原文，`context` 零污染注入 `<workspace_baseline/delta>`，Fork 经独立临时 `SessionManager.open` 防就地突变，删会话/删项目同步清盘；`PiTaskRunner` 切至 `runHeadlessPiSession` 并经 `runSkillTaskWithChannel()` 收口 6 处业务入口；④ **工具减噪与 Electron 打包防雷**：删除 `director-collab-tools.ts`（下线重复 `fill_ui_form`，将 `emit_choreography` 的 `set_control`/`refresh_view` 合并入 `navigate_ui`，更新内置 `SKILL.md` 并保留 `DIRECTOR_TOOL_LABELS` 兼容旧气泡），为 7 大域工具（`studio-canvas`、`viral-studio`、`writer-studio`、`export-qa`、`workspace-settings`、`skill-marketplace`、`external-mcp`）标注 `defaultActive: false` 与 `toolset` 将首轮工具面收敛至 ~22 个；`apps/desktop/scripts/stage-build.mjs` 与 `electron-builder.yml` 裁剪 `pi-coding-agent` ~19.8 MB 死重（强校验保留 `package.json`）、剔除非目标架构 `pi-tui` `.node` prebuilds 与 `quickjs-wasi/**/*.so` 伪 WASM，并强制校验迁移脚本全量落盘 | 彻底告别手写底层流协议与自研 Transcript 维护负担，全面复用 Pi `1.10.0` 原生会话/压缩/Anthropic 缓存/多模态协议栈，实现总计下线 20 个旧模块、工具面显著减噪与桌面端零打包雷点 |
| 2026-12-14 | v2.1 | Pi `1.10.0` 原生能力深度收敛与上下文/稳定性全面加固（Phase 1~4 全量落地）：① **消除两大上下文理解断层**：新增 `context-projection-hook.ts` 与 `context-lifecycle.ts`，在 `context` 视图检测是否已有 `<workspace_baseline`，重启/15m LRU 重载/切模型后自动强制重建新鲜基线（`ContextGovernor.computeNextPulseXml({ forceBaseline: true })`），日常无变化保持 0 token `noop`；`session_before_compact` 直接消费 Pi 原生 `ev.preparation.messagesToSummarize` + `turnPrefixMessages` 与 `previousSummary`，在单条截断前全量提取实体 ID 并升级 `context-compactor.ts` 为增量融合双模式，根治长剧二次压缩失忆；② **原生 Auto Retry、官方边界压缩与去 Monkey-Patch**：`director-session.ts` 与 `headless-runner.ts` 对真实渠道启用 Pi 原生 `settings.retry`（`maxRetries=2`，402 额度不足 0 重试，重试前自动 `_omitRecoveryAttempt` 清理脏帧），`event-mapper.ts` 新增 `createDirectorSseBridge` 暂缓重试期瞬态错误防前端闪红；彻底移除 `director-session.ts` 中的 `runFallbackCompaction`、`prepareNextTurnWithContext` patch 与 `sessionManager.appendMessage` patch，极端短历史压缩改走官方 `pi.on('turn_end')` 返回 `CompactionEntryDraft`（仅保留 15 行 `finishTurn` `.some()` 混合批强停包装）；③ **原生分支、`context_edit` 过时去噪与缓存观测**：`session-jsonl-ops.ts` `forkSessionJsonl` 收敛至 Pi 原生 `SessionManager.createBranchedSession(leafId)`；`turn_end` 新增 `buildSupersededReadContextEdits`，当同一分镜/资产/剧本/画布被重读或修改后，通过 Pi 原生 `context_edit` 将分支中更早的过时只读 `toolResult` 替换为 superseded 摘要（UI 原始历史零丢失）；`message_end` 接入 Prompt Cache 未命中脱敏诊断日志；④ **认证缓存、工具原生增强与架构边界确认**：`provider-bridge.ts` 缓存 `ModelRuntime` 实例并将 Vertex SA / Grok Build 换票收口至标准 `Provider.auth`；拆出 `tool-bridge.ts` 透传 `annotations` / `promptGuidelines` 与宽容参数归一化 `prepareArguments`（修正弱模型数字/数组/布尔字符串毛刺，严守 Fail-Fast）；明确评估保留 `@cutdesk/skills` 于影视业务适配层（Pi 原生 `skills.js` 依赖禁用的 `read` 工具且无 `mode: hybrid` / L3 视频方言切片）；拆分 `security/sdk-fetch-helpers.ts` 并清理 `writer-templates.ts` 废弃 `resolveWriterTextChannel`，全仓文件严守 `< 400` 行红线 | 真正释放 Pi `1.10.0` 原生重试、滚动压缩、分支与 `context_edit` 能力，在零破坏前端与审批契约前提下彻底消除上下文失忆与双轨绕行 |
| 2026-12-16 | v2.2 | 导演台内置实用 MCP 工具套件（零子进程 · 100% SSRF 受控 · 零密钥开箱即用）：① 新增 `mcp/builtin-web-tools.ts`、`mcp/builtin-reference-tools.ts` 与 `mcp/builtin-mcp-registry.ts`，内置「联网搜索与网页阅读（`web_search` / `web_fetch` / `wiki_lookup`，零密钥 Bing RSS + DuckDuckGo 双路回退，支持可选加密 Tavily/Brave Key 增强）」与「实时时间与参考图提取（`current_time_and_calendar` / `extract_webpage_media_refs`）」两套内置 MCP 及 4 套社区外部 MCP 一键预设；② 新增 `agent/director-builtin-mcp-tools.ts` 同时直通挂载至全局与项目总导演（只读并行、`<untrusted_web_*>` 注入隔离与 `persistText` 防网页撑爆 JSONL）；③ 扩展 `/api/v1/mcp-clients/builtins` 路由与前端 `McpBuiltinSection.vue` 可视化启停、在线实网探测与可选 Key 加密配置 | 补齐总导演联网检索最新短剧趋势、读取参考文章与考据历史服化道的高频实用能力，零外部子进程崩溃风险且零强制密钥门槛 |
