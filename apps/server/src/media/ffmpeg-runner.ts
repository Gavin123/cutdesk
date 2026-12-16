import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export { concatAudioBuffersToWav, normalizeShotClipWithCache } from './ffmpeg-clip-ops.js';

export type FfmpegBinarySource = 'env' | 'data_dir' | 'path' | 'missing';

export interface FfmpegCapabilities {
  available: boolean;
  source: FfmpegBinarySource;
  ffmpegPath: string;
  ffprobePath: string;
  version: string | null;
  selectedVideoEncoder: string;
  availableLgplEncoders: string[];
}

export interface RunFfmpegOptions {
  args: string[];
  signal?: AbortSignal;
  totalDurationSec?: number;
  onProgress?: (pct: number, timeSec: number) => void;
  timeoutMs?: number;
}

/** 严守 LGPL 合规编码器优先级：硬件编码优先 -> libopenh264 软编兜底，绝不依赖 GPL libx264 */
const LGPL_ENCODER_PRIORITY = [
  'h264_videotoolbox',
  'h264_nvenc',
  'h264_qsv',
  'h264_amf',
  'libopenh264',
  'mpeg4',
] as const;

const HARDWARE_ENCODERS = new Set<string>([
  'h264_videotoolbox',
  'h264_nvenc',
  'h264_qsv',
  'h264_amf',
]);

/** 解析 FFmpeg stderr 中的 time=HH:MM:SS.xx 为秒数 */
export function parseFfmpegTimeSec(chunk: string): number | null {
  const match = chunk.match(/time=(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/);
  if (!match?.[1] || !match[2] || !match[3]) return null;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

/** 纯原生 child_process.spawn 运行命令（支持 AbortSignal 实时取消、SIGTERM->SIGKILL 强杀与超时保护） */
export function runSpawnCommand(
  binary: string,
  args: string[],
  options?: {
    signal?: AbortSignal;
    timeoutMs?: number;
    onStderrChunk?: (chunk: string) => void;
  },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (options?.signal?.aborted) {
      reject(new Error('FFmpeg 任务已被用户取消。'));
      return;
    }

    const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanupTimers = () => {
      if (timer) clearTimeout(timer);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (options?.signal) {
        options.signal.removeEventListener('abort', onAbort);
      }
      if (err) reject(err);
      else resolve({ stdout, stderr });
    };

    const onAbort = () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        killTimer = setTimeout(() => {
          killTimer = null;
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
          }
        }, 1500);
        killTimer.unref();
      }
      finish(new Error('FFmpeg 任务已被用户取消。'));
    };

    if (options?.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer =
      options?.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill('SIGKILL');
            }
            finish(new Error(`FFmpeg 执行超时（>${options.timeoutMs}ms）。`));
          }, options.timeoutMs)
        : null;

    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d: Buffer) => {
      const text = d.toString('utf8');
      stderr += text;
      options?.onStderrChunk?.(text);
    });
    child.on('error', (err) => {
      cleanupTimers();
      finish(new Error(`无法启动 ${binary}：${err.message}`));
    });
    child.on('close', (code) => {
      cleanupTimers();
      if (code === 0) finish();
      else finish(new Error(`${binary} 退出异常（code=${code}）：${stderr.slice(-400)}`));
    });
  });
}

let cachedCaps: FfmpegCapabilities | null = null;

/** 1 帧空输出实测硬件编码器在当前宿主机是否真可运行（避免有编译无 GPU 时运行期失败） */
async function verifyEncoderUsable(ffmpegPath: string, encoder: string): Promise<boolean> {
  try {
    await runSpawnCommand(
      ffmpegPath,
      [
        '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'color=c=black:s=128x128:r=24:d=0.1',
        '-frames:v', '1', '-c:v', encoder, '-pix_fmt', 'yuv420p', '-f', 'null', '-',
      ],
      { timeoutMs: 4000 },
    );
    return true;
  } catch {
    return false;
  }
}

/** 按 env -> dataDir/bin -> 宿主机 PATH 优先级解析 ffmpeg/ffprobe 路径 */
function resolveFfmpegBinaryPaths(dataDir?: string): {
  ffmpegPath: string;
  ffprobePath: string;
  source: Exclude<FfmpegBinarySource, 'missing'>;
} {
  const exe = process.platform === 'win32' ? '.exe' : '';
  const envFfmpeg = process.env['CUTDESK_FFMPEG_PATH']?.trim();
  const envFfprobe = process.env['CUTDESK_FFPROBE_PATH']?.trim();
  const resolvedDataDir = (dataDir ?? process.env['CUTDESK_DATA_DIR'])?.trim();
  const dataFfmpeg = resolvedDataDir ? path.join(resolvedDataDir, 'bin', `ffmpeg${exe}`) : null;
  const dataFfprobe = resolvedDataDir ? path.join(resolvedDataDir, 'bin', `ffprobe${exe}`) : null;

  let ffmpegPath = 'ffmpeg';
  let source: Exclude<FfmpegBinarySource, 'missing'> = 'path';
  if (envFfmpeg) {
    ffmpegPath = envFfmpeg;
    source = 'env';
  } else if (dataFfmpeg && fs.existsSync(dataFfmpeg)) {
    ffmpegPath = dataFfmpeg;
    source = 'data_dir';
  }

  let ffprobePath = 'ffprobe';
  if (envFfprobe) ffprobePath = envFfprobe;
  else if (dataFfprobe && fs.existsSync(dataFfprobe)) ffprobePath = dataFfprobe;

  return { ffmpegPath, ffprobePath, source };
}

/** 探测 ffmpeg/ffprobe 二进制来源与实际可用的 LGPL 合规视频编码器 */
export async function probeFfmpegCapabilities(
  forceRefresh = false,
  dataDir?: string,
): Promise<FfmpegCapabilities> {
  const { ffmpegPath, ffprobePath, source } = resolveFfmpegBinaryPaths(dataDir);
  if (
    cachedCaps &&
    !forceRefresh &&
    cachedCaps.ffmpegPath === ffmpegPath &&
    cachedCaps.ffprobePath === ffprobePath
  ) {
    return cachedCaps;
  }

  try {
    const ver = await runSpawnCommand(ffmpegPath, ['-version'], { timeoutMs: 5000 });
    const firstLine = ver.stdout.split(/\r?\n/)[0]?.trim() ?? null;
    const enc = await runSpawnCommand(ffmpegPath, ['-hide_banner', '-encoders'], { timeoutMs: 5000 });

    const listedLgpl = LGPL_ENCODER_PRIORITY.filter((name) =>
      new RegExp(`\\b${name}\\b`).test(enc.stdout),
    );

    let selected: string = 'mpeg4';
    for (const candidate of listedLgpl) {
      if (!HARDWARE_ENCODERS.has(candidate)) {
        selected = candidate;
        break;
      }
      if (await verifyEncoderUsable(ffmpegPath, candidate)) {
        selected = candidate;
        break;
      }
    }

    cachedCaps = {
      available: true,
      source,
      ffmpegPath,
      ffprobePath,
      version: firstLine,
      selectedVideoEncoder: selected,
      availableLgplEncoders: [...listedLgpl],
    };
  } catch {
    cachedCaps = {
      available: false,
      source: 'missing',
      ffmpegPath,
      ffprobePath,
      version: null,
      selectedVideoEncoder: 'libopenh264',
      availableLgplEncoders: [],
    };
  }
  return cachedCaps;
}

/** 执行 FFmpeg 命令并实时解析 stderr 进度百分比 */
export async function runFfmpeg(options: RunFfmpegOptions): Promise<{ stderr: string }> {
  const caps = await probeFfmpegCapabilities();
  if (!caps.available) {
    throw new Error('当前宿主机未检测到 ffmpeg，请先安装或配置 CUTDESK_FFMPEG_PATH。');
  }
  let lastPct = -1;
  const res = await runSpawnCommand(caps.ffmpegPath, options.args, {
    signal: options.signal,
    timeoutMs: options.timeoutMs ?? 5 * 60 * 1000,
    onStderrChunk: (chunk) => {
      if (!options.onProgress || !options.totalDurationSec || options.totalDurationSec <= 0) return;
      const t = parseFfmpegTimeSec(chunk);
      if (t === null) return;
      const pct = Math.max(0, Math.min(99, Math.round((t / options.totalDurationSec) * 100)));
      if (pct > lastPct) {
        lastPct = pct;
        options.onProgress(pct, t);
      }
    },
  });
  return { stderr: res.stderr };
}

/** 探测媒体文件时长（毫秒） */
export async function probeMediaDurationMs(filePath: string): Promise<number | null> {
  const caps = await probeFfmpegCapabilities();
  if (!caps.available) return null;
  try {
    const res = await runSpawnCommand(
      caps.ffprobePath,
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath],
      { timeoutMs: 8000 },
    );
    const sec = Number(res.stdout.trim());
    return Number.isFinite(sec) && sec > 0 ? Math.round(sec * 1000) : null;
  } catch {
    return null;
  }
}

/** 探测媒体文件是否包含原生音频流（用于决定是否保留模型原生同步音轨） */
export async function probeHasAudioStream(filePath: string): Promise<boolean> {
  const caps = await probeFfmpegCapabilities();
  if (!caps.available) return false;
  try {
    const res = await runSpawnCommand(
      caps.ffprobePath,
      ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', filePath],
      { timeoutMs: 8000 },
    );
    return res.stdout.trim().length > 0;
  } catch {
    return false;
  }
}

/** 探测视频文件的真实像素分辨率 */
export async function probeVideoDimensions(filePath: string): Promise<{ width: number; height: number } | null> {
  const caps = await probeFfmpegCapabilities();
  if (!caps.available) return null;
  try {
    const res = await runSpawnCommand(
      caps.ffprobePath,
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0:s=x', filePath],
      { timeoutMs: 8000 },
    );
    const [w, h] = res.stdout.trim().split('x').map(Number);
    if (w && h && Number.isFinite(w) && Number.isFinite(h)) {
      return { width: w, height: h };
    }
    return null;
  } catch {
    return null;
  }
}

/** 从本地视频文件最后一帧精准抽帧为 PNG Buffer（供 M1.4 尾帧接首帧闭环使用） */
export async function extractTailFramePng(
  videoFilePath: string,
  tempOutPath: string,
  signal?: AbortSignal,
): Promise<Buffer> {
  fs.mkdirSync(path.dirname(tempOutPath), { recursive: true });
  await runFfmpeg({
    args: ['-y', '-sseof', '-0.15', '-i', videoFilePath, '-frames:v', '1', '-q:v', '2', tempOutPath],
    signal,
    timeoutMs: 30_000,
  });
  return fs.readFileSync(tempOutPath);
}

/** 生成极简真实 LGPL H.264/MP4 演练样片（供 mock-studio 与成片合成集成测试零外网验证） */
export async function generateSyntheticMp4Clip(params: {
  outputPath: string;
  durationSec: number;
  width?: number;
  height?: number;
  colorHex?: string;
  signal?: AbortSignal;
}): Promise<string> {
  const caps = await probeFfmpegCapabilities();
  if (!caps.available) {
    throw new Error('宿主机未安装 ffmpeg，无法生成演练视频片段。');
  }
  const w = params.width ?? 640;
  const h = params.height ?? 360;
  const color = params.colorHex ?? '0x1E293B';
  fs.mkdirSync(path.dirname(params.outputPath), { recursive: true });

  await runFfmpeg({
    args: [
      '-y',
      '-f',
      'lavfi',
      '-i',
      `color=c=${color}:s=${w}x${h}:r=24:d=${params.durationSec}`,
      '-f',
      'lavfi',
      '-i',
      `anullsrc=r=44100:cl=stereo:d=${params.durationSec}`,
      '-c:v',
      caps.selectedVideoEncoder,
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-t',
      String(params.durationSec),
      '-movflags',
      '+faststart',
      params.outputPath,
    ],
    signal: params.signal,
    timeoutMs: 30_000,
  });
  return params.outputPath;
}
