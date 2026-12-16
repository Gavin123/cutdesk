import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SubscriptionCredentialSource, SubscriptionProviderId } from '@cutdesk/shared';
import { eq, like } from 'drizzle-orm';
import type { CutDeskDb } from '../db/client.js';
import { systemSettings } from '../db/schema/foundation.js';
import { decryptSecret, encryptSecret } from '../security/crypto.js';

export const SUBSCRIPTION_CRED_KEY_PREFIX = '_internal_subscription_cred:';

/** 持久化在 SQLite 中的标准 OAuth 订阅凭据结构（与 pi-ai OAuthCredential 完全同构） */
export interface StoredSubscriptionCredential {
  type: 'oauth';
  access: string;
  refresh: string;
  expires: number;
  source: SubscriptionCredentialSource;
  email?: string;
  displayName?: string;
  extra?: Record<string, unknown>;
  updatedAt: string;
}

interface EncryptedSettingEnvelope {
  encrypted: string;
  providerId: SubscriptionProviderId;
  updatedAt: string;
}

/** 脱敏日志与报错中的 OAuth 令牌、JWT 与 Bearer 凭据 */
export function redactSubscriptionSecrets(text: string): string {
  return text
    .replace(/(Bearer\s+)[A-Za-z0-9._\-~+/]+=*/gi, '$1***REDACTED***')
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '***JWT_REDACTED***')
    .replace(/\b(sk-[A-Za-z0-9_-]{12,}|xai-[A-Za-z0-9_-]{12,})\b/g, '***KEY_REDACTED***')
    .replace(/("(?:access|refresh|access_token|refresh_token|accessToken|refreshToken|key|id_token)"\s*:\s*")[^"]+(")/gi, '$1***REDACTED***$2');
}

/** 安全解码 JWT Payload（仅做 UI 展示用 email/exp/accountId 提取，不做验签） */
export function decodeJwtPayloadSafe(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const parsed: unknown = JSON.parse(Buffer.from(normalized, 'base64').toString('utf8'));
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 10_000_000_000 ? Math.floor(raw * 1000) : Math.floor(raw);
  }
  if (typeof raw === 'string' && raw.trim()) {
    const num = Number(raw.trim());
    if (Number.isFinite(num) && num > 0) {
      return num < 10_000_000_000 ? Math.floor(num * 1000) : Math.floor(num);
    }
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

/** 从 access_token / id_token JWT 提取常见账号信息与过期时间 */
export function extractAccountInfoFromToken(
  accessToken: string,
  idToken?: string,
): { email?: string; displayName?: string; expiresMs?: number; accountId?: string } {
  const accessClaims = decodeJwtPayloadSafe(accessToken);
  const idClaims = idToken ? decodeJwtPayloadSafe(idToken) : null;
  const openaiAuth = (accessClaims?.['https://api.openai.com/auth'] ??
    idClaims?.['https://api.openai.com/auth']) as Record<string, unknown> | undefined;
  const email =
    readNonEmptyString(idClaims?.['email']) ??
    readNonEmptyString(accessClaims?.['email']);
  const displayName =
    readNonEmptyString(idClaims?.['name']) ??
    readNonEmptyString(accessClaims?.['name']) ??
    readNonEmptyString(idClaims?.['preferred_username']);
  const accountId = readNonEmptyString(openaiAuth?.['chatgpt_account_id']);
  const expiresMs = parseTimestampMs(accessClaims?.['exp']);
  return {
    ...(email ? { email } : {}),
    ...(displayName ? { displayName } : {}),
    ...(expiresMs !== undefined ? { expiresMs } : {}),
    ...(accountId ? { accountId } : {}),
  };
}

/** 获取各订阅提供方对应的本机官方 CLI 凭据路径（仅只读探测，绝不回写外部 CLI 文件） */
export function getLocalCliAuthPath(providerId: SubscriptionProviderId): string | null {
  if (providerId === 'openai-codex') {
    return process.env['CUTDESK_CODEX_AUTH_PATH']?.trim() || path.join(os.homedir(), '.codex', 'auth.json');
  }
  if (providerId === 'claude-oauth') {
    return process.env['CUTDESK_CLAUDE_AUTH_PATH']?.trim() || path.join(os.homedir(), '.claude', '.credentials.json');
  }
  if (providerId === 'grok-build') {
    return process.env['CUTDESK_GROK_CLI_AUTH_PATH']?.trim() || path.join(os.homedir(), '.grok', 'auth.json');
  }
  return null;
}

/** 解析本机官方 CLI 凭据文件（支持 Codex ~/.codex/auth.json 与 Claude ~/.claude/.credentials.json） */
export function parseLocalCliCredential(
  providerId: SubscriptionProviderId,
  rawJson: unknown,
  source: SubscriptionCredentialSource = 'local_cli',
): StoredSubscriptionCredential {
  if (rawJson === null || typeof rawJson !== 'object' || Array.isArray(rawJson)) {
    throw new Error('凭据文件不是合法 JSON 对象。');
  }
  const root = rawJson as Record<string, unknown>;
  const nowIso = new Date().toISOString();

  if (providerId === 'openai-codex') {
    const tokens =
      root['tokens'] && typeof root['tokens'] === 'object' && !Array.isArray(root['tokens'])
        ? (root['tokens'] as Record<string, unknown>)
        : root;
    const access = readNonEmptyString(tokens['access_token']) ?? readNonEmptyString(tokens['access']);
    const refresh = readNonEmptyString(tokens['refresh_token']) ?? readNonEmptyString(tokens['refresh']) ?? '';
    const idToken = readNonEmptyString(tokens['id_token']);
    if (!access) throw new Error('未在 Codex 凭据文件中找到 access_token。');
    const claims = extractAccountInfoFromToken(access, idToken);
    const accountId = readNonEmptyString(tokens['account_id']) ?? claims.accountId;
    const expires =
      parseTimestampMs(tokens['expires_at']) ??
      parseTimestampMs(tokens['expires']) ??
      claims.expiresMs ??
      Date.now() + 3600_000;
    return {
      type: 'oauth',
      access,
      refresh,
      expires,
      source,
      ...(claims.email ? { email: claims.email } : {}),
      ...(claims.displayName ? { displayName: claims.displayName } : {}),
      ...(accountId ? { extra: { accountId } } : {}),
      updatedAt: nowIso,
    };
  }

  if (providerId === 'claude-oauth') {
    const oauth =
      root['claudeAiOauth'] && typeof root['claudeAiOauth'] === 'object' && !Array.isArray(root['claudeAiOauth'])
        ? (root['claudeAiOauth'] as Record<string, unknown>)
        : root;
    const access = readNonEmptyString(oauth['accessToken']) ?? readNonEmptyString(oauth['access_token']) ?? readNonEmptyString(oauth['access']);
    const refresh = readNonEmptyString(oauth['refreshToken']) ?? readNonEmptyString(oauth['refresh_token']) ?? readNonEmptyString(oauth['refresh']) ?? '';
    if (!access) throw new Error('未在 Claude 凭据文件中找到 accessToken。');
    const expires =
      parseTimestampMs(oauth['expiresAt']) ??
      parseTimestampMs(oauth['expires_at']) ??
      parseTimestampMs(oauth['expires']) ??
      Date.now() + 3600_000;
    const claims = extractAccountInfoFromToken(access);
    return {
      type: 'oauth',
      access,
      refresh,
      expires,
      source,
      ...(claims.email ? { email: claims.email } : {}),
      ...(claims.displayName ? { displayName: claims.displayName } : {}),
      updatedAt: nowIso,
    };
  }

  throw new Error(`提供方 "${providerId}" 不支持此本机 CLI 凭据解析格式。`);
}

/** 从本机文件安全读取 JSON 凭据（拒绝软链接与超 1MB 文件） */
export function readLocalCliJsonSafe(filePath: string): unknown {
  const stat = fs.lstatSync(filePath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('出于安全限制，仅允许读取常规凭据文件。');
  }
  if (stat.size > 1024 * 1024) {
    throw new Error('凭据文件体积超过 1MB 上限。');
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
}

/** 基于 SQLite system_settings（_internal_ 前缀 + AES-256-GCM）的并发安全订阅凭据仓库 */
export class SubscriptionVault {
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly db: CutDeskDb,
    private readonly masterKey: Buffer,
  ) {}

  private keyFor(providerId: SubscriptionProviderId): string {
    return `${SUBSCRIPTION_CRED_KEY_PREFIX}${providerId}`;
  }

  /** 按 providerId 串行执行读写回调，严格满足 pi-ai CredentialStore 防并发双刷语义 */
  private enqueue<T>(providerId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(providerId) ?? Promise.resolve();
    const next = prev.then(task, task);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.locks.set(providerId, tail);
    void tail.finally(() => {
      if (this.locks.get(providerId) === tail) this.locks.delete(providerId);
    });
    return next;
  }

  readSync(providerId: SubscriptionProviderId): StoredSubscriptionCredential | undefined {
    const row = this.db
      .select()
      .from(systemSettings)
      .where(eq(systemSettings.key, this.keyFor(providerId)))
      .get();
    if (!row) return undefined;
    const envelope = JSON.parse(row.valueJson) as EncryptedSettingEnvelope;
    const plaintext = decryptSecret(envelope.encrypted, this.masterKey);
    return JSON.parse(plaintext) as StoredSubscriptionCredential;
  }

  async read(providerId: SubscriptionProviderId): Promise<StoredSubscriptionCredential | undefined> {
    return this.readSync(providerId);
  }

  listProviderIdsSync(): SubscriptionProviderId[] {
    const rows = this.db
      .select({ key: systemSettings.key })
      .from(systemSettings)
      .where(like(systemSettings.key, `${SUBSCRIPTION_CRED_KEY_PREFIX}%`))
      .all();
    return rows.map((r) => r.key.slice(SUBSCRIPTION_CRED_KEY_PREFIX.length) as SubscriptionProviderId);
  }

  writeSync(providerId: SubscriptionProviderId, credential: StoredSubscriptionCredential): void {
    const now = new Date().toISOString();
    const record: StoredSubscriptionCredential = { ...credential, updatedAt: now };
    const envelope: EncryptedSettingEnvelope = {
      encrypted: encryptSecret(JSON.stringify(record), this.masterKey),
      providerId,
      updatedAt: now,
    };
    this.db
      .insert(systemSettings)
      .values({ key: this.keyFor(providerId), valueJson: JSON.stringify(envelope), updatedAt: now })
      .onConflictDoUpdate({
        target: systemSettings.key,
        set: { valueJson: JSON.stringify(envelope), updatedAt: now },
      })
      .run();
  }

  async modify(
    providerId: SubscriptionProviderId,
    fn: (
      current: StoredSubscriptionCredential | undefined,
    ) => Promise<StoredSubscriptionCredential | undefined>,
  ): Promise<StoredSubscriptionCredential | undefined> {
    return this.enqueue(providerId, async () => {
      const current = this.readSync(providerId);
      const next = await fn(current);
      if (next !== undefined) {
        this.writeSync(providerId, next);
        return next;
      }
      return current;
    });
  }

  async delete(providerId: SubscriptionProviderId): Promise<boolean> {
    return this.enqueue(providerId, async () => {
      const existed = Boolean(this.readSync(providerId));
      this.db.delete(systemSettings).where(eq(systemSettings.key, this.keyFor(providerId))).run();
      return existed;
    });
  }
}
