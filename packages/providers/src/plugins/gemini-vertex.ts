import { compileImageStylePrompt } from '../dialects/style-splitter.js';
import { estimateProviderCost } from '../pricing/cost-estimator.js';
import { ProviderError } from '../transports/ports.js';
import type {
  CutDeskProviderPlugin,
  DiscoveredModelSpec,
  ImageGenerateRequest,
  ImageGenerateResult,
  ProviderContext,
} from '../types.js';
import { extractHttpFailure } from '../wire-profiles/extractor.js';
import { joinBaseUrl } from '../wire-profiles/openai-videos-v1.js';
import {
  discoverGeminiVertexModels,
  getCuratedGeminiModelCount,
} from './gemini-vertex-catalog.js';
import {
  buildModelEndpointUrl,
  DEFAULT_GEMINI_BASE,
  resolveGeminiAuthAndEndpoint,
  resolveVertexBaseUrlForLocation,
  safeParseJson,
} from './gemini-vertex-helpers.js';
import { createGeminiVertexTtsAdapter } from './gemini-vertex-tts.js';
import { createGeminiVertexVideoAdapter } from './gemini-vertex-video.js';

/** 判断生图模型是否走 Gemini 原生 :generateContent 协议 */
function isGeminiNativeImageModel(modelId: string): boolean {
  return /gemini|banana/i.test(modelId);
}

/** 计算 Gemini / Nano Banana 原生生图默认输出分辨率档位 */
function resolveGeminiImageSize(modelId: string, requestedSize?: string): string {
  const normalized = requestedSize?.trim().toUpperCase();
  if (normalized === '1K' || normalized === '2K' || normalized === '4K') {
    return normalized;
  }
  if (/2\.5-flash/i.test(modelId)) {
    return '1K';
  }
  if (/nano-banana|gemini-3/i.test(modelId)) {
    return '2K';
  }
  return '1K';
}

/** Gemini / Nano Banana 原生多模态生图（:generateContent，支持多参考图 inlineData 与 global 自动路由） */
async function generateWithGeminiNativeImage(
  req: ImageGenerateRequest,
  ctx: ProviderContext,
  styledPrompt: string,
  negativePrompt: string | undefined,
): Promise<ImageGenerateResult> {
  const resolved = await resolveGeminiAuthAndEndpoint(ctx);
  // Nano Banana 与 Gemini 3 Image 仅在 Vertex global 端点开放，区域配置自动切 global 防 404
  const endpointBaseUrl = /nano-banana|gemini-3/i.test(req.modelId)
    ? resolveVertexBaseUrlForLocation(resolved, 'global')
    : resolved.baseUrl;

  const parts: Array<Record<string, unknown>> = [];
  const baseTextPrompt = negativePrompt ? `${styledPrompt}\n避免出现：${negativePrompt}` : styledPrompt;
  let finalTextPrompt = baseTextPrompt;

  if (req.sourceImage) {
    const sourceRaw = await ctx.mediaProcessor.readBase64(req.sourceImage);
    parts.push({ inlineData: { mimeType: sourceRaw.mimeType, data: sourceRaw.base64 } });

    if (req.maskImage) {
      const maskRaw = await ctx.mediaProcessor.readBase64(req.maskImage);
      parts.push({ inlineData: { mimeType: maskRaw.mimeType, data: maskRaw.base64 } });
    }

    const extraRefs = req.referenceImages ?? [];
    for (const ref of extraRefs) {
      const refRaw = await ctx.mediaProcessor.readBase64(ref);
      parts.push({ inlineData: { mimeType: refRaw.mimeType, data: refRaw.base64 } });
    }

    const editPrefix = req.maskImage
      ? extraRefs.length > 0
        ? '第 1 张为原图，第 2 张黑白遮罩白色为修改区、黑色严格保持不变，第 3 张及后续为附加参考图。请严格锁定原图未遮罩区域的五官、构图、光影与画风，仅在白色遮罩区内执行以下修改：'
        : '第 1 张为原图，第 2 张黑白遮罩白色为修改区、黑色严格保持不变。请严格锁定原图未遮罩区域的五官、构图、光影与画风，仅在白色遮罩区内执行以下修改：'
      : extraRefs.length > 0
        ? '基于第 1 张原图二次编辑，第 2 张及后续为附加参考图。请锁定原图五官、构图与画风，仅修改以下要求：'
        : '基于第 1 张原图二次编辑，锁定五官、构图与画风，仅修改以下要求：';
    finalTextPrompt = `${editPrefix}\n${baseTextPrompt}`;
  } else if (req.referenceImages && req.referenceImages.length > 0) {
    for (const ref of req.referenceImages) {
      const raw = await ctx.mediaProcessor.readBase64(ref);
      parts.push({ inlineData: { mimeType: raw.mimeType, data: raw.base64 } });
    }
  }
  parts.push({ text: finalTextPrompt });

  const imageSize = resolveGeminiImageSize(req.modelId, req.size);

  const res = await ctx.httpClient.request({
    url: buildModelEndpointUrl(endpointBaseUrl, resolved.isVertex, req.modelId, 'generateContent'),
    method: 'POST',
    headers: resolved.headers,
    body: JSON.stringify({
      contents: [{ role: 'user', parts }],
      generationConfig: {
        responseModalities: ['IMAGE'],
        imageConfig: {
          aspectRatio: req.aspectRatio,
          imageSize,
        },
      },
    }),
    allowLocalService: ctx.config.isLocalService,
    signal: ctx.signal,
  });
  if (!res.ok) {
    const failure = extractHttpFailure(res);
    throw new ProviderError(failure.code, failure.message, { retryable: failure.retryable });
  }
  const json = safeParseJson<{
    candidates?: Array<{
      content?: { parts?: Array<{ inlineData?: { data?: string; mimeType?: string } }> };
    }>;
  }>(res.bodyText, 'Gemini 原生生图');

  const imagePart = json.candidates?.[0]?.content?.parts?.find(
    (part) => typeof part.inlineData?.data === 'string' && part.inlineData.data.length > 0,
  );
  if (!imagePart?.inlineData?.data) {
    throw new ProviderError('PROVIDER_UPSTREAM_ERROR', 'Gemini 原生生图未返回图片载荷。');
  }
  return {
    imageBase64: imagePart.inlineData.data,
    mimeType: imagePart.inlineData.mimeType ?? 'image/png',
    compiledPrompt: styledPrompt,
  };
}

/**
 * Google Gemini / Vertex AI 官方全模态插件（Text / Nano Banana+Imagen 生图 / Omni+Veo 视频 / Gemini TTS）：
 * 100% 纯 TS DI，零 GCP 私钥硬编码，支持双区实网拉模、Service Account JWT 换票与自动端点路由。
 */
export function createGeminiVertexPlugin(): CutDeskProviderPlugin {
  return {
    id: 'gemini-vertex',
    displayName: 'Google Gemini / Vertex AI（官方全模态 + Veo + TTS）',
    supportedModalities: ['text', 'image', 'video', 'tts'] as const,
    authSchema: [
      {
        key: 'baseUrl',
        label: 'API Base URL（留空由 SA/GCP 区域自动推导，或填 AI Studio / Vertex 端点）',
        required: false,
        secret: false,
        placeholder: DEFAULT_GEMINI_BASE,
      },
      {
        key: 'apiKey',
        label: 'GCP Service Account JSON / 路径、Vertex Bearer Token 或 Gemini API Key',
        required: true,
        secret: true,
        placeholder: '{"type":"service_account",...} / AIza... / ya29...',
      },
    ],

    async probeConnection(ctx) {
      const started = Date.now();
      if (!ctx.config.apiKey?.trim()) {
        return {
          ok: false,
          latencyMs: 1,
          message: '请先配置 GCP Service Account JSON、Vertex Token 或 Gemini API Key。',
          errorCode: 'PROVIDER_AUTH_FAILED',
        };
      }

      let resolved: Awaited<ReturnType<typeof resolveGeminiAuthAndEndpoint>>;
      try {
        resolved = await resolveGeminiAuthAndEndpoint(ctx, { forceRefresh: true });
      } catch (err) {
        return {
          ok: false,
          latencyMs: Math.max(1, Date.now() - started),
          message: err instanceof Error ? err.message : 'Vertex AI 鉴权初始化失败',
          errorCode: err instanceof ProviderError ? err.code : 'PROVIDER_AUTH_FAILED',
        };
      }

      // Vertex Service Account 模式：完成 RS256 签名并成功换取 OAuth2 Access Token 即完成零扣费探活
      if (resolved.authMode === 'service_account') {
        return {
          ok: true,
          latencyMs: Math.max(1, Date.now() - started),
          message: `Vertex AI Service Account 鉴权连通正常（项目 ${resolved.projectId ?? '未知'}，区域 ${resolved.location}，账号 ${resolved.clientEmail ?? 'SA'}，零扣费探活）。`,
          modelCount: getCuratedGeminiModelCount(ctx.config.modality),
        };
      }

      const listPath = resolved.isVertex ? '/models' : '/v1beta/models';
      const res = await ctx.httpClient.request({
        url: joinBaseUrl(resolved.baseUrl, listPath),
        method: 'GET',
        headers: resolved.headers,
        allowLocalService: ctx.config.isLocalService,
        signal: ctx.signal,
      });
      const latencyMs = Math.max(1, Date.now() - started);
      if (!res.ok) {
        const failure = extractHttpFailure(res);
        return { ok: false, latencyMs, message: failure.message, errorCode: failure.code };
      }
      let parsed: { models?: unknown[] };
      try {
        parsed = safeParseJson<{ models?: unknown[] }>(res.bodyText, 'Gemini / Vertex 连通探测');
      } catch (err) {
        return {
          ok: false,
          latencyMs,
          message: err instanceof Error ? err.message : '响应解析失败',
          errorCode: 'PROVIDER_UPSTREAM_ERROR',
        };
      }
      const count = parsed.models?.length ?? 0;
      return {
        ok: true,
        latencyMs,
        message: `Gemini / Vertex 连通正常，可用模型 ${count} 个。`,
        modelCount: count,
      };
    },

    async discoverModels(ctx): Promise<DiscoveredModelSpec[]> {
      return discoverGeminiVertexModels(ctx);
    },

    text: {
      async generateText(req, ctx) {
        const resolved = await resolveGeminiAuthAndEndpoint(ctx);
        const endpointBaseUrl = /^gemini-(?:3|4)/i.test(req.modelId)
          ? resolveVertexBaseUrlForLocation(resolved, 'global')
          : resolved.baseUrl;
        const res = await ctx.httpClient.request({
          url: buildModelEndpointUrl(endpointBaseUrl, resolved.isVertex, req.modelId, 'generateContent'),
          method: 'POST',
          headers: resolved.headers,
          body: JSON.stringify({
            ...(req.systemPrompt
              ? { systemInstruction: { parts: [{ text: req.systemPrompt }] } }
              : {}),
            contents: [{ role: 'user', parts: [{ text: req.userPrompt }] }],
            generationConfig: {
              temperature: req.temperature ?? 0.3,
              ...(req.maxTokens ? { maxOutputTokens: req.maxTokens } : {}),
            },
          }),
          allowLocalService: ctx.config.isLocalService,
          signal: ctx.signal,
        });
        if (!res.ok) {
          const failure = extractHttpFailure(res);
          throw new ProviderError(failure.code, failure.message, { retryable: failure.retryable });
        }
        const json = safeParseJson<{
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
          usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
        }>(res.bodyText, 'Gemini 文本生成');
        const text =
          json.candidates?.[0]?.content?.parts
            ?.map((p) => p.text ?? '')
            .join('')
            .trim() ?? '';
        return {
          text,
          inputTokens: json.usageMetadata?.promptTokenCount,
          outputTokens: json.usageMetadata?.candidatesTokenCount,
        };
      },
    },

    image: {
      async generateImage(req, ctx) {
        const styled = compileImageStylePrompt({
          basePrompt: req.prompt,
          visualStylePreset: req.visualStylePreset,
          negativePrompt: req.negativePrompt,
        });
        if (isGeminiNativeImageModel(req.modelId)) {
          return generateWithGeminiNativeImage(req, ctx, styled.prompt, styled.negativePrompt);
        }
        if (req.sourceImage) {
          throw new ProviderError(
            'VALIDATION_ERROR',
            '当前模型不支持原图二次编辑，请切换至 Nano Banana 3 / Gemini Image 模型。',
          );
        }

        const resolved = await resolveGeminiAuthAndEndpoint(ctx);
        const instance: Record<string, unknown> = { prompt: styled.prompt };
        if (req.referenceImages && req.referenceImages.length > 0) {
          const refRaw = await ctx.mediaProcessor.readBase64(req.referenceImages[0]!);
          instance['referenceImages'] = [
            {
              referenceId: 1,
              referenceImage: { bytesBase64Encoded: refRaw.base64, mimeType: refRaw.mimeType },
            },
          ];
        }

        const res = await ctx.httpClient.request({
          url: buildModelEndpointUrl(resolved.baseUrl, resolved.isVertex, req.modelId, 'predict'),
          method: 'POST',
          headers: resolved.headers,
          body: JSON.stringify({
            instances: [instance],
            parameters: {
              sampleCount: 1,
              aspectRatio: req.aspectRatio,
              ...(styled.negativePrompt ? { negativePrompt: styled.negativePrompt } : {}),
            },
          }),
          allowLocalService: ctx.config.isLocalService,
          signal: ctx.signal,
        });
        if (!res.ok) {
          const failure = extractHttpFailure(res);
          throw new ProviderError(failure.code, failure.message, { retryable: failure.retryable });
        }
        const json = safeParseJson<{
          predictions?: Array<{ bytesBase64Encoded?: string; mimeType?: string }>;
        }>(res.bodyText, 'Imagen / Vertex 生图');
        const first = json.predictions?.[0];
        if (!first?.bytesBase64Encoded) {
          throw new ProviderError('PROVIDER_UPSTREAM_ERROR', 'Imagen / Vertex 生图未返回图片载荷。');
        }
        return {
          imageBase64: first.bytesBase64Encoded,
          mimeType: first.mimeType ?? 'image/png',
          compiledPrompt: styled.prompt,
        };
      },
    },

    video: createGeminiVertexVideoAdapter(),
    tts: createGeminiVertexTtsAdapter(),

    estimateCost(req, pricing) {
      return estimateProviderCost(req, pricing);
    },
  };
}
