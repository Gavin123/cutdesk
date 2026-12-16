import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TtsDurationMode } from '@cutdesk/shared';
import { probeFfmpegCapabilities, runFfmpeg, runSpawnCommand } from './ffmpeg-runner.js';

const TOLERANCE_SEC = 0.08;
const FADE_OUT_SEC = 0.03;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function isMp3Mime(mimeType: string): boolean {
  const lower = mimeType.toLowerCase();
  return lower.includes('mpeg') || lower.includes('mp3');
}

/** 根据中英文语速与标点停顿估算自然朗读秒数，换算前置 TTS 语速倍率 */
export function estimateNaturalSpeedForDuration(params: {
  text: string;
  targetDurationSec: number;
  baseSpeed?: number;
  mode?: TtsDurationMode;
}): number {
  const baseSpeed = clamp(params.baseSpeed ?? 1.0, 0.5, 2.0);
  const mode = params.mode ?? 'fit';
  if (mode === 'natural' || !Number.isFinite(params.targetDurationSec) || params.targetDurationSec <= 0) {
    return Number(baseSpeed.toFixed(2));
  }

  const cjkCount = (params.text.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) ?? []).length;
  const enWordCount = (params.text.match(/[A-Za-z0-9]+(?:'[A-Za-z]+)?/g) ?? []).length;
  const majorPauses = (params.text.match(/[。！？.!?；;…]/g) ?? []).length;
  const minorPauses = (params.text.match(/[，,、：:—-]/g) ?? []).length;

  const naturalSec = Math.max(
    0.35,
    cjkCount / 4.2 + enWordCount / 2.5 + majorPauses * 0.28 + minorPauses * 0.14,
  );
  const ratio = naturalSec / params.targetDurationSec;
  const [minSpeed, maxSpeed] = mode === 'stretch' ? [0.65, 1.65] : [0.75, 1.45];
  return Number(clamp(ratio, minSpeed, maxSpeed).toFixed(2));
}

/** 扫描标准 RIFF WAVE 块计算精确音频时长（兼容带 LIST/INFO 元数据头的 WAV） */
function readRiffWavDurationSec(buffer: Buffer): number | null {
  if (
    buffer.length < 44 ||
    buffer.toString('ascii', 0, 4) !== 'RIFF' ||
    buffer.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    return null;
  }

  let offset = 12;
  let byteRate = 0;
  let dataSize = 0;

  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.toString('ascii', offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const payloadStart = offset + 8;

    if (chunkId === 'fmt ' && chunkSize >= 16 && payloadStart + 16 <= buffer.length) {
      byteRate = buffer.readUInt32LE(payloadStart + 8);
    } else if (chunkId === 'data') {
      const available = Math.max(0, buffer.length - payloadStart);
      dataSize = chunkSize === 0xffffffff ? available : Math.min(chunkSize, available);
      break;
    }

    const paddedSize = chunkSize + (chunkSize % 2);
    offset = payloadStart + paddedSize;
  }

  if (byteRate <= 0 || dataSize <= 0) return null;
  return dataSize / byteRate;
}

/** 探测内存音频 Buffer 精确秒数：RIFF WAV 直读头，其余格式经 ffprobe 测算 */
export async function probeAudioDurationSec(
  buffer: Buffer,
  mimeType: string,
  signal?: AbortSignal,
): Promise<number> {
  const wavSec = readRiffWavDurationSec(buffer);
  if (wavSec !== null && Number.isFinite(wavSec) && wavSec > 0) {
    return wavSec;
  }

  const caps = await probeFfmpegCapabilities();
  if (!caps.available) {
    throw new Error('当前宿主机未检测到 ffprobe，无法探测非 WAV 音频时长。');
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-audio-probe-'));
  try {
    const ext = isMp3Mime(mimeType) ? '.mp3' : '.wav';
    const tmpFile = path.join(workDir, `input${ext}`);
    fs.writeFileSync(tmpFile, buffer);
    const res = await runSpawnCommand(
      caps.ffprobePath,
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', tmpFile],
      { signal, timeoutMs: 10_000 },
    );
    const sec = Number(res.stdout.trim());
    if (!Number.isFinite(sec) || sec <= 0) {
      throw new Error(`ffprobe 返回非法音频时长：${res.stdout.trim()}`);
    }
    return sec;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

/** 将任意正变速倍率拆解为若干级 [0.5, 2.0] 级联 atempo 滤镜链，严格保持原人声音高 */
export function buildAtempoFilterChain(tempoRatio: number): string {
  if (!Number.isFinite(tempoRatio) || tempoRatio <= 0) {
    throw new Error(`非法音频变速倍率：${tempoRatio}`);
  }

  // 防极端畸形倍率导致无限级联
  let remaining = clamp(tempoRatio, 0.0625, 16);
  const factors: number[] = [];

  while (remaining > 2.0) {
    factors.push(2.0);
    remaining /= 2.0;
  }
  while (remaining < 0.5) {
    factors.push(0.5);
    remaining /= 0.5;
  }
  factors.push(clamp(remaining, 0.5, 2.0));

  return factors.map((f) => `atempo=${f.toFixed(4)}`).join(',');
}

/** 经 FFmpeg 保音高 atempo / 轻缓减速 + apad 补静音将配音精准控时至目标秒数 */
export async function fitAudioBufferToTargetDuration(params: {
  buffer: Buffer;
  mimeType: string;
  targetDurationSec?: number | null;
  mode?: TtsDurationMode;
  signal?: AbortSignal;
}): Promise<{ buffer: Buffer; mimeType: string; durationMs: number; adjusted: boolean }> {
  const actualSec = await probeAudioDurationSec(params.buffer, params.mimeType, params.signal);
  const targetSec = params.targetDurationSec ?? null;
  const mode = params.mode ?? 'fit';

  if (!targetSec || mode === 'natural' || Math.abs(actualSec - targetSec) <= TOLERANCE_SEC) {
    return {
      buffer: params.buffer,
      mimeType: params.mimeType,
      durationMs: Math.round(actualSec * 1000),
      adjusted: false,
    };
  }

  const targetFormatted = targetSec.toFixed(3);
  const filters: string[] = [];

  if (actualSec > targetSec) {
    // 绝不暴力截断台词尾部文字：保音高加速压缩 + 30ms 尾部微淡出防爆音
    const compressRatio = actualSec / targetSec;
    filters.push(buildAtempoFilterChain(compressRatio));
    const fadeStart = Math.max(0, targetSec - FADE_OUT_SEC).toFixed(3);
    filters.push(`afade=t=out:st=${fadeStart}:d=${FADE_OUT_SEC}`);
    filters.push(`apad=whole_dur=${targetFormatted}`);
    filters.push(`atrim=0:${targetFormatted}`);
  } else if (mode === 'stretch') {
    if (actualSec >= 0.05) {
      filters.push(buildAtempoFilterChain(actualSec / targetSec));
    }
    filters.push(`apad=whole_dur=${targetFormatted}`);
    filters.push(`atrim=0:${targetFormatted}`);
  } else {
    // fit 推荐模式：偏短时轻度放慢至最低 0.85x 避免声音拖沓，再用静音精准对齐目标时长
    const desiredRatio = actualSec / targetSec;
    if (actualSec >= 0.15 && desiredRatio < 0.98) {
      const gentleRatio = Math.max(0.85, desiredRatio);
      filters.push(buildAtempoFilterChain(gentleRatio));
    }
    filters.push(`apad=whole_dur=${targetFormatted}`);
    filters.push(`atrim=0:${targetFormatted}`);
  }

  const keepMp3 = isMp3Mime(params.mimeType);
  const ext = keepMp3 ? '.mp3' : '.wav';
  const outMime = keepMp3 ? 'audio/mpeg' : 'audio/wav';
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-audio-fit-'));

  try {
    const inPath = path.join(workDir, `in${ext}`);
    const outPath = path.join(workDir, `out${ext}`);
    fs.writeFileSync(inPath, params.buffer);

    const codecArgs = keepMp3 ? ['-c:a', 'libmp3lame', '-b:a', '128k'] : ['-c:a', 'pcm_s16le'];
    await runFfmpeg({
      args: ['-y', '-i', inPath, '-af', filters.join(','), ...codecArgs, outPath],
      signal: params.signal,
      timeoutMs: 30_000,
    });

    const outBuffer = fs.readFileSync(outPath);
    const finalSec = await probeAudioDurationSec(outBuffer, outMime, params.signal);
    return {
      buffer: outBuffer,
      mimeType: outMime,
      durationMs: Math.round(finalSec * 1000),
      adjusted: true,
    };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}
