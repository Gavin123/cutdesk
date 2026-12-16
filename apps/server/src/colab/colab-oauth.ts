import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { SafeHttpClientPort } from '@cutdesk/providers';
import type { CutDeskDb } from '../db/client.js';
import {
  ColabTokenFileSchema,
  type ColabLocalCredentialCandidate,
  type ColabOAuthSessionPublic,
  type ColabSuiteConfig,
} from './colab-types.js';
import { upsertColabAccount } from './colab-vault.js';

export const COLAB_OAUTH_SCOPES = [
  'openid',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/colaboratory',
  'https://www.googleapis.com/auth/drive.file',
] as const;

const DEFAULT_AUTH_URI = 'https://accounts.google.com/o/oauth2/v2/auth';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const GOOGLE_USERINFO_URI = 'https://www.googleapis.com/oauth2/v2/userinfo';
const ALLOWED_OAUTH_HOSTS = new Set(['accounts.google.com', 'oauth2.googleapis.com', 'www.googleapis.com']);
const SESSION_TTL_MS = 5 * 60_000;

export interface GoogleOAuthClientCredentials {
  clientId: string;
  clientSecret: string;
  authUri: string;
  tokenUri: string;
}

export interface StartColabOAuthInput {
  db: CutDeskDb;
  dataDir: string;
  httpClient: SafeHttpClientPort;
  alias?: string;
  tier?: string;
  credentialsJson?: string | Record<string, unknown>;
  clientId?: string;
  clientSecret?: string;
  env?: Record<string, string | undefined>;
  onAuthorized?: (config: ColabSuiteConfig) => void;
}

export interface ImportLocalCredentialInput {
  db: CutDeskDb;
  dataDir: string;
  candidateId?: string;
  alias?: string;
  tier?: string;
  homeDir?: string;
}

interface ActiveOAuthSession {
  id: string;
  status: ColabOAuthSessionPublic['status'];
  authUrl: string;
  redirectUri: string;
  alias: string;
  tier: string;
  state: string;
  codeVerifier: string;
  creds: GoogleOAuthClientCredentials;
  server: http.Server | null;
  timer: ReturnType<typeof setTimeout> | null;
  expiresAtMs: number;
  email?: string;
  error?: string;
}

const sessions = new Map<string, ActiveOAuthSession>();
const toBase64Url = (buf: Buffer) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
const escapeHtml = (raw: string) =>
  raw.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function assertGoogleOAuthEndpoint(rawUrl: string, fieldName: string): string {
  let parsed: URL;
  try { parsed = new URL(rawUrl); } catch (err) { throw new Error(`OAuth 配置字段 ${fieldName} 不是合法的 HTTPS 地址。`, { cause: err }); }
  if (parsed.protocol !== 'https:' || !ALLOWED_OAUTH_HOSTS.has(parsed.hostname)) {
    throw new Error(`OAuth 配置字段 ${fieldName} 仅允许 Google 官方域名，已拒绝 "${parsed.hostname}"。`);
  }
  return parsed.toString();
}

function deriveAliasFromEmail(email: string, fallback = 'colab_main'): string {
  const cleaned = (email.split('@')[0] ?? '').toLowerCase().replace(/[^a-z0-9._-]+/g, '_').replace(/^[^a-z0-9]+|_+$/g, '').replace(/\.{2,}/g, '_').slice(0, 32);
  return cleaned || fallback;
}

function renderCallbackHtml(ok: boolean, title: string, detail: string): string {
  const accent = ok ? '#10b981' : '#ef4444';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /><title>${escapeHtml(title)} · CutDesk</title><style>body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#0b0e14;color:#f3f4f6;display:flex;align-items:center;justify-content:center;min-height:100vh}.card{max-width:440px;padding:28px 32px;border-radius:16px;background:#141923;border:1px solid rgba(255,255,255,.1);text-align:center}.badge{width:48px;height:48px;margin:0 auto 14px;border-radius:999px;background:${accent}22;color:${accent};border:1px solid ${accent}66;display:flex;align-items:center;justify-content:center;font-size:22px;font-weight:700}h1{margin:0 0 8px;font-size:18px}p{margin:0;font-size:13.5px;color:#9ca3af;line-height:1.6}</style></head><body><div class="card"><div class="badge">${ok ? '✓' : '✕'}</div><h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p></div></body></html>`;
}

function closeSessionResources(session: ActiveOAuthSession): void {
  if (session.timer) { clearTimeout(session.timer); session.timer = null; }
  if (session.server) { const srv = session.server; session.server = null; srv.close(); }
}

const toPublicSession = (s: ActiveOAuthSession): ColabOAuthSessionPublic => ({
  sessionId: s.id, status: s.status, authUrl: s.authUrl, redirectUri: s.redirectUri, alias: s.alias,
  ...(s.email ? { email: s.email } : {}), ...(s.error ? { error: s.error } : {}),
  expiresAt: new Date(s.expiresAtMs).toISOString(),
});

/** 解析 Desktop OAuth 客户端凭据（支持 credentials.json / 表单 / 环境变量，零硬编码） */
export function parseGoogleOAuthClientCredentials(input: {
  credentialsJson?: string | Record<string, unknown>;
  clientId?: string;
  clientSecret?: string;
  env?: Record<string, string | undefined>;
}): GoogleOAuthClientCredentials {
  const env = input.env ?? process.env;
  let clientId = (input.clientId ?? '').trim();
  let clientSecret = (input.clientSecret ?? '').trim();
  let authUri = DEFAULT_AUTH_URI;
  let tokenUri = DEFAULT_TOKEN_URI;

  if (input.credentialsJson !== undefined) {
    let parsed: unknown = input.credentialsJson;
    if (typeof parsed === 'string') {
      try { parsed = JSON.parse(parsed); } catch (err) {
        throw new Error('credentials.json 不是合法 JSON，请上传 Google Cloud Console 下载的桌面端凭据文件。', { cause: err });
      }
    }
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const root = parsed as Record<string, unknown>;
      const block = (root.installed ?? root.web ?? root) as Record<string, unknown>;
      if (!clientId && typeof block.client_id === 'string') clientId = block.client_id.trim();
      if (!clientSecret && typeof block.client_secret === 'string') clientSecret = block.client_secret.trim();
      if (typeof block.auth_uri === 'string' && block.auth_uri.trim()) authUri = block.auth_uri.trim();
      if (typeof block.token_uri === 'string' && block.token_uri.trim()) tokenUri = block.token_uri.trim();
    }
  }

  clientId = clientId || (env.CUTDESK_COLAB_OAUTH_CLIENT_ID ?? '').trim();
  clientSecret = clientSecret || (env.CUTDESK_COLAB_OAUTH_CLIENT_SECRET ?? '').trim();
  if (!clientId || !clientSecret) {
    throw new Error('缺少 Google OAuth 桌面客户端凭据，请上传 credentials.json、填写 clientId/clientSecret 或配置 CUTDESK_COLAB_OAUTH_CLIENT_ID / CUTDESK_COLAB_OAUTH_CLIENT_SECRET。');
  }
  return { clientId, clientSecret, authUri: assertGoogleOAuthEndpoint(authUri, 'auth_uri'), tokenUri: assertGoogleOAuthEndpoint(tokenUri, 'token_uri') };
}

/** 检查进程环境变量是否已预设 Colab OAuth 客户端凭据 */
export function hasEnvColabOAuthClient(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(env.CUTDESK_COLAB_OAUTH_CLIENT_ID?.trim() && env.CUTDESK_COLAB_OAUTH_CLIENT_SECRET?.trim());
}

/** 扫描本机常见 CLI 路径下的 Google OAuth 凭据（仅返回脱敏元数据） */
export function detectLocalColabCredentials(homeDir = os.homedir()): ColabLocalCredentialCandidate[] {
  const specs = [
    { id: 'colab_cli_default', label: '本机 colab-cli 登录凭据 (~/.config/colab-cli/token.json)', filePath: path.join(homeDir, '.config', 'colab-cli', 'token.json') },
    { id: 'gcloud_adc', label: '本机 gcloud 默认凭据 (~/.config/gcloud/application_default_credentials.json)', filePath: path.join(homeDir, '.config', 'gcloud', 'application_default_credentials.json') },
  ];
  return specs.map((entry) => {
    if (!fs.existsSync(entry.filePath)) return { ...entry, exists: false, accountEmail: '', hasRefreshToken: false, hasClientCreds: false };
    try {
      const parsed = ColabTokenFileSchema.safeParse(JSON.parse(fs.readFileSync(entry.filePath, 'utf8')));
      const tok = parsed.success ? parsed.data : null;
      return { ...entry, exists: true, accountEmail: tok?.account?.trim() ?? '', hasRefreshToken: Boolean(tok?.refresh_token), hasClientCreds: Boolean(tok?.client_id && tok?.client_secret) };
    } catch (_err) {
      return { ...entry, exists: true, accountEmail: '', hasRefreshToken: false, hasClientCreds: false };
    }
  });
}

/** 一键导入本机已存在的 colab-cli / gcloud 凭据到受控保险箱 */
export function importLocalColabCredential(input: ImportLocalCredentialInput): { alias: string; email: string; sourcePath: string; config: ColabSuiteConfig } {
  const candidates = detectLocalColabCredentials(input.homeDir);
  const target = input.candidateId
    ? candidates.find((item) => item.id === input.candidateId && item.exists)
    : candidates.find((item) => item.exists && item.hasRefreshToken);
  if (!target) throw new Error('未在本机检测到可用的 colab-cli 或 gcloud 凭据文件，请改用浏览器 OAuth 登录。');
  const tokenObj = ColabTokenFileSchema.parse(JSON.parse(fs.readFileSync(target.filePath, 'utf8')));
  if (!tokenObj.refresh_token && !tokenObj.token) throw new Error(`本机凭据文件缺少有效的 refresh_token 或 token：${target.filePath}`);
  const email = tokenObj.account?.trim() ?? '';
  const alias = input.alias?.trim() || deriveAliasFromEmail(email, 'colab_local');
  const config = upsertColabAccount(input.db, input.dataDir, { alias, email, tier: input.tier ?? 'Colab Pro', tokenJson: tokenObj });
  return { alias, email, sourcePath: target.filePath, config };
}

async function exchangeOAuthCallback(input: StartColabOAuthInput, session: ActiveOAuthSession, code: string) {
  const formBody = new URLSearchParams({
    code, client_id: session.creds.clientId, client_secret: session.creds.clientSecret,
    redirect_uri: session.redirectUri, grant_type: 'authorization_code', code_verifier: session.codeVerifier,
  });
  const tokenResp = await input.httpClient.request({
    url: session.creds.tokenUri, method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: formBody.toString(), timeoutMs: 20_000,
  });
  const tokenJson = tokenResp.bodyText ? (JSON.parse(tokenResp.bodyText) as Record<string, unknown>) : {};
  if (!tokenResp.ok || typeof tokenJson.access_token !== 'string') {
    const detail = typeof tokenJson.error_description === 'string' ? tokenJson.error_description : typeof tokenJson.error === 'string' ? tokenJson.error : `HTTP ${tokenResp.status}`;
    throw new Error(`换取 Google OAuth 令牌失败：${detail}`);
  }

  let email = '';
  try {
    const userResp = await input.httpClient.request({ url: GOOGLE_USERINFO_URI, method: 'GET', headers: { Authorization: `Bearer ${tokenJson.access_token}` }, timeoutMs: 10_000 });
    if (userResp.ok && userResp.bodyText) {
      const info = JSON.parse(userResp.bodyText) as { email?: string };
      email = typeof info.email === 'string' ? info.email.trim() : '';
    }
  } catch (_err) { email = ''; }

  const finalAlias = session.alias || deriveAliasFromEmail(email, 'colab_main');
  const expiresIn = typeof tokenJson.expires_in === 'number' && tokenJson.expires_in > 0 ? tokenJson.expires_in : 3500;
  const savedConfig = upsertColabAccount(input.db, input.dataDir, {
    alias: finalAlias, email, tier: session.tier,
    tokenJson: {
      token: tokenJson.access_token,
      refresh_token: typeof tokenJson.refresh_token === 'string' ? tokenJson.refresh_token : '',
      token_uri: session.creds.tokenUri,
      client_id: session.creds.clientId,
      client_secret: session.creds.clientSecret,
      scopes: typeof tokenJson.scope === 'string' ? tokenJson.scope.split(/\s+/).filter(Boolean) : [...COLAB_OAUTH_SCOPES],
      account: email || finalAlias,
      expiry: new Date(Date.now() + expiresIn * 1000).toISOString(),
    },
  });
  input.onAuthorized?.(savedConfig);
  return { finalAlias, email };
}

/** 启动本地 127.0.0.1:0 Loopback + PKCE S256 OAuth 登录会话（5 分钟 TTL 自动销毁） */
export async function startColabOAuthSession(input: StartColabOAuthInput): Promise<ColabOAuthSessionPublic> {
  const creds = parseGoogleOAuthClientCredentials(input);
  const sessionId = `colab_oauth_${crypto.randomBytes(8).toString('hex')}`;
  const state = toBase64Url(crypto.randomBytes(24));
  const codeVerifier = toBase64Url(crypto.randomBytes(48));
  const codeChallenge = toBase64Url(crypto.createHash('sha256').update(codeVerifier).digest());

  const session: ActiveOAuthSession = {
    id: sessionId, status: 'pending', authUrl: '', redirectUri: '', alias: (input.alias ?? '').trim(),
    tier: (input.tier ?? '').trim() || 'Colab Pro', state, codeVerifier, creds, server: null, timer: null, expiresAtMs: Date.now() + SESSION_TTL_MS,
  };

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', session.redirectUri || 'http://127.0.0.1');
    if (reqUrl.pathname !== '/oauth/callback') { res.writeHead(404); res.end('Not Found'); return; }
    const finish = (code: number, ok: boolean, title: string, detail: string) => {
      res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderCallbackHtml(ok, title, detail));
      closeSessionResources(session);
    };
    const oauthErr = reqUrl.searchParams.get('error');
    if (oauthErr) { session.status = 'error'; session.error = `Google 授权已拒绝或失败：${oauthErr}`; finish(400, false, 'Google 授权未完成', session.error); return; }
    const code = reqUrl.searchParams.get('code') ?? '';
    if (!code || (reqUrl.searchParams.get('state') ?? '') !== session.state) {
      session.status = 'error'; session.error = 'OAuth 回调安全校验失败（state 不匹配或缺少授权码）。'; finish(400, false, '安全校验失败', session.error); return;
    }
    try {
      const { finalAlias, email } = await exchangeOAuthCallback(input, session, code);
      session.alias = finalAlias; session.email = email; session.status = 'authorized';
      finish(200, true, 'Google Colab 授权成功', `已接入账号 ${email || finalAlias}，可关闭此标签页并返回 CutDesk。`);
    } catch (err) {
      session.status = 'error'; session.error = err instanceof Error ? err.message : 'OAuth 令牌交换异常。'; finish(500, false, '授权落盘失败', session.error);
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.unref(); resolve(); });
  });
  const addr = server.address();
  session.server = server;
  session.redirectUri = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/oauth/callback`;

  const authUrl = new URL(creds.authUri);
  for (const [k, v] of Object.entries({
    client_id: creds.clientId, redirect_uri: session.redirectUri, response_type: 'code',
    scope: COLAB_OAUTH_SCOPES.join(' '), access_type: 'offline', prompt: 'consent',
    state, code_challenge: codeChallenge, code_challenge_method: 'S256',
  })) authUrl.searchParams.set(k, v);
  session.authUrl = authUrl.toString();

  session.timer = setTimeout(() => {
    if (session.status === 'pending') { session.status = 'expired'; session.error = 'Google 浏览器登录超时（5 分钟），请重新发起授权。'; }
    closeSessionResources(session);
  }, SESSION_TTL_MS);
  session.timer.unref();
  sessions.set(sessionId, session);
  return toPublicSession(session);
}

/** 查询 OAuth 登录会话状态 */
export function getColabOAuthSessionStatus(sessionId: string): ColabOAuthSessionPublic | null {
  const session = sessions.get(sessionId);
  return session ? toPublicSession(session) : null;
}

/** 取消 OAuth 登录会话并释放回环端口 */
export function cancelColabOAuthSession(sessionId: string): boolean {
  const session = sessions.get(sessionId);
  if (!session) return false;
  if (session.status === 'pending') session.status = 'cancelled';
  closeSessionResources(session);
  return true;
}

/** 清理全部活跃 OAuth 监听端口与定时器 */
export function shutdownColabOAuthSessions(): void {
  for (const session of sessions.values()) closeSessionResources(session);
  sessions.clear();
}
