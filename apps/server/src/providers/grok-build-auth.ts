import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ProviderError,
  type GrokAuthProviderPort,
  type GrokAuthTokenResult,
  type SafeHttpClientPort,
} from '@cutdesk/providers';
import {
  decodeJwtPayload, DEFAULT_GROK_CLIENT_ID, DEFAULT_GROK_OAUTH_SCOPE, getGrokVaultPath, getLocalGrokCliAuthPath,
  GROK_API_BASE, GROK_AUTH_ISSUER, GROK_DEVICE_CODE_URL, GROK_TOKEN_URL, GROK_USERINFO_URL,
  hasGrokApiAccessScope, parseGrokAuthDocument, parseGrokExpiresAtMs, parseJsonObjectSafe, readNonEmptyStr,
  readSafeLocalJsonFile, redactGrokSecrets, resolveGrokAuth, tryReadAuthFile, writeGrokVaultAtomic,
  type GrokAuthRecord, type GrokAuthSource, type ResolvedGrokAuth,
} from './grok-build-auth-helpers.js';

export {
  DEFAULT_GROK_CLIENT_ID, DEFAULT_GROK_OAUTH_SCOPE, getGrokVaultPath, getLocalGrokCliAuthPath,
  GROK_API_BASE, GROK_AUTH_ISSUER, GROK_DEVICE_CODE_URL, GROK_TOKEN_URL, GROK_USERINFO_URL,
  hasGrokApiAccessScope, parseGrokAuthDocument, parseGrokExpiresAtMs, redactGrokSecrets, resolveGrokAuth,
  type GrokAuthRecord, type GrokAuthSource, type ResolvedGrokAuth,
};

const REFRESH_MARGIN_MS = 120_000;

export interface GrokAuthStatus {
  state: 'unconfigured' | 'valid' | 'needs_refresh' | 'expired';
  configured: boolean;
  email: string | null;
  displayName: string | null;
  source: GrokAuthSource | null;
  expiresAt: string | null;
  remainingSec: number | null;
  canAutoRefresh: boolean;
  vaultExists: boolean;
  localCliExists: boolean;
  localCliPath: string;
  lastError: string | null;
  summary: string;
}

export interface GrokDeviceAuthStartResult {
  sessionId: string; userCode: string; verificationUri: string;
  verificationUriComplete: string; intervalSec: number; expiresAt: string;
}

export interface GrokDeviceAuthPollResult {
  status: 'pending' | 'authorized' | 'expired' | 'denied' | 'failed' | 'not_found';
  intervalSec?: number; email?: string; authStatus?: GrokAuthStatus; message: string;
}

interface DeviceSessionInternal {
  deviceCode: string; clientId: string; intervalSec: number; expiresAtMs: number; authorized: boolean;
}

const inflightRefreshes = new Map<string, Promise<GrokAuthTokenResult>>();
const lastErrorsByDir = new Map<string, string>();
const deviceSessions = new Map<string, DeviceSessionInternal>();

async function fetchUserInfo(httpClient: SafeHttpClientPort, accessToken: string) {
  try {
    const res = await httpClient.request({
      url: GROK_USERINFO_URL,
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
      allowLocalService: false,
    });
    const json = res.ok ? parseJsonObjectSafe(res.bodyText) : null;
    if (!json) return {};
    const email = readNonEmptyStr(json['email']);
    const displayName = readNonEmptyStr(json['name']) ?? readNonEmptyStr(json['preferred_username']);
    const userId = readNonEmptyStr(json['sub']);
    return { ...(email ? { email } : {}), ...(displayName ? { displayName } : {}), ...(userId ? { userId } : {}) };
  } catch (_err) {
    return {};
  }
}

/** 获取可用 SuperGrok OAuth 令牌（过期前 120s 带单飞锁自动续期并 0o600 落盘保险箱） */
export async function getGrokAccessToken(
  dataDir: string,
  httpClient: SafeHttpClientPort,
  apiKeyOrPath?: string,
  opts?: { forceRefresh?: boolean },
): Promise<GrokAuthTokenResult> {
  const resolvedDir = path.resolve(dataDir);
  const resolved = resolveGrokAuth(dataDir, apiKeyOrPath);
  if (!resolved) {
    throw new ProviderError('PROVIDER_AUTH_FAILED', '尚未配置 SuperGrok OAuth 凭据，请先完成设备码授权或导入 auth.json。');
  }
  const { record, source } = resolved;
  if (!hasGrokApiAccessScope(record)) {
    throw new ProviderError(
      'PROVIDER_AUTH_FAILED',
      'SuperGrok 授权令牌缺少 api:access 权限（旧版授权所致），请先清除并在设置中心重新完成设备码授权，或一键导入本机 ~/.grok/auth.json。',
    );
  }
  const now = Date.now();
  const needsRefresh =
    Boolean(opts?.forceRefresh) ||
    !record.key ||
    (record.expiresAtMs !== undefined && record.expiresAtMs - now <= REFRESH_MARGIN_MS);
  if (!needsRefresh) return { accessToken: record.key, ...(record.email ? { email: record.email } : {}) };
  if (!record.refreshToken) {
    if (!record.key || opts?.forceRefresh || (record.expiresAtMs !== undefined && record.expiresAtMs <= now)) {
      throw new ProviderError('PROVIDER_AUTH_FAILED', 'SuperGrok 令牌已失效且无 refresh_token，请重新完成 OAuth 登录。');
    }
    return { accessToken: record.key, ...(record.email ? { email: record.email } : {}) };
  }

  const flightKey = `${resolvedDir}|${apiKeyOrPath?.trim() ?? ''}|${record.clientId}`;
  const inflight = inflightRefreshes.get(flightKey);
  if (inflight) return inflight;

  const task = (async (): Promise<GrokAuthTokenResult> => {
    const res = await httpClient.request({
      url: GROK_TOKEN_URL,
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: record.refreshToken!,
        client_id: record.clientId,
      }).toString(),
      allowLocalService: false,
    });
    const parsed = parseJsonObjectSafe(res.bodyText);
    const newAccessToken = readNonEmptyStr(parsed?.['access_token']);
    if (!res.ok || !newAccessToken) {
      const detail = readNonEmptyStr(parsed?.['error_description']) ?? readNonEmptyStr(parsed?.['error']) ?? `HTTP ${res.status}`;
      const msg = redactGrokSecrets(`Grok OAuth 令牌续期失败：${detail}`);
      lastErrorsByDir.set(resolvedDir, msg);
      throw new ProviderError('PROVIDER_AUTH_FAILED', msg);
    }
    const expiresInSec = typeof parsed?.['expires_in'] === 'number' && parsed['expires_in'] > 0 ? parsed['expires_in'] : 3600;
    const newExpiresAtMs = Date.now() + expiresInSec * 1000;
    const userInfo = record.email ? {} : await fetchUserInfo(httpClient, newAccessToken);
    const updated: GrokAuthRecord = {
      ...record,
      ...userInfo,
      key: newAccessToken,
      refreshToken: readNonEmptyStr(parsed?.['refresh_token']) ?? record.refreshToken,
      expiresAtMs: newExpiresAtMs,
      expiresAt: new Date(newExpiresAtMs).toISOString(),
      scope: readNonEmptyStr(parsed?.['scope']) ?? record.scope,
      tokenType: readNonEmptyStr(parsed?.['token_type']) ?? record.tokenType ?? 'Bearer',
    };
    // 轮换后的令牌仅落盘至受控保险箱，绝不修改用户 ~/.grok/auth.json
    if (source !== 'inline' && source !== 'api_key') writeGrokVaultAtomic(dataDir, updated);
    lastErrorsByDir.delete(resolvedDir);
    return { accessToken: updated.key, ...(updated.email ? { email: updated.email } : {}) };
  })().finally(() => {
    inflightRefreshes.delete(flightKey);
  });

  inflightRefreshes.set(flightKey, task);
  return task;
}

/** 返回严格脱敏的 Grok Build 订阅授权状态快照 */
export function getGrokAuthStatus(dataDir: string, apiKeyOrPath?: string): GrokAuthStatus {
  const resolvedDir = path.resolve(dataDir);
  const localCliPath = getLocalGrokCliAuthPath();
  const base = {
    vaultExists: fs.existsSync(getGrokVaultPath(dataDir)),
    localCliExists: fs.existsSync(localCliPath),
    localCliPath,
    lastError: lastErrorsByDir.get(resolvedDir) ?? null,
  };
  let resolved: ResolvedGrokAuth | null;
  try {
    resolved = resolveGrokAuth(dataDir, apiKeyOrPath);
  } catch (err) {
    const msg = redactGrokSecrets(err instanceof Error ? err.message : '凭据解析失败');
    return { ...base, state: 'unconfigured', configured: false, email: null, displayName: null, source: null, expiresAt: null, remainingSec: null, canAutoRefresh: false, lastError: msg, summary: `凭据不可用：${msg}` };
  }
  if (!resolved) {
    const summary = base.localCliExists
      ? '检测到本机 ~/.grok/auth.json，可一键导入至保险箱。'
      : '尚未配置 SuperGrok OAuth 凭据，请通过设备码登录或导入 auth.json。';
    return {
      ...base, state: 'unconfigured', configured: false, email: null, displayName: null,
      source: null, expiresAt: null, remainingSec: null, canAutoRefresh: false, summary,
    };
  }
  const { record, source } = resolved;
  const hasApiScope = hasGrokApiAccessScope(record);
  const remainingSec = record.expiresAtMs !== undefined ? Math.floor((record.expiresAtMs - Date.now()) / 1000) : null;
  const canAutoRefresh = hasApiScope && Boolean(record.refreshToken);
  const state: GrokAuthStatus['state'] = !hasApiScope
    ? 'expired'
    : !record.key || (remainingSec !== null && remainingSec <= REFRESH_MARGIN_MS / 1000)
      ? canAutoRefresh ? 'needs_refresh' : 'expired'
      : 'valid';
  const account = record.email ?? record.displayName ?? 'SuperGrok 账号';
  const scopeError = !hasApiScope
    ? '当前 SuperGrok 令牌缺少 api:access 权限（旧版授权所致），请重新完成设备码登录或一键导入 ~/.grok/auth.json。'
    : null;
  const summary = !hasApiScope
    ? `授权权限不足（${account}），缺少 api:access scope，请重新登录以升级授权。`
    : state === 'valid'
      ? `已就绪（${account}），${remainingSec !== null ? `剩余约 ${Math.max(1, Math.ceil(remainingSec / 60))} 分钟` : '令牌有效'}${canAutoRefresh ? '，支持自动续期' : ''}。`
      : state === 'needs_refresh'
        ? `令牌待续期（${account}），调用时将自动刷新。`
        : `令牌已过期且无法自动续期（${account}），请重新登录。`;
  return {
    ...base,
    lastError: scopeError ?? base.lastError,
    state, configured: true, email: record.email ?? null, displayName: record.displayName ?? null,
    source, expiresAt: record.expiresAt ?? null, remainingSec, canAutoRefresh, summary,
  };
}

/** 导入 auth.json（原始文本或路径）至受控 0o600 保险箱并可选校验续期 */
export async function importGrokAuthToVault(params: {
  dataDir: string;
  httpClient: SafeHttpClientPort;
  rawJson?: string | Record<string, unknown>;
  filePath?: string;
  verifyAndRefresh?: boolean;
}): Promise<GrokAuthStatus> {
  const input =
    params.rawJson !== undefined
      ? params.rawJson
      : readSafeLocalJsonFile(params.filePath?.trim() || getLocalGrokCliAuthPath()).text;
  writeGrokVaultAtomic(params.dataDir, parseGrokAuthDocument(input));
  lastErrorsByDir.delete(path.resolve(params.dataDir));
  if (params.verifyAndRefresh !== false) {
    const tokenRes = await getGrokAccessToken(params.dataDir, params.httpClient);
    const latest = tryReadAuthFile(getGrokVaultPath(params.dataDir), 'vault');
    if (latest && !latest.record.email) {
      const info = await fetchUserInfo(params.httpClient, tokenRes.accessToken);
      if (info.email || info.displayName || info.userId) {
        writeGrokVaultAtomic(params.dataDir, { ...latest.record, ...info });
      }
    }
  }
  return getGrokAuthStatus(params.dataDir);
}

/** 清空保险箱凭据与错误状态（绝不修改本机 ~/.grok/auth.json） */
export function clearGrokVault(dataDir: string): { cleared: boolean } {
  const vaultPath = getGrokVaultPath(dataDir);
  const existed = fs.existsSync(vaultPath);
  if (existed) fs.rmSync(vaultPath, { force: true });
  lastErrorsByDir.delete(path.resolve(dataDir));
  return { cleared: existed };
}

/** 启动 RFC 8628 设备码 OAuth 授权（device_code 仅保存在服务端内存） */
export async function startGrokDeviceAuth(httpClient: SafeHttpClientPort): Promise<GrokDeviceAuthStartResult> {
  const now = Date.now();
  for (const [id, item] of deviceSessions.entries()) {
    if (item.expiresAtMs + 600_000 < now) deviceSessions.delete(id);
  }
  const res = await httpClient.request({
    url: GROK_DEVICE_CODE_URL,
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ client_id: DEFAULT_GROK_CLIENT_ID, scope: DEFAULT_GROK_OAUTH_SCOPE }).toString(),
    allowLocalService: false,
  });
  const parsed = parseJsonObjectSafe(res.bodyText);
  const deviceCode = readNonEmptyStr(parsed?.['device_code']);
  const userCode = readNonEmptyStr(parsed?.['user_code']);
  const verificationUri = readNonEmptyStr(parsed?.['verification_uri']);
  if (!res.ok || !deviceCode || !userCode || !verificationUri) {
    const detail = readNonEmptyStr(parsed?.['error_description']) ?? readNonEmptyStr(parsed?.['error']) ?? `HTTP ${res.status}`;
    throw new ProviderError('PROVIDER_AUTH_FAILED', redactGrokSecrets(`启动 Grok 设备码授权失败：${detail}`));
  }
  const verificationUriComplete =
    readNonEmptyStr(parsed?.['verification_uri_complete']) ?? `${verificationUri}?user_code=${encodeURIComponent(userCode)}`;
  const expiresInSec = typeof parsed?.['expires_in'] === 'number' && parsed['expires_in'] > 0 ? parsed['expires_in'] : 600;
  const intervalSec = typeof parsed?.['interval'] === 'number' && parsed['interval'] >= 1 ? parsed['interval'] : 5;
  const sessionId = `grok_dev_${crypto.randomBytes(12).toString('hex')}`;
  const expiresAtMs = Date.now() + expiresInSec * 1000;
  deviceSessions.set(sessionId, { deviceCode, clientId: DEFAULT_GROK_CLIENT_ID, intervalSec, expiresAtMs, authorized: false });
  return { sessionId, userCode, verificationUri, verificationUriComplete, intervalSec, expiresAt: new Date(expiresAtMs).toISOString() };
}

/** 轮询 RFC 8628 设备码授权状态，成功后原子 0o600 落盘保险箱 */
export async function pollGrokDeviceAuth(
  dataDir: string,
  httpClient: SafeHttpClientPort,
  sessionId: string,
): Promise<GrokDeviceAuthPollResult> {
  const session = deviceSessions.get(sessionId);
  if (!session) return { status: 'not_found', message: '设备码授权会话不存在或已取消。' };
  if (session.authorized) return { status: 'authorized', authStatus: getGrokAuthStatus(dataDir), message: 'SuperGrok 授权已完成。' };
  if (Date.now() >= session.expiresAtMs) {
    deviceSessions.delete(sessionId);
    return { status: 'expired', message: '设备码已过期，请重新发起授权。' };
  }
  let res;
  try {
    res = await httpClient.request({
      url: GROK_TOKEN_URL,
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: session.deviceCode,
        client_id: session.clientId,
      }).toString(),
      allowLocalService: false,
    });
  } catch (err) {
    return { status: 'failed', message: redactGrokSecrets(err instanceof Error ? err.message : '设备码轮询异常。') };
  }
  const parsed = parseJsonObjectSafe(res.bodyText);
  if (!parsed) return { status: 'failed', message: redactGrokSecrets(`设备码轮询返回非 JSON 响应（HTTP ${res.status}）。`) };

  const accessToken = readNonEmptyStr(parsed['access_token']);
  if (res.ok && accessToken) {
    const expiresInSec = typeof parsed['expires_in'] === 'number' && parsed['expires_in'] > 0 ? parsed['expires_in'] : 3600;
    const expiresAtMs = Date.now() + expiresInSec * 1000;
    const info = await fetchUserInfo(httpClient, accessToken);
    const jwt = decodeJwtPayload(accessToken);
    const email = info.email ?? readNonEmptyStr(jwt?.['email']);
    const displayName = info.displayName ?? readNonEmptyStr(jwt?.['name']);
    const userId = info.userId ?? readNonEmptyStr(jwt?.['sub']);
    const refreshToken = readNonEmptyStr(parsed['refresh_token']);
    const scope = readNonEmptyStr(parsed['scope']);
    writeGrokVaultAtomic(dataDir, {
      key: accessToken,
      ...(refreshToken ? { refreshToken } : {}),
      expiresAtMs,
      expiresAt: new Date(expiresAtMs).toISOString(),
      issuer: GROK_AUTH_ISSUER,
      clientId: session.clientId,
      ...(email ? { email } : {}),
      ...(displayName ? { displayName } : {}),
      ...(userId ? { userId } : {}),
      ...(scope ? { scope } : {}),
      tokenType: readNonEmptyStr(parsed['token_type']) ?? 'Bearer',
    });
    lastErrorsByDir.delete(path.resolve(dataDir));
    session.authorized = true;
    session.deviceCode = '';
    deviceSessions.delete(sessionId);
    return {
      status: 'authorized',
      ...(email ? { email } : {}),
      authStatus: getGrokAuthStatus(dataDir),
      message: `SuperGrok 授权成功${email ? `（${email}）` : ''}。`,
    };
  }

  const oauthErr = readNonEmptyStr(parsed['error']) ?? '';
  if (oauthErr === 'authorization_pending') return { status: 'pending', intervalSec: session.intervalSec, message: '等待在浏览器完成 SuperGrok 授权确认...' };
  if (oauthErr === 'slow_down') {
    session.intervalSec = Math.min(30, session.intervalSec + 5);
    return { status: 'pending', intervalSec: session.intervalSec, message: '上游要求放慢轮询频率，继续等待...' };
  }
  if (oauthErr === 'expired_token') { deviceSessions.delete(sessionId); return { status: 'expired', message: '设备码已过期，请重新发起授权。' }; }
  if (oauthErr === 'access_denied') { deviceSessions.delete(sessionId); return { status: 'denied', message: '用户拒绝了设备码授权请求。' }; }
  const detail = readNonEmptyStr(parsed['error_description']) ?? oauthErr ?? `HTTP ${res.status}`;
  return { status: 'failed', message: redactGrokSecrets(`设备码授权失败：${detail}`) };
}

export const cancelGrokDeviceAuth = (sessionId: string): boolean => deviceSessions.delete(sessionId);

/** 创建注入 @cutdesk/providers 的 Grok Build OAuth 鉴权端口 */
export function createGrokAuthProvider(dataDir: string, httpClient: SafeHttpClientPort): GrokAuthProviderPort {
  return { getAccessToken: (apiKeyOrPath, opts) => getGrokAccessToken(dataDir, httpClient, apiKeyOrPath, opts) };
}
