import { resolveVideoCapabilities } from '../capabilities/resolver.js';
import { compileVideoPromptPlan } from '../dialects/prompt-compiler.js';
import { compileImageStylePrompt } from '../dialects/style-splitter.js';
import { discoverAggregatorModels } from '../pricing/aggregator-discovery.js';
import { estimateProviderCost } from '../pricing/cost-estimator.js';
import { deliverMediaWithStrategy } from '../transports/inline-data-uri.js';
import { ProviderError, type ResolvedMediaTransport } from '../transports/ports.js';
import type { CutDeskProviderPlugin } from '../types.js';
import {
  buildVideoDryRunPreview,
  collectUniquePlanMedia,
  dispatchVideoWireProfile,
} from '../wire-profiles/dry-run.js';
import {
  extractHttpFailure,
  extractVideoPollResult,
  extractVideoSubmitResult,
} from '../wire-profiles/extractor.js';
import { joinBaseUrl } from '../wire-profiles/openai-videos-v1.js';
import {
  buildAuthHeaders,
  buildImageEditMultipartFields,
  buildMultipartAuthHeaders,
  DEFAULT_VIDEO_CANCEL_PATHS,
  DEFAULT_VIDEO_POLL_PATHS,
  getVideoRelayProfile,
  OPENAI_COMPAT_TTS_VOICES,
  parseJsonOrThrow,
  requireBaseUrl,
} from './openai-compat-helpers.js';
import { filterPresetTtsVoices } from './tts-voice-filter.js';

/** 通用 OpenAI 兼容四模态声明式插件（内置 5 层全解耦视频中转引擎，零商家域名硬编码） */
export function createOpenAiCompatPlugin(): CutDeskProviderPlugin {
  return {
    id: 'openai-compat',
    displayName: 'OpenAI 兼容聚合 / 官方通道',
    supportedModalities: ['text', 'image', 'video', 'tts'],
    authSchema: [
      { key: 'baseUrl', label: '接口基础地址 (Base URL)', required: true, secret: false, placeholder: 'https://api.example.com' },
      { key: 'apiKey', label: 'API Key', required: true, secret: true, placeholder: 'sk-...' },
    ],

    async probeConnection(ctx) {
      const started = Date.now();
      const baseUrl = requireBaseUrl(ctx);
      const res = await ctx.httpClient.request({
        url: joinBaseUrl(baseUrl, '/v1/models'),
        method: 'GET',
        headers: buildAuthHeaders(ctx),
        allowLocalService: ctx.config.isLocalService,
        signal: ctx.signal,
      });
      const latencyMs = Math.max(1, Date.now() - started);

      if (!res.ok) {
        // 部分 OpenAI 兼容网关（如 /paas/v4）未开放 GET /models，文本渠道自动降级最小化 chat/completions 探活
        if (
          (res.status === 404 || res.status === 405) &&
          ctx.config.modality === 'text' &&
          ctx.config.defaultModel?.trim()
        ) {
          const fallbackRes = await ctx.httpClient.request({
            url: joinBaseUrl(baseUrl, '/v1/chat/completions'),
            method: 'POST',
            headers: buildAuthHeaders(ctx),
            body: JSON.stringify({
              model: ctx.config.defaultModel.trim(),
              messages: [{ role: 'user', content: 'hi' }],
              max_tokens: 1,
            }),
            allowLocalService: ctx.config.isLocalService,
            signal: ctx.signal,
          });
          const fallbackLatency = Math.max(1, Date.now() - started);
          if (fallbackRes.ok) {
            return {
              ok: true,
              latencyMs: fallbackLatency,
              message: `连通正常（经 ${ctx.config.defaultModel.trim()} 轻量推理验证）。`,
              modelCount: 1,
            };
          }
          const fbFail = extractHttpFailure(fallbackRes);
          return {
            ok: false,
            latencyMs: fallbackLatency,
            message: fbFail.message,
            errorCode: fbFail.code,
          };
        }
        const failure = extractHttpFailure(res);
        return {
          ok: false,
          latencyMs,
          message: failure.message,
          errorCode: failure.code,
        };
      }

      try {
        const body = parseJsonOrThrow(res.bodyText, res.status);
        const list = Array.isArray(body['data']) ? body['data'] : [];
        return {
          ok: true,
          latencyMs,
          message: `连通正常，发现 ${list.length} 个可用模型。`,
          modelCount: list.length,
        };
      } catch (err) {
        if (err instanceof ProviderError) {
          return { ok: false, latencyMs, message: err.message, errorCode: err.code };
        }
        throw err;
      }
    },

    async discoverModels(ctx) {
      const baseUrl = requireBaseUrl(ctx);
      return discoverAggregatorModels(ctx, baseUrl);
    },

    text: {
      async generateText(req, ctx) {
        const baseUrl = requireBaseUrl(ctx);
        const messages: Array<{ role: string; content: string }> = [];
        if (req.systemPrompt) {
          messages.push({ role: 'system', content: req.systemPrompt });
        }
        messages.push({ role: 'user', content: req.userPrompt });

        const res = await ctx.httpClient.request({
          url: joinBaseUrl(baseUrl, '/v1/chat/completions'),
          method: 'POST',
          headers: buildAuthHeaders(ctx),
          body: JSON.stringify({
            model: req.modelId,
            messages,
            temperature: req.temperature,
            max_tokens: req.maxTokens,
          }),
          allowLocalService: ctx.config.isLocalService,
          signal: ctx.signal,
        });

        if (!res.ok) {
          const failure = extractHttpFailure(res);
          throw new ProviderError(failure.code, failure.message, { retryable: failure.retryable });
        }

        const json = parseJsonOrThrow(res.bodyText, res.status);
        const choices = Array.isArray(json['choices']) ? json['choices'] : [];
        const first = choices[0] as { message?: { content?: unknown } } | undefined;
        if (typeof first?.message?.content !== 'string') {
          throw new ProviderError('PROVIDER_UPSTREAM_ERROR', '文本生成响应缺少有效的 choices[0].message.content 字段。');
        }
        const usage = json['usage'] as { prompt_tokens?: number; completion_tokens?: number } | undefined;
        return {
          text: first.message.content,
          inputTokens: usage?.prompt_tokens,
          outputTokens: usage?.completion_tokens,
        };
      },
    },

    image: {
      async generateImage(req, ctx) {
        const baseUrl = requireBaseUrl(ctx);
        const styled = compileImageStylePrompt({
          basePrompt: req.prompt,
          visualStylePreset: req.visualStylePreset,
          negativePrompt: req.negativePrompt,
        });

        let res;
        if (req.sourceImage) {
          const editPrompt = styled.negativePrompt
            ? `${styled.prompt}\n避免出现：${styled.negativePrompt}`
            : styled.prompt;
          const multipart = await buildImageEditMultipartFields(req, ctx, editPrompt);
          res = await ctx.httpClient.request({
            url: joinBaseUrl(baseUrl, '/v1/images/edits'),
            method: 'POST',
            headers: buildMultipartAuthHeaders(ctx),
            multipart,
            allowLocalService: ctx.config.isLocalService,
            signal: ctx.signal,
          });
        } else {
          const payload: Record<string, unknown> = {
            model: req.modelId,
            prompt: styled.prompt,
            size: req.size,
            aspect_ratio: req.aspectRatio,
            response_format: 'b64_json',
          };
          if (styled.negativePrompt) {
            payload['negative_prompt'] = styled.negativePrompt;
          }

          res = await ctx.httpClient.request({
            url: joinBaseUrl(baseUrl, '/v1/images/generations'),
            method: 'POST',
            headers: buildAuthHeaders(ctx),
            body: JSON.stringify(payload),
            allowLocalService: ctx.config.isLocalService,
            signal: ctx.signal,
          });
        }

        if (!res.ok) {
          const failure = extractHttpFailure(res);
          throw new ProviderError(failure.code, failure.message, { retryable: failure.retryable });
        }

        const json = parseJsonOrThrow(res.bodyText, res.status);
        const data = Array.isArray(json['data']) ? json['data'] : [];
        const first = data[0] as { url?: string; b64_json?: string } | undefined;
        if (!first?.url && !first?.b64_json) {
          throw new ProviderError('PROVIDER_UPSTREAM_ERROR', '生图响应中未包含图片 URL 或 Base64 数据。');
        }
        return {
          imageUrl: first.url,
          imageBase64: first.b64_json,
          mimeType: 'image/png',
          compiledPrompt: styled.prompt,
        };
      },
    },

    video: {
      async dryRunRequest(req, ctx) {
        const baseUrl = requireBaseUrl(ctx);
        return buildVideoDryRunPreview({
          baseUrl,
          apiKey: ctx.config.apiKey,
          profile: getVideoRelayProfile(ctx),
          request: req,
        });
      },

      async submitTask(req, ctx) {
        const baseUrl = requireBaseUrl(ctx);
        const profile = getVideoRelayProfile(ctx);

        // L1 能力收敛
        const capabilities = resolveVideoCapabilities({
          modelId: req.modelId,
          discoveredDescription: req.discoveredDescription,
          channelOverrides: profile.capabilityOverrides,
        });

        // L2 一致性提示词与槽位编译
        const plan = compileVideoPromptPlan(req, capabilities, profile.promptDialectOverride);

        // L3 本地媒体投递（按 mediaFileId 去重后经注入的 mediaProcessor + httpClient + s3Staging 投递）
        const resolvedMediaMap = new Map<string, ResolvedMediaTransport>();
        for (const media of collectUniquePlanMedia(plan)) {
          const delivered = await deliverMediaWithStrategy(media, profile.mediaTransport, {
            httpClient: ctx.httpClient,
            mediaProcessor: ctx.mediaProcessor,
            s3Staging: ctx.s3Staging,
            allowLocalService: ctx.config.isLocalService,
            apiKey: ctx.config.apiKey,
            baseUrl,
            signal: ctx.signal,
          });
          resolvedMediaMap.set(media.mediaFileId, delivered);
        }

        // L4 网关报文构造
        const resolution = req.resolution ?? capabilities.resolutions[0] ?? '720p';
        const built = dispatchVideoWireProfile(profile, {
          baseUrl,
          modelId: req.modelId,
          aspectRatio: req.aspectRatio,
          resolution,
          seed: req.seed,
          plan,
          resolvedMediaMap,
          endpointOverrides: profile.endpointOverrides,
        });

        const res = await ctx.httpClient.request({
          url: built.submitUrl,
          method: built.method,
          headers: buildAuthHeaders(ctx, built.headers),
          body: JSON.stringify(built.body),
          allowLocalService: ctx.config.isLocalService,
          signal: ctx.signal,
        });

        if (!res.ok) {
          const failure = extractHttpFailure(res);
          throw new ProviderError(failure.code, failure.message, { retryable: failure.retryable });
        }

        // L5 通用解包
        const json = parseJsonOrThrow(res.bodyText, res.status);
        return extractVideoSubmitResult(json, plan.compiledPrompt, plan.warnings);
      },

      async pollTask(externalTaskId, ctx) {
        const baseUrl = requireBaseUrl(ctx);
        const profile = getVideoRelayProfile(ctx);
        const pollTemplate =
          profile.endpointOverrides?.pollPathTemplate ?? DEFAULT_VIDEO_POLL_PATHS[profile.wireProfileId];
        const pollPath = pollTemplate.replaceAll('{taskId}', encodeURIComponent(externalTaskId));

        const res = await ctx.httpClient.request({
          url: joinBaseUrl(baseUrl, pollPath),
          method: 'GET',
          headers: buildAuthHeaders(ctx, profile.endpointOverrides?.extraHeaders),
          allowLocalService: ctx.config.isLocalService,
          signal: ctx.signal,
        });

        if (!res.ok) {
          const failure = extractHttpFailure(res);
          throw new ProviderError(failure.code, failure.message, { retryable: failure.retryable });
        }

        const json = parseJsonOrThrow(res.bodyText, res.status);
        return extractVideoPollResult(json);
      },

      async cancelTask(externalTaskId, ctx) {
        const baseUrl = requireBaseUrl(ctx);
        const profile = getVideoRelayProfile(ctx);
        const isArk = profile.wireProfileId === 'volcengine-ark-tasks';
        const cancelTemplate =
          profile.endpointOverrides?.cancelPathTemplate ??
          DEFAULT_VIDEO_CANCEL_PATHS[profile.wireProfileId];
        const cancelPath = cancelTemplate.replaceAll('{taskId}', encodeURIComponent(externalTaskId));

        const res = await ctx.httpClient.request({
          url: joinBaseUrl(baseUrl, cancelPath),
          method: isArk ? 'DELETE' : 'POST',
          headers: buildAuthHeaders(ctx, profile.endpointOverrides?.extraHeaders),
          allowLocalService: ctx.config.isLocalService,
          signal: ctx.signal,
        });
        if (!res.ok) {
          const failure = extractHttpFailure(res);
          throw new ProviderError(failure.code, failure.message, { retryable: failure.retryable });
        }
      },
    },

    tts: {
      async listVoices(_ctx, query) {
        return filterPresetTtsVoices(OPENAI_COMPAT_TTS_VOICES, query);
      },

      async synthesize(req, ctx) {
        const baseUrl = requireBaseUrl(ctx);
        const format = req.format ?? 'mp3';
        const res = await ctx.httpClient.request({
          url: joinBaseUrl(baseUrl, '/v1/audio/speech'),
          method: 'POST',
          headers: buildAuthHeaders(ctx),
          body: JSON.stringify({
            model: req.modelId,
            voice: req.voiceId,
            input: req.text,
            speed: req.speed ?? 1.0,
            response_format: format,
          }),
          allowLocalService: ctx.config.isLocalService,
          signal: ctx.signal,
        });

        if (!res.ok) {
          const failure = extractHttpFailure(res);
          throw new ProviderError(failure.code, failure.message, { retryable: failure.retryable });
        }

        if (!res.bodyBase64) {
          throw new ProviderError('PROVIDER_UPSTREAM_ERROR', 'TTS 接口未返回音频二进制载荷。');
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
