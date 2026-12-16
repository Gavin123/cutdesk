import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { probeFfmpegCapabilities, runSpawnCommand } from './ffmpeg-runner.js';
import type { DetectedShotCut } from './shot-detector.js';
import { encodeBoundedJpeg, type LlmVisionImageBlock } from './vision-media-helper.js';

const MAX_ALLOWED_FRAMES = 6;
const DEFAULT_FRAME_DIM_PX = 640;
const DEFAULT_FRAME_MAX_BYTES = 140 * 1024;

export interface ExtractedVideoFrame {
  timestampSec: number;
  image: LlmVisionImageBlock;
  byteSize: number;
}

/** 按镜头切点均匀选取代表性中点时间戳（优先保留第 1 镜黄金钩子与末镜反转，严格有界） */
export function pickRepresentativeCutTimestamps(
  cuts: readonly DetectedShotCut[],
  maxFrames = MAX_ALLOWED_FRAMES,
): number[] {
  const limit = Math.max(1, Math.min(MAX_ALLOWED_FRAMES, Math.round(maxFrames)));
  if (cuts.length === 0) return [];
  const midpoint = (c: DetectedShotCut) =>
    Math.max(0.05, Math.round(((c.startSec + c.endSec) / 2) * 100) / 100);

  if (cuts.length <= limit) {
    return cuts.map(midpoint);
  }

  const pickedIndices = new Set<number>([0, cuts.length - 1]);
  const innerSlots = limit - 2;
  for (let i = 1; i <= innerSlots; i += 1) {
    const idx = Math.round((i * (cuts.length - 1)) / (innerSlots + 1));
    pickedIndices.add(idx);
  }
  return Array.from(pickedIndices)
    .sort((a, b) => a - b)
    .map((idx) => midpoint(cuts[idx]!));
}

/** 在给定起止时间区间内均匀计算 1..maxFrames 个抽帧时间戳 */
export function pickRangeTimestamps(
  startSec: number,
  endSec: number,
  maxFrames: number,
): number[] {
  const limit = Math.max(1, Math.min(MAX_ALLOWED_FRAMES, Math.round(maxFrames)));
  const safeStart = Math.max(0, startSec);
  const safeEnd = Math.max(safeStart + 0.1, endSec);
  if (limit === 1) {
    return [Math.round(((safeStart + safeEnd) / 2) * 100) / 100];
  }
  const span = safeEnd - safeStart;
  const out: number[] = [];
  for (let i = 0; i < limit; i += 1) {
    const ratio = (i + 0.5) / limit;
    out.push(Math.round((safeStart + span * ratio) * 100) / 100);
  }
  return out;
}

/**
 * 受控 FFmpeg 关键帧抽取与有界 JPEG 压缩（临时目录 finally 强制清理，零残留）：
 * 仅在宿主机可用 FFmpeg 时执行，每帧严格压至 ≤ maxDimensionPx / maxBytes 供多模态 LLM 实证观察。
 */
export async function extractBoundedVideoFrames(params: {
  videoAbsPath: string;
  timestampsSec: readonly number[];
  maxFrames?: number;
  maxDimensionPx?: number;
  maxBytes?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<{ frames: ExtractedVideoFrame[]; failedCount: number }> {
  if (!params.videoAbsPath || !fs.existsSync(params.videoAbsPath)) {
    return { frames: [], failedCount: params.timestampsSec.length };
  }
  const caps = await probeFfmpegCapabilities();
  if (!caps.available) {
    return { frames: [], failedCount: params.timestampsSec.length };
  }

  const limit = Math.max(1, Math.min(MAX_ALLOWED_FRAMES, Math.round(params.maxFrames ?? 4)));
  const maxDim = params.maxDimensionPx ?? DEFAULT_FRAME_DIM_PX;
  const maxBytes = params.maxBytes ?? DEFAULT_FRAME_MAX_BYTES;
  const timeoutMs = params.timeoutMs ?? 25_000;
  const targets = params.timestampsSec
    .filter((ts) => Number.isFinite(ts) && ts >= 0)
    .slice(0, limit);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-vframe-'));
  const frames: ExtractedVideoFrame[] = [];
  let failedCount = 0;

  try {
    for (let i = 0; i < targets.length; i += 1) {
      if (params.signal?.aborted) break;
      const ts = targets[i]!;
      const outPng = path.join(tmpDir, `frame_${i}.png`);
      try {
        await runSpawnCommand(
          caps.ffmpegPath,
          [
            '-y',
            '-hide_banner',
            '-loglevel',
            'error',
            '-ss',
            ts.toFixed(2),
            '-i',
            params.videoAbsPath,
            '-frames:v',
            '1',
            outPng,
          ],
          { signal: params.signal, timeoutMs: Math.min(timeoutMs, 15_000) },
        );
        if (!fs.existsSync(outPng)) {
          failedCount += 1;
          continue;
        }
        const jpegBuf = await encodeBoundedJpeg(outPng, maxDim, maxBytes);
        frames.push({
          timestampSec: ts,
          byteSize: jpegBuf.byteLength,
          image: {
            type: 'image',
            data: jpegBuf.toString('base64'),
            mimeType: 'image/jpeg',
          },
        });
      } catch {
        failedCount += 1;
      }
    }
    return { frames, failedCount };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
