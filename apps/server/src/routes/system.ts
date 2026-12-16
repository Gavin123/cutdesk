import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { desc } from 'drizzle-orm';
import { Hono } from 'hono';
import { mcpServers } from '../db/schema/agent.js';
import { providerConfigs } from '../db/schema/foundation.js';
import { probeFfmpegCapabilities, runSpawnCommand } from '../media/ffmpeg-runner.js';
import { decryptSecret, maskApiKey } from '../security/crypto.js';
import { readRecentRedactedLogs } from '../security/logger.js';
import type { CutDeskAppDeps } from './types.js';

interface OptionalToolStatus {
  available: boolean;
  version: string | null;
}

let cachedYtDlpStatus: OptionalToolStatus | null = null;

/** 探测可选依赖 yt-dlp 可用性（仅爆款拉片网页链接导入需要，结果内存缓存防重复拉起子进程） */
async function probeOptionalYtDlp(forceRefresh: boolean): Promise<OptionalToolStatus> {
  if (cachedYtDlpStatus && !forceRefresh) return cachedYtDlpStatus;
  try {
    const res = await runSpawnCommand('yt-dlp', ['--version'], { timeoutMs: 2500 });
    const ver = res.stdout.trim().split(/\r?\n/)[0]?.trim() || null;
    cachedYtDlpStatus = { available: true, version: ver };
  } catch {
    cachedYtDlpStatus = { available: false, version: null };
  }
  return cachedYtDlpStatus;
}

const requireFromHere = createRequire(import.meta.url);
const APP_VERSION: string = (() => {
  try {
    const pkg = requireFromHere('../../package.json') as { version?: string };
    return pkg.version?.trim() || '0.1.0';
  } catch (_err) {
    return '0.1.0';
  }
})();
const DIAGNOSTICS_LOG_MAX_LINES = 300;

/** 剥离 baseUrl 中的用户名、密码与查询参数（防止 ?key=... 或 basic auth 随诊断包泄漏） */
function sanitizeBaseUrlForDiagnostics(rawUrl: string | null): string | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return `${parsed.origin}${parsed.pathname}`;
  } catch (_err) {
    return trimmed.replace(/\/\/[^/@]+@/, '//').replace(/[?#].*$/, '');
  }
}

/** 查询 SQLite 当前排队、执行中或轮询中的活跃任务总数 */
function queryActiveJobCount(deps: CutDeskAppDeps): number {
  const row = deps.sqlite
    .prepare("SELECT COUNT(*) AS count FROM jobs WHERE status IN ('queued', 'running', 'polling')")
    .get() as { count: number };
  return row.count;
}

/** 安全获取渠道密钥掩码（单个历史密文损坏时不阻断诊断包导出，且绝不泄露密文或明文） */
function maskProviderSecretSafely(
  encryptedApiKey: string | null,
  masterKey: Buffer,
): string | null {
  if (!encryptedApiKey) return null;
  try {
    return maskApiKey(decryptSecret(encryptedApiKey, masterKey));
  } catch (_err) {
    return '[UNREADABLE_SECRET]';
  }
}

/** 计算当前 SQLite 数据库文件体积（字节） */
function readDbSizeBytes(dbPath: string): number {
  if (dbPath === ':memory:' || !fs.existsSync(dbPath)) return 0;
  return fs.statSync(dbPath).size;
}

/** 创建 M3 运行态观测与严格脱敏诊断包导出路由（/api/v1/system） */
export function createSystemRoutes(deps: CutDeskAppDeps): Hono {
  const router = new Hono();

  router.get('/runtime-status', async (c) => {
    const sqliteJournalMode = deps.sqlite.pragma('journal_mode', { simple: true }) as string;
    const activeJobCount = queryActiveJobCount(deps);
    const forceRefresh = c.req.query('refresh') === '1';
    const [ffmpeg, ytDlp] = await Promise.all([
      probeFfmpegCapabilities(forceRefresh, deps.config.dataDir),
      probeOptionalYtDlp(forceRefresh),
    ]);

    return c.json({
      ok: true,
      data: {
        version: APP_VERSION,
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        dataDir: deps.config.dataDir,
        binDir: path.join(deps.config.dataDir, 'bin'),
        dbPath: deps.config.dbPath,
        sqliteJournalMode,
        activeJobCount,
        ffmpeg,
        optionalTools: { ytDlp },
      },
    });
  });

  router.get('/diagnostics-bundle', async (c) => {
    const sqliteJournalMode = deps.sqlite.pragma('journal_mode', { simple: true }) as string;
    const activeJobCount = queryActiveJobCount(deps);
    const ffmpeg = await probeFfmpegCapabilities(false, deps.config.dataDir);

    // 严格白名单字段映射：绝不输出任何剧目/剧本/分镜/资产/会话正文、密文或敏感配置
    const providerRows = deps.db
      .select()
      .from(providerConfigs)
      .orderBy(desc(providerConfigs.updatedAt))
      .all();
    const providers = providerRows.map((row) => ({
      id: row.id,
      providerId: row.providerId,
      name: row.name,
      modality: row.modality,
      baseUrl: sanitizeBaseUrlForDiagnostics(row.baseUrl),
      defaultModel: row.defaultModel,
      enabled: row.enabled,
      maskedApiKey: maskProviderSecretSafely(row.encryptedApiKey, deps.masterKey),
      hasRelayProfile: Boolean(row.relayProfileJson),
    }));

    const mcpRows = deps.db
      .select()
      .from(mcpServers)
      .orderBy(desc(mcpServers.updatedAt))
      .all();
    const sanitizedMcpServers = mcpRows.map((row) => ({
      id: row.id,
      name: row.name,
      transport: row.transport,
      enabled: row.enabled,
      lastProbeAt: row.lastProbeAt,
    }));

    const logFilePath = path.join(deps.config.dataDir, 'logs', 'cutdesk.log');
    const recentLogs = readRecentRedactedLogs(logFilePath, DIAGNOSTICS_LOG_MAX_LINES);

    return c.json({
      ok: true,
      data: {
        generatedAt: new Date().toISOString(),
        appVersion: APP_VERSION,
        runtime: {
          platform: process.platform,
          arch: process.arch,
          release: os.release(),
          nodeVersion: process.version,
          uptimeSec: Math.round(process.uptime()),
          totalMemMb: Math.round(os.totalmem() / (1024 * 1024)),
          freeMemMb: Math.round(os.freemem() / (1024 * 1024)),
        },
        paths: {
          dataDir: deps.config.dataDir,
          dbSizeBytes: readDbSizeBytes(deps.config.dbPath),
        },
        sqlite: {
          journalMode: sqliteJournalMode,
          activeJobCount,
        },
        ffmpeg,
        providers,
        mcpServers: sanitizedMcpServers,
        recentLogs,
      },
    });
  });

  return router;
}
