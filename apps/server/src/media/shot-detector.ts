import { probeFfmpegCapabilities, runSpawnCommand } from './ffmpeg-runner.js';

export interface DetectedShotCut {
  index: number;
  startSec: number;
  endSec: number;
  durationSec: number;
}

export interface VideoShotDetectionResult {
  totalDurationSec: number;
  cuts: DetectedShotCut[];
}

/** 经受控 ffprobe 读取视频总时长（秒，自动尊重 CUTDESK_FFPROBE_PATH 与超时/取消清理） */
export async function probeVideoDurationSec(
  videoAbsPath: string,
  signal?: AbortSignal,
  timeoutMs = 30_000,
): Promise<number> {
  const caps = await probeFfmpegCapabilities();
  if (!caps.available) {
    throw new Error('宿主机未检测到可用 FFmpeg/FFprobe，无法探测视频时长。');
  }
  const { stdout } = await runSpawnCommand(
    caps.ffprobePath,
    [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'default=noprint_wrappers=1:nokey=1',
      videoAbsPath,
    ],
    { signal, timeoutMs },
  );
  const parsed = Number.parseFloat(stdout.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error('ffprobe 未解析出有效视频时长。');
  }
  return Math.round(parsed * 100) / 100;
}

/**
 * 纯原生 spawn FFmpeg 场景切点检测（复用 probeFfmpegCapabilities 与 runSpawnCommand）：
 * 尊重 CUTDESK_FFMPEG_PATH / CUTDESK_FFPROBE_PATH，带超时保护与 AbortSignal 级联清理。
 */
export async function detectVideoSceneCuts(
  videoAbsPath: string,
  options?: {
    threshold?: number;
    minSegmentSec?: number;
    maxCuts?: number;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<VideoShotDetectionResult> {
  const caps = await probeFfmpegCapabilities();
  if (!caps.available) {
    throw new Error('宿主机未检测到可用 FFmpeg，无法执行视频场景切点检测。');
  }

  const threshold = options?.threshold ?? 0.32;
  const minSegmentSec = options?.minSegmentSec ?? 0.6;
  const maxCuts = options?.maxCuts ?? 40;
  const timeoutMs = options?.timeoutMs ?? 120_000;
  const totalDurationSec = await probeVideoDurationSec(videoAbsPath, options?.signal, Math.min(timeoutMs, 30_000));

  const rawPoints: number[] = [];
  const ptsRegex = /pts_time:([0-9]+(?:\.[0-9]+)?)/g;

  await runSpawnCommand(
    caps.ffmpegPath,
    [
      '-hide_banner',
      '-i',
      videoAbsPath,
      '-vf',
      `select='gt(scene,${threshold.toFixed(2)})',showinfo`,
      '-f',
      'null',
      '-',
    ],
    {
      signal: options?.signal,
      timeoutMs,
      onStderrChunk: (chunk) => {
        for (const match of chunk.matchAll(ptsRegex)) {
          const sec = Number.parseFloat(match[1]!);
          if (Number.isFinite(sec) && sec > minSegmentSec && sec < totalDurationSec - 0.2) {
            rawPoints.push(Math.round(sec * 100) / 100);
          }
        }
      },
    },
  );

  // 合并过近切点并构建连续镜头区间
  const filteredBounds: number[] = [0];
  for (const pt of rawPoints.sort((a, b) => a - b)) {
    const prev = filteredBounds[filteredBounds.length - 1]!;
    if (pt - prev >= minSegmentSec && filteredBounds.length < maxCuts) {
      filteredBounds.push(pt);
    }
  }
  filteredBounds.push(totalDurationSec);

  const cuts: DetectedShotCut[] = [];
  for (let i = 0; i < filteredBounds.length - 1; i += 1) {
    const startSec = filteredBounds[i]!;
    const endSec = filteredBounds[i + 1]!;
    const durationSec = Math.max(0.5, Math.round((endSec - startSec) * 100) / 100);
    cuts.push({ index: i + 1, startSec, endSec, durationSec });
  }

  return { totalDurationSec, cuts };
}
