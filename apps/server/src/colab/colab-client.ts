import crypto from 'node:crypto';
import type { SafeHttpClientPort } from '@cutdesk/providers';
import {
  COLAB_OFFICIAL_API_BASE,
  COLAB_OFFICIAL_OPS_BASE,
  clearOfficialColabCaches,
  createOfficialColabRuntime,
  listOfficialColabRuntimes,
  officialApiJson,
  probeOfficialColabApi,
} from './colab-official-api.js';
import type { ColabApiMode, ColabCcuSummary, ColabGpuTier, ColabRuntimeAssignment, ColabTokenFile } from './colab-types.js';

export { COLAB_OFFICIAL_API_BASE, COLAB_OFFICIAL_OPS_BASE, probeOfficialColabApi };
export const COLAB_DOMAIN = 'https://colab.research.google.com';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const TUN_ENDPOINT = '/tun/m';
const TOKEN_REFRESH_MARGIN_MS = 3 * 60_000;
const HIGH_MEM_ONLY_GPUS = new Set(['G4', 'L4', 'V5E1', 'V6E1']);
const ALLOWED_GOOGLE_HOSTS = new Set(['oauth2.googleapis.com', 'colab.research.google.com', 'colaboratory.googleapis.com', 'cloudresourcemanager.googleapis.com']);

export class ColabHttpError extends Error {
  readonly status: number;
  readonly responseBody: string;
  constructor(message: string, status: number, responseBody: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ColabHttpError';
    this.status = status;
    this.responseBody = responseBody;
  }
}

export interface ColabRuntimeProxyDetail {
  url: string; token: string; tokenExpiresInSeconds: number; expiresAtMs: number;
}
export interface ColabRuntimeDetail {
  endpoint: string; accelerator: string; variant: number; machineShape: number;
  proxy: ColabRuntimeProxyDetail; officialRuntimeName?: string; apiSource: 'official_api' | 'legacy_tunnel'; quotaProject?: string;
}

const accessTokenCache = new Map<string, { accessToken: string; expiresAtMs: number }>();

/** 将内部 Runtime 详情转为脱敏公开结构（绝不暴露 proxy token） */
export function toPublicRuntimeAssignment(d: ColabRuntimeDetail): ColabRuntimeAssignment {
  return {
    endpoint: d.endpoint, accelerator: d.accelerator, variant: d.variant, machineShape: d.machineShape,
    proxyUrl: d.proxy.url, proxyExpiresAt: new Date(d.proxy.expiresAtMs).toISOString(),
    ...(d.officialRuntimeName ? { officialRuntimeName: d.officialRuntimeName } : {}),
    apiSource: d.apiSource, ...(d.quotaProject ? { quotaProject: d.quotaProject } : {}),
  };
}

function assertGoogleApiUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:' || !ALLOWED_GOOGLE_HOSTS.has(parsed.hostname)) {
    throw new Error(`拒绝访问非 Google Colab 官方域名：${parsed.hostname}`);
  }
  return parsed.toString();
}

/** 剥离 Google API 响应开头的 XSSI 防护前缀 )]}' */
export function stripXssiPrefix(raw: string): string {
  if (raw.startsWith(")]}'\r\n")) return raw.slice(6);
  if (raw.startsWith(")]}'\n")) return raw.slice(5);
  return raw;
}

/** 生成凭据指纹用于内存令牌缓存隔离 */
export function computeTokenFingerprint(tok: ColabTokenFile): string {
  const material = [tok.token_uri ?? DEFAULT_TOKEN_URI, tok.client_id ?? '', tok.refresh_token ?? '', tok.account ?? '', tok.token ?? ''].join('|');
  return crypto.createHash('sha256').update(material).digest('hex');
}

/** 清除内存 OAuth 访问令牌及官方 API 探测缓存 */
export function clearColabAuthCache(fingerprint?: string): void {
  if (fingerprint) accessTokenCache.delete(fingerprint);
  else {
    accessTokenCache.clear();
    clearOfficialColabCaches();
  }
}

function summarizeErrorBody(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '空响应';
  if (/^<!doctype html|^<html/i.test(trimmed)) {
    const match = trimmed.match(/<title>([^<]+)<\/title>/i);
    return match ? match[1]!.trim() : 'Google 服务端 HTML 错误页';
  }
  return trimmed.slice(0, 220);
}

const uuidToWebSafeNbh = (uuidVal: string) => {
  const t = uuidVal.replace(/-/g, '_');
  return t + '.'.repeat(Math.max(0, 44 - t.length));
};

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('用户已取消操作')); return; }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(new Error('用户已取消操作')); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 使用 refresh_token 刷新 Google OAuth access_token（按指纹缓存，提前 3 分钟续期） */
export async function getColabAccessToken(
  tokenFile: ColabTokenFile, httpClient: SafeHttpClientPort, options: { forceRefresh?: boolean; signal?: AbortSignal } = {},
): Promise<{ accessToken: string; expiresAtMs: number }> {
  const fingerprint = computeTokenFingerprint(tokenFile);
  const nowMs = Date.now();
  if (!options.forceRefresh) {
    const cached = accessTokenCache.get(fingerprint);
    if (cached && cached.expiresAtMs - nowMs > TOKEN_REFRESH_MARGIN_MS) return cached;
    if (tokenFile.token && tokenFile.expiry) {
      const exp = Date.parse(tokenFile.expiry);
      if (Number.isFinite(exp) && exp - nowMs > TOKEN_REFRESH_MARGIN_MS) {
        const entry = { accessToken: tokenFile.token, expiresAtMs: exp };
        accessTokenCache.set(fingerprint, entry);
        return entry;
      }
    }
  }
  if (!tokenFile.refresh_token || !tokenFile.client_id || !tokenFile.client_secret) {
    if (tokenFile.token) return { accessToken: tokenFile.token, expiresAtMs: nowMs + 10 * 60_000 };
    throw new Error('OAuth 凭据缺少 refresh_token / client_id / client_secret，无法自动刷新访问令牌。');
  }
  const body = new URLSearchParams({
    client_id: tokenFile.client_id, client_secret: tokenFile.client_secret, refresh_token: tokenFile.refresh_token, grant_type: 'refresh_token',
  });
  const resp = await httpClient.request({
    url: assertGoogleApiUrl(tokenFile.token_uri ?? DEFAULT_TOKEN_URI), method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString(), timeoutMs: 25_000, signal: options.signal,
  });
  let parsed: Record<string, unknown>;
  try { parsed = resp.bodyText ? (JSON.parse(resp.bodyText) as Record<string, unknown>) : {}; } catch (err) {
    throw new ColabHttpError(`Google OAuth 刷新返回非 JSON (HTTP ${resp.status})`, resp.status, resp.bodyText, { cause: err });
  }
  if (!resp.ok || typeof parsed.access_token !== 'string') {
    const detail = typeof parsed.error_description === 'string' ? parsed.error_description : typeof parsed.error === 'string' ? parsed.error : summarizeErrorBody(resp.bodyText);
    throw new ColabHttpError(`Google OAuth 刷新失败 (HTTP ${resp.status})：${detail}`, resp.status, resp.bodyText);
  }
  const ttlSec = typeof parsed.expires_in === 'number' && parsed.expires_in > 0 ? parsed.expires_in : 3599;
  const entry = { accessToken: parsed.access_token, expiresAtMs: Date.now() + ttlSec * 1000 };
  accessTokenCache.set(fingerprint, entry);
  return entry;
}

async function colabTunnelJson(
  accessToken: string, httpClient: SafeHttpClientPort, endpointPath: string,
  opts: {
    method?: 'GET' | 'POST'; params?: Record<string, string>; headers?: Record<string, string>;
    timeoutMs?: number; signal?: AbortSignal; refreshToken?: () => Promise<string>;
  } = {},
): Promise<Record<string, unknown>> {
  const method = opts.method ?? 'GET';
  const url = new URL(endpointPath, COLAB_DOMAIN);
  url.searchParams.set('authuser', '0');
  if (opts.params) for (const [k, v] of Object.entries(opts.params)) url.searchParams.set(k, v);
  const sendWithToken = (token: string) => httpClient.request({
    url: assertGoogleApiUrl(url.toString()),
    method,
    headers: {
      Authorization: `Bearer ${token}`, Accept: 'application/json', 'X-Colab-Client-Agent': 'colab-cli',
      ...(opts.headers ?? {}), ...(method === 'POST' ? { 'Content-Length': '0' } : {}),
    },
    timeoutMs: opts.timeoutMs ?? 60_000,
    signal: opts.signal,
  });
  let resp = await sendWithToken(accessToken);
  if (resp.status === 401 && opts.refreshToken) {
    resp = await sendWithToken(await opts.refreshToken());
  }
  if (!resp.ok) throw new ColabHttpError(`Colab API ${method} ${url.pathname} 失败 (HTTP ${resp.status})：${summarizeErrorBody(resp.bodyText)}`, resp.status, resp.bodyText);
  const clean = stripXssiPrefix(resp.bodyText).trim();
  return clean ? (JSON.parse(clean) as Record<string, unknown>) : {};
}

function normalizeProxy(raw: unknown): ColabRuntimeProxyDetail {
  const obj = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const ttlSec = typeof obj.tokenExpiresInSeconds === 'number' && obj.tokenExpiresInSeconds > 0 ? obj.tokenExpiresInSeconds : 3600;
  return { url: typeof obj.url === 'string' ? obj.url.replace(/\/+$/, '') : '', token: typeof obj.token === 'string' ? obj.token : '', tokenExpiresInSeconds: ttlSec, expiresAtMs: Date.now() + ttlSec * 1000 };
}

function toLegacyRuntime(raw: Record<string, unknown>, fallbackAcc: string, isGpu: boolean, highMem: boolean): ColabRuntimeDetail {
  return {
    endpoint: String(raw.endpoint), accelerator: typeof raw.accelerator === 'string' ? raw.accelerator : fallbackAcc,
    variant: isGpu ? 1 : 0, machineShape: highMem ? 1 : 0, proxy: normalizeProxy(raw.runtimeProxyInfo), apiSource: 'legacy_tunnel',
  };
}

/** 查询 Colab 计算单元余额、每小时耗率、符合条件 GPU 与当前在线实例（双通道合并去重） */
export async function queryColabCcuAndAssignments(
  accessToken: string, httpClient: SafeHttpClientPort,
  options: { quotaProject?: string; includeOfficialApi?: boolean; signal?: AbortSignal } = {},
): Promise<{ ccu: ColabCcuSummary; assignments: ColabRuntimeDetail[] }> {
  const [ccuRaw, assignRaw] = await Promise.all([
    colabTunnelJson(accessToken, httpClient, `${TUN_ENDPOINT}/ccu-info`, { timeoutMs: 25_000, signal: options.signal }),
    colabTunnelJson(accessToken, httpClient, `${TUN_ENDPOINT}/assignments`, { timeoutMs: 25_000, signal: options.signal }),
  ]);
  const ccu: ColabCcuSummary = {
    currentBalance: Number(ccuRaw.currentBalance ?? 0), consumptionRateHourly: Number(ccuRaw.consumptionRateHourly ?? 0),
    assignmentsCount: Number(ccuRaw.assignmentsCount ?? 0),
    eligibleGpus: Array.isArray(ccuRaw.eligibleGpus) ? ccuRaw.eligibleGpus.map(String) : [],
    eligibleTpus: Array.isArray(ccuRaw.eligibleTpus) ? ccuRaw.eligibleTpus.map(String) : [],
  };
  const byEndpoint = new Map<string, ColabRuntimeDetail>();
  for (const item of Array.isArray(assignRaw.assignments) ? assignRaw.assignments : []) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.endpoint !== 'string' || !rec.endpoint) continue;
    byEndpoint.set(rec.endpoint, {
      endpoint: rec.endpoint, accelerator: typeof rec.accelerator === 'string' ? rec.accelerator : 'NONE',
      variant: Number(rec.variant ?? 0), machineShape: Number(rec.machineShape ?? 0), proxy: normalizeProxy(rec.runtimeProxyInfo), apiSource: 'legacy_tunnel',
    });
  }
  if (options.includeOfficialApi) {
    try {
      let projectId = (options.quotaProject ?? '').trim();
      if (!projectId) {
        const probe = await probeOfficialColabApi(accessToken, httpClient, { signal: options.signal });
        if (probe.enabled) projectId = probe.projectId;
      }
      if (projectId) {
        const officialList = await listOfficialColabRuntimes(accessToken, projectId, httpClient, options.signal);
        for (const mapped of officialList) {
          let key = mapped.endpoint;
          if (!byEndpoint.has(key) && mapped.proxy.url) {
            for (const [k, existing] of byEndpoint.entries()) {
              if (existing.proxy.url === mapped.proxy.url) { key = k; break; }
            }
          }
          byEndpoint.set(key, mapped);
        }
      }
    } catch { /* 官方 API 查询失败不阻塞传统隧道列表 */ }
  }
  return { ccu, assignments: Array.from(byEndpoint.values()) };
}

/** 申请 Colab GPU/CPU 实例（自动发现 GCP 项目走 Official API v1beta 异步长任务，未启用时安全回退传统隧道并支持 503 同 nbh 复查重试） */
export async function assignColabRuntime(params: {
  accessToken: string; accelerator: ColabGpuTier; apiMode?: ColabApiMode; quotaProject?: string;
  httpClient: SafeHttpClientPort; highMem?: boolean; notebookHash?: string; pollDelayMs?: number; retryDelayMs?: number;
  signal?: AbortSignal; onProgress?: (msg: string) => void;
}): Promise<ColabRuntimeDetail> {
  const apiMode = params.apiMode ?? 'auto';
  const quotaProject = (params.quotaProject ?? '').trim();

  if (apiMode !== 'legacy_tunnel') {
    const probe = await probeOfficialColabApi(params.accessToken, params.httpClient, { quotaProject, signal: params.signal });
    if (probe.enabled && probe.projectId) {
      return createOfficialColabRuntime({
        accessToken: params.accessToken, quotaProject: probe.projectId, accelerator: params.accelerator, specs: probe.specs,
        httpClient: params.httpClient, highMem: params.highMem, pollDelayMs: params.pollDelayMs, signal: params.signal, onProgress: params.onProgress,
      });
    }
    if (apiMode === 'official_api') {
      const tip = probe.activationUrl ? `请先启用官方 Colab API：${probe.activationUrl}` : (probe.message ?? '请先配置 GCP quotaProject');
      throw new ColabHttpError(`官方 Colab API (v1beta) 尚未启用（项目 ${probe.projectId || '未设置'}）：${tip}`, 403, probe.message ?? '');
    }
    if (probe.reason === 'SERVICE_DISABLED' && probe.projectId) {
      params.onProgress?.(`项目 ${probe.projectId} 尚未开启官方 Colab API (v1beta)，自动回退传统隧道申请 ${params.accelerator}…`);
    }
  }

  const isGpu = params.accelerator !== 'CPU';
  const useHm = Boolean(params.highMem && !HIGH_MEM_ONLY_GPUS.has(params.accelerator));
  const query: Record<string, string> = {
    nbh: uuidToWebSafeNbh(params.notebookHash ?? crypto.randomUUID()),
    variant: isGpu ? 'GPU' : 'DEFAULT', accelerator: isGpu ? params.accelerator : 'NONE', ...(useHm ? { shape: 'hm' } : {}),
  };
  params.onProgress?.(`正在与 Colab 握手获取 ${params.accelerator} 分配令牌（Step 1/2）…`);
  const first = await colabTunnelJson(params.accessToken, params.httpClient, `${TUN_ENDPOINT}/assign`, { method: 'GET', params: query, timeoutMs: 30_000, signal: params.signal });
  if (typeof first.endpoint === 'string' && first.runtimeProxyInfo) return toLegacyRuntime(first, params.accelerator, isGpu, useHm);

  const xsrfToken = typeof first.token === 'string' ? first.token : '';
  if (!xsrfToken) throw new Error('Colab assign 握手未返回 XSRF 令牌。');
  params.onProgress?.(`正在请求 Colab 分配 ${params.accelerator} 实例（传统隧道）…`);
  try {
    const assigned = await colabTunnelJson(params.accessToken, params.httpClient, `${TUN_ENDPOINT}/assign`, {
      method: 'POST', params: query, headers: { 'X-Goog-Colab-Token': xsrfToken }, timeoutMs: 65_000, signal: params.signal,
    });
    if (typeof assigned.endpoint !== 'string' || !assigned.runtimeProxyInfo) {
      throw new ColabHttpError(`Colab 当前机房 ${params.accelerator} 暂无空闲库存（outcome=${String(assigned.outcome ?? 'NO_RUNTIMES')}）。`, 503, JSON.stringify(assigned));
    }
    return toLegacyRuntime(assigned, params.accelerator, isGpu, useHm);
  } catch (err) {
    if (params.signal?.aborted) throw err;
    const status = err instanceof ColabHttpError ? err.status : undefined;
    const isTimeout = err instanceof Error && /timeout|超时|aborted/i.test(err.message);
    if (status === 502 || status === 503 || status === 504 || isTimeout) {
      // 仅执行只读同 nbh 复查（绝不二次 POST 防止双卡计费）：若后端其实已分配成功则直接接管
      params.onProgress?.(`传统隧道申请 ${params.accelerator} ${isTimeout ? '超时' : `返回 HTTP ${status}`}，执行同 nbh 只读复查确认是否已分卡…`);
      await sleepAbortable(params.retryDelayMs ?? 3_000, params.signal);
      try {
        const recheck = await colabTunnelJson(params.accessToken, params.httpClient, `${TUN_ENDPOINT}/assign`, { method: 'GET', params: query, timeoutMs: 25_000, signal: params.signal });
        if (typeof recheck.endpoint === 'string' && recheck.runtimeProxyInfo) {
          params.onProgress?.(`同 nbh 复查确认已分配 ${params.accelerator} 实例 (${String(recheck.endpoint)})`);
          return toLegacyRuntime(recheck, params.accelerator, isGpu, useHm);
        }
      } catch { /* 复查失败保留原 503/超时异常抛出 */ }
    }
    throw err;
  }
}

/** 释放指定 Colab Runtime 实例（兼容 Official API 删除与 Legacy XSRF 两步释放） */
export async function unassignColabRuntime(params: {
  accessToken: string; endpoint: string; officialRuntimeName?: string; quotaProject?: string; httpClient: SafeHttpClientPort; signal?: AbortSignal;
}): Promise<void> {
  if (params.officialRuntimeName && params.quotaProject) {
    const res = await officialApiJson(params.accessToken, params.quotaProject, params.httpClient, params.officialRuntimeName, { method: 'DELETE', timeoutMs: 30_000, signal: params.signal });
    if (res.ok || res.status === 404) return;
  }
  const pathUrl = `${TUN_ENDPOINT}/unassign/${encodeURIComponent(params.endpoint)}`;
  const first = await colabTunnelJson(params.accessToken, params.httpClient, pathUrl, { method: 'GET', timeoutMs: 25_000, signal: params.signal });
  if (typeof first.token !== 'string' || !first.token) return;
  await colabTunnelJson(params.accessToken, params.httpClient, pathUrl, { method: 'POST', headers: { 'X-Goog-Colab-Token': first.token }, timeoutMs: 30_000, signal: params.signal });
}

/** 向活跃 Colab Runtime 发送官方保活心跳 */
export async function keepAliveColabRuntime(params: { accessToken: string; endpoint: string; httpClient: SafeHttpClientPort; signal?: AbortSignal }): Promise<void> {
  await colabTunnelJson(params.accessToken, params.httpClient, `${TUN_ENDPOINT}/${encodeURIComponent(params.endpoint)}/keep-alive/`, {
    method: 'GET', headers: { 'X-Colab-Tunnel': 'Google' }, timeoutMs: 20_000, signal: params.signal,
  });
}

/** 分类 Colab API 异常（兼容保留旧导出供单测与上层调用） */
export function classifyColabError(err: unknown) {
  const status = err instanceof ColabHttpError ? err.status : undefined;
  const hay = `${err instanceof Error ? err.message : String(err)}\n${err instanceof ColabHttpError ? err.responseBody : ''}`;
  if (/已取消|AbortError/i.test(hay)) return { kind: 'cancelled', retryable: false, backoff: 1, reason: '用户已取消操作。', advice: null } as const;
  if (/captcha|recaptcha|turnstile|verify\s+you\s+are\s+human|denylisted|suspended|FAILED_PRECONDITION/i.test(hay)) {
    return { kind: 'captcha_or_policy', retryable: false, backoff: 1, reason: '检测到人机校验或账号风控限制，已立即安全熔断。', advice: '请手动打开 Colab 核对账号状态，CutDesk 绝不绕过验证码。' } as const;
  }
  if (status === 401 || status === 403 || /invalid_grant|UNAUTHENTICATED|PERMISSION_DENIED/i.test(hay)) {
    return { kind: 'auth_error', retryable: false, backoff: 1, reason: 'Google OAuth 凭据失效或权限不足，已安全熔断。', advice: '请重新执行 OAuth 登录或更新 token.json。' } as const;
  }
  if (status === 400 || /INVALID_ARGUMENT/i.test(hay)) return { kind: 'invalid_spec', retryable: false, backoff: 1, reason: '目标 GPU 规格不被当前账号支持，已中止。', advice: null } as const;
  if (status === 429 || /too\s+many\s+requests|rate\s*limit/i.test(hay)) {
    return { kind: 'rate_limited', retryable: true, backoff: 2, reason: '收到 Google 接口限流（HTTP 429），已自动拉长退避。', advice: '连续 3 次限流将自动熔断。' } as const;
  }
  if (status === 412 || status === 502 || status === 503 || status === 504 || /NO_RUNTIMES|暂无空闲库存|RESOURCE_EXHAUSTED|超时/i.test(hay)) {
    return { kind: 'no_capacity', retryable: true, backoff: status && status >= 502 ? 1.5 : 1, reason: '目标显卡当前暂无空闲库存，将按保守节拍重试。', advice: null } as const;
  }
  return { kind: 'unknown', retryable: false, backoff: 1, reason: `遇到未预期错误，按安全策略停止：${err instanceof Error ? err.message : String(err)}`, advice: null } as const;
}
