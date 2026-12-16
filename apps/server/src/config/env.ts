import path from 'node:path';

/** CutDesk 服务端运行配置（对应全部 CUTDESK_* 环境变量） */
export interface CutDeskServerConfig {
  dataDir: string;
  dbPath: string;
  host: string;
  port: number;
  accessToken?: string;
  /** 桌面端 UtilityProcess 注入的一次性本机握手 Token */
  localHandshakeToken?: string;
  secretKey?: string;
  marketRegistryUrl?: string;
  /** 桌面端生产态静态 Web 产物目录（web/dist） */
  staticWebDir?: string;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
}

export type CutDeskServerOverrides = Partial<CutDeskServerConfig>;

/** 判断是否绑定到本机回环地址 */
export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost';
}

/** 解析 CUTDESK_* 环境变量与覆盖项，非本机绑定缺失访问令牌时立即 Fail-Fast 拒绝启动 */
export function resolveServerConfig(
  overrides: CutDeskServerOverrides = {},
  env: Record<string, string | undefined> = process.env,
): CutDeskServerConfig {
  const dataDir = path.resolve(overrides.dataDir ?? env['CUTDESK_DATA_DIR'] ?? './data');
  const dbPath = path.resolve(
    overrides.dbPath ?? env['CUTDESK_DB_PATH'] ?? path.join(dataDir, 'cutdesk.db'),
  );
  const host = (overrides.host ?? env['CUTDESK_HOST'] ?? '127.0.0.1').trim();

  const rawPort = overrides.port ?? (env['CUTDESK_PORT'] ? Number(env['CUTDESK_PORT']) : 3456);
  if (!Number.isInteger(rawPort) || rawPort < 0 || rawPort > 65535) {
    throw new Error(`非法端口配置 CUTDESK_PORT="${String(rawPort)}"，必须为 0~65535 整数。`);
  }

  const accessToken = (overrides.accessToken ?? env['CUTDESK_ACCESS_TOKEN'])?.trim() || undefined;
  const localHandshakeToken = overrides.localHandshakeToken?.trim() || undefined;

  // 安全红线：监听非 127.0.0.1 地址时强制要求配置 CUTDESK_ACCESS_TOKEN
  if (!isLoopbackHost(host) && !accessToken) {
    throw new Error(
      `安全阻断：服务端绑定地址为 "${host}"（非 127.0.0.1 回环），必须显式配置 CUTDESK_ACCESS_TOKEN 访问密钥后才能启动。`,
    );
  }

  const secretKey = (overrides.secretKey ?? env['CUTDESK_SECRET_KEY'])?.trim() || undefined;
  const marketRegistryUrl =
    (overrides.marketRegistryUrl ?? env['CUTDESK_MARKET_REGISTRY_URL'])?.trim() || undefined;
  const staticWebDir = overrides.staticWebDir ? path.resolve(overrides.staticWebDir) : undefined;

  const rawLevel = overrides.logLevel ?? env['CUTDESK_LOG_LEVEL'] ?? 'info';
  const validLevels = new Set(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']);
  const logLevel = (
    validLevels.has(rawLevel) ? rawLevel : 'info'
  ) as CutDeskServerConfig['logLevel'];

  return {
    dataDir,
    dbPath,
    host,
    port: rawPort,
    accessToken,
    localHandshakeToken,
    secretKey,
    marketRegistryUrl,
    staticWebDir,
    logLevel,
  };
}
