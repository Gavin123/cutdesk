import type { MediaTransportStrategy } from '@cutdesk/shared';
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

type S3StagingStrategy = Extract<MediaTransportStrategy, { mode: 's3-compatible-staging' }>;

const DEFAULT_CACHE_TTL_MS = 90 * 60 * 1000;
const MAX_S3_STAGING_BYTES = 50 * 1024 * 1024;

const s3Cache = new BoundedTtlCache<ResolvedMediaTransport>(512);

/** 清空 S3 临时桶上传缓存（传入 bucketProfileId 时仅失效该桶关联条目） */
export function clearS3StagingCache(bucketProfileId?: string): void {
  if (bucketProfileId) {
    s3Cache.clearByPrefix(`s3:${bucketProfileId}:`);
    return;
  }
  s3Cache.clear();
}

/** 策略 D：经用户自配 S3 / Cloudflare R2 / 阿里云 OSS / 腾讯云 COS 临时桶直传生成公网 HTTPS URL */
export const s3StagingTransport: MediaTransportAdapter<S3StagingStrategy> = {
  mode: 's3-compatible-staging',
  async deliver(
    media: LocalMediaDescriptor,
    strategy: S3StagingStrategy,
    ctx: MediaTransportContext,
  ): Promise<ResolvedMediaTransport> {
    if (!ctx.s3Staging) {
      throw new ProviderError(
        'VALIDATION_ERROR',
        `尚未配置或注入 S3 临时桶上传端口，无法使用桶配置 "${strategy.bucketProfileId}"。`,
      );
    }

    const cacheKey = `s3:${strategy.bucketProfileId}:${media.sha256 ?? media.storageKey}:${media.mtimeMs ?? 0}`;
    const cached = s3Cache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const payload = await prepareMediaPayloadForUpload(media, ctx, MAX_S3_STAGING_BYTES);
    if (payload.byteSize > MAX_S3_STAGING_BYTES) {
      throw new ProviderError(
        'VALIDATION_ERROR',
        `素材体积 (${payload.byteSize}B) 超出 S3 临时桶单文件上限 (${MAX_S3_STAGING_BYTES}B)。`,
      );
    }

    const ext = extractSafeFileExtension(payload.mimeType);
    const hashPart = media.sha256 ?? media.mediaFileId;
    const objectKey = `${hashPart.slice(0, 2)}/${hashPart}.${ext}`;

    const uploaded = await ctx.s3Staging.uploadObject({
      bucketProfileId: strategy.bucketProfileId,
      objectKey,
      mimeType: payload.mimeType,
      dataBase64: payload.base64,
      signal: ctx.signal,
    });

    const delivered: ResolvedMediaTransport = {
      mediaFileId: media.mediaFileId,
      mediaKind: media.mediaKind,
      kind: 'remote_url',
      value: uploaded.publicUrl,
      mimeType: payload.mimeType,
      byteSize: payload.byteSize,
    };
    s3Cache.set(cacheKey, delivered, DEFAULT_CACHE_TTL_MS);
    return delivered;
  },
};
