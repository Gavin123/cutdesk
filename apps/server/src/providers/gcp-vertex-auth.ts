import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildVertexPublisherBaseUrl,
  isVertexEndpointUrl,
  ProviderError,
  type GcpAuthProviderPort,
  type GcpAuthTokenResult,
  type SafeHttpClientPort,
} from '@cutdesk/providers';

const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const DEFAULT_GEMINI_BASE = 'https://generativelanguage.googleapis.com';
const DEFAULT_LOCATION = 'us-central1';
const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const MAX_SA_FILE_BYTES = 64 * 1024;
/** OAuth2 Token 到期前 5 分钟自动续期，避免边界并发请求命中过期票据 */
const REFRESH_MARGIN_MS = 5 * 60 * 1000;

export interface GcpServiceAccountKey {
  type: 'service_account';
  project_id: string;
  private_key_id?: string;
  private_key: string;
  client_email: string;
  token_uri: string;
}

export interface GcpServiceAccountPublicSummary {
  maskedApiKey: string;
  projectId: string;
  clientEmail: string;
  privateKeyId?: string;
}

export interface ResolveVertexEndpointInput {
  baseUrl?: string | null;
  projectId?: string | null;
  location?: string | null;
  extraConfig?: Record<string, unknown>;
}

export interface ResolvedVertexEndpoint {
  baseUrl: string;
  isVertex: boolean;
  projectId: string | null;
  location: string;
}

interface CachedGcpToken extends GcpAuthTokenResult {
  expiresAtMs: number;
}

const tokenCache = new Map<string, CachedGcpToken>();

function readStr(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function looksLikeJsonFilePath(trimmed: string): boolean {
  return (
    !trimmed.startsWith('{') &&
    !/[\r\n\0]/.test(trimmed) &&
    trimmed.toLowerCase().endsWith('.json') &&
    (trimmed.startsWith('/') || trimmed.startsWith('~/') || /^[a-zA-Z]:[\\/]/.test(trimmed))
  );
}

/** 安全校验并读取本机 Service Account .json 文件（阻断目录穿越、悬空软链与超大文件） */
function readSafeLocalSaJsonFile(rawPath: string): string {
  if (rawPath.includes('\0') || /[\r\n]/.test(rawPath) || rawPath.split(/[\\/]/).includes('..')) {
    throw new ProviderError('PATH_TRAVERSAL_BLOCKED', 'GCP Service Account 路径包含非法字符或上级目录跳转。');
  }
  const expanded = rawPath.startsWith('~/') ? path.join(os.homedir(), rawPath.slice(2)) : rawPath;
  if (!path.isAbsolute(expanded) || !expanded.toLowerCase().endsWith('.json')) {
    throw new ProviderError('VALIDATION_ERROR', 'GCP Service Account 文件仅支持本机 .json 绝对路径。');
  }
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(expanded);
  } catch (_err) {
    throw new ProviderError('PROVIDER_AUTH_FAILED', `无法读取 GCP Service Account 文件：${path.basename(expanded)}`);
  }
  if (lstat.isSymbolicLink() && !fs.existsSync(expanded)) {
    throw new ProviderError('PATH_TRAVERSAL_BLOCKED', '拒绝读取悬空符号链接。');
  }
  const realPath = fs.realpathSync(expanded);
  const stat = fs.statSync(realPath);
  if (!realPath.toLowerCase().endsWith('.json') || !stat.isFile() || stat.size > MAX_SA_FILE_BYTES) {
    throw new ProviderError('VALIDATION_ERROR', 'GCP Service Account 凭证必须是 64KB 以内的普通 .json 文件。');
  }
  return fs.readFileSync(realPath, 'utf8');
}

/** 解析并校验 GCP Service Account JSON（支持直接粘贴 JSON 或本机安全校验的 .json 路径） */
export function parseGcpServiceAccount(raw: string): GcpServiceAccountKey {
  const trimmed = raw.trim();
  const jsonText = trimmed.startsWith('{')
    ? trimmed
    : looksLikeJsonFilePath(trimmed)
      ? readSafeLocalSaJsonFile(trimmed)
      : '';
  if (!jsonText) {
    throw new ProviderError('PROVIDER_AUTH_FAILED', '凭证既不是 Service Account JSON 也不是合法 .json 路径。');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (_err) {
    throw new ProviderError('PROVIDER_AUTH_FAILED', 'GCP Service Account JSON 格式解析失败。');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ProviderError('PROVIDER_AUTH_FAILED', 'GCP Service Account 凭证必须是 JSON 对象。');
  }
  const obj = parsed as Record<string, unknown>;
  if (obj['type'] !== 'service_account') {
    throw new ProviderError('PROVIDER_AUTH_FAILED', '凭证 JSON 的 type 字段必须为 "service_account"。');
  }
  const projectId = readStr(obj['project_id']);
  const clientEmail = readStr(obj['client_email']);
  const rawPrivateKey = readStr(obj['private_key']);
  if (!projectId || !clientEmail || !rawPrivateKey) {
    throw new ProviderError('PROVIDER_AUTH_FAILED', 'Service Account JSON 缺少 project_id / client_email / private_key。');
  }
  const normalizedKey = rawPrivateKey.replace(/\\n/g, '\n');
  if (!normalizedKey.includes('BEGIN') || !normalizedKey.includes('PRIVATE KEY')) {
    throw new ProviderError('PROVIDER_AUTH_FAILED', 'Service Account private_key PEM 格式无效。');
  }
  const privateKeyId = readStr(obj['private_key_id']) ?? undefined;
  return {
    type: 'service_account',
    project_id: projectId,
    ...(privateKeyId ? { private_key_id: privateKeyId } : {}),
    private_key: normalizedKey,
    client_email: clientEmail,
    token_uri: readStr(obj['token_uri']) ?? DEFAULT_TOKEN_URI,
  };
}

function tryParseSa(raw: string | null | undefined): GcpServiceAccountKey | null {
  const trimmed = raw?.trim();
  if (!trimmed || (!trimmed.startsWith('{') && !looksLikeJsonFilePath(trimmed))) return null;
  try {
    return parseGcpServiceAccount(trimmed);
  } catch (_err) {
    // 非合法 Service Account 时按普通密钥处理
    return null;
  }
}

/** 使用 node:crypto RS256 签发 OAuth2 JWT 断言 */
function signGcpJwtAssertion(sa: GcpServiceAccountKey, nowSec: number): string {
  const header = { alg: 'RS256', typ: 'JWT', ...(sa.private_key_id ? { kid: sa.private_key_id } : {}) };
  const payload = {
    iss: sa.client_email,
    sub: sa.client_email,
    aud: sa.token_uri,
    scope: CLOUD_PLATFORM_SCOPE,
    iat: nowSec,
    exp: nowSec + 3600,
  };
  const signingInput = `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;
  try {
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(signingInput);
    signer.end();
    return `${signingInput}.${signer.sign(sa.private_key).toString('base64url')}`;
  } catch (_err) {
    throw new ProviderError('PROVIDER_AUTH_FAILED', 'GCP Service Account RS256 签名失败，请检查私钥 PEM。');
  }
}

/** 创建注入 @cutdesk/providers 的 GCP Service Account OAuth2 鉴权端口（经 safeFetch 换票与指纹缓存） */
export function createGcpAuthProvider(httpClient: SafeHttpClientPort): GcpAuthProviderPort {
  return {
    isServiceAccountCredential: (raw) => tryParseSa(raw) !== null,
    async getAccessToken(raw, opts): Promise<GcpAuthTokenResult> {
      const sa = parseGcpServiceAccount(raw);
      const fingerprint = crypto
        .createHash('sha256')
        .update(`${sa.project_id}|${sa.client_email}|${sa.private_key_id ?? ''}|${sa.token_uri}|${sa.private_key}`)
        .digest('hex');
      const cached = tokenCache.get(fingerprint);
      if (!opts?.forceRefresh && cached && cached.expiresAtMs - Date.now() > REFRESH_MARGIN_MS) {
        return { accessToken: cached.accessToken, projectId: cached.projectId, clientEmail: cached.clientEmail };
      }

      const assertion = signGcpJwtAssertion(sa, Math.floor(Date.now() / 1000));
      const res = await httpClient.request({
        url: sa.token_uri,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion,
        }).toString(),
        allowLocalService: false,
      });

      let parsed: { access_token?: string; expires_in?: number; error?: string; error_description?: string };
      try {
        parsed = JSON.parse(res.bodyText) as typeof parsed;
      } catch (_err) {
        throw new ProviderError('PROVIDER_AUTH_FAILED', `GCP OAuth2 换票返回非 JSON 响应（HTTP ${res.status}）。`);
      }
      if (!res.ok || !parsed.access_token) {
        throw new ProviderError(
          'PROVIDER_AUTH_FAILED',
          `GCP Service Account 换票失败：${parsed.error_description || parsed.error || `HTTP ${res.status}`}`,
        );
      }
      const expiresInSec = typeof parsed.expires_in === 'number' && parsed.expires_in > 0 ? parsed.expires_in : 3600;
      const entry: CachedGcpToken = {
        accessToken: parsed.access_token,
        projectId: sa.project_id,
        clientEmail: sa.client_email,
        expiresAtMs: Date.now() + expiresInSec * 1000,
      };
      tokenCache.set(fingerprint, entry);
      return { accessToken: entry.accessToken, projectId: entry.projectId, clientEmail: entry.clientEmail };
    },
  };
}

/** 推导 Vertex AI global/区域端点或 AI Studio 端点 */
export function resolveVertexEndpoint(input: ResolveVertexEndpointInput): ResolvedVertexEndpoint {
  const rawBase = readStr(input.baseUrl)?.replace(/\/+$/, '') ?? null;
  const urlMeta = rawBase?.match(/\/projects\/([^/]+)\/locations\/([^/]+)/);
  const projectId =
    readStr(input.extraConfig?.['gcpProject']) ?? readStr(input.projectId) ?? (urlMeta?.[1] ? decodeURIComponent(urlMeta[1]) : null);
  const location =
    readStr(input.extraConfig?.['gcpLocation']) ?? readStr(input.location) ?? (urlMeta?.[2] ? decodeURIComponent(urlMeta[2]) : null) ?? DEFAULT_LOCATION;

  if (!rawBase || (projectId && rawBase === DEFAULT_GEMINI_BASE)) {
    return projectId
      ? { baseUrl: buildVertexPublisherBaseUrl(projectId, location), isVertex: true, projectId, location }
      : { baseUrl: DEFAULT_GEMINI_BASE, isVertex: false, projectId: null, location };
  }
  if (rawBase.includes('{project}') || rawBase.includes('{location}')) {
    if (rawBase.includes('{project}') && !projectId) {
      throw new ProviderError('VALIDATION_ERROR', 'Base URL 包含 {project} 占位符，请配置 GCP Project ID。');
    }
    const replaced = rawBase
      .replace(/\{project\}/g, encodeURIComponent(projectId ?? ''))
      .replace(/\{location\}/g, encodeURIComponent(location));
    const resolved = /\/projects\/[^/]+\/locations\/[^/]+$/i.test(replaced)
      ? `${replaced}/publishers/google`
      : replaced;
    return { baseUrl: resolved, isVertex: isVertexEndpointUrl(resolved), projectId, location };
  }
  const hostOnly = rawBase.match(/^https:\/\/(?:([a-z0-9-]+)-)?aiplatform\.googleapis\.com$/i);
  if (hostOnly && projectId) {
    const loc = readStr(input.extraConfig?.['gcpLocation']) ?? readStr(input.location) ?? hostOnly[1] ?? 'global';
    return { baseUrl: buildVertexPublisherBaseUrl(projectId, loc), isVertex: true, projectId, location: loc };
  }
  const normalizedBase =
    isVertexEndpointUrl(rawBase) && /\/projects\/[^/]+\/locations\/[^/]+$/i.test(rawBase)
      ? `${rawBase}/publishers/google`
      : rawBase;
  return { baseUrl: normalizedBase, isVertex: isVertexEndpointUrl(normalizedBase), projectId, location };
}

/** 生成面向前端的 GCP Service Account 脱敏摘要（绝不暴露任何私钥片段） */
export function summarizeGcpServiceAccountForPublic(raw: string | null | undefined): GcpServiceAccountPublicSummary | null {
  const sa = tryParseSa(raw);
  if (!sa) return null;
  return { maskedApiKey: `SA: ${sa.client_email}`, projectId: sa.project_id, clientEmail: sa.client_email, ...(sa.private_key_id ? { privateKeyId: sa.private_key_id } : {}) };
}

/** 清空内存中的 GCP OAuth2 Access Token 缓存 */
export function clearGcpTokenCache(): void {
  tokenCache.clear();
}
