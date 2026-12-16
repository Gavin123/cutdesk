import { compileVideoPromptPlan } from '../dialects/prompt-compiler.js';
import { ProviderError } from '../transports/ports.js';
import type { VideoModalityAdapter, VideoPollResult } from '../types.js';
import { extractHttpFailure } from '../wire-profiles/extractor.js';
import { joinBaseUrl } from '../wire-profiles/openai-videos-v1.js';
import { resolveGeminiVertexVideoCapabilities } from './gemini-vertex-catalog.js';
import {
  buildModelEndpointUrl,
  buildVertexPublisherBaseUrl,
  DEFAULT_GCP_LOCATION,
  extractProjectAndLocationFromUrl,
  extractVeoModelIdFromOperation,
  resolveGeminiAuthAndEndpoint,
  resolveVertexBaseUrlForLocation,
  type ResolvedGeminiCallContext,
  safeParseJson,
} from './gemini-vertex-helpers.js';
import {
  buildOmniDryRunPreview,
  isGeminiOmniVideoModel,
  isOmniInteractionTaskId,
  pollOmniVideoTask,
  submitOmniVideoTask,
} from './gemini-vertex-omni.js';

/** 判断是否为 Veo 系列视频模型 */
function isVeoVideoModel(modelId: string): boolean {
  return /^veo-/i.test(modelId.trim());
}

/** Veo 模型在渠道配置为 global 时自动回切 us-central1 区域端点，避免 Vertex 404 */
function resolveVeoBaseUrl(resolved: ResolvedGeminiCallContext, modelId: string): string {
  if (resolved.isVertex && isVeoVideoModel(modelId) && resolved.location === 'global') {
    return resolveVertexBaseUrlForLocation(resolved, DEFAULT_GCP_LOCATION);
  }
  return resolved.baseUrl;
}

/** Veo 轮询优先遵循 operationName 携带的区域，其次在 global 渠道下自动回切 us-central1 */
function resolveVeoPollBaseUrl(
  resolved: ResolvedGeminiCallContext,
  externalTaskId: string,
  veoModelId: string,
): string {
  if (!resolved.isVertex) return resolved.baseUrl;
  const opMeta = extractProjectAndLocationFromUrl(externalTaskId);
  const projectId = opMeta.projectId ?? resolved.projectId;
  if (opMeta.location && opMeta.location !== 'global' && projectId) {
    return buildVertexPublisherBaseUrl(projectId, opMeta.location);
  }
  return resolveVeoBaseUrl(resolved, veoModelId);
}

/** 从 Veo Vertex（videos[]）或 AI Studio（generateVideoResponse）响应中提取视频产物 */
function extractVeoArtifact(response?: {
  videos?: Array<{ bytesBase64Encoded?: string; uri?: string; gcsUri?: string }>;
  generateVideoResponse?: {
    generatedSamples?: Array<{ video?: { uri?: string; bytesBase64Encoded?: string } }>;
  };
}): { videoUrl?: string; videoBase64?: string } | null {
  const vertexVideo = response?.videos?.[0];
  if (vertexVideo && (vertexVideo.bytesBase64Encoded || vertexVideo.uri || vertexVideo.gcsUri)) {
    return {
      ...(vertexVideo.uri || vertexVideo.gcsUri
        ? { videoUrl: vertexVideo.uri ?? vertexVideo.gcsUri }
        : {}),
      ...(vertexVideo.bytesBase64Encoded ? { videoBase64: vertexVideo.bytesBase64Encoded } : {}),
    };
  }
  const sample = response?.generateVideoResponse?.generatedSamples?.[0]?.video;
  if (sample && (sample.uri || sample.bytesBase64Encoded)) {
    return {
      ...(sample.uri ? { videoUrl: sample.uri } : {}),
      ...(sample.bytesBase64Encoded ? { videoBase64: sample.bytesBase64Encoded } : {}),
    };
  }
  return null;
}

/** 创建 Google Gemini Omni（Interactions API）+ Veo 3.1 / 3.0 异步视频适配器 */
export function createGeminiVertexVideoAdapter(): VideoModalityAdapter {
  return {
    async dryRunRequest(req, ctx) {
      const capabilities = resolveGeminiVertexVideoCapabilities(
        req.modelId,
        req.discoveredDescription,
      );
      const plan = compileVideoPromptPlan(
        req,
        capabilities,
        ctx.config.relayProfile?.promptDialectOverride,
      );
      const resolved = await resolveGeminiAuthAndEndpoint(ctx, { maskSecret: true });

      if (isGeminiOmniVideoModel(req.modelId)) {
        return buildOmniDryRunPreview(req, plan, resolved, ctx);
      }

      const veoBaseUrl = resolveVeoBaseUrl(resolved, req.modelId);
      const submitUrl = buildModelEndpointUrl(
        veoBaseUrl,
        resolved.isVertex,
        req.modelId,
        'predictLongRunning',
      );
      const pollUrlTemplate = resolved.isVertex
        ? buildModelEndpointUrl(veoBaseUrl, true, req.modelId, 'fetchPredictOperation')
        : `${veoBaseUrl}/v1beta/{operationName}`;
      const previewInstance: Record<string, unknown> = { prompt: plan.compiledPrompt };
      if (plan.firstFrame) {
        previewInstance['image'] = {
          bytesBase64Encoded: `<base64:${plan.firstFrame.mediaFileId}>`,
          mimeType: plan.firstFrame.mimeType,
        };
      }
      if (plan.lastFrame) {
        previewInstance['lastFrame'] = {
          bytesBase64Encoded: `<base64:${plan.lastFrame.mediaFileId}>`,
          mimeType: plan.lastFrame.mimeType,
        };
      }
      return {
        wireProfileId: ctx.config.relayProfile?.wireProfileId ?? 'custom-json-template',
        dialect: plan.dialect,
        mediaTransportMode: ctx.config.relayProfile?.mediaTransport.mode ?? 'inline-data-uri',
        method: 'POST',
        submitUrl,
        pollUrlTemplate,
        sanitizedHeaders: resolved.headers,
        body: {
          instances: [previewInstance],
          parameters: {
            aspectRatio: req.aspectRatio,
            durationSeconds: plan.resolvedDurationSec,
            ...(plan.resolvedGenerateAudio !== undefined
              ? { generateAudio: plan.resolvedGenerateAudio }
              : {}),
          },
        },
        warnings: plan.warnings,
      };
    },

    async submitTask(req, ctx) {
      const capabilities = resolveGeminiVertexVideoCapabilities(
        req.modelId,
        req.discoveredDescription,
      );
      const plan = compileVideoPromptPlan(
        req,
        capabilities,
        ctx.config.relayProfile?.promptDialectOverride,
      );
      const resolved = await resolveGeminiAuthAndEndpoint(ctx);

      if (isGeminiOmniVideoModel(req.modelId)) {
        return submitOmniVideoTask(req, plan, resolved, ctx);
      }

      const veoBaseUrl = resolveVeoBaseUrl(resolved, req.modelId);
      const instance: Record<string, unknown> = { prompt: plan.compiledPrompt };

      if (plan.firstFrame) {
        const raw = await ctx.mediaProcessor.readBase64(plan.firstFrame);
        instance['image'] = { bytesBase64Encoded: raw.base64, mimeType: raw.mimeType };
      }
      if (plan.lastFrame) {
        const rawLast = await ctx.mediaProcessor.readBase64(plan.lastFrame);
        instance['lastFrame'] = { bytesBase64Encoded: rawLast.base64, mimeType: rawLast.mimeType };
      }

      const res = await ctx.httpClient.request({
        url: buildModelEndpointUrl(
          veoBaseUrl,
          resolved.isVertex,
          req.modelId,
          'predictLongRunning',
        ),
        method: 'POST',
        headers: resolved.headers,
        body: JSON.stringify({
          instances: [instance],
          parameters: {
            aspectRatio: req.aspectRatio,
            durationSeconds: plan.resolvedDurationSec,
            ...(plan.resolvedGenerateAudio !== undefined
              ? { generateAudio: plan.resolvedGenerateAudio }
              : {}),
          },
        }),
        allowLocalService: ctx.config.isLocalService,
        signal: ctx.signal,
      });

      if (!res.ok) {
        const failure = extractHttpFailure(res);
        throw new ProviderError(failure.code, failure.message, { retryable: failure.retryable });
      }
      const json = safeParseJson<{ name?: string }>(res.bodyText, 'Veo 异步视频提交');
      if (!json.name) {
        throw new ProviderError('PROVIDER_UPSTREAM_ERROR', 'Veo 异步任务响应缺少 operation name。');
      }
      return {
        status: 'polling',
        externalTaskId: json.name,
        compiledPrompt: plan.compiledPrompt,
        warnings: plan.warnings,
      };
    },

    async pollTask(externalTaskId, ctx): Promise<VideoPollResult> {
      const resolved = await resolveGeminiAuthAndEndpoint(ctx);

      if (isOmniInteractionTaskId(externalTaskId)) {
        return pollOmniVideoTask(externalTaskId, resolved, ctx);
      }

      const veoModelId = extractVeoModelIdFromOperation(externalTaskId, ctx.config.defaultModel);
      const veoPollBaseUrl = resolveVeoPollBaseUrl(resolved, externalTaskId, veoModelId);

      const res = resolved.isVertex
        ? await ctx.httpClient.request({
            url: buildModelEndpointUrl(veoPollBaseUrl, true, veoModelId, 'fetchPredictOperation'),
            method: 'POST',
            headers: resolved.headers,
            body: JSON.stringify({ operationName: externalTaskId }),
            allowLocalService: ctx.config.isLocalService,
            signal: ctx.signal,
          })
        : await ctx.httpClient.request({
            url:
              externalTaskId.startsWith('http://') || externalTaskId.startsWith('https://')
                ? externalTaskId
                : joinBaseUrl(
                    resolved.baseUrl,
                    externalTaskId.startsWith('/') ? externalTaskId : `/v1beta/${externalTaskId}`,
                  ),
            method: 'GET',
            headers: resolved.headers,
            allowLocalService: ctx.config.isLocalService,
            signal: ctx.signal,
          });

      if (!res.ok) {
        const failure = extractHttpFailure(res);
        throw new ProviderError(failure.code, failure.message, { retryable: failure.retryable });
      }
      const json = safeParseJson<{
        done?: boolean;
        error?: { message?: string };
        response?: {
          videos?: Array<{ bytesBase64Encoded?: string; uri?: string; gcsUri?: string }>;
          generateVideoResponse?: {
            generatedSamples?: Array<{ video?: { uri?: string; bytesBase64Encoded?: string } }>;
          };
        };
      }>(res.bodyText, 'Veo 视频轮询');
      if (json.error) {
        return {
          status: 'failed',
          errorCode: 'PROVIDER_UPSTREAM_ERROR',
          errorMessage: json.error.message ?? 'Veo 视频生成失败。',
        };
      }
      if (!json.done) return { status: 'polling', progressPct: 50 };
      const artifact = extractVeoArtifact(json.response);
      if (!artifact) {
        return {
          status: 'failed',
          errorCode: 'PROVIDER_UPSTREAM_ERROR',
          errorMessage: 'Veo 任务已完成但响应缺少视频产物。',
        };
      }
      return { status: 'succeeded', progressPct: 100, ...artifact };
    },
  };
}
