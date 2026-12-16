import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  probeFfmpegCapabilities,
  probeHasAudioStream,
  probeMediaDurationMs,
  runFfmpeg,
} from './ffmpeg-runner.js';

/** 将多段角色 TTS 音频经原生 FFmpeg 统一重采样并顺序拼接为单一立体声 WAV */
export async function concatAudioBuffersToWav(
  segments: Array<{ buffer: Buffer; mimeType: string }>,
  signal?: AbortSignal,
): Promise<Buffer> {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-tts-concat-'));
  try {
    const args: string[] = ['-y'];
    const filterInputs: string[] = [];

    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i]!;
      const ext = seg.mimeType.includes('mpeg') || seg.mimeType.includes('mp3') ? '.mp3' : '.wav';
      const segPath = path.join(workDir, `seg_${i}${ext}`);
      fs.writeFileSync(segPath, seg.buffer);
      args.push('-i', segPath);
      filterInputs.push(`[${i}:a]aformat=sample_rates=44100:channel_layouts=stereo[a${i}]`);
    }

    const concatInputs = segments.map((_, i) => `[a${i}]`).join('');
    const filterComplex = `${filterInputs.join(';')};${concatInputs}concat=n=${segments.length}:v=0:a=1[aout]`;
    const outPath = path.join(workDir, 'combined.wav');
    args.push('-filter_complex', filterComplex, '-map', '[aout]', '-c:a', 'pcm_s16le', outPath);

    await runFfmpeg({ args, signal, timeoutMs: 60_000 });
    return fs.readFileSync(outPath);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * 镜头级内容哈希归一化切片缓存（原子临时文件落盘，彻底杜绝中断留下残损缓存）：
 * - 外挂 TTS 音频使用 apad+atrim 补齐静音至分镜完整时长，严禁 -shortest 截断画面；
 * - 无外挂 TTS 时自动检测源视频是否含原生音轨（保留 Veo/Seedance/Kling 原生同步声画），无音轨再补 anullsrc；
 * - 切片阶段不做重复 loudnorm，留给总线后期单次执行 -14 LUFS 响度统一。
 */
export async function normalizeShotClipWithCache(params: {
  cacheDir: string;
  sourceVideoPath: string;
  sourceVideoSha256: string;
  audioPath?: string | null;
  audioSha256?: string | null;
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  signal?: AbortSignal;
}): Promise<{ clipPath: string; cacheHit: boolean; cacheKey: string; actualDurationSec: number }> {
  const caps = await probeFfmpegCapabilities();
  const hasExternalAudio = Boolean(params.audioPath && fs.existsSync(params.audioPath));
  const hasNativeAudio = hasExternalAudio ? false : await probeHasAudioStream(params.sourceVideoPath);

  const keyRaw = JSON.stringify({
    v: params.sourceVideoSha256,
    a: hasExternalAudio ? (params.audioSha256 ?? null) : null,
    nativeAudio: hasNativeAudio,
    w: params.width,
    h: params.height,
    fps: params.fps,
    d: params.durationSec,
    enc: caps.selectedVideoEncoder,
    schema: 2,
  });
  const cacheKey = crypto.createHash('sha256').update(keyRaw).digest('hex').slice(0, 24);
  fs.mkdirSync(params.cacheDir, { recursive: true });
  const clipPath = path.join(params.cacheDir, `shot_${cacheKey}.mp4`);

  if (fs.existsSync(clipPath) && fs.statSync(clipPath).size > 0) {
    const probedMs = await probeMediaDurationMs(clipPath);
    return {
      clipPath,
      cacheHit: true,
      cacheKey,
      actualDurationSec: probedMs ? Number((probedMs / 1000).toFixed(3)) : params.durationSec,
    };
  }

  // 先探测源视频实际时长，防止短源视频被外部音频拉长或误算字幕总时长
  const sourceDurMs = await probeMediaDurationMs(params.sourceVideoPath);
  const targetSec =
    sourceDurMs && sourceDurMs > 0
      ? Number(Math.min(params.durationSec, sourceDurMs / 1000).toFixed(3))
      : params.durationSec;

  const vf = `scale=${params.width}:${params.height}:force_original_aspect_ratio=decrease,pad=${params.width}:${params.height}:(ow-iw)/2:(oh-ih)/2:color=black,fps=${params.fps},format=yuv420p`;
  const tmpPath = path.join(
    params.cacheDir,
    `shot_${cacheKey}.${process.pid}.${Date.now()}.tmp.mp4`,
  );

  const buildArgs = (videoEncoder: string): string[] => {
    const args: string[] = ['-y', '-i', params.sourceVideoPath];
    if (hasExternalAudio) {
      args.push('-i', params.audioPath!);
      args.push('-map', '0:v:0', '-map', '1:a:0');
      args.push('-af', `apad,atrim=0:${targetSec}`);
    } else if (hasNativeAudio) {
      args.push('-map', '0:v:0', '-map', '0:a:0');
      args.push('-af', `apad,atrim=0:${targetSec}`);
    } else {
      args.push('-f', 'lavfi', '-i', `anullsrc=r=44100:cl=stereo:d=${targetSec}`);
      args.push('-map', '0:v:0', '-map', '1:a:0');
    }

    args.push(
      '-vf',
      vf,
      '-t',
      String(targetSec),
      '-c:v',
      videoEncoder,
      '-b:v',
      '4M',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-ar',
      '44100',
      '-ac',
      '2',
      '-movflags',
      '+faststart',
      tmpPath,
    );
    return args;
  };

  try {
    try {
      await runFfmpeg({
        args: buildArgs(caps.selectedVideoEncoder),
        signal: params.signal,
        totalDurationSec: targetSec,
      });
    } catch (err) {
      if (params.signal?.aborted) throw err;
      // 若宿主机硬编异常，尝试回退到 LGPL 软编兜底
      const fallbackEncoder = caps.availableLgplEncoders.includes('libopenh264')
        ? 'libopenh264'
        : 'mpeg4';
      if (fallbackEncoder === caps.selectedVideoEncoder) throw err;
      await runFfmpeg({
        args: buildArgs(fallbackEncoder),
        signal: params.signal,
        totalDurationSec: targetSec,
      });
    }
    fs.renameSync(tmpPath, clipPath);
  } catch (err) {
    if (fs.existsSync(tmpPath)) {
      fs.unlinkSync(tmpPath);
    }
    throw err;
  }

  const finalMs = await probeMediaDurationMs(clipPath);
  return {
    clipPath,
    cacheHit: false,
    cacheKey,
    actualDurationSec: finalMs ? Number((finalMs / 1000).toFixed(3)) : targetSec,
  };
}
