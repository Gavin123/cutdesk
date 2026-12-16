import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  LocalMediaDescriptor,
  MediaProcessorPort,
  OptimizedMediaPayload,
} from '@cutdesk/providers';
import { ID_PREFIXES, type MediaAssetRef, type MediaKind } from '@cutdesk/shared';
import { and, eq } from 'drizzle-orm';
import sharp from 'sharp';
import { createEntityId, type CutDeskDb } from '../db/client.js';
import { mediaFiles } from '../db/schema/foundation.js';
import { resolveSafePath } from '../security/path-guard.js';
import { encodeBoundedJpeg } from './vision-media-helper.js';

// Windows 下 libvips 文件缓存会持有句柄导致媒体 GC 或临时目录删除报 EBUSY，关闭缓存保障跨平台一致
if (process.platform === 'win32') {
  sharp.cache(false);
}

const THUMB_MAX_PX = 320;
const PREVIEW_MAX_PX = 960;

export interface IngestMediaInput {
  projectId: string;
  mediaKind: MediaKind;
  mimeType: string;
  buffer: Buffer;
  durationMs?: number | null;
}

const SAFE_PROJECT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** 根据 MIME 推断标准文件扩展名 */
function extFromMime(mimeType: string, mediaKind: MediaKind): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes('png')) return 'png';
  if (lower.includes('jpeg') || lower.includes('jpg')) return 'jpg';
  if (lower.includes('webp')) return 'webp';
  if (lower.includes('mp4')) return 'mp4';
  if (lower.includes('webm')) return 'webm';
  if (lower.includes('wav')) return 'wav';
  if (lower.includes('mpeg') || lower.includes('mp3')) return 'mp3';
  return mediaKind === 'image' ? 'png' : mediaKind === 'video' ? 'mp4' : 'bin';
}

/** 将数据库记录映射为前端三级媒体引用 */
export function toMediaAssetRef(row: typeof mediaFiles.$inferSelect): MediaAssetRef {
  return {
    id: row.id,
    mediaKind: row.mediaKind as MediaKind,
    thumbUrl: row.thumbRelPath ? `/api/v1/media/${row.id}/thumb` : null,
    previewUrl: row.previewRelPath ? `/api/v1/media/${row.id}/preview` : null,
    originalUrl: `/api/v1/media/${row.id}/original`,
    mimeType: row.mimeType,
    byteSize: row.byteSize,
    width: row.width,
    height: row.height,
    durationMs: row.durationMs,
    sha256: row.sha256,
  };
}

/** 三级媒体衍生入库服务（320px thumb / 960px preview / original 按 sha256 分桶去重） */
export class MediaIngestService {
  constructor(
    private readonly db: CutDeskDb,
    readonly dataDir: string,
  ) {}

  async ingest(input: IngestMediaInput): Promise<MediaAssetRef> {
    if (!SAFE_PROJECT_ID_PATTERN.test(input.projectId)) {
      throw new Error(`非法剧目标识 "${input.projectId}"，禁止用于媒体分桶路径。`);
    }
    const sha256 = crypto.createHash('sha256').update(input.buffer).digest('hex');

    // 同项目内容哈希幂等去重：直接复用既有记录与三档产物
    const existing = this.db
      .select()
      .from(mediaFiles)
      .where(and(eq(mediaFiles.projectId, input.projectId), eq(mediaFiles.sha256, sha256)))
      .get();
    if (existing) {
      return toMediaAssetRef(existing);
    }

    const bucket = sha256.slice(0, 2);
    const ext = extFromMime(input.mimeType, input.mediaKind);
    const relDir = path.posix.join('media', input.projectId, bucket);
    const originalRelPath = path.posix.join(relDir, `${sha256}.${ext}`);
    const absOriginal = resolveSafePath(this.dataDir, originalRelPath);
    fs.mkdirSync(path.dirname(absOriginal), { recursive: true });
    fs.writeFileSync(absOriginal, input.buffer);

    let width: number | null = null;
    let height: number | null = null;
    let previewRelPath: string | null = null;
    let thumbRelPath: string | null = null;

    if (input.mediaKind === 'image') {
      const meta = await sharp(input.buffer).metadata();
      width = meta.width ?? null;
      height = meta.height ?? null;

      previewRelPath = path.posix.join(relDir, `${sha256}.preview.webp`);
      thumbRelPath = path.posix.join(relDir, `${sha256}.thumb.webp`);

      const absPreview = resolveSafePath(this.dataDir, previewRelPath);
      const absThumb = resolveSafePath(this.dataDir, thumbRelPath);

      await Promise.all([
        sharp(input.buffer)
          .resize({ width: PREVIEW_MAX_PX, height: PREVIEW_MAX_PX, fit: 'inside', withoutEnlargement: true })
          .webp({ quality: 84 })
          .toFile(absPreview),
        sharp(input.buffer)
          .resize({ width: THUMB_MAX_PX, height: THUMB_MAX_PX, fit: 'inside', withoutEnlargement: true })
          .webp({ quality: 78 })
          .toFile(absThumb),
      ]);
    }

    const record: typeof mediaFiles.$inferInsert = {
      id: createEntityId(ID_PREFIXES.media),
      projectId: input.projectId,
      sha256,
      mediaKind: input.mediaKind,
      mimeType: input.mimeType,
      byteSize: input.buffer.byteLength,
      width,
      height,
      durationMs: input.durationMs ?? null,
      originalRelPath,
      previewRelPath,
      thumbRelPath,
      createdAt: new Date().toISOString(),
    };

    // 并发同图入库幂等：撞 UNIQUE(project_id, sha256) 时忽略并查回既有记录
    this.db.insert(mediaFiles).values(record).onConflictDoNothing().run();
    const persisted = this.db
      .select()
      .from(mediaFiles)
      .where(and(eq(mediaFiles.projectId, input.projectId), eq(mediaFiles.sha256, sha256)))
      .get()!;
    return toMediaAssetRef(persisted);
  }

  /** 读取单条媒体数据库记录并按档位解析受控本地路径 */
  resolveMediaVariantPath(
    mediaId: string,
    variant: 'thumb' | 'preview' | 'original',
  ): { absPath: string; mimeType: string; sha256: string } | null {
    const row = this.db.select().from(mediaFiles).where(eq(mediaFiles.id, mediaId)).get();
    if (!row) return null;

    const relPath =
      variant === 'thumb'
        ? (row.thumbRelPath ?? row.originalRelPath)
        : variant === 'preview'
          ? (row.previewRelPath ?? row.originalRelPath)
          : row.originalRelPath;

    const mimeType =
      variant !== 'original' && relPath.endsWith('.webp') ? 'image/webp' : row.mimeType;

    return {
      absPath: resolveSafePath(this.dataDir, relPath),
      mimeType,
      sha256: row.sha256,
    };
  }

  /** 构造可注入 @cutdesk/providers 的 MediaProcessorPort（收口 sharp 图片压缩与安全读盘） */
  createMediaProcessorPort(): MediaProcessorPort {
    const dataDir = this.dataDir;
    return {
      async optimizeImage(
        input: LocalMediaDescriptor,
        options: { maxDimensionPx: number; maxBytes: number; quality: number },
      ): Promise<OptimizedMediaPayload> {
        const absPath = resolveSafePath(dataDir, input.storageKey);
        const rawBuf = fs.readFileSync(absPath);
        const outBuf = await encodeBoundedJpeg(
          rawBuf,
          options.maxDimensionPx,
          options.maxBytes,
          options.quality,
        );
        const meta = await sharp(outBuf).metadata();
        return {
          mimeType: 'image/jpeg',
          byteSize: outBuf.byteLength,
          base64: outBuf.toString('base64'),
          width: meta.width,
          height: meta.height,
        };
      },

      async optimizeVideo(
        input: LocalMediaDescriptor,
        _options: { maxBytes: number },
      ): Promise<OptimizedMediaPayload> {
        // M0 阶段先走安全直读，M1.5 落地 FFmpegProcessPool 后无缝接入动态码率收敛
        const absPath = resolveSafePath(dataDir, input.storageKey);
        const rawBuf = fs.readFileSync(absPath);
        return {
          mimeType: input.mimeType,
          byteSize: rawBuf.byteLength,
          base64: rawBuf.toString('base64'),
        };
      },

      async readBase64(input: LocalMediaDescriptor): Promise<OptimizedMediaPayload> {
        const absPath = resolveSafePath(dataDir, input.storageKey);
        const rawBuf = fs.readFileSync(absPath);
        return {
          mimeType: input.mimeType,
          byteSize: rawBuf.byteLength,
          base64: rawBuf.toString('base64'),
        };
      },
    };
  }
}
