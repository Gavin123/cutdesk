<div align="center">

<img src="apps/desktop/build/icon.svg" alt="CutDesk Logo" width="92" height="92" />

# CutDesk · 导演台

**本地优先的开源 AI 影视制片工作台**  
从一句话灵感到成片交付：四维角色一致性 · 单源双视图无限画布 · 全站感知 AI 总导演 · 多模态模型与弹性算力中枢

[![License](https://img.shields.io/badge/License-Apache_2.0-3B82F6?style=flat-square)](LICENSE)
[![CI](https://img.shields.io/github/actions/workflow/status/Gavin123/cutdesk/ci.yml?branch=main&style=flat-square&label=CI&logo=githubactions&logoColor=white)](.github/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522.19-339933?style=flat-square&logo=nodedotjs&logoColor=white)](package.json)
[![pnpm](https://img.shields.io/badge/pnpm-10-F69220?style=flat-square&logo=pnpm&logoColor=white)](pnpm-workspace.yaml)
[![Electron](https://img.shields.io/badge/Desktop-macOS%20%7C%20Windows-06B6D4?style=flat-square&logo=electron&logoColor=white)](https://github.com/Gavin123/cutdesk/releases)
[![MCP](https://img.shields.io/badge/MCP-Client%20%26%20Server-8B5CF6?style=flat-square)](docs/AGENT_ARCHITECTURE.md)

**简体中文** · [English](README.en.md) · [桌面端下载](https://github.com/Gavin123/cutdesk/releases) · [问题反馈 Issues](https://github.com/Gavin123/cutdesk/issues) · [系统架构](docs/ARCHITECTURE.md) · [总导演架构](docs/AGENT_ARCHITECTURE.md) · [贡献指南](CONTRIBUTING.md) · [安全政策](SECURITY.md)

</div>

> [!NOTE]
> **项目处于早期快速演进阶段（Early Stage）**：CutDesk 正持续高频迭代打磨，部分功能与三方模型适配仍在不断完善中。使用过程中若遇到任何 Bug、模型兼容问题、体验卡点或有好的功能创意，**非常欢迎直接提 [GitHub Issues](https://github.com/Gavin123/cutdesk/issues)**（桌面端可在「设置中心 → 通用设置」一键导出脱敏诊断包附在 Issue 中，方便我们极速定位修复）。

---

<p align="center">
  <img src="docs/images/storyboard.png" alt="CutDesk 视频制片台与 AI 总导演分屏协同" width="100%" />
  <br />
  <sub>内置演示样片《青云问剑》：左栏分镜序列 · 中栏运镜/台词与 <code>@角色</code>/<code>#场景</code> 语义锚点 · 右栏尾帧接首帧接戏链 · AI 总导演实时分屏监制</sub>
</p>

## 为什么选择 CutDesk？

传统 AI 视频工具停留在「单次抽卡」，一旦进入短剧、漫剧或连续短片制作，就会立刻撞上 **角色换脸、服化道漂移、镜头断戏、提示词方言不兼容、多工具来回倒腾** 五大瓶颈。

**CutDesk（导演台）** 将专业 NLE（非线性剪辑）的严谨制片管线与 Agent 时代的智能编排融为一体——数据 **100% 本地优先**，支持 **Web 与 Electron 双模运行**，且 **零 API Key 即可开箱体验内置样片**。

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>🎭 四维影视一致性引擎</h3>
      <ul>
        <li><strong>单人纯白底定妆 + 造型独立卡</strong>：废除易串脸的多格拼图，每张角色定妆与换装造型均可安全直注生图/视频参考槽。</li>
        <li><strong>纯净 <code>@角色</code> / <code>#场景</code> 语义编排</strong>：数据库只存结构化语义，下发时自动按 Seedance / 万相 / Veo / Grok 等目标模型方言实时编译。</li>
        <li><strong>尾帧接首帧与 CAS 防乱序</strong>：上游重拍自动触发下游 <code>stale_upstream</code> 标脏预警；不可变多版本 Take 自由切选。</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>🧭 全站感知 AI 总导演</h3>
      <ul>
        <li><strong>单一 Pi 引擎常驻分屏（<code>⇧⌘D</code>）</strong>：以 <code>Baseline + State-Diff</code> 实时感知当前页面选区、未落盘草稿与异步任务态。</li>
        <li><strong>代码级 B 类扣费硬闸门</strong>：批量生图/视频与不可逆修改强制经 <code>beforeToolCall</code> 审批与费用预估守卫，杜绝静默烧额。</li>
        <li><strong>视觉审片与会话分支</strong>：支持多模型并发视觉质检、操作级 Undo/Redo、上下文自动水位压缩与会话 Fork 试验。</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>🗺️ 单源双视图：流水线 ⇄ 无限画布</h3>
      <ul>
        <li><strong>四步严谨制片流水线</strong>：剧本拆镜 → 资产与动态 TTS 配音 → 分镜与多版本视频 → FFmpeg 硬件加速导出（MP4 / 字幕 / FCPXML 1.10）。</li>
        <li><strong>同源自由无限画布</strong>：基于 Vue Flow 实时投影同一项目图谱，支持自由节点扇出试验、关系图谱编排与一键晋升正式分镜。</li>
        <li><strong>60fps 媒体性能底座</strong>：三级媒体衍生（<code>320px</code> / <code>960px</code> / 原图）+ 单例悬停视频解码池 + SSE 微批刷新。</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>🔥 爆款拉片 & 开放多模态生态</h3>
      <ul>
        <li><strong>爆款拉片与复刻工坊</strong>：支持本地拖拽与受控 SSRF 在线视频链接导入，即拖即播影院监视器 + FFmpeg 真实切点/关键帧拆解，一键套用配方开拍。</li>
        <li><strong>5 层解耦视频中转 + 双向 MCP</strong>：零商家硬编码接入主流官方/兼容网关；暴露标准 <code>/api/v1/mcp</code> 供 Claude Code / Cursor / OpenCode 遥控。</li>
        <li><strong>开源 Colab 弹性 GPU 桥</strong>：浏览器 OAuth PKCE 直连云端 ComfyUI，支持 Google Drive 标准目录一键初始化与可选 HF 权重自动回存。</li>
      </ul>
    </td>
  </tr>
</table>

---

## 实景工作台一览

> 以下全部为 CutDesk 真实运行界面截图（使用内置样片《青云问剑》与零密钥演示通道拍摄，不含任何个人账号或隐私数据）。

<table>
  <tr>
    <td width="50%">
      <img src="docs/images/assets-studio.png" alt="角色资产与四维一致性工坊" width="100%" />
      <p align="center"><strong>资产工坊 · 四维一致性与角色配音</strong><br /><sub>纯白底角色主定妆、雨夜披风造型卡、空镜场景锚点与独立 TTS 音色绑定</sub></p>
    </td>
    <td width="50%">
      <img src="docs/images/infinite-canvas.png" alt="单源双视图无限画布导演板" width="100%" />
      <p align="center"><strong>无限画布 · 单源双视图实时同步</strong><br /><sub>角色/场景节点与镜头连线可视化调度，支持自由试验节点与关系图谱</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/images/viral-studio.png" alt="爆款拉片与复刻工坊影院监视器" width="100%" />
      <p align="center"><strong>爆款拉片工坊 · 影院监视器与节拍拆解</strong><br /><sub>本地/链接双导入即拖即播、单镜循环、交互式镜头时间轨与结构化配方报告</sub></p>
    </td>
    <td width="50%">
      <img src="docs/images/settings-hub.png" alt="四模态模型中枢与生态配置" width="100%" />
      <p align="center"><strong>四模态模型中枢 · 双向 MCP 与算力桥</strong><br /><sub>Text / Image / Video / TTS 2×2 路由控制台、内置 MCP 套件与 Colab 弹性 GPU</sub></p>
    </td>
  </tr>
</table>

---

## 30 秒快速启动（无需 API Key）

环境要求：**Node.js ≥ 22.19.0** 与 **pnpm 10**（仓库锁定 `pnpm@10.33.2`）。浏览样片、编辑剧本与画布编排无需预先安装 FFmpeg；合成 MP4、视频抽帧与拉片切点检测需本机安装 **FFmpeg + ffprobe**。

```bash
git clone https://github.com/Gavin123/cutdesk.git
cd cutdesk
pnpm install --frozen-lockfile
pnpm build
pnpm dev
```

打开 **[http://127.0.0.1:5173/](http://127.0.0.1:5173/)** 即可进入工作台。

### 第一次打开：1 分钟体验完整制片闭环

1. **一键加载演示样片**：在首页点击 **「一键创建演示样片剧目」**，立即生成含 2 场、4 镜、3 项资产的《青云问剑》。
2. **核查角色与造型一致性**：在 **「资产制作」** 查看 `@陆小凡` 纯白底主定妆与「雨夜战损披风装」造型卡，以及 `#青云大殿广场` 空镜场景锚点。
3. **体验接戏与多版本 Take**：进入 **「视频制作」** 选中第 2 镜，观察提示词中的 `@苏灵儿` / `#青云大殿广场` 实时关联与右侧 **「尾帧接首帧」** 上游接戏链。
4. **切换无限画布 & 唤起 AI 总导演**：点击顶部 **「无限画布」** 查看同一剧目的节点流视图，按 **`⇧⌘D`** 唤起全站感知 AI 总导演分屏协作。

---

## 四模态模型中枢、三方订阅与 Colab 弹性算力

进入 **「设置中心 → AI 服务与模型」**，可按需为文本 / 图像 / 视频 / 语音绑定独立渠道；支持 **API Key 直连、现有三方订阅免额外买 Key、开源 Colab 云端 GPU 算力与零费用本地演练** 四种接入方式自由混搭：

| 模态 | 本地零密钥演练（`mock-studio`） | 支持的真实模型、订阅与算力生态 |
| :--- | :--- | :--- |
| **文本（Text）** | `mock-director-text` | OpenAI / DeepSeek / GLM 等 OpenAI 兼容网关 · Anthropic · Gemini & Vertex AI · **ChatGPT / SuperGrok / Claude 订阅直连** · 本机 Ollama |
| **图像（Image）** | `mock-still-image` | Gemini / Vertex 原生生图 · **xAI SuperGrok 生图** · OpenAI 兼容生图与局部重绘 · **Google Colab ComfyUI**（FLUX.1-dev / FLUX Kontext / Qwen-Image） |
| **视频（Video）** | `mock-seedance-2.5` | 火山方舟 Ark（Seedance）· 阿里百炼 DashScope（通义万相）· NewAPI / OneAPI 聚合网关 · Vertex Veo · **xAI SuperGrok 视频** · **Google Colab ComfyUI**（MiniMax-H3 / Wan 2.2） |
| **语音（TTS）** | `mock-voice-tts` | Fish Audio · Gemini / Vertex TTS · OpenAI 兼容语音合成（支持按角色卡片独立绑定与音色试听） |

### 🔑 三方订阅直连中心（复用已有会员额度）

如果你已经拥有主流 AI 会员订阅，无需额外申请昂贵的按量计费 API，即可在 **「设置中心 → AI 服务与模型」** 直接登录授权（所有凭据经本机 `AES-256-GCM` 加密保存并支持自动续期，绝不经过第三方中转）：

| 订阅渠道 | 覆盖模态 | 授权接入方式 | 说明 |
| :--- | :--- | :--- | :--- |
| **OpenAI（ChatGPT Plus / Pro 订阅）** | 文本 | 浏览器 OAuth · 设备码 · 一键导入 `~/.codex/auth.json` | 复用已有 ChatGPT / Codex 订阅额度直驱 AI 总导演、编剧与拆镜 |
| **xAI SuperGrok 订阅** | 文本 · 图像 · 视频 | 设备码登录 · 一键导入 `~/.grok/auth.json` · JSON 导入 | 一次授权自动打通**文 / 图 / 视三模态**，支持 403 令牌自动续期 |
| **Anthropic Claude（Pro / Max · 实验性）** | 文本 | 浏览器回调 · 复制授权码 · 导入本机凭据 | 复用原生 Messages 协议；受平台第三方订阅政策限制，生产建议优先官方 API Key |

### ⚡ 开源 Google Colab 弹性 GPU 算力桥（零硬编码密钥）

没有本地高端显卡？CutDesk 内置纯 TypeScript 编写的开源 **Colab 算力控制中心**，一键把云端 GPU 变成你的专属 ComfyUI 生图与视频渲染节点：

- **安全 OAuth 与多账号池**：浏览器 **Google OAuth 2.0（Loopback + PKCE S256）** 授权或一键导入本机凭据，零硬编码密钥；支持多账号池优先级与额度耗尽自动切换（Auto-Failover）。
- **多卡调度与 14 套内置工作流同热**：支持 **T4 / L4 / A100 / H100 / G4** 规格自动匹配、Official/Tunnel 双协议调度、安全排队熔断与合规保活；内置 **14 套 ComfyUI 工作流**（MiniMax-H3 主力/锁脸/口型数字人、Wan 2.2 I2V/T2V、FLUX.1-dev / Kontext、Qwen-Image）并支持自定义工作流扩展，热身后自动同步至顶栏模型中枢。
- **Google Drive 一键标准目录 & 免网盘双模式**：
  - 点击 **「初始化目录」** 即可幂等建齐 `CutDesk/ComfyUI` 全套标准目录（8 大 `models/` 权重子目录、`workflows/custom/`、`cache/`、`exports/` 及中文指引与直达网盘外链），全程走纯 Python Google Drive API v3 传输；
  - 无网盘配置时自动回退 **HuggingFace 开源权重直拉**；开启可选 **「HF 权重自动回存 Drive」** 后，拉取的模型会自动分片回存至个人网盘实现下次开机秒级加载，产物回传本地后自动清理云端临时文件。

> 💡 **双向 MCP 协同**：CutDesk 内置零子进程导演台实用 MCP 套件（联网搜索、网页抓取、百科考据、参考图提取），同时对外暴露标准 Streamable HTTP（`/api/v1/mcp`）与本地 Stdio 薄代理桥，可直接接入 **Claude Code / Cursor / OpenCode / Cline** 联动控台。

---

## 系统架构与 Monorepo 拓扑

CutDesk 采用严格单向依赖（DAG）的 `pnpm` Monorepo 与单一 Pi Agent 内核架构，所有业务 `.ts` / `.vue` 文件由 ESLint 强制约束 `< 400 行`：

```mermaid
flowchart LR
  subgraph UI["前端与桌面宿主"]
    WEB["@cutdesk/web<br/>Vue 3.5 · Pinia · Vue Flow · Tailwind v4"]
    DESK["@cutdesk/desktop<br/>Electron UtilityProcess 双模宿主"]
  end

  subgraph CORE["本地服务端内核"]
    SRV["@cutdesk/server<br/>Hono · Drizzle SQLite WAL · Durable Job Queue · SSE Bus"]
    PI["Pi Agent 防腐层<br/>pi-coding-agent · B类硬闸门 · 双向 MCP"]
  end

  subgraph PKG["纯共享契约与插件"]
    SH["@cutdesk/shared<br/>Zod v4 单一事实源"]
    PR["@cutdesk/providers<br/>5层视频中转 · 依赖反转"]
    SK["@cutdesk/skills<br/>开放 SKILL.md · 三层热覆盖"]
  end

  WEB --> SH
  DESK --> WEB
  DESK --> SRV
  SRV --> PI
  SRV --> PR
  SRV --> SK
  SRV --> SH
  PR --> SH
  SK --> SH
```

| 工作区包 | 路径 | 核心职责 |
| :--- | :--- | :--- |
| `@cutdesk/shared` | `packages/shared` | 前后端唯一 Zod v4 契约源、状态机枚举、SSE 事件协议与模型能力矩阵（零 Node / DOM 依赖） |
| `@cutdesk/providers` | `packages/providers` | 5 层解耦视频中转引擎与声明式多模态插件包，统一经 `ProviderContext` 注入端口，零域名硬编码 |
| `@cutdesk/skills` | `packages/skills` | 8 大内置 `hybrid` 技能包与视频模型方言手册，支持用户级与项目级三层 Overlay 热覆盖 |
| `@cutdesk/server` | `apps/server` | Hono API、SQLite WAL 持久化任务引擎、三级媒体管线、单一 Pi Agent 内核、双向 MCP 与 Colab 算力桥 |
| `@cutdesk/web` | `apps/web` | 影视暗色 / 亮色双主题工作台（四步流水线、无限画布、编剧工坊、爆款拉片、总导演分屏与设置中心） |
| `@cutdesk/desktop` | `apps/desktop` | Electron 桌面宿主，经 `UtilityProcess` 隔离托管本地服务，内置托盘保活、跨盘迁移与脱敏诊断包 |

---

## 首日安全与隐私基线

- **全量凭据加密**：所有 API Key 与服务账号 JSON 均经 `AES-256-GCM` 加密落库，接口仅返掩码，日志自动脱敏。
- **SSRF 出站防护**：全部出站请求经 `safeFetch` DNS 校验，默认拦截私网、回环及云元数据网段（`169.254.0.0/16`）。
- **路径穿越与沙箱隔离**：本地媒体读写强制经 `resolveSafePath` 校验 `realpath`；外部 Stdio MCP 子进程严格剥离宿主敏感环境变量。
- **非回环强制鉴权**：默认仅监听 `127.0.0.1`；监听局域网或公网地址时若未配置 `CUTDESK_ACCESS_TOKEN` 将直接 Fail-Fast 拒绝启动。

---

## 桌面端下载、前置依赖与打包运维

可直接前往 **[GitHub Releases](https://github.com/Gavin123/cutdesk/releases)** 下载 macOS / Windows 安装包，或在完成 `pnpm build` 后运行 `pnpm desktop:dev` 启动桌面开发环境。

> [!IMPORTANT]
> **下载桌面端后只需额外安装 1 个外部工具：`FFmpeg`（含 `ffprobe`）**
> - 桌面端已内置数据库与图片引擎，但因 LGPL 合规未内嵌 FFmpeg；若未安装，应用启动后会在顶部自动弹窗/横幅引导安装（支持一键复制命令、免命令行放入 `bin/` 目录与装完免重启重检）：
>   - **macOS**：`brew install ffmpeg`
>   - **Windows**：`winget install Gyan.FFmpeg`（或 `choco install ffmpeg`）
>   - **Linux**：`sudo apt update && sudo apt install -y ffmpeg`
> - **可选依赖 `yt-dlp`**：仅「爆款拉片工坊」导入 B站 / YouTube / 抖音等网页链接时需要（本地拖拽或直链 MP4 无需安装）。

如需自行在目标系统构建开源安装包：

| 目标平台 | 本地构建命令 | 说明 |
| :--- | :--- | :--- |
| **macOS · Apple Silicon** | `pnpm dist:arm64` | 产物位于 `apps/desktop/release/`，纯开源零私有配置 |
| **macOS · Intel** | `pnpm dist:intel` | 同上，或直接推送 `v*` Tag 触发 [GitHub Release 自动构建](.github/workflows/release.yml) |
| **Windows · x64** | `pnpm dist:win` | 生成标准 NSIS 安装器并附带 `SHA256SUMS.txt` 校验清单 |

<details>
<summary><strong>⚙️ 常用环境变量与自托管配置（点击展开）</strong></summary>

Web 开发模式默认将数据保存在 `apps/server/data/`。**请勿公开数据目录、`secret.key`、服务账号 JSON 或含个人凭据的构建产物。**

| 环境变量 | 默认值与行为说明 |
| :--- | :--- |
| `CUTDESK_DATA_DIR` | 默认 `./data`（相对服务进程目录），生产或自托管建议使用绝对路径 |
| `CUTDESK_HOST` / `CUTDESK_PORT` | `127.0.0.1:3456`，修改端口需同步调整 [Vite 代理配置](apps/web/vite.config.ts) |
| `CUTDESK_ACCESS_TOKEN` | 默认未设置；监听非回环地址时**强制必填**，客户端以 Bearer 令牌鉴权 |
| `CUTDESK_SECRET_KEY` | 未指定时自动在数据目录生成 `0o600` 权限的 `secret.key` 作为主加密密钥 |
| `CUTDESK_FFMPEG_PATH` / `CUTDESK_FFPROBE_PATH` | 未指定时依次检索数据目录 `bin/` 与系统 `PATH` |

</details>

<details>
<summary><strong>🧪 本地质量门禁与 Clean-Room 合规审计命令（点击展开）</strong></summary>

```bash
pnpm typecheck        # 全仓 6 包 TypeScript / vue-tsc 静态类型校验
pnpm lint             # ESLint 单文件 <400 行、包依赖 DAG 与 Pi 防腐层红线门禁
pnpm test             # Vitest 全量单测与多端契约测试（73 文件 356 用例）
pnpm audit:cleanroom  # 敏感密钥扫描、依赖开源协议核查与架构合规终检
```

</details>

---

## 延伸阅读与参与贡献

- 📐 **[总体结构与系统架构说明书](docs/ARCHITECTURE.md)** — 数据 Schema、四维一致性引擎、5 层视频中转与 60fps 媒体管线详解
- 🤖 **[单一 Pi Agent 引擎专项架构](docs/AGENT_ARCHITECTURE.md)** — 上下文水位压缩、B 类硬闸门、批次审片自愈与三层技能解锁
- 🗺️ **[分阶段技术落地路线图](docs/TECHNICAL_ROADMAP.md)** — M0 → M3 里程碑演进与工程避坑清单
- 🤝 **[贡献指南](CONTRIBUTING.md)** — 接入新模型插件、编写自定义 `SKILL.md` 与提交 PR 规范
- 🛡️ **[安全政策](SECURITY.md)** — 漏洞私密披露流程与自托管安全实践

<div align="center">

基于 **[Apache License 2.0](LICENSE)** 开源发布（版权声明见 [NOTICE](NOTICE)）  
如果 CutDesk 对你的 AI 短片或漫剧创作有帮助，欢迎点一颗 ⭐ **Star** 支持项目持续演进！

</div>
