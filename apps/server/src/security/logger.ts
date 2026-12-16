import fs from 'node:fs';
import path from 'node:path';
import pino, { type Logger } from 'pino';

const MAX_LOG_FILE_BYTES = 5 * 1024 * 1024;
const MAX_READ_TAIL_BYTES = 1024 * 1024;

interface ClosableLogDestination {
  flushSync?: () => void;
  end?: () => void;
  destroy?: () => void;
}

/** 追踪带持久化文件流的 Logger，供关服时同步刷盘并释放 OS 文件描述符（防 Windows EBUSY） */
const loggerFileDestinations = new WeakMap<Logger, ClosableLogDestination>();

/** 全局自动脱敏路径清单（天然支撑 M3 一键导出脱敏诊断包，杜绝凭据入日志） */
export const LOGGER_REDACT_PATHS = [
  'apiKey',
  'api_key',
  'encryptedApiKey',
  'encrypted_api_key',
  'accessToken',
  'secretKey',
  'localHandshakeToken',
  'authorization',
  'Authorization',
  '*.apiKey',
  '*.api_key',
  '*.encryptedApiKey',
  '*.accessToken',
  '*.secretKey',
  '*.authorization',
  '*.Authorization',
  'req.headers.authorization',
  'headers.authorization',
  'headers.Authorization',
];

export interface CreateLoggerOptions {
  logFilePath?: string;
}

const LOG_LINE_REDACT_RULES: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, replacement: 'Bearer [REDACTED]' },
  { pattern: /\bsk-[A-Za-z0-9_-]{8,}/g, replacement: '[REDACTED]' },
  { pattern: /\bAIza[0-9A-Za-z_-]{20,}/g, replacement: '[REDACTED]' },
  { pattern: /\benc:v1:[A-Za-z0-9+/=:-]+/g, replacement: '[REDACTED]' },
  { pattern: /([?&]token=)[^&\s"']+/gi, replacement: '$1[REDACTED]' },
];

/** 对单行日志做二次防御正则脱敏，防止上游错误文本透传明文凭据 */
function redactLogLine(line: string): string {
  let result = line;
  for (const rule of LOG_LINE_REDACT_RULES) {
    result = result.replace(rule.pattern, rule.replacement);
  }
  return result;
}

/** 启动前若主日志文件超过 5MB 则归档轮转，防止本地磁盘无限膨胀 */
function rotateOversizedLogFile(logFilePath: string): void {
  if (!fs.existsSync(logFilePath)) return;
  const stat = fs.statSync(logFilePath);
  if (stat.size <= MAX_LOG_FILE_BYTES) return;
  const archivePath = `${logFilePath}.1`;
  fs.rmSync(archivePath, { force: true });
  fs.renameSync(logFilePath, archivePath);
}

/** 创建带自动脱敏规则的 pino 日志器，可选同时持久化落盘至本地日志文件 */
export function createLogger(
  level: pino.LevelWithSilent = 'info',
  options?: CreateLoggerOptions,
): Logger {
  const pinoOptions: pino.LoggerOptions = {
    level,
    redact: {
      paths: LOGGER_REDACT_PATHS,
      censor: '[REDACTED]',
    },
    base: { service: 'cutdesk-server' },
  };

  const logFilePath = options?.logFilePath?.trim();
  if (!logFilePath || level === 'silent') {
    return pino(pinoOptions);
  }

  fs.mkdirSync(path.dirname(logFilePath), { recursive: true });
  rotateOversizedLogFile(logFilePath);

  // sync: true 保障测试读取与进程崩溃前日志立即落盘，避免缓冲区丢尾
  const fileDest = pino.destination({
    dest: logFilePath,
    append: true,
    mkdir: true,
    sync: true,
  });
  const multistream = pino.multistream([
    { level, stream: process.stdout },
    { level, stream: fileDest },
  ]);
  const logger = pino(pinoOptions, multistream);
  loggerFileDestinations.set(logger, fileDest as ClosableLogDestination);
  return logger;
}

/** 同步刷盘并释放 Logger 关联的本地日志文件描述符（幂等，防止 Windows 清理临时目录报 EBUSY） */
export function closeLogger(logger: Logger): void {
  const dest = loggerFileDestinations.get(logger);
  if (!dest) return;
  loggerFileDestinations.delete(logger);
  try {
    dest.flushSync?.();
  } catch (_err) {
    // 若流已处于关闭态则忽略刷盘异常，继续释放句柄
  }
  try {
    dest.end?.();
  } catch (_err) {
    dest.destroy?.();
  }
}

/** 读取日志文件尾部最多 maxLines 行并执行二次正则脱敏，供诊断包安全导出 */
export function readRecentRedactedLogs(logFilePath: string, maxLines = 300): string[] {
  if (maxLines <= 0 || !fs.existsSync(logFilePath)) return [];
  const stat = fs.statSync(logFilePath);
  if (stat.size === 0) return [];

  let rawText: string;
  if (stat.size <= MAX_READ_TAIL_BYTES) {
    rawText = fs.readFileSync(logFilePath, 'utf8');
  } else {
    const startOffset = stat.size - MAX_READ_TAIL_BYTES;
    const fd = fs.openSync(logFilePath, 'r');
    try {
      const buffer = Buffer.allocUnsafe(MAX_READ_TAIL_BYTES);
      const bytesRead = fs.readSync(fd, buffer, 0, MAX_READ_TAIL_BYTES, startOffset);
      rawText = buffer.subarray(0, bytesRead).toString('utf8');
      const firstNewline = rawText.indexOf('\n');
      if (firstNewline >= 0) {
        rawText = rawText.slice(firstNewline + 1);
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  return rawText
    .split(/\r?\n/)
    .filter((line) => line.length > 0)
    .slice(-maxLines)
    .map(redactLogLine);
}
