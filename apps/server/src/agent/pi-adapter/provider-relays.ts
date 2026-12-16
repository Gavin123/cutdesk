import type { ProviderRuntimeConfig, SafeHttpClientPort } from '@cutdesk/providers';
import type {
  Api,
  AssistantMessageEventStream,
  Model,
  SimpleStreamOptions,
  TranscriptContext,
} from '@earendil-works/pi-ai';
import { streamSimple as anthropicMessagesStreamSimple } from '@earendil-works/pi-ai/api/anthropic-messages';
import { streamSimple as googleGenerativeAiStreamSimple } from '@earendil-works/pi-ai/api/google-generative-ai';
import { streamSimple as openaiCompletionsStreamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import { streamSimple as openaiResponsesStreamSimple } from '@earendil-works/pi-ai/api/openai-responses';
import { createResilientSdkFetch } from '../../security/sdk-fetch.js';
import {
  applyOpenAiReasoningParams,
  buildGeminiThinkingConfig,
  downgradeGeminiThinkingConfig,
  isUnsupportedReasoningParamError,
  stripOpenAiReasoningParams,
  type ReasoningEffortLevel,
} from './reasoning-effort.js';
import {
  mergeGeminiToolResponseAndSteerContents,
  mergeOpenAiToolImageAndSteerMessages,
  normalizeAnthropicBaseUrl,
  normalizeGeminiBaseUrl,
  normalizeOpenAiBaseUrl,
  sanitizeGeminiToolParameters,
  stripContextImages,
  stripImagesFromAnthropicPayload,
  stripImagesFromGeminiPayload,
  stripOpenAiBodyImages,
  stripOpenAiResponsesBodyImages,
  wrapGeminiRelayStream,
  wrapOpenAiRelayStream,
} from './relay-helpers.js';
import {
  isUnsupportedVisionError,
  markRuntimeVisionUnsupported,
  resolveModelSupportsVision,
} from './vision-capability.js';

export {
  normalizeAnthropicBaseUrl,
  normalizeGeminiBaseUrl,
  normalizeOpenAiBaseUrl,
  sanitizeGeminiToolParameters,
};

function hasAuthorizationHeader(headers: SimpleStreamOptions['headers']): boolean {
  if (!headers) return false;
  if (headers instanceof Headers) return headers.has('authorization');
  if (Array.isArray(headers)) {
    return headers.some((entry) => typeof entry[0] === 'string' && entry[0].toLowerCase() === 'authorization');
  }
  return Object.keys(headers).some((key) => key.toLowerCase() === 'authorization');
}

/** 构造 OpenAI Completions / Responses 纯协议流式函数（SSRF + 400 降级 + 401 续期，初始鉴权交由 ModelRuntime） */
export function createOpenAiRelayStreamSimple(params: {
  api: 'openai-completions' | 'openai-responses';
  config: ProviderRuntimeConfig;
  baseUrl: string;
  httpClient: SafeHttpClientPort;
  refreshBearerToken?: () => Promise<string>;
  effort: ReasoningEffortLevel;
  supportsVision: boolean;
  allowVisionDowngrade: boolean;
}): (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => AssistantMessageEventStream {
  return (model, context, options) => {
    const dynamicVision = params.supportsVision && resolveModelSupportsVision({
      configId: params.config.id,
      providerId: params.config.providerId,
      modelId: model.id,
      extraConfig: params.config.extraConfig,
    });
    const effectiveContext = dynamicVision ? context : stripContextImages(context);
    const localNoKey =
      params.config.isLocalService &&
      !params.config.apiKey?.trim() &&
      (!options?.apiKey?.trim() || options.apiKey === 'cutdesk-local');
    const effectiveEffort: ReasoningEffortLevel =
      options?.metadata?.['disableReasoning'] === true ? 'off' : params.effort;
    const state = {
      canStripStreamOptions: true,
      canStripReasoning: effectiveEffort !== 'off',
      canStripVision: params.allowVisionDowngrade && dynamicVision,
    };

    const resilientFetch = createResilientSdkFetch({
      httpClient: params.httpClient,
      allowLocalService: params.config.isLocalService,
      outerSignal: options?.signal,
      timeoutMs: 90_000,
      synthesizeOpenAiJsonAsSse: params.api === 'openai-completions',
      sanitizeHeaders: (headers) => {
        if (localNoKey) {
          for (const key of Object.keys(headers)) {
            if (key.toLowerCase() === 'authorization') delete headers[key];
          }
        }
      },
      refreshBearerToken: params.refreshBearerToken,
      tryDowngradePayload: (status, errText, payload) => {
        const stripImages =
          params.api === 'openai-responses' ? stripOpenAiResponsesBodyImages : stripOpenAiBodyImages;
        if (state.canStripVision && isUnsupportedVisionError(status, errText) && stripImages(payload)) {
          markRuntimeVisionUnsupported(params.config.providerId, model.id, params.config.id);
          state.canStripVision = false;
          return true;
        }
        if (state.canStripStreamOptions && /(stream_options|include_usage)/i.test(errText) && 'stream_options' in payload) {
          delete payload['stream_options'];
          state.canStripStreamOptions = false;
          return true;
        }
        if (state.canStripReasoning && isUnsupportedReasoningParamError(status, errText)) {
          stripOpenAiReasoningParams(payload);
          delete payload['reasoning'];
          state.canStripReasoning = false;
          return true;
        }
        return false;
      },
    });

    const mergedOptions: SimpleStreamOptions = {
      ...options,
      apiKey: localNoKey ? 'cutdesk-local' : (options?.apiKey ?? params.config.apiKey ?? 'cutdesk-openai-key'),
      maxRetries: 0,
      fetch: resilientFetch,
      ...(effectiveEffort !== 'off' ? { reasoning: effectiveEffort } : {}),
      onPayload: async (raw, m) => {
        const next = (await options?.onPayload?.(raw, m)) ?? raw;
        if (params.api === 'openai-completions' && next && typeof next === 'object') {
          const payload = next as Record<string, unknown>;
          delete payload['store'];
          mergeOpenAiToolImageAndSteerMessages(payload);
          if (effectiveEffort === 'off') stripOpenAiReasoningParams(payload);
          applyOpenAiReasoningParams(payload, {
            modelId: m.id, baseUrl: params.baseUrl, providerId: params.config.providerId, effort: effectiveEffort,
          });
        }
        return next;
      },
    };

    const inner = params.api === 'openai-responses'
      ? openaiResponsesStreamSimple(model as Model<'openai-responses'>, effectiveContext, mergedOptions)
      : openaiCompletionsStreamSimple(model as Model<'openai-completions'>, effectiveContext, mergedOptions);
    return params.api === 'openai-completions' ? wrapOpenAiRelayStream(inner, model) : inner;
  };
}

/** 构造 Anthropic Messages 纯协议流式函数（原生 Prompt Caching + Thinking + 视觉降级） */
export function createAnthropicRelayStreamSimple(params: {
  config: ProviderRuntimeConfig;
  httpClient: SafeHttpClientPort;
  effort: ReasoningEffortLevel;
  supportsVision: boolean;
  allowVisionDowngrade: boolean;
}): (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => AssistantMessageEventStream {
  return (model, context, options) => {
    const dynamicVision = params.supportsVision && resolveModelSupportsVision({
      configId: params.config.id,
      providerId: params.config.providerId,
      modelId: model.id,
      extraConfig: params.config.extraConfig,
    });
    const effectiveContext = dynamicVision ? context : stripContextImages(context);
    const effectiveEffort: ReasoningEffortLevel =
      options?.metadata?.['disableReasoning'] === true ? 'off' : params.effort;
    let canStripThinking = effectiveEffort !== 'off';
    let canStripVision = params.allowVisionDowngrade && dynamicVision;
    const resilientFetch = createResilientSdkFetch({
      httpClient: params.httpClient,
      allowLocalService: params.config.isLocalService,
      outerSignal: options?.signal,
      timeoutMs: 90_000,
      tryDowngradePayload: (status, errText, payload) => {
        if (canStripVision && isUnsupportedVisionError(status, errText) && stripImagesFromAnthropicPayload(payload)) {
          markRuntimeVisionUnsupported(params.config.providerId, model.id, params.config.id);
          canStripVision = false;
          return true;
        }
        if (canStripThinking && isUnsupportedReasoningParamError(status, errText) && ('thinking' in payload || 'output_config' in payload)) {
          delete payload['thinking'];
          delete payload['output_config'];
          canStripThinking = false;
          return true;
        }
        return false;
      },
    });
    return anthropicMessagesStreamSimple(model as Model<'anthropic-messages'>, effectiveContext, {
      ...options,
      apiKey: options?.apiKey ?? params.config.apiKey,
      maxRetries: 0,
      fetch: resilientFetch,
      ...(effectiveEffort !== 'off' ? { reasoning: effectiveEffort } : {}),
    });
  };
}

/** 构造 Google AI Studio / GCP Vertex AI 纯协议流式函数（SSRF + 401 强制续期 + 视觉与推理降级，初始鉴权交由 ModelRuntime） */
export function createGeminiRelayStreamSimple(params: {
  config: ProviderRuntimeConfig;
  httpClient: SafeHttpClientPort;
  refreshBearerToken?: () => Promise<string>;
  effort: ReasoningEffortLevel;
  supportsVision: boolean;
  allowVisionDowngrade: boolean;
}): (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => AssistantMessageEventStream {
  return (model, context, options) => {
    const dynamicVision = params.supportsVision && resolveModelSupportsVision({
      configId: params.config.id,
      providerId: params.config.providerId,
      modelId: model.id,
      extraConfig: params.config.extraConfig,
    });
    const effectiveContext = dynamicVision ? context : stripContextImages(context);
    // Bearer 模式下向 GoogleGenAI 传占位 apiKey，避免多行 SA JSON 触发 Headers.append TypeError
    const usePlaceholderApiKey = hasAuthorizationHeader(options?.headers);
    const effectiveEffort: ReasoningEffortLevel =
      options?.metadata?.['disableReasoning'] === true ? 'off' : params.effort;
    let canStripVision = params.allowVisionDowngrade && dynamicVision;

    const resilientFetch = createResilientSdkFetch({
      httpClient: params.httpClient,
      allowLocalService: params.config.isLocalService,
      outerSignal: options?.signal,
      timeoutMs: 90_000,
      synthesizeGeminiJsonAsSse: true,
      refreshBearerToken: params.refreshBearerToken,
      sanitizeHeaders: (headers) => {
        if (Object.keys(headers).some((key) => key.toLowerCase() === 'authorization')) {
          for (const key of Object.keys(headers)) {
            if (key.toLowerCase() === 'x-goog-api-key') delete headers[key];
          }
        }
      },
      tryDowngradePayload: (status, errText, payload) => {
        if (canStripVision && isUnsupportedVisionError(status, errText) && stripImagesFromGeminiPayload(payload)) {
          markRuntimeVisionUnsupported(params.config.providerId, model.id, params.config.id);
          canStripVision = false;
          return true;
        }
        if (!isUnsupportedReasoningParamError(status, errText)) return false;
        const genCfg = payload['generationConfig'] as Record<string, unknown> | undefined;
        return Boolean(genCfg && downgradeGeminiThinkingConfig(genCfg, effectiveEffort));
      },
    });

    const inner = googleGenerativeAiStreamSimple(model as Model<'google-generative-ai'>, effectiveContext, {
      ...options,
      apiKey: usePlaceholderApiKey
        ? 'cutdesk-vertex-bearer'
        : (options?.apiKey?.trim() || params.config.apiKey?.trim() || 'cutdesk-gemini-key'),
      maxRetries: 0,
      fetch: resilientFetch,
      onPayload: async (raw, m) => {
        const next = ((await options?.onPayload?.(raw, m)) ?? raw) as { contents?: unknown; config?: Record<string, unknown> };
        if (next) mergeGeminiToolResponseAndSteerContents(next);
        if (next?.config) {
          const thinkingConfig = buildGeminiThinkingConfig(m.id, effectiveEffort);
          if (thinkingConfig) next.config['thinkingConfig'] = thinkingConfig;
          else delete next.config['thinkingConfig'];
          if (Array.isArray(next.config['tools'])) {
            for (const group of next.config['tools'] as Array<{ functionDeclarations?: Array<{ parameters?: unknown; parametersJsonSchema?: unknown }> }>) {
              for (const fn of group.functionDeclarations ?? []) {
                if (fn.parameters) fn.parameters = sanitizeGeminiToolParameters(fn.parameters);
                if (fn.parametersJsonSchema) fn.parametersJsonSchema = sanitizeGeminiToolParameters(fn.parametersJsonSchema);
              }
            }
          }
        }
        return next;
      },
    });
    return wrapGeminiRelayStream(inner, model);
  };
}
