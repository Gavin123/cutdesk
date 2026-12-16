import type { MediaTransportStrategy } from '@cutdesk/shared';
import { extractHttpFailure } from '../wire-profiles/extractor.js';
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

export { prepareMediaPayloadForUpload } from './transport-utils.js';

type PresignedPutStrategy = Extract<MediaTransportStrategy, { mode: 'presigned-put' }>;

const DEFAULT_CACHE_TTL_MS = 90 * 60 * 1000;
const DEFAULT_MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

const uploadCache = new BoundedTtlCache<ResolvedMediaTransport>(512);

/** 清空内存上传缓存（供单元测试隔离使用） */
export function clearPresignedUploadCache(): void {
  uploadCache.clear();
}

/** 从点分路径（如 data.upload_url）读取嵌套字符串字段 */
function readNestedField(obj: Record<string, unknown>, fieldPath: string): string | undefined {
  let cursor: unknown = obj;
  for (const seg of fieldPath.split('.')) {
    if (cursor === null || typeof cursor !== 'object' || Array.isArray(cursor)) {
      return undefined;
    }
    cursor = (cursor as Record<string, unknown>)[seg];
  }
  return typeof cursor === 'string' && cursor.trim().length > 0 ? cursor.trim() : undefined;
}

/** 策略 B：通用声明式预签名 PUT 直传（零商家域名硬编码 + 90 分钟有界缓存） */
export const presignedPutTransport: MediaTransportAdapter<PresignedPutStrategy> = {
  mode: 'presigned-put',
  async deliver(
    media: LocalMediaDescriptor,
    strategy: PresignedPutStrategy,
    ctx: MediaTransportContext,
  ): Promise<ResolvedMediaTransport> {
    const cacheKey = `presigned:${strategy.signUrlTemplate}:${media.sha256 ?? media.storageKey}:${media.mtimeMs ?? 0}`;
    const cached = uploadCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const maxBytes = strategy.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
    const payload = await prepareMediaPayloadForUpload(media, ctx, maxBytes);
    if (payload.byteSize > maxBytes) {
      throw new ProviderError(
        'VALIDATION_ERROR',
        `素材体积 (${payload.byteSize}B) 超出预签名上传上限 (${maxBytes}B)。`,
      );
    }

    const ext = extractSafeFileExtension(payload.mimeType);
    const filename = `${media.sha256 ?? media.mediaFileId}.${ext}`;
    const signUrl = strategy.signUrlTemplate
      .replace(/\{filename\}/g, encodeURIComponent(filename))
      .replace(/\{mimeType\}/g, encodeURIComponent(payload.mimeType))
      .replace(/\{sha256\}/g, encodeURIComponent(media.sha256 ?? media.mediaFileId))
      .replace(/\{byteSize\}/g, String(payload.byteSize));

    const signHeaders: Record<string, string> = {};
    if (strategy.authHeader && ctx.apiKey) {
      signHeaders[strategy.authHeader] =
        strategy.authHeader.toLowerCase() === 'authorization'
          ? `Bearer ${ctx.apiKey}`
          : ctx.apiKey;
    } else if (ctx.apiKey) {
      signHeaders['Authorization'] = `Bearer ${ctx.apiKey}`;
    }

    const signRes = await ctx.httpClient.request({
      url: signUrl,
      method: 'GET',
      headers: signHeaders,
      allowLocalService: ctx.allowLocalService,
      signal: ctx.signal,
    });
    if (!signRes.ok) {
      const failure = extractHttpFailure(signRes);
      throw new ProviderError(failure.code, `获取预签名上传地址失败：${failure.message}`, {
        retryable: failure.retryable,
      });
    }

    let signJson: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(signRes.bodyText);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('non-object');
      }
      signJson = parsed as Record<string, unknown>;
    } catch (_err) {
      throw new ProviderError('PROVIDER_UPSTREAM_ERROR', '预签名接口返回了非 JSON 响应，请检查签发地址。');
    }

    // 显式指定自定义字段名时严格 Fail-Fast，避免猜测其他字段掩盖契约配置错误
    const uploadField = strategy.uploadUrlField ?? 'upload_url';
    const viewField = strategy.viewUrlField ?? 'view_url';
    const uploadUrl = strategy.uploadUrlField
      ? readNestedField(signJson, strategy.uploadUrlField)
      : (readNestedField(signJson, 'upload_url') ??
        readNestedField(signJson, 'data.upload_url') ??
        readNestedField(signJson, 'putUrl'));
    const viewUrl = strategy.viewUrlField
      ? readNestedField(signJson, strategy.viewUrlField)
      : (readNestedField(signJson, 'view_url') ??
        readNestedField(signJson, 'data.view_url') ??
        readNestedField(signJson, 'url'));

    if (!uploadUrl || !viewUrl) {
      throw new ProviderError(
        'PROVIDER_UPSTREAM_ERROR',
        `预签名接口响应缺少上传地址 (${uploadField}) 或访问地址 (${viewField})。`,
      );
    }

    const putRes = await ctx.httpClient.request({
      url: uploadUrl,
      method: 'PUT',
      headers: { 'Content-Type': payload.mimeType },
      bodyBase64: payload.base64,
      allowLocalService: ctx.allowLocalService,
      signal: ctx.signal,
    });
    if (!putRes.ok) {
      const failure = extractHttpFailure(putRes);
      throw new ProviderError(failure.code, `预签名 PUT 直传素材失败：${failure.message}`, {
        retryable: failure.retryable,
      });
    }

    const delivered: ResolvedMediaTransport = {
      mediaFileId: media.mediaFileId,
      mediaKind: media.mediaKind,
      kind: 'remote_url',
      value: viewUrl,
      mimeType: payload.mimeType,
      byteSize: payload.byteSize,
    };
    uploadCache.set(cacheKey, delivered, DEFAULT_CACHE_TTL_MS);
    return delivered;
  },
};
