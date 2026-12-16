import crypto from 'node:crypto';
import { ProviderError, type S3StagingUploadPort, type SafeHttpClientPort } from '@cutdesk/providers';
import type { S3AddressingStyle } from '@cutdesk/shared';
import { eq } from 'drizzle-orm';
import type { CutDeskDb } from '../db/client.js';
import { systemSettings } from '../db/schema/foundation.js';
import { decryptSecret } from './crypto.js';

export const S3_BUCKETS_SETTING_KEY = 's3_staging_buckets';

export interface StoredS3StagingBucket {
  id: string;
  name: string;
  endpoint: string;
  bucket: string;
  region: string;
  addressingStyle?: S3AddressingStyle;
  accessKeyId: string;
  encryptedSecretAccessKey: string;
  publicBaseUrl: string;
  keyPrefix: string;
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

/** 对路径段执行 RFC 3986 规范编码（保留 / 分隔符） */
function encodeS3UriPath(rawPath: string): string {
  return rawPath
    .split('/')
    .map((seg) =>
      encodeURIComponent(seg).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`),
    )
    .join('/');
}

/** 纯 node:crypto 零外部依赖计算标准 AWS SigV4 PUT 请求头（兼容 R2 / OSS / COS / MinIO / S3） */
export function buildAwsSigV4PutHeaders(params: {
  endpointUrl: string;
  bucket: string;
  objectKey: string;
  region: string;
  addressingStyle?: S3AddressingStyle;
  accessKeyId: string;
  secretAccessKey: string;
  mimeType: string;
  payloadBytes: Buffer;
  now?: Date;
}): { uploadUrl: string; headers: Record<string, string> } {
  const now = params.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const service = 's3';
  const style: S3AddressingStyle = params.addressingStyle ?? 'path';

  const endpoint = new URL(params.endpointUrl);
  const rawBaseSegments = endpoint.pathname
    .split('/')
    .filter(Boolean)
    .map((seg) => {
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    });
  const encodedBasePath =
    rawBaseSegments.length > 0 ? `/${encodeS3UriPath(rawBaseSegments.join('/'))}` : '';
  const cleanKey = params.objectKey.replace(/^\/+/, '');
  const encodedKey = encodeS3UriPath(cleanKey);

  let host: string;
  let canonicalUri: string;
  if (style === 'virtual-hosted') {
    const lowerHost = endpoint.hostname.toLowerCase();
    const bucketPrefix = `${params.bucket.toLowerCase()}.`;
    const virtualHostname = lowerHost.startsWith(bucketPrefix)
      ? endpoint.hostname
      : `${params.bucket}.${endpoint.hostname}`;
    host = endpoint.port ? `${virtualHostname}:${endpoint.port}` : virtualHostname;
    canonicalUri = `${encodedBasePath}/${encodedKey}`;
  } else {
    host = endpoint.host;
    canonicalUri = `${encodedBasePath}/${encodeS3UriPath(params.bucket)}/${encodedKey}`;
  }

  // 直接复用同一份单次 RFC 3986 编码路径，彻底杜绝 new URL 二次 %25 编码导致签名失配
  const uploadUrl = `${endpoint.protocol}//${host}${canonicalUri}`;
  const payloadHash = sha256Hex(params.payloadBytes);

  const canonicalHeaders =
    `content-type:${params.mimeType}\n` +
    `host:${host}\n` +
    `x-amz-content-sha256:${payloadHash}\n` +
    `x-amz-date:${amzDate}\n`;
  const signedHeaders = 'content-type;host;x-amz-content-sha256;x-amz-date';

  const canonicalRequest = [
    'PUT',
    canonicalUri,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${params.region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, params.region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = hmacSha256(kSigning, stringToSign).toString('hex');

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return {
    uploadUrl,
    headers: {
      'Content-Type': params.mimeType,
      'x-amz-date': amzDate,
      'x-amz-content-sha256': payloadHash,
      Authorization: authorization,
    },
  };
}

/** 读取已持久化的全部 S3 临时桶加密配置 */
export function loadStoredS3Buckets(db: CutDeskDb): StoredS3StagingBucket[] {
  const row = db
    .select()
    .from(systemSettings)
    .where(eq(systemSettings.key, S3_BUCKETS_SETTING_KEY))
    .get();
  if (!row) return [];
  const parsed = JSON.parse(row.valueJson) as unknown;
  return Array.isArray(parsed) ? (parsed as StoredS3StagingBucket[]) : [];
}

/** 构造注入 @cutdesk/providers 的 S3 临时桶上传端口（全程经 safeFetch 防 SSRF） */
export function createS3StagingUploadPort(
  db: CutDeskDb,
  masterKey: Buffer,
  httpClient: SafeHttpClientPort,
): S3StagingUploadPort {
  return {
    async uploadObject(input) {
      const buckets = loadStoredS3Buckets(db);
      const profile = buckets.find((b) => b.id === input.bucketProfileId);
      if (!profile) {
        throw new ProviderError(
          'NOT_FOUND',
          `未找到 S3 临时中转桶配置 "${input.bucketProfileId}"，请先在设置中心配置。`,
        );
      }

      const secretAccessKey = decryptSecret(profile.encryptedSecretAccessKey, masterKey);
      const prefix = profile.keyPrefix.replace(/^\/+|\/+$/g, '');
      const fullKey = prefix ? `${prefix}/${input.objectKey}` : input.objectKey;
      const payloadBytes = Buffer.from(input.dataBase64, 'base64');

      const { uploadUrl, headers } = buildAwsSigV4PutHeaders({
        endpointUrl: profile.endpoint,
        bucket: profile.bucket,
        objectKey: fullKey,
        region: profile.region,
        addressingStyle: profile.addressingStyle ?? 'path',
        accessKeyId: profile.accessKeyId,
        secretAccessKey,
        mimeType: input.mimeType,
        payloadBytes,
      });

      const res = await httpClient.request({
        url: uploadUrl,
        method: 'PUT',
        headers,
        bodyBase64: input.dataBase64,
        allowLocalService: false,
        signal: input.signal,
      });

      if (!res.ok) {
        throw new ProviderError(
          'PROVIDER_UPSTREAM_ERROR',
          `上传素材至 S3 临时桶「${profile.name}」失败（HTTP ${res.status}）。`,
          { retryable: res.status >= 500 },
        );
      }

      const publicBase = profile.publicBaseUrl.replace(/\/+$/, '');
      return { publicUrl: `${publicBase}/${encodeS3UriPath(fullKey)}` };
    },
  };
}
