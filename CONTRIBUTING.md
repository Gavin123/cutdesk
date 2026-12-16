# 贡献指南（Contributing to CutDesk）

感谢你关注并参与 **CutDesk（导演台）** 的开源共建！本文档说明了本地开发环境、架构红线、**5 分钟新增自定义 `CutDeskProviderPlugin` 模型厂商插件实战指南**、`@cutdesk/skills` 技能包开发以及 PR 提交流程。

---

## 1. 开发环境准备

- **Node.js**：`>= 22.19.0`（推荐 `22.22.0`）
- **pnpm**：`>= 10.0.0`（根目录 `pnpm-workspace.yaml` 已通过 `catalog:` 统一锁定版本，并配置 `onlyBuiltDependencies` 放行 `better-sqlite3`、`esbuild`、`sharp`、`electron`）

```bash
pnpm install
pnpm build       # 构建全部 workspace 包
pnpm dev         # 并行启动 Core Server 与 Web 工作台
pnpm lint        # 校验代码规范、单文件 < 400 行、DAG 边界与 Pi 防腐隔离
pnpm typecheck   # 全仓严格 TypeScript 类型检查
pnpm test        # 运行全套单元测试与契约测试
node scripts/cleanroom-audit.mjs  # 执行 Clean-Room 残留、密钥与许可证合规终检
```

---

## 2. 架构边界与工程红线（CI 强制门禁）

在提交代码前，请务必遵守由 `eslint.config.mjs` 与 `scripts/cleanroom-audit.mjs` 自动强执的以下红线：

1. **Monorepo 单向依赖铁律（DAG）**：
   - `@cutdesk/shared`：零 `node:*`、零浏览器 DOM 全局变量、零反向依赖；Command 入参严格限定为 Zod v4 `z.toJSONSchema()` 原生可序列化子集。
   - `@cutdesk/providers`：仅依赖 `@cutdesk/shared`；**严禁直接调用全局 `fetch`、`node:fs`、`node:child_process`、`sharp` 或 `hono`**，所有网络与媒体处理均须通过 `ProviderContext` 依赖反转注入（确保强制走服务端 SSRF `safeFetch`）。
   - `@cutdesk/skills`：仅依赖 `@cutdesk/shared`。
   - `@cutdesk/web`：仅依赖 `@cutdesk/shared`，严禁引入服务端、插件、技能包或任何 Node 内置模块。
   - `apps/server/src/mcp-stdio.ts`：仅作为读取 `server.runtime.json` 转发本机 `/api/v1/mcp` 的薄代理桥，严禁直连 SQLite 或引擎。
2. **单文件 `< 400` 有效代码行**：
   - 全部业务 `.ts` / `.mjs` / `.vue` 文件有效代码行（不含空行与注释）必须控制在 `400` 行以内；仅 `*.test.ts`、`*.spec.ts`、数据库迁移脚本及静态模型能力字典文件豁免。复杂功能请按垂直领域拆分为独立模块、Composable 或子组件。
3. **Pi SDK 单点防腐层红线**：
   - 全仓仅 `apps/server/src/agent/pi-adapter/**` 允许直接 `import` `@earendil-works/pi-*`，业务层须通过内部 Port 与版本化 `CanonicalTurnRecord[]` 交互。
4. **Fail-Fast 与精确路由**：
   - 严禁跨字段猜测 fallback（如 `row.a || row.b`）或吞异常的空 `catch {}`；`0 / false / ''` 等合法值必须使用 `??`。
   - 四模态渠道路由与角色配音必须按精确 `provider_config_id` 执行，禁止静默串台。
5. **Clean-Room 与许可证合规**：
   - 严禁复制非兼容许可的代码或图标素材，严禁引入 `GPL`、`AGPL`、`SSPL`、`BUSL`、`CC-BY-NC` 等传染性或不商用依赖；任何新增或调整架构边界的改动需同步更新对应 `docs/*.md` 文档。

---

## 3. 5 分钟实战：新增自定义 `CutDeskProviderPlugin` 模型插件

CutDesk 通过 `@cutdesk/providers` 的声明式插件接口支持任意文本、图像、视频或 TTS 厂商接入。下面以新增一个自定义 TTS 厂商插件 `acme-voice` 为例，完整代码与 `packages/providers/src/types.ts` 真实签名 100% 对齐。

### 第 1 步：了解核心接口签名

所有插件均实现 `CutDeskProviderPlugin`（定义于 `packages/providers/src/types.ts`）：

- 必填元信息：`id`、`displayName`、`supportedModalities`（`'text' | 'image' | 'video' | 'tts'` 子集）、`authSchema: readonly AuthFieldSpec[]`
- 必填方法：`probeConnection(ctx: ProviderContext): Promise<ProbeResult>`、`estimateCost(req: CostEstimateInput, pricing: PricingSettings | null): CostEstimateResult`
- 可选能力与模态适配器：`discoverModels?(ctx)`、`text?: TextModalityAdapter`、`image?: ImageModalityAdapter`、`video?: VideoModalityAdapter`、`tts?: TtsModalityAdapter`
- 依赖反转上下文 `ProviderContext`：提供 `config`（解密后的运行期配置）、`httpClient`（强制经 SSRF `safeFetch` 的 `SafeHttpClientPort`）、`mediaProcessor`（压缩/读取端口）、`s3Staging` 与 `signal`（`CancelSignal`）。

### 第 2 步：在 `packages/providers/src/plugins/` 创建插件文件

新建 `packages/providers/src/plugins/acme-voice.ts`（注意零直调 `fetch`，统一经 `ctx.httpClient.request` 出站）：

```ts
import { estimateProviderCost } from '../pricing/cost-estimator.js';
import { ProviderError } from '../transports/ports.js';
import type {
  CutDeskProviderPlugin,
  DiscoveredModelSpec,
  ProviderContext,
  TtsVoiceItem,
} from '../types.js';
import { extractHttpFailure } from '../wire-profiles/extractor.js';
import { joinBaseUrl } from '../wire-profiles/openai-videos-v1.js';

const DEFAULT_BASE_URL = 'https://api.acme-voice.example';

function getBaseUrl(ctx: ProviderContext): string {
  return (ctx.config.baseUrl?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, '');
}

function buildHeaders(ctx: ProviderContext, contentType?: string): Record<string, string> {
  const headers: Record<string, string> = {};
  if (contentType) headers['Content-Type'] = contentType;
  if (ctx.config.apiKey) headers['Authorization'] = `Bearer ${ctx.config.apiKey}`;
  return headers;
}

/** 创建 Acme Voice 自定义 TTS 插件 */
export function createAcmeVoicePlugin(): CutDeskProviderPlugin {
  return {
    id: 'acme-voice',
    displayName: 'Acme Voice（自定义配音）',
    supportedModalities: ['tts'],
    authSchema: [
      {
        key: 'baseUrl',
        label: 'API Base URL',
        required: false,
        secret: false,
        placeholder: DEFAULT_BASE_URL,
      },
      {
        key: 'apiKey',
        label: 'Acme API Key',
        required: true,
        secret: true,
        placeholder: 'acme_...',
      },
    ],

    async probeConnection(ctx) {
      const started = Date.now();
      if (!ctx.config.apiKey) {
        return {
          ok: false,
          latencyMs: 1,
          message: '请先填写 Acme API Key。',
          errorCode: 'UNAUTHORIZED',
        };
      }
      const res = await ctx.httpClient.request({
        url: joinBaseUrl(getBaseUrl(ctx), '/v1/voices'),
        method: 'GET',
        headers: buildHeaders(ctx),
        allowLocalService: ctx.config.isLocalService,
        signal: ctx.signal,
      });
      const latencyMs = Math.max(1, Date.now() - started);
      if (!res.ok) {
        const failure = extractHttpFailure(res);
        return { ok: false, latencyMs, message: failure.message, errorCode: failure.code };
      }
      return { ok: true, latencyMs, message: 'Acme Voice 连通探测成功。' };
    },

    async discoverModels(): Promise<DiscoveredModelSpec[]> {
      return [{ modelId: 'acme-tts-v2', displayName: 'Acme TTS v2', modality: 'tts' }];
    },

    tts: {
      async listVoices(ctx): Promise<TtsVoiceItem[]> {
        const res = await ctx.httpClient.request({
          url: joinBaseUrl(getBaseUrl(ctx), '/v1/voices'),
          method: 'GET',
          headers: buildHeaders(ctx),
          allowLocalService: ctx.config.isLocalService,
          signal: ctx.signal,
        });
        if (!res.ok) {
          const failure = extractHttpFailure(res);
          throw new ProviderError(failure.code, `拉取音色列表失败：${failure.message}`, {
            retryable: failure.retryable,
          });
        }
        const payload = JSON.parse(res.bodyText) as {
          voices?: Array<{ id: string; name: string; language?: string }>;
        };
        return (payload.voices ?? []).map((item) => ({
          voiceId: item.id,
          name: item.name,
          language: item.language,
        }));
      },

      async synthesize(req, ctx) {
        const format = req.format === 'wav' ? 'wav' : 'mp3';
        const res = await ctx.httpClient.request({
          url: joinBaseUrl(getBaseUrl(ctx), '/v1/synthesize'),
          method: 'POST',
          headers: buildHeaders(ctx, 'application/json'),
          body: JSON.stringify({
            model: req.modelId,
            voice_id: req.voiceId,
            text: req.text,
            speed: req.speed,
            format,
          }),
          allowLocalService: ctx.config.isLocalService,
          signal: ctx.signal,
        });
        if (!res.ok) {
          const failure = extractHttpFailure(res);
          throw new ProviderError(failure.code, `配音合成失败：${failure.message}`, {
            retryable: failure.retryable,
          });
        }
        if (!res.bodyBase64) {
          throw new ProviderError('PROVIDER_UPSTREAM_ERROR', '上游未返回二进制音频载荷。');
        }
        return {
          audioBase64: res.bodyBase64,
          mimeType: format === 'wav' ? 'audio/wav' : 'audio/mpeg',
        };
      },
    },

    estimateCost(req, pricing) {
      return estimateProviderCost(req, pricing);
    },
  };
}
```

### 第 3 步：导出并注册到默认注册表

在 `packages/providers/src/index.ts` 导出工厂函数，并在 `createDefaultProviderRegistry()` 中调用 `registry.register(createAcmeVoicePlugin())` 即可自动接入全站设置中心、四模态路由与总导演工具链。若接入的是视频模型插件，请同步实现 `video: VideoModalityAdapter`（`dryRunRequest` / `submitTask` / `pollTask` / 可选 `cancelTask`），并优先复用 `compileVideoPromptPlan` 与 `resolveVideoCapabilities`。

### 第 4 步：编写零网络单元测试

在 `packages/providers/tests/` 下新增测试，通过注入自定义 `SafeHttpClientPort` 桩验证 `probeConnection`、成功响应、4xx/5xx 错误归一与取消信号透传，运行：

```bash
pnpm test packages/providers
pnpm lint
```

---

## 4. 新增或热覆盖 `@cutdesk/skills` 开放技能包

CutDesk 的 AI 导演与流水线按钮共享同一套 Markdown 技能规范（Schema 定义见 `packages/shared/src/schemas/skill.ts`），并支持**三层无损热覆盖**（优先级从高到低）：

1. **单项目剧组层**：`${CUTDESK_DATA_DIR}/projects/<projectId>/skills/<skill-id>/SKILL.md`
2. **用户全局层**：`${CUTDESK_DATA_DIR}/skills/<skill-id>/SKILL.md`
3. **官方内置基线**：`packages/skills/builtin/<skill-id>/SKILL.md`

每个 `SKILL.md` 必须包含合法 YAML Frontmatter，其中 `id` 仅允许小写字母、数字与连字符，支持按 `whenModelFamilies` 条件挂载 L3 参考切片：

```markdown
---
id: custom-lighting-guide
name: 赛博夜景布光指导
version: 1.0.0
mode: hybrid
summary: 为夜景与霓虹分镜提供统一主光、轮廓光与冷暖对比指导
triggers:
  surfaces: [pipeline, canvas]
  stages: [storyboard]
  keywords: [夜景, 布光, 赛博]
toolsets: [episode-storyboard]
references:
  - file: references/seedance.md
    whenModelFamilies: [seedance-2.5, seedance-2.0]
safetyClass: reversible_mutation
---

# 赛博夜景布光指导

1. 保持角色正面主光显色自然，避免过饱和青红光破坏角色面部一致性。
2. 镜头切换时保持背景冷暖主色调连续，仅随情绪转折微调轮廓光强度。
```

新增内置技能后，请运行 `pnpm test packages/skills` 校验 Frontmatter 契约与三层叠加覆盖行为。

---

## 5. PR 提交流程

1. Fork 本仓库并基于 `main` 创建功能分支（如 `feat/provider-acme-voice` 或 `fix/canvas-lod`）。
2. 提交信息遵循 Conventional Commits 规范：
   - `feat(模块): 简明描述`
   - `fix(模块): 简明描述`
   - `docs(模块): 简明描述`
   - `refactor(模块): 简明描述`
3. 提交 PR 前确保以下全部门禁本地 100% 通过：

```bash
pnpm build && pnpm lint && pnpm typecheck && pnpm test && node scripts/cleanroom-audit.mjs
```

4. 在 PR 描述中简要说明**改了什么、为什么这么改、如何验证以及是否涉及契约或架构文档更新**。

---

## 开源协议声明

向 CutDesk 提交的任何代码或文档贡献，默认按 [Apache License 2.0](LICENSE) 协议授权发布。
