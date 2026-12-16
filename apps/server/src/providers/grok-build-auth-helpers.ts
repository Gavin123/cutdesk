import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProviderError } from '@cutdesk/providers';
import { resolveSafePath } from '../security/path-guard.js';

export const GROK_API_BASE = 'https://api.x.ai/v1';
export const GROK_AUTH_ISSUER = 'https://auth.x.ai';
export const GROK_TOKEN_URL = 'https://auth.x.ai/oauth2/token';
export const GROK_DEVICE_CODE_URL = 'https://auth.x.ai/oauth2/device/code';
export const GROK_USERINFO_URL = 'https://auth.x.ai/oauth2/userinfo';
export const DEFAULT_GROK_CLIENT_ID = 'b1a00492-073a-47ea-816f-4c329264a828';
/** xAI api.x.ai 强制要求 OAuth2 令牌携带 api:access（缺此 scope 会稳定返回 HTTP 403 permission-denied） */
export const DEFAULT_GROK_OAUTH_SCOPE = 'openid profile email offline_access grok-cli:access api:access';
export const GROK_REQUIRED_API_SCOPE = 'api:access';

const MAX_AUTH_FILE_BYTES = 256 * 1024;
const VAULT_REL_PATH = 'grok-vault/auth.json';

export type GrokAuthSource = 'vault' | 'local_cli' | 'inline' | 'custom_path' | 'api_key';

export interface GrokAuthRecord {
  key: string;
  refreshToken?: string;
  expiresAt?: string;
  expiresAtMs?: number;
  issuer: string;
  clientId: string;
  email?: string;
  displayName?: string;
  userId?: string;
  teamId?: string;
  scope?: string;
  tokenType?: string;
}

export interface ResolvedGrokAuth {
  record: GrokAuthRecord;
  source: GrokAuthSource;
  filePath?: string;
  mtimeMs?: number;
}

export function readNonEmptyStr(val: unknown): string | undefined {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function parseJsonObjectSafe(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch (_err) {
    return null;
  }
}

/** 全面脱敏 Grok 令牌、JWT、Refresh Token 与设备码，杜绝凭据泄露 */
export function redactGrokSecrets(raw: string): string {
  return raw
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/\bxai-[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    .replace(
      /(["']?(?:access_token|refresh_token|id_token|device_code|client_secret)["']?\s*[:=]\s*["']?)[^\s"',&}]+/gi,
      '$1[REDACTED]',
    )
    .replace(/([?&](?:access_token|refresh_token|token|code)=)[^&\s"']+/gi, '$1[REDACTED]');
}

/** 解析过期时间戳（兼容纳秒精度 RFC3339、ISO-8601 与 Unix 秒/毫秒） */
export function parseGrokExpiresAtMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  const trimmed = readNonEmptyStr(raw);
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    return Number.isFinite(num) && num > 0
      ? num < 1e12 ? Math.round(num * 1000) : Math.round(num)
      : undefined;
  }
  // 将超过 3 位的小数秒（如纳秒 .123456789Z）截断为毫秒以便 Date.parse 稳定解析
  const ms = Date.parse(trimmed.replace(/(\.\d{3})\d+(?=(?:Z|[+-]\d{2}:?\d{2})$)/i, '$1'));
  return Number.isFinite(ms) ? ms : undefined;
}

export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  return parseJsonObjectSafe(Buffer.from(parts[1], 'base64url').toString('utf8'));
}

/** 校验 OAuth 令牌是否包含调用 api.x.ai 必需的 api:access scope（纯 API Key 或无 scope 声明时放行） */
export function hasGrokApiAccessScope(record: Pick<GrokAuthRecord, 'key' | 'scope'>): boolean {
  const jwt = record.key ? decodeJwtPayload(record.key) : null;
  const rawScope = readNonEmptyStr(record.scope) ?? readNonEmptyStr(jwt?.['scope']);
  if (!rawScope) return true;
  return rawScope.split(/\s+/).includes(GROK_REQUIRED_API_SCOPE);
}

function parseEntry(
  entry: Record<string, unknown>,
  issuerHint?: string,
  clientIdHint?: string,
): GrokAuthRecord {
  const key = readNonEmptyStr(entry['key']) ?? readNonEmptyStr(entry['access_token']) ?? '';
  const refreshToken = readNonEmptyStr(entry['refresh_token']) ?? readNonEmptyStr(entry['refreshToken']);
  if (!key && !refreshToken) {
    throw new ProviderError('PROVIDER_AUTH_FAILED', 'Grok auth.json 缺少有效的 key/access_token 或 refresh_token。');
  }
  const jwt = key ? decodeJwtPayload(key) : null;
  const expiresAtMs =
    parseGrokExpiresAtMs(entry['expires_at'] ?? entry['expiresAt']) ?? parseGrokExpiresAtMs(jwt?.['exp']);
  const email = readNonEmptyStr(entry['email']) ?? readNonEmptyStr(jwt?.['email']);
  const displayName =
    readNonEmptyStr(entry['display_name']) ??
    readNonEmptyStr(entry['displayName']) ??
    readNonEmptyStr(entry['name']) ??
    readNonEmptyStr(jwt?.['name']);
  const userId = readNonEmptyStr(entry['user_id']) ?? readNonEmptyStr(jwt?.['sub']);
  const teamId = readNonEmptyStr(entry['team_id']);
  const scope = readNonEmptyStr(entry['scope']);
  const tokenType = readNonEmptyStr(entry['token_type']);
  return {
    key,
    issuer: readNonEmptyStr(entry['issuer']) ?? issuerHint ?? GROK_AUTH_ISSUER,
    clientId: readNonEmptyStr(entry['client_id']) ?? readNonEmptyStr(entry['clientId']) ?? clientIdHint ?? DEFAULT_GROK_CLIENT_ID,
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiresAtMs !== undefined ? { expiresAtMs, expiresAt: new Date(expiresAtMs).toISOString() } : {}),
    ...(email ? { email } : {}),
    ...(displayName ? { displayName } : {}),
    ...(userId ? { userId } : {}),
    ...(teamId ? { teamId } : {}),
    ...(scope ? { scope } : {}),
    ...(tokenType ? { tokenType } : {}),
  };
}

/** 解析 Grok auth.json（兼容 { "https://auth.x.ai::<clientId>": {...} } 与扁平对象） */
export function parseGrokAuthDocument(raw: string | Record<string, unknown>): GrokAuthRecord {
  const obj = typeof raw === 'string' ? parseJsonObjectSafe(raw.trim()) : raw;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new ProviderError('PROVIDER_AUTH_FAILED', 'Grok auth.json 必须是合法的 JSON 对象。');
  }
  const keyed: Array<{ record: GrokAuthRecord; preferred: boolean }> = [];
  for (const [mapKey, val] of Object.entries(obj)) {
    const sep = mapKey.indexOf('::');
    if (sep <= 0 || val === null || typeof val !== 'object' || Array.isArray(val)) continue;
    const issuerHint = mapKey.slice(0, sep).trim();
    const clientIdHint = mapKey.slice(sep + 2).trim();
    try {
      keyed.push({
        record: parseEntry(val as Record<string, unknown>, issuerHint, clientIdHint),
        preferred: issuerHint === GROK_AUTH_ISSUER,
      });
    } catch (_err) {
      // 跳过无效嵌套项，继续检查其余键
    }
  }
  if (keyed.length > 0) {
    keyed.sort((a, b) =>
      a.preferred !== b.preferred ? (a.preferred ? -1 : 1) : (b.record.expiresAtMs ?? 0) - (a.record.expiresAtMs ?? 0),
    );
    return keyed[0]!.record;
  }
  return parseEntry(obj);
}

export const getGrokVaultPath = (dataDir: string): string => resolveSafePath(dataDir, VAULT_REL_PATH);

export const getLocalGrokCliAuthPath = (): string =>
  process.env['CUTDESK_GROK_CLI_AUTH_PATH']?.trim() || path.join(os.homedir(), '.grok', 'auth.json');

const looksLikeJsonPath = (s: string): boolean =>
  !s.startsWith('{') &&
  !/[\r\n\0]/.test(s) &&
  s.toLowerCase().endsWith('.json') &&
  (s.startsWith('/') || s.startsWith('~/') || /^[a-zA-Z]:[\\/]/.test(s));

/** 安全校验并读取本机 .json 凭据文件（拦截目录穿越、悬空软链与超大文件） */
export function readSafeLocalJsonFile(rawPath: string): { text: string; realPath: string; mtimeMs: number } {
  if (rawPath.includes('\0') || /[\r\n]/.test(rawPath) || rawPath.split(/[\\/]/).includes('..')) {
    throw new ProviderError('PATH_TRAVERSAL_BLOCKED', 'Grok 凭据路径包含非法字符或上级目录跳转。');
  }
  const expanded = rawPath.startsWith('~/') ? path.join(os.homedir(), rawPath.slice(2)) : rawPath;
  if (!path.isAbsolute(expanded) || !expanded.toLowerCase().endsWith('.json')) {
    throw new ProviderError('VALIDATION_ERROR', 'Grok 凭据仅支持本机 .json 绝对路径。');
  }
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(expanded);
  } catch (_err) {
    throw new ProviderError('PROVIDER_AUTH_FAILED', `无法读取 Grok 凭据文件：${path.basename(expanded)}`);
  }
  if (lstat.isSymbolicLink() && !fs.existsSync(expanded)) {
    throw new ProviderError('PATH_TRAVERSAL_BLOCKED', '拒绝读取悬空符号链接。');
  }
  const realPath = fs.realpathSync(expanded);
  const stat = fs.statSync(realPath);
  if (!realPath.toLowerCase().endsWith('.json') || !stat.isFile() || stat.size > MAX_AUTH_FILE_BYTES) {
    throw new ProviderError('VALIDATION_ERROR', 'Grok 凭据必须是 256KB 以内的普通 .json 文件。');
  }
  return { text: fs.readFileSync(realPath, 'utf8'), realPath, mtimeMs: stat.mtimeMs };
}

export function tryReadAuthFile(filePath: string, source: 'vault' | 'local_cli'): ResolvedGrokAuth | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    const file = readSafeLocalJsonFile(filePath);
    return { record: parseGrokAuthDocument(file.text), source, filePath: file.realPath, mtimeMs: file.mtimeMs };
  } catch (_err) {
    return null;
  }
}

/** 原子 0o600 落盘至受控保险箱 ${dataDir}/grok-vault/auth.json */
export function writeGrokVaultAtomic(dataDir: string, record: GrokAuthRecord): void {
  const vaultPath = getGrokVaultPath(dataDir);
  fs.mkdirSync(path.dirname(vaultPath), { recursive: true, mode: 0o700 });
  const doc = {
    [`${record.issuer}::${record.clientId}`]: {
      key: record.key,
      ...(record.refreshToken ? { refresh_token: record.refreshToken } : {}),
      ...(record.expiresAt ? { expires_at: record.expiresAt } : {}),
      ...(record.email ? { email: record.email } : {}),
      ...(record.displayName ? { display_name: record.displayName } : {}),
      ...(record.userId ? { user_id: record.userId } : {}),
      ...(record.teamId ? { team_id: record.teamId } : {}),
      ...(record.scope ? { scope: record.scope } : {}),
      token_type: record.tokenType ?? 'Bearer',
    },
  };
  const tmpPath = `${vaultPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(doc, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, vaultPath);
}

/** 比较保险箱与本机 ~/.grok/auth.json 择新使用（绝不修改用户 ~/.grok/auth.json） */
export function resolveGrokAuth(dataDir: string, apiKeyOrPath?: string): ResolvedGrokAuth | null {
  const trimmed = apiKeyOrPath?.trim();
  if (trimmed) {
    if (trimmed.startsWith('{')) return { record: parseGrokAuthDocument(trimmed), source: 'inline' };
    if (looksLikeJsonPath(trimmed)) {
      const file = readSafeLocalJsonFile(trimmed);
      return { record: parseGrokAuthDocument(file.text), source: 'custom_path', filePath: file.realPath, mtimeMs: file.mtimeMs };
    }
    return { record: { key: trimmed, issuer: GROK_AUTH_ISSUER, clientId: DEFAULT_GROK_CLIENT_ID }, source: 'api_key' };
  }
  const vault = tryReadAuthFile(getGrokVaultPath(dataDir), 'vault');
  const cli = tryReadAuthFile(getLocalGrokCliAuthPath(), 'local_cli');
  if (!vault || !cli) return vault ?? cli;
  // 具备 api:access 权限的凭据绝对优先于缺少该 scope 的旧版授权凭据
  const vHasApi = hasGrokApiAccessScope(vault.record);
  const cHasApi = hasGrokApiAccessScope(cli.record);
  if (vHasApi !== cHasApi) return vHasApi ? vault : cli;
  const vExp = vault.record.expiresAtMs ?? 0;
  const cExp = cli.record.expiresAtMs ?? 0;
  if (vExp !== cExp) return vExp > cExp ? vault : cli;
  return (vault.mtimeMs ?? 0) >= (cli.mtimeMs ?? 0) ? vault : cli;
}
