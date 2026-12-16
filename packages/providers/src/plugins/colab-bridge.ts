import { resolveVideoCapabilities } from '../capabilities/resolver.js';
import { compileVideoPromptPlan } from '../dialects/prompt-compiler.js';
import { estimateProviderCost } from '../pricing/cost-estimator.js';
import { ProviderError } from '../transports/ports.js';
import type {
  CutDeskProviderPlugin,
  DiscoveredModelSpec,
  ProviderContext,
} from '../types.js';
import { extractHttpFailure } from '../wire-profiles/extractor.js';
import { joinBaseUrl } from '../wire-profiles/openai-videos-v1.js';

/** 构造 Colab ComfyUI 节点可选鉴权请求头 */
function buildColabHeaders(ctx: ProviderContext, maskSecret = false): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const token = ctx.config.apiKey?.trim();
  if (token) {
    headers['Authorization'] = `Bearer ${maskSecret ? '***' : token}`;
  }
  return headers;
}

/** 获取并校验 Colab ComfyUI 隧道基址 */
function requireColabBaseUrl(ctx: ProviderContext): string {
  const baseUrl = ctx.config.baseUrl?.trim().replace(/\/+$/, '');
  if (!baseUrl) {
    throw new ProviderError(
      'VALIDATION_ERROR',
      '尚未检测到活跃的 Colab GPU 隧道地址，请先在设置中心启动 Colab GPU Notebook 后再执行任务。',
    );
  }
  return baseUrl;
}

/**
 * Google Colab GPU 免费/Pro 算力桥接声明式插件（ComfyUI）：
 * 支持将 Colab GPU 登记至 providerRegistry 与 2×2 默认模型中枢（image / video）。
 */
export function createColabBridgePlugin(): CutDeskProviderPlugin {
  return {
    id: 'colab-bridge',
    displayName: 'Google Colab GPU 算力桥接（ComfyUI）',
    supportedModalities: ['image', 'video'] as const,
    authSchema: [],

    async probeConnection(ctx) {
      const started = Date.now();
      const baseUrl = ctx.config.baseUrl?.trim().replace(/\/+$/, '');
      if (!baseUrl) {
        return {
          ok: false,
          latencyMs: 1,
          message: '请先在设置中心启动 Colab GPU（或填入已就绪的 ComfyUI 隧道地址）后再探测连通性。',
          errorCode: 'VALIDATION_ERROR',
        };
      }

      const res = await ctx.httpClient.request({
        url: joinBaseUrl(baseUrl, '/system_stats'),
        method: 'GET',
        headers: buildColabHeaders(ctx),
        allowLocalService: ctx.config.isLocalService,
        signal: ctx.signal,
      });
      const latencyMs = Math.max(1, Date.now() - started);
      if (!res.ok) {
        const failure = extractHttpFailure(res);
        return {
          ok: false,
          latencyMs,
          message: `Colab GPU ComfyUI 未就绪（${failure.message}），请确认 Colab Notebook 已启动。`,
          errorCode: failure.code,
        };
      }

      let gpuLabel = '';
      try {
        const stats = JSON.parse(res.bodyText) as {
          devices?: Array<{ name?: string; vram_total?: number }>;
        };
        const firstGpu = stats.devices?.[0]?.name?.trim();
        if (firstGpu) gpuLabel = `（GPU：${firstGpu}）`;
      } catch (_err) {
        return {
          ok: false,
          latencyMs,
          message: 'Colab ComfyUI /system_stats 返回了非 JSON 响应，请检查隧道地址是否正确。',
          errorCode: 'PROVIDER_UPSTREAM_ERROR',
        };
      }

      return {
        ok: true,
        latencyMs,
        message: `Colab GPU ComfyUI 节点连通正常${gpuLabel}。`,
        modelCount: 2,
      };
    },

    async discoverModels(): Promise<DiscoveredModelSpec[]> {
      return [
        {
          modelId: 'flux-schnell-colab',
          displayName: 'FLUX.1 Schnell（Colab GPU 生图）',
          modality: 'image',
        },
        {
          modelId: 'wan-2.1-i2v-colab',
          displayName: 'Wan 2.1 I2V（Colab GPU 视频）',
          modality: 'video',
          resolvedVideoCapabilities: resolveVideoCapabilities({ modelId: 'wan-2.1' }),
        },
      ];
    },

    image: {
      async generateImage(_req, ctx) {
        requireColabBaseUrl(ctx);
        throw new ProviderError(
          'UNSUPPORTED_MODEL_CAPABILITY',
          'Colab GPU 生图需通过 Colab 工作流桥接调度执行，请确认已启用对应 ComfyUI 工作流节点。',
        );
      },
    },

    video: {
      async dryRunRequest(req, ctx) {
        const baseUrl = ctx.config.baseUrl?.trim().replace(/\/+$/, '') || 'https://colab-gpu.example.invalid';
        const capabilities = resolveVideoCapabilities({
          modelId: req.modelId,
          discoveredDescription: req.discoveredDescription,
        });
        const plan = compileVideoPromptPlan(req, capabilities, ctx.config.relayProfile?.promptDialectOverride);
        return {
          wireProfileId: ctx.config.relayProfile?.wireProfileId ?? 'custom-json-template',
          dialect: plan.dialect,
          mediaTransportMode: ctx.config.relayProfile?.mediaTransport.mode ?? 'inline-data-uri',
          method: 'POST',
          submitUrl: joinBaseUrl(baseUrl, '/prompt'),
          pollUrlTemplate: `${baseUrl}/history/{prompt_id}`,
          sanitizedHeaders: buildColabHeaders(ctx, true),
          body: {
            modelId: req.modelId,
            prompt: plan.compiledPrompt,
            aspectRatio: req.aspectRatio,
            durationSec: plan.resolvedDurationSec,
          },
          warnings: [
            ...plan.warnings,
            ...(ctx.config.baseUrl ? [] : ['尚未启动 Colab GPU，当前为占位隧道预检。']),
          ],
        };
      },

      async submitTask(_req, ctx) {
        requireColabBaseUrl(ctx);
        throw new ProviderError(
          'UNSUPPORTED_MODEL_CAPABILITY',
          'Colab GPU 视频生成需通过 Colab 工作流桥接调度执行，请确认已启用对应 ComfyUI 工作流节点。',
        );
      },

      async pollTask(_externalTaskId, ctx) {
        requireColabBaseUrl(ctx);
        return {
          status: 'failed',
          errorCode: 'UNSUPPORTED_MODEL_CAPABILITY',
          errorMessage: 'Colab GPU 视频任务轮询需通过 Colab 工作流桥接执行。',
        };
      },
    },

    estimateCost(req, pricing) {
      return estimateProviderCost(req, pricing);
    },
  };
}
