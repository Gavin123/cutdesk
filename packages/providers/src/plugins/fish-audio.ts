import { estimateProviderCost } from '../pricing/cost-estimator.js';
import { ProviderError } from '../transports/ports.js';
import type {
  CutDeskProviderPlugin,
  DiscoveredModelSpec,
  ProviderContext,
  TtsVoiceItem,
  TtsVoiceSearchQuery,
} from '../types.js';
import { extractHttpFailure } from '../wire-profiles/extractor.js';
import { joinBaseUrl } from '../wire-profiles/openai-videos-v1.js';

const DEFAULT_FISH_AUDIO_BASE = 'https://api.fish.audio';

function getBaseUrl(ctx: ProviderContext): string {
  const raw = (ctx.config.baseUrl?.trim() || DEFAULT_FISH_AUDIO_BASE).replace(/\/+$/, '');
  return raw.replace(/\/v1\/tts$/i, '').replace(/\/tts$/i, '').replace(/\/v1$/i, '');
}

function buildHeaders(ctx: ProviderContext, contentType?: string): Record<string, string> {
  const headers: Record<string, string> = {};
  if (contentType) headers['Content-Type'] = contentType;
  if (ctx.config.apiKey) headers['Authorization'] = `Bearer ${ctx.config.apiKey}`;
  return headers;
}

function safeParseJson<T>(bodyText: string, scene: string): T {
  try {
    return JSON.parse(bodyText) as T;
  } catch {
    throw new ProviderError(
      'PROVIDER_UPSTREAM_ERROR',
      `${scene}返回了非 JSON 响应：${bodyText.slice(0, 160)}`,
    );
  }
}

function buildModelQueryString(query?: TtsVoiceSearchQuery): string {
  const pageSize = Math.min(50, Math.max(1, Math.floor(query?.pageSize ?? 24)));
  const pageNumber = Math.max(1, Math.floor(query?.page ?? 1));
  const pairs: Array<[string, string]> = [
    ['page_size', String(pageSize)],
    ['page_number', String(pageNumber)],
    ['sort_by', 'task_count'],
  ];

  const keyword = query?.keyword?.trim();
  if (keyword) pairs.push(['title', keyword]);

  const tag = query?.tag?.trim();
  if (tag) pairs.push(['tag', tag]);

  const lang = query?.language?.trim();
  if (lang && lang.toLowerCase() !== 'all') pairs.push(['language', lang]);

  if (query?.selfOnly) pairs.push(['self_only', 'true']);

  return pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
}

interface FishAudioModelRaw {
  _id?: string;
  id?: string;
  title?: string;
  description?: string;
  tags?: unknown[];
  languages?: string[];
  author?: { nickname?: string };
  task_count?: number;
  samples?: Array<{ audio?: string }>;
}

/**
 * Fish Audio 一等 TTS 角色配音插件（纯 TS DI，经 SafeHttpClientPort 出站）：
 * 支持动态拉取账号克隆/公共音色列表（/model）与高表现力中英配音合成（/v1/tts）。
 */
export function createFishAudioPlugin(): CutDeskProviderPlugin {
  return {
    id: 'fish-audio',
    displayName: 'Fish Audio（角色配音 / 音色克隆）',
    supportedModalities: ['tts'],
    authSchema: [
      {
        key: 'baseUrl',
        label: 'API Base URL',
        required: false,
        secret: false,
        placeholder: DEFAULT_FISH_AUDIO_BASE,
      },
      { key: 'apiKey', label: 'Fish Audio API Key', required: true, secret: true, placeholder: 'fa_...' },
    ],

    async probeConnection(ctx) {
      const started = Date.now();
      if (!ctx.config.apiKey) {
        return {
          ok: false,
          latencyMs: 1,
          message: '请先填写 Fish Audio API Key。',
          errorCode: 'UNAUTHORIZED',
        };
      }
      const res = await ctx.httpClient.request({
        url: joinBaseUrl(getBaseUrl(ctx), '/model?page_size=5'),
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
      let json: { items?: unknown[]; total?: number };
      try {
        json = safeParseJson<{ items?: unknown[]; total?: number }>(res.bodyText, 'Fish Audio 连通探测');
      } catch (err) {
        return {
          ok: false,
          latencyMs,
          message: err instanceof Error ? err.message : 'Fish Audio 返回非预期格式响应',
          errorCode: 'PROVIDER_UPSTREAM_ERROR',
        };
      }
      const count = typeof json.total === 'number' ? json.total : (json.items?.length ?? 0);
      return {
        ok: true,
        latencyMs,
        message: `Fish Audio 连通正常，探测到 ${count} 个可用音色模型。`,
        modelCount: count,
      };
    },

    async discoverModels(): Promise<DiscoveredModelSpec[]> {
      return [
        { modelId: 'speech-1.6', displayName: 'Fish Speech 1.6（推荐）', modality: 'tts' },
        { modelId: 'speech-1.5', displayName: 'Fish Speech 1.5', modality: 'tts' },
        { modelId: 's1', displayName: 'OpenAudio S1（高情感）', modality: 'tts' },
      ];
    },

    tts: {
      async listVoices(ctx, query): Promise<TtsVoiceItem[]> {
        const qs = buildModelQueryString(query);
        const res = await ctx.httpClient.request({
          url: joinBaseUrl(getBaseUrl(ctx), `/model?${qs}`),
          method: 'GET',
          headers: buildHeaders(ctx),
          allowLocalService: ctx.config.isLocalService,
          signal: ctx.signal,
        });
        if (!res.ok) {
          const failure = extractHttpFailure(res);
          throw new ProviderError(failure.code, `拉取 Fish Audio 音色列表失败：${failure.message}`, {
            retryable: failure.retryable,
          });
        }
        const json = safeParseJson<{ items?: FishAudioModelRaw[] }>(res.bodyText, 'Fish Audio 音色列表');
        return (json.items ?? [])
          .filter((item) => Boolean(item._id ?? item.id))
          .map((item) => {
            const voiceId = (item._id ?? item.id)!;
            const tags = Array.isArray(item.tags)
              ? item.tags
                  .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
                  .map((t) => t.trim())
                  .slice(0, 6)
              : [];
            const description = item.description?.trim().slice(0, 120) || undefined;
            const authorName = item.author?.nickname?.trim() || undefined;
            const previewUrl = item.samples?.[0]?.audio?.trim() || undefined;
            return {
              voiceId,
              name: item.title?.trim() || voiceId,
              language: item.languages?.[0],
              ...(previewUrl ? { previewUrl } : {}),
              ...(tags.length > 0 ? { tags } : {}),
              ...(description ? { description } : {}),
              ...(authorName ? { authorName } : {}),
              ...(typeof item.task_count === 'number' && Number.isFinite(item.task_count)
                ? { taskCount: item.task_count }
                : {}),
            };
          });
      },

      async synthesize(req, ctx) {
        const format = req.format === 'wav' ? 'wav' : 'mp3';
        const style = req.stylePrompt?.trim();
        const text = style ? `[${style}] ${req.text}` : req.text;
        const res = await ctx.httpClient.request({
          url: joinBaseUrl(getBaseUrl(ctx), '/v1/tts'),
          method: 'POST',
          headers: {
            ...buildHeaders(ctx, 'application/json'),
            ...(req.modelId ? { model: req.modelId } : {}),
          },
          body: JSON.stringify({
            text,
            reference_id: req.voiceId,
            format,
            prosody: req.speed ? { speed: req.speed } : undefined,
          }),
          allowLocalService: ctx.config.isLocalService,
          signal: ctx.signal,
        });

        if (!res.ok) {
          const failure = extractHttpFailure(res);
          throw new ProviderError(failure.code, `Fish Audio 配音合成失败：${failure.message}`, {
            retryable: failure.retryable,
          });
        }
        if (!res.bodyBase64) {
          throw new ProviderError('PROVIDER_UPSTREAM_ERROR', 'Fish Audio 未返回音频二进制载荷。');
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
