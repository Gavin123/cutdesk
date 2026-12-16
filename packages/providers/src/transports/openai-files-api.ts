import type { MediaTransportStrategy } from '@cutdesk/shared';
import { extractHttpFailure } from '../wire-profiles/extractor.js';
import { joinBaseUrl } from '../wire-profiles/openai-videos-v1.js';
import {
  ProviderError,
  type LocalMediaDescriptor,
  type MediaTransportAdapter,
  type MediaTransportContext,
  type ResolvedMediaTransport,
} from './ports.js';
import {
  BoundedTtlCache,
  extractSafeFileExtension,
  prepareMediaPayloadForUpload,
} from './transport-utils.js';

type OpenAiFilesStrategy = Extract<MediaTransportStrategy, { mode: 'openai-files-api' }>;

const DEFAULT_CACHE_TTL_MS = 90 * 60 * 1000;
const MAX_FILES_API_BYTES = 25 * 1024 * 1024;

const filesApiCache = new BoundedTtlCache<ResolvedMediaTransport>(512);

/** 清空 /v1/files 上传内存缓存 */
export function clearOpenAiFilesCache(): void {
  filesApiCache.clear();
}

/** 策略 C：先调 POST /v1/files Multipart 上传换取公网 URL 或 file_id（附 90 分钟有界缓存） */
export const openaiFilesApiTransport: MediaTransportAdapter<OpenAiFilesStrategy> = {
  mode: 'openai-files-api',
  async deliver(
    media: LocalMediaDescriptor,
    strategy: OpenAiFilesStrategy,
    ctx: MediaTransportContext,
  ): Promise<ResolvedMediaTransport> {
    if (!ctx.baseUrl) {
      throw new ProviderError('VALIDATION_ERROR', 'openai-files-api 投递策略需要渠道配置 baseUrl。');
    }

    const filesPath = strategy.filesPath ?? '/v1/files';
    const uploadUrl = joinBaseUrl(ctx.baseUrl, filesPath);
    const cacheKey = `files:${uploadUrl}:${media.sha256 ?? media.storageKey}:${media.mtimeMs ?? 0}`;
    const cached = filesApiCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const payload = await prepareMediaPayloadForUpload(media, ctx, MAX_FILES_API_BYTES);
    if (payload.byteSize > MAX_FILES_API_BYTES) {
      throw new ProviderError(
        'VALIDATION_ERROR',
        `素材体积 (${payload.byteSize}B) 超出 /v1/files 单文件上传上限 (${MAX_FILES_API_BYTES}B)，请改用 s3-compatible-staging 投递策略。`,
      );
    }

    const ext = extractSafeFileExtension(payload.mimeType);
    const filename = `${media.sha256 ?? media.mediaFileId}.${ext}`;

    const headers: Record<string, string> = {};
    if (ctx.apiKey) {
      headers['Authorization'] = `Bearer ${ctx.apiKey}`;
    }

    const res = await ctx.httpClient.request({
      url: uploadUrl,
      method: 'POST',
      headers,
      multipart: [
        { kind: 'text', name: 'purpose', value: 'assistants' },
        {
          kind: 'file',
          name: 'file',
          filename,
          mimeType: payload.mimeType,
          dataBase64: payload.base64,
        },
      ],
      allowLocalService: ctx.allowLocalService,
      signal: ctx.signal,
    });

    if (!res.ok) {
      const failure = extractHttpFailure(res);
      throw new ProviderError(failure.code, `/v1/files 上传素材失败：${failure.message}`, {
        retryable: failure.retryable,
      });
    }

    let json: { id?: string; url?: string; data?: { id?: string; url?: string } };
    try {
      const parsed: unknown = JSON.parse(res.bodyText);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('non-object');
      }
      json = parsed as { id?: string; url?: string; data?: { id?: string; url?: string } };
    } catch (_err) {
      throw new ProviderError(
        'PROVIDER_UPSTREAM_ERROR',
        '/v1/files 返回了非 JSON 响应，请检查网关文件路径配置。',
      );
    }
    const remoteUrl = json.url ?? json.data?.url;
    const fileId = json.id ?? json.data?.id;
    if (!remoteUrl && !fileId) {
      throw new ProviderError('PROVIDER_UPSTREAM_ERROR', '/v1/files 响应中缺少 url 与 file_id。');
    }

    const delivered: ResolvedMediaTransport = {
      mediaFileId: media.mediaFileId,
      mediaKind: media.mediaKind,
      kind: remoteUrl ? 'remote_url' : 'file_id',
      value: remoteUrl ?? fileId!,
      mimeType: payload.mimeType,
      byteSize: payload.byteSize,
    };
    filesApiCache.set(cacheKey, delivered, DEFAULT_CACHE_TTL_MS);
    return delivered;
  },
};
