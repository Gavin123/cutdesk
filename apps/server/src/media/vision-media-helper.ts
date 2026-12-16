import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DirectorAttachmentRef } from '@cutdesk/shared';
import { and, eq } from 'drizzle-orm';
import sharp from 'sharp';
import type { CutDeskDb } from '../db/client.js';
import { mediaFiles } from '../db/schema/foundation.js';
import { resolveSafePath } from '../security/path-guard.js';
import { probeFfmpegCapabilities, runSpawnCommand } from './ffmpeg-runner.js';
import type { MediaIngestService } from './ingest.js';

const DEFAULT_MAX_DIM_PX = 768;
const DEFAULT_MAX_BYTES = 260 * 1024;
const DEFAULT_JPEG_QUALITY = 82;
const TILE_W = 256;
const TILE_H = 144;

export interface LlmVisionImageBlock {
  type: 'image';
  data: string;
  mimeType: 'image/jpeg' | 'image/webp' | 'image/png';
}

/** 按扩展名推断衍生档位 MIME，无法识别时回退原记录 MIME */
function resolveVariantMimeType(relPath: string, fallbackMime: string): string {
  const lower = relPath.toLowerCase();
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  return lower.endsWith('.png') ? 'image/png' : fallbackMime;
}

/** 严格按剧目隔离查询图片类型媒体记录，拒绝视频或音频误入图像处理 */
function findProjectImageRow(db: CutDeskDb, projectId: string, mediaFileId: string) {
  const row = db
    .select()
    .from(mediaFiles)
    .where(and(eq(mediaFiles.id, mediaFileId), eq(mediaFiles.projectId, projectId)))
    .get();
  return row && row.mediaKind === 'image' ? row : null;
}

/** 按质量与长边阶梯迭代压缩为高兼容 JPEG，硬保输出字节数受限于 maxBytes */
export async function encodeBoundedJpeg(
  input: string | Buffer,
  maxDimensionPx = DEFAULT_MAX_DIM_PX,
  maxBytes = DEFAULT_MAX_BYTES,
  initialQuality = DEFAULT_JPEG_QUALITY,
): Promise<Buffer> {
  const safeMaxDim = Math.max(64, Math.round(maxDimensionPx));
  const safeMaxBytes = Math.max(1024, Math.round(maxBytes));
  const q0 = Math.max(25, Math.min(95, Math.round(initialQuality)));
  const dimMid = Math.max(64, Math.min(safeMaxDim, Math.round(safeMaxDim * 0.72)));
  const dimLow = Math.max(64, Math.min(dimMid, 448));

  const encodeOnce = (dim: number, quality: number) =>
    sharp(input)
      .resize({ width: dim, height: dim, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality, mozjpeg: true })
      .toBuffer();

  const steps: Array<{ dim: number; quality: number }> = [];
  const pushStep = (dim: number, quality: number) => {
    const prev = steps[steps.length - 1];
    if (!prev || prev.dim !== dim || prev.quality !== quality) steps.push({ dim, quality });
  };
  pushStep(safeMaxDim, q0);
  pushStep(safeMaxDim, Math.min(q0, 68));
  pushStep(safeMaxDim, Math.min(q0, 55));
  pushStep(dimMid, Math.min(q0, 68));
  pushStep(dimMid, Math.min(q0, 55));
  // 高分辨率入参（如 1920px 参考图）平滑递减至 448px，避免长边骤降失真
  for (let d = Math.round(dimMid * 0.72); d > dimLow + 48; d = Math.round(d * 0.72)) {
    pushStep(d, Math.min(q0, 55));
  }
  pushStep(dimLow, Math.min(q0, 55));

  let latest: Buffer | null = null;
  for (const { dim, quality } of steps) {
    latest = await encodeOnce(dim, quality);
    if (latest.byteLength <= safeMaxBytes) return latest;
  }

  // 极端小上限兜底：继续收敛分辨率与质量直至满足 maxBytes 或触及底线
  let curDim = dimLow;
  let curQuality = Math.min(q0, 55);
  while (latest && latest.byteLength > safeMaxBytes && (curDim > 64 || curQuality > 25)) {
    curDim = Math.max(64, Math.round(curDim * 0.72));
    curQuality = Math.max(25, curQuality - 10);
    latest = await encodeOnce(curDim, curQuality);
  }
  return latest!;
}

/** 异步加载剧目内受控图片媒体并转码为有界高兼容 JPEG，供多模态 LLM 审阅 */
export async function loadMediaImageForLlm(params: {
  db: CutDeskDb;
  mediaIngest: MediaIngestService;
  projectId: string;
  mediaFileId: string;
  maxDimensionPx?: number;
  maxBytes?: number;
}): Promise<LlmVisionImageBlock | null> {
  const row = findProjectImageRow(params.db, params.projectId, params.mediaFileId);
  if (!row) return null;

  const rels = row.previewRelPath ? [row.previewRelPath, row.originalRelPath] : [row.originalRelPath];
  const absPath = rels.map((rel) => resolveSafePath(params.mediaIngest.dataDir, rel)).find((p) => fs.existsSync(p));
  if (!absPath) return null;

  try {
    const jpegBuf = await encodeBoundedJpeg(absPath, params.maxDimensionPx ?? DEFAULT_MAX_DIM_PX, params.maxBytes ?? DEFAULT_MAX_BYTES);
    return { type: 'image', data: jpegBuf.toString('base64'), mimeType: 'image/jpeg' };
  } catch {
    return null;
  }
}

/** 同步读取已落盘图片档位供会话水合回调使用（优先 preview，超限退 thumb，跳过超限大原图） */
export function loadMediaImageForLlmSync(params: {
  db: CutDeskDb;
  mediaIngest: MediaIngestService;
  projectId: string;
  mediaFileId: string;
  maxBytes?: number;
}): { data: string; mimeType: string } | null {
  const row = findProjectImageRow(params.db, params.projectId, params.mediaFileId);
  if (!row) return null;

  const maxBytes = params.maxBytes ?? DEFAULT_MAX_BYTES;
  const rels = Array.from(
    new Set([row.previewRelPath, row.thumbRelPath, row.originalRelPath].filter((r): r is string => Boolean(r))),
  );
  for (const rel of rels) {
    const absPath = resolveSafePath(params.mediaIngest.dataDir, rel);
    if (!fs.existsSync(absPath)) continue;
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size > maxBytes) continue;
    return { data: fs.readFileSync(absPath).toString('base64'), mimeType: resolveVariantMimeType(rel, row.mimeType) };
  }
  return null;
}

/** 并发加载用户消息中最多 maxImages 张去重参考图附件为高兼容视觉块 */
export async function loadAttachmentsForLlm(params: {
  db: CutDeskDb;
  mediaIngest?: MediaIngestService;
  projectId: string;
  attachments: readonly DirectorAttachmentRef[];
  maxImages?: number;
  maxDimensionPx?: number;
  maxBytes?: number;
}): Promise<LlmVisionImageBlock[]> {
  const mediaIngest = params.mediaIngest;
  const limit = Math.max(0, params.maxImages ?? 4);
  if (!mediaIngest || params.attachments.length === 0 || limit === 0) return [];

  const uniqueIds = Array.from(
    new Set(params.attachments.map((att) => att.mediaFileId?.trim()).filter((id): id is string => Boolean(id))),
  ).slice(0, limit);
  if (uniqueIds.length === 0) return [];

  const loaded = await Promise.all(
    uniqueIds.map((mediaFileId) =>
      loadMediaImageForLlm({
        db: params.db, mediaIngest, projectId: params.projectId, mediaFileId,
        maxDimensionPx: params.maxDimensionPx, maxBytes: params.maxBytes,
      }),
    ),
  );
  return loaded.filter((item): item is LlmVisionImageBlock => item !== null);
}

/** 从视频抽取首/中/尾 3 帧并横向拼接为 768×144 紧凑胶片条（默认高兼容 JPEG，失败返回 null） */
export async function buildVideoContactSheetImage(
  videoPath: string,
  durationSec: number,
  format: 'jpeg' | 'webp' = 'jpeg',
): Promise<{ buffer: Buffer; mimeType: 'image/jpeg' | 'image/webp' } | null> {
  if (!videoPath || !fs.existsSync(videoPath)) return null;
  const caps = await probeFfmpegCapabilities();
  if (!caps.available) return null;

  const safeDur = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 1;
  const timestamps = [0.05, Math.max(0.1, safeDur * 0.5), Math.max(0.15, safeDur - 0.15)];
  const vf = `scale=${TILE_W}:${TILE_H}:force_original_aspect_ratio=decrease,pad=${TILE_W}:${TILE_H}:(ow-iw)/2:(oh-ih)/2:color=#0B0C10`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-vqa-'));
  try {
    const frames: Buffer[] = [];
    for (let i = 0; i < timestamps.length; i += 1) {
      const outPng = path.join(tmpDir, `f_${i}.png`);
      try {
        await runSpawnCommand(
          caps.ffmpegPath,
          ['-y', '-hide_banner', '-loglevel', 'error', '-ss', timestamps[i]!.toFixed(2), '-i', videoPath, '-frames:v', '1', '-vf', vf, outPng],
          { timeoutMs: 20_000 },
        );
        if (fs.existsSync(outPng)) frames.push(fs.readFileSync(outPng));
      } catch {
        continue;
      }
    }
    if (frames.length === 0) return null;

    const canvas = sharp({
      create: { width: frames.length * TILE_W, height: TILE_H, channels: 3, background: { r: 11, g: 12, b: 16 } },
    }).composite(frames.map((buf, idx) => ({ input: buf, left: idx * TILE_W, top: 0 })));
    return format === 'webp'
      ? { buffer: await canvas.webp({ quality: DEFAULT_JPEG_QUALITY }).toBuffer(), mimeType: 'image/webp' }
      : { buffer: await canvas.jpeg({ quality: DEFAULT_JPEG_QUALITY, mozjpeg: true }).toBuffer(), mimeType: 'image/jpeg' };
  } catch {
    return null;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
