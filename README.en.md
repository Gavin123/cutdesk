<div align="center">

<img src="apps/desktop/build/icon.svg" alt="CutDesk Logo" width="92" height="92" />

# CutDesk · Director Studio

**Local-First Open-Source AI Filmmaking Workbench**  
From a single spark to final cut: 4D Character Consistency · Single-Source Infinite Canvas · Studio-Aware AI Director · Multi-Modal Relay & Elastic GPU Bridge

[![License](https://img.shields.io/badge/License-Apache_2.0-3B82F6?style=flat-square)](LICENSE)
[![CI](https://img.shields.io/github/actions/workflow/status/Gavin123/cutdesk/ci.yml?branch=main&style=flat-square&label=CI&logo=githubactions&logoColor=white)](.github/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522.19-339933?style=flat-square&logo=nodedotjs&logoColor=white)](package.json)
[![pnpm](https://img.shields.io/badge/pnpm-10-F69220?style=flat-square&logo=pnpm&logoColor=white)](pnpm-workspace.yaml)
[![Electron](https://img.shields.io/badge/Desktop-macOS%20%7C%20Windows-06B6D4?style=flat-square&logo=electron&logoColor=white)](https://github.com/Gavin123/cutdesk/releases)
[![MCP](https://img.shields.io/badge/MCP-Client%20%26%20Server-8B5CF6?style=flat-square)](docs/AGENT_ARCHITECTURE.md)

[简体中文](README.md) · **English** · [Downloads](https://github.com/Gavin123/cutdesk/releases) · [Issues](https://github.com/Gavin123/cutdesk/issues) · [Architecture](docs/ARCHITECTURE.md) · [Agent Design](docs/AGENT_ARCHITECTURE.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

</div>

> [!NOTE]
> **Early-Stage Project Notice**: CutDesk is currently in active early development and evolving rapidly. If you encounter bugs, model compatibility quirks, rough edges, or have feature ideas, **please open a [GitHub Issue](https://github.com/Gavin123/cutdesk/issues)**—every report helps! (Desktop users can export a redacted diagnostic bundle in *Settings → General* to attach to bug reports.)

---

<p align="center">
  <img src="docs/images/storyboard.png" alt="CutDesk Storyboard Pipeline and AI Director Split View" width="100%" />
  <br />
  <sub>Built-in sample project 《青云问剑》: shot rail on the left, camera/dialogue controls with <code>@character</code>/<code>#set</code> anchors in the center, tail-to-first-frame continuity on the right, and live AI Director split panel.</sub>
</p>

## Why CutDesk?

Most AI video tools stop at isolated prompt-to-clip gambling. As soon as you direct an episodic drama, animated series, or coherent short film, you hit five walls: **face drift across shots, costume/set inconsistency, broken cuts, incompatible model prompt dialects, and fragmented tools**.

**CutDesk** brings professional NLE (non-linear editing) discipline together with an agentic production engine—**100% local-first**, runnable as both a **Web app and an Electron desktop app**, and explorable **without any API key** via its built-in sample project. *(Note: the UI is currently in Chinese.)*

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>🎭 4D Continuity Engine</h3>
      <ul>
        <li><strong>Single-Subject Studio Portraits & Wardrobes</strong>: Replaces face-leaking multi-panel grids with clean white-backdrop master portraits and standalone wardrobe cards safe for any reference slot.</li>
        <li><strong>Pure <code>@character</code> / <code>#set</code> Semantics</strong>: Prompts store clean semantic references and compile on the fly to target video dialects (Seedance, Wan, Veo, Grok, and OpenAI-compatible relays).</li>
        <li><strong>Tail-to-First-Frame & CAS Takes</strong>: Upstream re-shoots mark downstream shots <code>stale_upstream</code>; every generation writes an immutable Take guarded by <code>generation_epoch</code> CAS.</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>🧭 Studio-Aware AI Director</h3>
      <ul>
        <li><strong>Single Pi Engine Split Copilot (<code>⇧⌘D</code>)</strong>: Powered by <code>@earendil-works/pi-coding-agent</code> with <code>Baseline + State-Diff</code> live awareness of active selections, dirty drafts, and running jobs.</li>
        <li><strong>Code-Level Spend & Mutation Hard Gate</strong>: Batch image/video dispatch and destructive changes pass through a hard <code>beforeToolCall</code> approval gate and cost guard.</li>
        <li><strong>Vision QA & Branching Sessions</strong>: Supports parallel multimodal review, fine-grained Undo/Redo, watermark context compaction, and session forking.</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>🗺️ Single-Source Dual Views</h3>
      <ul>
        <li><strong>4-Step Production Pipeline</strong>: Script Breakdown → Assets & Per-Character TTS → Storyboard & Multi-Take Video → Hardware-Accelerated FFmpeg Export (MP4, SRT/ASS, FCPXML 1.10).</li>
        <li><strong>Live-Synced Infinite Canvas</strong>: Powered by Vue Flow over the exact same normalized entity store—experiment with freeform branches, inspect character relation graphs, and promote takes into official shots.</li>
        <li><strong>60fps Media Backbone</strong>: 3-tier derivatives (<code>320px</code> / <code>960px</code> / original), singleton hover video decoder pool, and rAF-batched SSE updates.</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>🔥 Viral Deconstruction & Open Ecosystem</h3>
      <ul>
        <li><strong>Viral Reference Workshop</strong>: Drag-and-drop local clips or SSRF-guarded online video URLs into an instant Cinema Monitor with playback speed, segment loop, interactive cut timeline, and one-click formula transfer.</li>
        <li><strong>5-Layer Video Relay & Bidirectional MCP</strong>: Zero hardcoded vendor domains; exposes standard <code>/api/v1/mcp</code> and a stdio bridge so Claude Code, Cursor, or OpenCode can co-direct.</li>
        <li><strong>Open Colab Elastic GPU Bridge</strong>: Browser PKCE OAuth bridge to cloud ComfyUI with one-click standardized Google Drive layout initialization and optional HF-to-Drive weight caching.</li>
      </ul>
    </td>
  </tr>
</table>

---

## Visual Tour

> All screenshots below are captured directly from a clean CutDesk instance running the built-in sample project with zero personal accounts or private credentials.

<table>
  <tr>
    <td width="50%">
      <img src="docs/images/assets-studio.png" alt="Character Assets and 4D Consistency Studio" width="100%" />
      <p align="center"><strong>Asset Studio · 4D Consistency & Voices</strong><br /><sub>Clean white-backdrop character portraits, wardrobe cards, empty-set anchors, and per-character TTS binding</sub></p>
    </td>
    <td width="50%">
      <img src="docs/images/infinite-canvas.png" alt="Single-Source Infinite Canvas Director Board" width="100%" />
      <p align="center"><strong>Infinite Canvas · Single-Source Dual View</strong><br /><sub>Visual node-graph choreography synced live with the pipeline, plus freeform experiment nodes</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/images/viral-studio.png" alt="Viral Deconstruction Workshop Cinema Monitor" width="100%" />
      <p align="center"><strong>Viral Workshop · Cinema Monitor & Pacing</strong><br /><sub>Instant local/URL playback, segment looping, interactive cut timeline, and structured shot breakdown</sub></p>
    </td>
    <td width="50%">
      <img src="docs/images/settings-hub.png" alt="Four-Modality Provider Hub and Ecosystem" width="100%" />
      <p align="center"><strong>4-Modality Hub · MCP & Elastic GPU</strong><br /><sub>2×2 Text/Image/Video/TTS routing console, built-in MCP suite, and open Colab GPU bridge</sub></p>
    </td>
  </tr>
</table>

---

## Quick Start (Zero API Key Required)

Prerequisites: **Node.js ≥ 22.19.0** and **pnpm 10** (pinned to `pnpm@10.33.2`). Exploring the sample, editing scripts, and working on the canvas require no FFmpeg; MP4 export, frame extraction, and viral cut detection require **FFmpeg + ffprobe**.

```bash
git clone https://github.com/Gavin123/cutdesk.git
cd cutdesk
pnpm install --frozen-lockfile
pnpm build
pnpm dev
```

Open **[http://127.0.0.1:5173/](http://127.0.0.1:5173/)** in your browser.

### Try the Sample in 60 Seconds

1. **Create the built-in sample**: Click **「一键创建演示样片剧目」** on the home screen to load 《青云问剑》 (2 scenes, 4 shots, 3 assets).
2. **Inspect 4D assets**: Open **「资产制作」** to inspect `@陆小凡`'s studio portrait, rain-cloak wardrobe card, and the `#青云大殿广场` set anchor.
3. **Follow shot continuity**: Open **「视频制作」** and select Shot 2 to see `@苏灵儿` / `#青云大殿广场` semantic references and the **tail-frame-to-first-frame** link to Shot 1.
4. **Switch to Infinite Canvas & AI Director**: Click **「无限画布」** in the top bar for the node view of the same project, and press **`⇧⌘D`** to open the live AI Director split panel.

---

## Four-Modality Hub, Subscriptions & Open Colab GPU Bridge

Open **「设置中心 → AI 服务与模型」** to bind independent providers for Text, Image, Video, and TTS. Mix and match **pay-as-you-go APIs, existing consumer AI subscriptions, elastic Google Colab GPUs, and the zero-cost local simulator** freely:

| Modality | Local Simulator (`mock-studio`) | Supported Live Providers, Subscriptions & Compute |
| :--- | :--- | :--- |
| **Text** | `mock-director-text` | OpenAI-compatible (OpenAI / DeepSeek / GLM) · Anthropic · Gemini & Vertex AI · **ChatGPT / SuperGrok / Claude subscriptions** · Local Ollama |
| **Image** | `mock-still-image` | Gemini / Vertex native image · **xAI SuperGrok image** · OpenAI-compatible image & inpainting · **Google Colab ComfyUI** (FLUX.1-dev / FLUX Kontext / Qwen-Image) |
| **Video** | `mock-seedance-2.5` | Volcengine Ark (Seedance) · DashScope (Wan) · NewAPI / OneAPI relays · Vertex Veo · **xAI SuperGrok video** · **Google Colab ComfyUI** (MiniMax-H3 / Wan 2.2) |
| **Speech (TTS)** | `mock-voice-tts` | Fish Audio · Gemini / Vertex TTS · OpenAI-compatible TTS with per-character voice binding & audition |

### 🔑 Third-Party Subscriptions Hub (Bring Your Existing Plan)

Already paying for consumer AI plans? Connect them directly in **「设置中心 → AI 服务与模型」** without extra pay-per-token keys (credentials are encrypted locally with `AES-256-GCM`, support automatic token refresh, and never pass through third-party proxies):

| Subscription | Modalities | Login / Import Methods | Highlights |
| :--- | :--- | :--- | :--- |
| **OpenAI (ChatGPT Plus / Pro)** | Text | Browser OAuth · Device Code · Import `~/.codex/auth.json` | Power the AI Director, script writer, and shot breakdown using your existing ChatGPT/Codex subscription |
| **xAI SuperGrok** | Text · Image · Video | Device Code · Import `~/.grok/auth.json` · JSON Import | One authorization unlocks **Text + Image + Video** simultaneously with automatic 403 token refresh |
| **Anthropic Claude (Pro / Max · Experimental)** | Text | Browser Callback · Auth Code · Local Credential Import | Native Messages protocol; subject to vendor third-party OAuth policies (official API keys recommended for production) |

### ⚡ Open Google Colab Elastic GPU Bridge (Zero Hardcoded Keys)

No high-VRAM local GPU? CutDesk ships a pure-TypeScript open-source **Colab Compute Bridge** that turns cloud GPUs into an on-demand ComfyUI image & video backend:

- **Zero-Secret OAuth & Multi-Account Pool**: Browser **Google OAuth 2.0 (Loopback + PKCE S256)** or local credential import, with multi-account priority ordering and automatic quota failover.
- **Multi-Tier GPU Dispatch & 14 Built-In ComfyUI Workflows**: Supports **T4 / L4 / A100 / H100 / G4** matching, Official/Tunnel dual-protocol orchestration, safe auto-acquire queueing, and compliant keep-alive; bundles **14 open ComfyUI workflows** (MiniMax-H3 I2V / Ref2V face-lock / Digital Human, Wan 2.2 I2V & T2V, FLUX.1-dev / Kontext, Qwen-Image) plus custom Drive workflows synced directly into the top model switcher.
- **One-Click Google Drive Layout & Zero-Drive Direct Pull**:
  - Click **「初始化目录」** to idempotently create the standardized `CutDesk/ComfyUI` tree (all 8 `models/` folders, `workflows/custom/`, `cache/`, `exports/`, manifest & README with direct Drive web links) over pure-Python Google Drive API v3;
  - Works even without Google Drive via direct **HuggingFace model pulls**, and offers an opt-in **HF-to-Drive auto-cache** (chunked Resumable Upload) for fast subsequent boots while cleaning cloud temp outputs after local download.

> 💡 **Bidirectional MCP**: CutDesk includes a zero-subprocess built-in MCP tool suite (web search, fetch, encyclopedia lookup, media reference extraction) and exposes `/api/v1/mcp` plus a stdio proxy bridge so **Claude Code, Cursor, OpenCode, or Cline** can drive the studio directly.

---

## Architecture & Monorepo Topology

CutDesk enforces a strict unidirectional DAG across its `pnpm` Monorepo and keeps every business `.ts` / `.vue` file under `400 lines` via ESLint gates:

```mermaid
flowchart LR
  subgraph UI["Web & Desktop Hosts"]
    WEB["@cutdesk/web<br/>Vue 3.5 · Pinia · Vue Flow · Tailwind v4"]
    DESK["@cutdesk/desktop<br/>Electron UtilityProcess Host"]
  end

  subgraph CORE["Local-First Server Core"]
    SRV["@cutdesk/server<br/>Hono · Drizzle SQLite WAL · Durable Jobs · SSE"]
    PI["Pi Agent ACL<br/>pi-coding-agent · Hard Spend Gate · MCP"]
  end

  subgraph PKG["Shared Contracts & Plugins"]
    SH["@cutdesk/shared<br/>Zod v4 Single Source of Truth"]
    PR["@cutdesk/providers<br/>5-Layer Video Relay · DI Ports"]
    SK["@cutdesk/skills<br/>Open SKILL.md · 3-Layer Overlays"]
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

| Package | Path | Responsibility |
| :--- | :--- | :--- |
| `@cutdesk/shared` | `packages/shared` | Single source of truth for Zod v4 contracts, state machines, SSE events, and model capability schemas (zero Node/DOM deps) |
| `@cutdesk/providers` | `packages/providers` | Declarative multimodal provider plugins & 5-layer video relay engine using pure dependency inversion |
| `@cutdesk/skills` | `packages/skills` | 8 built-in `hybrid` skills and video dialect manuals with 3-tier user/project hot overlays |
| `@cutdesk/server` | `apps/server` | Hono REST/SSE server, SQLite WAL durable job engine, 3-tier media pipeline, Pi Agent core, MCP, and Colab bridge |
| `@cutdesk/web` | `apps/web` | Dark/Light dual-theme studio UI (pipeline, infinite canvas, writer workshop, viral analyzer, AI Director, settings) |
| `@cutdesk/desktop` | `apps/desktop` | Electron shell hosting `@cutdesk/server` in a `UtilityProcess`, with tray keep-alive, cross-disk migration, and redacted diagnostics |

---

## Security-First Defaults

- **Encrypted Credentials at Rest**: API keys and service account JSONs are encrypted via `AES-256-GCM`; API responses return masked keys only and `pino` logs redact secrets automatically.
- **SSRF Protection**: Every outbound call runs through `safeFetch` with post-DNS IPv4/IPv6 CIDR validation, blocking private networks and cloud metadata endpoints (`169.254.0.0/16`).
- **Path-Traversal & Sandbox Guards**: Local file operations verify `realpath` containment via `resolveSafePath`; external Stdio MCP child processes strip all `CUTDESK_*` host secrets.
- **Fail-Fast Non-Loopback Auth**: Binds to `127.0.0.1` by default; binding a non-loopback address without `CUTDESK_ACCESS_TOKEN` aborts startup immediately.

---

## Desktop Downloads, Prerequisites & Packaging

Download prebuilt macOS / Windows installers from **[GitHub Releases](https://github.com/Gavin123/cutdesk/releases)**, or run `pnpm desktop:dev` after `pnpm build` for Electron development.

> [!IMPORTANT]
> **Only 1 external binary is required after downloading: `FFmpeg` (with `ffprobe`)**
> - CutDesk bundles SQLite, Sharp, and its server runtime inside the desktop app, but does not ship FFmpeg binaries for LGPL compliance. If FFmpeg is missing, the app automatically displays a top banner and OS-specific install guide (one-click copy commands, zero-CLI `bin/` folder drop-in, and hot re-detection without restarting):
>   - **macOS**: `brew install ffmpeg`
>   - **Windows**: `winget install Gyan.FFmpeg` (or `choco install ffmpeg`)
>   - **Linux**: `sudo apt update && sudo apt install -y ffmpeg`
> - **Optional `yt-dlp`**: only needed for importing webpage URLs (YouTube / Bilibili / etc.) in Viral Workshop; local drag-and-drop and direct MP4 URLs work without it.

To build clean open-source installers locally on the target OS:

| Platform | Command | Notes |
| :--- | :--- | :--- |
| **macOS · Apple Silicon** | `pnpm dist:arm64` | Outputs to `apps/desktop/release/` with empty `optional-seed/` |
| **macOS · Intel** | `pnpm dist:intel` | Or push a `v*` tag to trigger the [GitHub Release workflow](.github/workflows/release.yml) |
| **Windows · x64** | `pnpm dist:win` | Builds an NSIS installer alongside `SHA256SUMS.txt` |

<details>
<summary><strong>⚙️ Environment Variables (click to expand)</strong></summary>

Web dev stores runtime data in `apps/server/data/` by default. **Never publish data directories, `secret.key`, service account JSONs, or personalized installers.**

| Variable | Default / Behavior |
| :--- | :--- |
| `CUTDESK_DATA_DIR` | `./data` relative to the server process; prefer an absolute path in production |
| `CUTDESK_HOST`, `CUTDESK_PORT` | `127.0.0.1:3456` (update the [Vite proxy](apps/web/vite.config.ts) if changed) |
| `CUTDESK_ACCESS_TOKEN` | Unset by default; **required** for non-loopback bindings (Bearer auth) |
| `CUTDESK_SECRET_KEY` | Auto-generates `secret.key` (`0o600`) when omitted |
| `CUTDESK_FFMPEG_PATH`, `CUTDESK_FFPROBE_PATH` | Checks `<dataDir>/bin/` then system `PATH` when unset |

</details>

<details>
<summary><strong>🧪 Quality Gates & Clean-Room Audit (click to expand)</strong></summary>

```bash
pnpm typecheck        # TypeScript / vue-tsc across all 6 workspace packages
pnpm lint             # ESLint <400-line rule, DAG imports, and Pi ACL boundary
pnpm test             # Vitest unit & contract test suite (73 files, 356 tests)
pnpm audit:cleanroom  # Secret scan, dependency license audit, and architecture checks
```

</details>

---

## Documentation & Community

- 📐 **[System Architecture](docs/ARCHITECTURE.md)** — Schema, 4D continuity engine, 5-layer video relay, and 60fps media pipeline
- 🤖 **[Pi Agent Architecture](docs/AGENT_ARCHITECTURE.md)** — Watermark compaction, hard spend gates, batch QA self-healing, and progressive skills
- 🗺️ **[Technical Roadmap](docs/TECHNICAL_ROADMAP.md)** — M0 → M3 milestones and engineering notes
- 🤝 **[Contributing Guide](CONTRIBUTING.md)** — Adding model plugins, authoring `SKILL.md`, and PR guidelines
- 🛡️ **[Security Policy](SECURITY.md)** — Private vulnerability reporting and self-hosting hardening

<div align="center">

Released under the **[Apache License 2.0](LICENSE)** (see [NOTICE](NOTICE)).  
If CutDesk helps your AI filmmaking workflow, consider giving it a ⭐ **Star**!

</div>
