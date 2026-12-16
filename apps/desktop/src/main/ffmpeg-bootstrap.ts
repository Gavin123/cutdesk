import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export type FfmpegSourceKind = 'env' | 'data-dir-bin' | 'system-path' | 'missing';

export interface FfmpegCandidate {
  source: Exclude<FfmpegSourceKind, 'missing'>;
  ffmpegPath: string;
  ffprobePath: string;
}

export interface FfmpegBootstrapStatus {
  available: boolean;
  source: FfmpegSourceKind;
  ffmpegPath: string | null;
  ffprobePath: string | null;
  version: string | null;
  lgplEncoders: string[];
  complianceNotice: string;
  installGuide: string;
}

const LGPL_VIDEO_ENCODERS = [
  'h264_videotoolbox',
  'h264_nvenc',
  'h264_qsv',
  'h264_amf',
  'libopenh264',
  'mpeg4',
] as const;

export const LGPL_FFMPEG_COMPLIANCE_NOTICE =
  'CutDesk 严格遵循 FFmpeg LGPL 开源合规策略：优先调用宿主机硬件编码器（VideoToolbox / NVENC / QSV / AMF）与 libopenh264 软编兜底，绝不静态捆绑 GPL libx264。';

/** 为 macOS Finder/Spotlight 打包态补全常见 Homebrew 与系统工具 PATH（避免找不到已安装的 ffmpeg） */
export function buildAugmentedDesktopPath(
  basePath: string | undefined = process.env['PATH'],
  platform: NodeJS.Platform = process.platform,
): string {
  const sep = platform === 'win32' ? ';' : ':';
  const parts = (basePath ?? '').split(sep).filter((p) => p.trim().length > 0);
  if (platform === 'darwin') {
    for (const extra of ['/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin']) {
      if (!parts.includes(extra)) parts.push(extra);
    }
  }
  return parts.join(sep);
}

/** 生成清晰的 FFmpeg LGPL 获取与放置指引 */
export function buildFfmpegInstallGuide(dataDir: string, platform: NodeJS.Platform = process.platform): string {
  const binName = platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const targetBin = path.join(path.resolve(dataDir), 'bin', binName);
  if (platform === 'darwin') {
    return `请安装 LGPL FFmpeg（如 brew install ffmpeg），或将独立 LGPL 二进制放置于 ${targetBin}，也可设置环境变量 CUTDESK_FFMPEG_PATH。`;
  }
  if (platform === 'win32') {
    return `请下载独立 LGPL 构建版 FFmpeg 并将 ffmpeg.exe / ffprobe.exe 放入 ${path.dirname(targetBin)}，或加入系统 PATH / 配置 CUTDESK_FFMPEG_PATH。`;
  }
  return `请通过系统包管理器安装 FFmpeg，或将独立 LGPL 构建版放置于 ${targetBin} / 配置 CUTDESK_FFMPEG_PATH。`;
}

/** 按优先级生成 FFmpeg 探测候选列表：CUTDESK_FFMPEG_PATH > ${dataDir}/bin/ffmpeg(.exe) > 宿主机 PATH */
export function resolveFfmpegCandidatePaths(options: {
  dataDir: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
}): FfmpegCandidate[] {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const ffmpegBin = platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const ffprobeBin = platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';

  const candidates: FfmpegCandidate[] = [];
  const envFfmpeg = env['CUTDESK_FFMPEG_PATH']?.trim();
  const envFfprobe = env['CUTDESK_FFPROBE_PATH']?.trim();

  if (envFfmpeg) {
    const pathImpl = platform === 'win32' ? path.win32 : path.posix;
    const inferredProbe =
      envFfprobe ||
      (envFfmpeg.includes('/') || envFfmpeg.includes('\\')
        ? pathImpl.join(pathImpl.dirname(envFfmpeg), ffprobeBin)
        : ffprobeBin);
    candidates.push({
      source: 'env',
      ffmpegPath: envFfmpeg,
      ffprobePath: inferredProbe,
    });
  }

  const dataBinDir = path.join(path.resolve(options.dataDir), 'bin');
  candidates.push({
    source: 'data-dir-bin',
    ffmpegPath: path.join(dataBinDir, ffmpegBin),
    ffprobePath: path.join(dataBinDir, ffprobeBin),
  });

  candidates.push({
    source: 'system-path',
    ffmpegPath: ffmpegBin,
    ffprobePath: ffprobeBin,
  });

  return candidates;
}

/** 执行短超时子进程探测命令，不抛异常阻塞主进程启动 */
function execProbeCommand(
  binary: string,
  args: string[],
  env: Record<string, string | undefined>,
  timeoutMs = 4000,
): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn(binary, args, {
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...env, PATH: buildAugmentedDesktopPath(env['PATH']) },
    });
    let stdout = '';
    let settled = false;

    const done = (result: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
      done(null);
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.on('error', () => done(null));
    child.on('close', (code) => {
      done(code === 0 ? stdout : null);
    });
  });
}

/** 依次探测 LGPL FFmpeg 可用性、版本与合规视频编码器 */
export async function detectFfmpegBootstrap(
  dataDir: string,
  env: Record<string, string | undefined> = process.env,
): Promise<FfmpegBootstrapStatus> {
  const candidates = resolveFfmpegCandidatePaths({ dataDir, env });
  const installGuide = buildFfmpegInstallGuide(dataDir);

  for (const candidate of candidates) {
    if (candidate.source === 'data-dir-bin' && !fs.existsSync(candidate.ffmpegPath)) {
      continue;
    }

    const versionOut = await execProbeCommand(candidate.ffmpegPath, ['-version'], env);
    if (!versionOut) continue;

    const firstLine = versionOut.split(/\r?\n/)[0]?.trim() ?? null;
    const encodersOut =
      (await execProbeCommand(candidate.ffmpegPath, ['-hide_banner', '-encoders'], env)) ?? '';
    const lgplEncoders = LGPL_VIDEO_ENCODERS.filter((enc) =>
      new RegExp(`\\b${enc}\\b`).test(encodersOut),
    );
    const resolvedProbe =
      candidate.source === 'system-path' || fs.existsSync(candidate.ffprobePath)
        ? candidate.ffprobePath
        : null;

    return {
      available: true,
      source: candidate.source,
      ffmpegPath: candidate.ffmpegPath,
      ffprobePath: resolvedProbe,
      version: firstLine,
      lgplEncoders: [...lgplEncoders],
      complianceNotice: LGPL_FFMPEG_COMPLIANCE_NOTICE,
      installGuide,
    };
  }

  return {
    available: false,
    source: 'missing',
    ffmpegPath: null,
    ffprobePath: null,
    version: null,
    lgplEncoders: [],
    complianceNotice: LGPL_FFMPEG_COMPLIANCE_NOTICE,
    installGuide,
  };
}
