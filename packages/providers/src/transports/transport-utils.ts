import type {
  LocalMediaDescriptor,
  MediaTransportContext,
  OptimizedMediaPayload,
} from './ports.js';

const DEFAULT_IMAGE_THRESHOLD_BYTES = 512 * 1024;

const MIME_EXT_MAP: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
};

/** 从可能携带参数的 MIME 字符串提取安全文件扩展名（清洗 ; charset=... 与 +xml 等后缀） */
export function extractSafeFileExtension(mimeType: string): string {
  const baseMime = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (baseMime in MIME_EXT_MAP) {
    return MIME_EXT_MAP[baseMime]!;
  }
  const subType = baseMime.split('/')[1] ?? '';
  const primary = subType.split('+')[0]?.replace(/[^a-z0-9]/g, '') ?? '';
  return primary.length > 0 ? primary : 'bin';
}

/** 按策略前置压缩并读取待上传媒体载荷 */
export async function prepareMediaPayloadForUpload(
  media: LocalMediaDescriptor,
  ctx: MediaTransportContext,
  maxBytes: number,
): Promise<OptimizedMediaPayload> {
  if (media.mediaKind === 'image' && media.byteSize > DEFAULT_IMAGE_THRESHOLD_BYTES) {
    return ctx.mediaProcessor.optimizeImage(media, {
      maxDimensionPx: 1920,
      maxBytes: DEFAULT_IMAGE_THRESHOLD_BYTES,
      quality: 88,
    });
  }
  if (media.mediaKind === 'video' && media.byteSize > maxBytes) {
    return ctx.mediaProcessor.optimizeVideo(media, { maxBytes });
  }
  return ctx.mediaProcessor.readBase64(media);
}

/** 有界 TTL 内存缓存（防长时间运行无限增长，并支持按前缀精准失效） */
export class BoundedTtlCache<T> {
  private readonly store = new Map<string, { value: T; expiresAtMs: number }>();

  constructor(private readonly maxEntries = 512) {}

  get(key: string): T | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (entry.expiresAtMs <= Date.now()) {
      this.store.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: T, ttlMs: number): void {
    const now = Date.now();
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      // 先淘汰已过期键，仍满时按插入顺序移除最旧条目
      for (const [k, entry] of this.store.entries()) {
        if (entry.expiresAtMs <= now) {
          this.store.delete(k);
        }
      }
      while (this.store.size >= this.maxEntries) {
        const oldestKey = this.store.keys().next().value;
        if (oldestKey === undefined) break;
        this.store.delete(oldestKey);
      }
    }
    this.store.set(key, { value, expiresAtMs: now + ttlMs });
  }

  clear(): void {
    this.store.clear();
  }

  clearByPrefix(prefix: string): void {
    for (const key of this.store.keys()) {
      if (key.startsWith(prefix)) {
        this.store.delete(key);
      }
    }
  }
}
