import type { VideoModelCapabilities } from '@cutdesk/shared';
import { resolveVideoCapabilities } from '../capabilities/resolver.js';
import { compileVideoPromptPlan } from '../dialects/prompt-compiler.js';
import { compileImageStylePrompt } from '../dialects/style-splitter.js';
import { estimateProviderCost } from '../pricing/cost-estimator.js';
import { ProviderError, type SafeHttpResponse } from '../transports/ports.js';
import type { CanonicalVideoRequest, CutDeskProviderPlugin, DiscoveredModelSpec, ProviderContext, VideoPollResult } from '../types.js';
import { extractHttpFailure, normalizeUpstreamTaskStatus, unwrapNestedErrorMessage } from '../wire-profiles/extractor.js';
import { joinBaseUrl } from '../wire-profiles/openai-videos-v1.js';

export const DEFAULT_GROK_API_BASE = 'https://api.x.ai/v1';
const MAX_EDIT_REFS = 5;
const EDIT_OPT = { maxDimensionPx: 1536, maxBytes: 1024 * 1024, quality: 88 };

/** Grok Imagine Video 能力基线（1-15s 时长、首帧图生视频与原生音频） */
const GROK_VIDEO_CAPABILITIES: VideoModelCapabilities = {
  family: 'grok-imagine-video',
  mode: 'frame_i2v',
  duration: { kind: 'range', minSec: 1, maxSec: 15, defaultSec: 5 },
  resolutions: ['480p', '720p'],
  aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4'],
  maxRefImages: 0,
  supportsFirstFrame: true,
  supportsLastFrame: false,
  disallowFirstFrameWithRefImages: false,
  supportsRefAudio: false,
  supportsRefVideo: false,
  supportsNativeAudio: true,
  defaultDialect: 'pure-frame-i2v',
  maxPromptChars: 1000,
};

/** SuperGrok 旗舰推荐模型（与 /v1/models 实时结果去重合并） */
const GROK_RECOMMENDED_MODELS: readonly DiscoveredModelSpec[] = [
  { modelId: 'grok-4.7', displayName: 'Grok 4.7（SuperGrok 旗舰文本）', modality: 'text' },
  { modelId: 'grok-4.6', displayName: 'Grok 4.6（SuperGrok 推理文本）', modality: 'text' },
  { modelId: 'grok-4.5', displayName: 'Grok 4.5（SuperGrok 通用文本）', modality: 'text' },
  { modelId: 'grok-imagine-image-2.0', displayName: 'Grok Imagine Image 2.0', modality: 'image' },
  { modelId: 'grok-imagine-image', displayName: 'Grok Imagine Image', modality: 'image' },
  { modelId: 'grok-imagine-video-1.5', displayName: 'Grok Imagine Video 1.5', modality: 'video', resolvedVideoCapabilities: GROK_VIDEO_CAPABILITIES },
  { modelId: 'grok-imagine-video-1.5-lite', displayName: 'Grok Imagine Video 1.5 Lite', modality: 'video', resolvedVideoCapabilities: GROK_VIDEO_CAPABILITIES },
  { modelId: 'grok-imagine-video', displayName: 'Grok Imagine Video', modality: 'video', resolvedVideoCapabilities: GROK_VIDEO_CAPABILITIES },
];

const readStr = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;

const resolveGrokBaseUrl = (ctx: ProviderContext): string =>
  (ctx.config.baseUrl?.trim() || DEFAULT_GROK_API_BASE).replace(/\/+$/, '');

function classifyGrokModality(modelId: string): 'text' | 'image' | 'video' | null {
  const lower = modelId.trim().toLowerCase();
  if (!lower) return null;
  if (lower.includes('video')) return 'video';
  if (lower.includes('image') || lower.includes('imagine')) return 'image';
  if (/^grok/.test(lower) && !/(embed|audio|tts|whisper|moderation)/.test(lower)) return 'text';
  return null;
}

function parseJsonObject(bodyText: string, status: number): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    throw new ProviderError('PROVIDER_UPSTREAM_ERROR', `Grok 接口返回非预期 JSON 结构（HTTP ${status}）。`);
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    const failure = extractHttpFailure({ status, ok: false, headers: {}, bodyText });
    throw new ProviderError(failure.code, failure.message, { retryable: failure.retryable });
  }
}

const GROK_RETRYABLE_AUTH_403_RE = /unauthenticated:bad-credentials|access token could not be validated|token.*expired/i;
const GROK_MISSING_SCOPE_403_RE = /missing required scope|api:access/i;

function throwHttpFailure(res: SafeHttpResponse): never {
  if (res.status === 403 && GROK_MISSING_SCOPE_403_RE.test(res.bodyText)) {
    throw new ProviderError(
      'PROVIDER_AUTH_FAILED',
      'SuperGrok 授权令牌缺少 api:access 权限（HTTP 403），请在设置中心清除并重新完成设备码授权，或一键导入本机 ~/.grok/auth.json。',
    );
  }
  const failure = extractHttpFailure(res);
  throw new ProviderError(failure.code, failure.message, { retryable: failure.retryable });
}

/** 经 DI 端口取 OAuth Bearer Token，遇 401 或 xAI 403 令牌失效强制续期重试一次 */
async function sendGrokRequest(
  ctx: ProviderContext,
  req: { path: string; method: 'GET' | 'POST'; body?: string; timeoutMs?: number },
): Promise<{ res: SafeHttpResponse; email?: string }> {
  if (!ctx.grokAuthProvider) {
    throw new ProviderError('PROVIDER_AUTH_FAILED', '当前执行上下文未注入 grokAuthProvider，无法获取 Grok Build OAuth 令牌。');
  }
  const url = joinBaseUrl(resolveGrokBaseUrl(ctx), req.path);
  const runOnce = async (forceRefresh: boolean) => {
    const tokenRes = await ctx.grokAuthProvider!.getAccessToken(ctx.config.apiKey, { forceRefresh });
    const accessToken = tokenRes.accessToken.trim();
    if (!accessToken) throw new ProviderError('PROVIDER_AUTH_FAILED', 'Grok Build OAuth 返回了空访问令牌。');
    const headers: Record<string, string> = { Authorization: `Bearer ${accessToken}` };
    if (req.body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await ctx.httpClient.request({
      url, method: req.method, headers, body: req.body,
      ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
      allowLocalService: ctx.config.isLocalService, signal: ctx.signal,
    });
    return { res, email: tokenRes.email };
  };
  const first = await runOnce(false);
  const shouldRefresh =
    first.res.status === 401 ||
    (first.res.status === 403 && GROK_RETRYABLE_AUTH_403_RE.test(first.res.bodyText));
  return shouldRefresh ? runOnce(true) : first;
}

function compileGrokVideo(req: CanonicalVideoRequest, ctx: ProviderContext) {
  const capabilities = resolveVideoCapabilities({
    modelId: req.modelId,
    discoveredDescription: req.discoveredDescription,
    channelOverrides: { ...GROK_VIDEO_CAPABILITIES, ...(ctx.config.relayProfile?.capabilityOverrides ?? {}) },
  });
  const plan = compileVideoPromptPlan(req, capabilities, ctx.config.relayProfile?.promptDialectOverride);
  const duration = Math.max(1, Math.min(15, Math.round(plan.resolvedDurationSec)));
  const resolution = req.resolution ?? capabilities.resolutions[capabilities.resolutions.length - 1] ?? '720p';
  return { plan, duration, resolution };
}

function extractGrokVideoUrl(json: Record<string, unknown>): string | undefined {
  const videoObj = json['video'] as { url?: unknown } | undefined;
  return readStr(videoObj?.url) ?? readStr(json['url']);
}

/** Grok Build（xAI SuperGrok OAuth 订阅）三模态声明式插件（纯 TS，零 node:*） */
export const grokBuildPlugin: CutDeskProviderPlugin = {
  id: 'grok-build',
  displayName: 'Grok Build（SuperGrok OAuth 订阅）',
  supportedModalities: ['text', 'image', 'video'] as const,
  authSchema: [],

  async probeConnection(ctx) {
    const started = Date.now();
    try {
      const { res, email } = await sendGrokRequest(ctx, { path: '/v1/models', method: 'GET' });
      const latencyMs = Math.max(1, Date.now() - started);
      if (!res.ok) {
        const failure = extractHttpFailure(res);
        return { ok: false, latencyMs, message: failure.message, errorCode: failure.code };
      }
      const body = parseJsonObject(res.bodyText, res.status);
      const count = Array.isArray(body['data']) ? body['data'].length : 0;
      return { ok: true, latencyMs, message: `Grok Build 订阅连通正常${email ? `（${email}）` : ''}，发现 ${count} 个可用模型。`, modelCount: count };
    } catch (err) {
      return {
        ok: false, latencyMs: Math.max(1, Date.now() - started),
        message: err instanceof Error ? err.message : 'Grok Build 连通探活失败。',
        errorCode: err instanceof ProviderError ? err.code : 'PROVIDER_AUTH_FAILED',
      };
    }
  },

  async discoverModels(ctx): Promise<DiscoveredModelSpec[]> {
    const merged = new Map<string, DiscoveredModelSpec>();
    for (const rec of GROK_RECOMMENDED_MODELS) merged.set(rec.modelId, { ...rec });

    const { res } = await sendGrokRequest(ctx, { path: '/v1/models', method: 'GET' });
    if (!res.ok) throwHttpFailure(res);
    const body = parseJsonObject(res.bodyText, res.status);
    const items = Array.isArray(body['data']) ? (body['data'] as Array<{ id?: unknown; description?: unknown }>) : [];

    for (const item of items) {
      const modelId = readStr(item.id);
      if (!modelId) continue;
      const modality = classifyGrokModality(modelId);
      if (!modality) continue;
      const description = readStr(item.description);
      const existing = merged.get(modelId);
      if (existing) {
        if (description && !existing.description) merged.set(modelId, { ...existing, description });
        continue;
      }
      merged.set(modelId, {
        modelId,
        displayName: modelId,
        modality,
        ...(description ? { description } : {}),
        ...(modality === 'video' ? { resolvedVideoCapabilities: GROK_VIDEO_CAPABILITIES } : {}),
      });
    }
    return Array.from(merged.values());
  },

  text: {
    async generateText(req, ctx) {
      const messages = [
        ...(req.systemPrompt ? [{ role: 'system', content: req.systemPrompt }] : []),
        { role: 'user', content: req.userPrompt },
      ];
      const payload: Record<string, unknown> = {
        model: req.modelId,
        messages,
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
        ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {}),
      };
      const { res } = await sendGrokRequest(ctx, { path: '/v1/chat/completions', method: 'POST', body: JSON.stringify(payload) });
      if (!res.ok) throwHttpFailure(res);
      const json = parseJsonObject(res.bodyText, res.status);
      const first = (Array.isArray(json['choices']) ? json['choices'][0] : undefined) as { message?: { content?: unknown } } | undefined;
      if (typeof first?.message?.content !== 'string') {
        throw new ProviderError('PROVIDER_UPSTREAM_ERROR', 'Grok 文本响应缺少 choices[0].message.content。');
      }
      const usage = json['usage'] as { prompt_tokens?: number; completion_tokens?: number } | undefined;
      return { text: first.message.content, inputTokens: usage?.prompt_tokens, outputTokens: usage?.completion_tokens };
    },
  },

  image: {
    async generateImage(req, ctx) {
      const styled = compileImageStylePrompt({
        basePrompt: req.prompt,
        visualStylePreset: req.visualStylePreset,
        negativePrompt: req.negativePrompt,
      });
      const basePrompt = styled.negativePrompt
        ? `${styled.prompt}\n避免出现：${styled.negativePrompt}`
        : styled.prompt;
      const orderedInputs = req.sourceImage
        ? [
            req.sourceImage,
            ...(req.referenceImages ?? []).filter((r) => r.mediaFileId !== req.sourceImage!.mediaFileId),
          ]
        : (req.referenceImages ?? []);
      const refs = orderedInputs.slice(0, MAX_EDIT_REFS);
      const isEdit = refs.length > 0;
      const finalPrompt =
        req.sourceImage && req.maskImage
          ? `基于原图进行局部精细编辑，除要求修改的局部区域外其余画面严格保持原样不变。${basePrompt}`
          : req.sourceImage
            ? `基于第 1 张原图二次编辑，保持主体五官、构图与画风一致，仅按以下要求修改：${basePrompt}`
            : basePrompt;
      const payload: Record<string, unknown> = {
        model: req.modelId,
        prompt: finalPrompt,
        aspect_ratio: req.aspectRatio,
        response_format: 'b64_json',
      };
      if (isEdit) {
        const dataUris: string[] = [];
        for (const ref of refs) {
          const opt = await ctx.mediaProcessor.optimizeImage(ref, EDIT_OPT);
          dataUris.push(`data:${opt.mimeType};base64,${opt.base64}`);
        }
        if (dataUris.length === 1) payload['image'] = { url: dataUris[0], type: 'image_url' };
        else payload['images'] = dataUris.map((url) => ({ url, type: 'image_url' }));
      }
      const { res } = await sendGrokRequest(ctx, {
        path: isEdit ? '/v1/images/edits' : '/v1/images/generations',
        method: 'POST',
        body: JSON.stringify(payload),
        // 带垫图编辑与批量并发出图耗时常在 30~90s，避免被 30s 默认出站超时误砍
        timeoutMs: 120_000,
      });
      if (!res.ok) throwHttpFailure(res);
      const json = parseJsonObject(res.bodyText, res.status);
      const first = (Array.isArray(json['data']) ? json['data'][0] : undefined) as { url?: unknown; b64_json?: unknown } | undefined;
      const imageUrl = readStr(first?.url);
      const imageBase64 = readStr(first?.b64_json);
      if (!imageUrl && !imageBase64) {
        throw new ProviderError('PROVIDER_UPSTREAM_ERROR', 'Grok 生图响应缺少有效的 url 或 b64_json 字段。');
      }
      return { ...(imageUrl ? { imageUrl } : {}), ...(imageBase64 ? { imageBase64 } : {}), mimeType: 'image/png', compiledPrompt: styled.prompt };
    },
  },

  video: {
    async dryRunRequest(req, ctx) {
      const baseUrl = resolveGrokBaseUrl(ctx);
      const { plan, duration, resolution } = compileGrokVideo(req, ctx);
      const body: Record<string, unknown> = {
        model: req.modelId,
        prompt: plan.compiledPrompt,
        duration,
        aspect_ratio: req.aspectRatio,
        resolution,
        ...(plan.firstFrame ? { image: { url: `data:${plan.firstFrame.mimeType};base64,<dry-run:${plan.firstFrame.mediaFileId}:${plan.firstFrame.byteSize}B>` } } : {}),
        ...(req.generateAudio === false ? { generate_audio: false } : {}),
      };
      return {
        wireProfileId: ctx.config.relayProfile?.wireProfileId ?? 'custom-json-template',
        dialect: plan.dialect,
        mediaTransportMode: 'inline-data-uri',
        method: 'POST',
        submitUrl: joinBaseUrl(baseUrl, '/v1/videos/generations'),
        pollUrlTemplate: joinBaseUrl(baseUrl, '/v1/videos/{requestId}'),
        sanitizedHeaders: { 'Content-Type': 'application/json', Authorization: 'Bearer <SuperGrok OAuth [REDACTED]>' },
        body,
        warnings: plan.warnings,
      };
    },

    async submitTask(req, ctx) {
      const { plan, duration, resolution } = compileGrokVideo(req, ctx);
      const body: Record<string, unknown> = {
        model: req.modelId,
        prompt: plan.compiledPrompt,
        duration,
        aspect_ratio: req.aspectRatio,
        resolution,
        ...(req.generateAudio === false ? { generate_audio: false } : {}),
      };
      if (plan.firstFrame) {
        const opt = await ctx.mediaProcessor.optimizeImage(plan.firstFrame, EDIT_OPT);
        body['image'] = { url: `data:${opt.mimeType};base64,${opt.base64}` };
      }
      const { res } = await sendGrokRequest(ctx, {
        path: '/v1/videos/generations',
        method: 'POST',
        body: JSON.stringify(body),
        timeoutMs: 60_000,
      });
      if (!res.ok) throwHttpFailure(res);
      const json = parseJsonObject(res.bodyText, res.status);
      const directUrl = extractGrokVideoUrl(json);
      if (directUrl) {
        return { status: 'succeeded', videoUrl: directUrl, compiledPrompt: plan.compiledPrompt, warnings: plan.warnings };
      }
      const requestId = readStr(json['request_id']) ?? readStr(json['id']);
      if (!requestId) throw new ProviderError('PROVIDER_UPSTREAM_ERROR', 'Grok 视频提交响应缺少 request_id。');
      return { status: 'polling', externalTaskId: requestId, compiledPrompt: plan.compiledPrompt, warnings: plan.warnings };
    },

    async pollTask(externalTaskId, ctx): Promise<VideoPollResult> {
      const { res } = await sendGrokRequest(ctx, { path: `/v1/videos/${encodeURIComponent(externalTaskId)}`, method: 'GET' });
      if (!res.ok) throwHttpFailure(res);
      const json = parseJsonObject(res.bodyText, res.status);
      const videoUrl = extractGrokVideoUrl(json);
      if (videoUrl) return { status: 'succeeded', progressPct: 100, videoUrl };

      const videoObj = json['video'] as { respect_moderation?: unknown } | undefined;
      const normalized = normalizeUpstreamTaskStatus(json['status']);
      if (normalized === 'failed' || json['error'] !== undefined) {
        return { status: 'failed', errorCode: 'PROVIDER_UPSTREAM_ERROR', errorMessage: unwrapNestedErrorMessage(json) || 'Grok 视频生成任务失败。' };
      }
      if (normalized === 'succeeded') {
        const msg = videoObj?.respect_moderation === false ? 'Grok 视频生成触发内容安全审核被拦截。' : 'Grok 视频任务已完成但未返回视频地址。';
        return { status: 'failed', errorCode: 'PROVIDER_UPSTREAM_ERROR', errorMessage: msg };
      }
      const rawPct = typeof json['progress'] === 'number' ? json['progress'] : undefined;
      const progressPct = rawPct !== undefined ? Math.max(0, Math.min(100, Math.round(rawPct > 0 && rawPct < 1 ? rawPct * 100 : rawPct))) : undefined;
      return { status: normalized, ...(progressPct !== undefined ? { progressPct } : {}) };
    },
  },

  estimateCost(req, pricing) {
    return estimateProviderCost(req, pricing);
  },
};

export function createGrokBuildPlugin(): CutDeskProviderPlugin {
  return grokBuildPlugin;
}
