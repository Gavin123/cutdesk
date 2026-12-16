import crypto from 'node:crypto';
import type { SafeHttpClientPort } from '@cutdesk/providers';
import { ColabHttpError, type ColabRuntimeDetail } from './colab-client.js';
import type { ColabGpuTier } from './colab-types.js';

export const COLAB_OFFICIAL_API_BASE = 'https://colaboratory.googleapis.com/v1beta';
export const COLAB_OFFICIAL_OPS_BASE = 'https://colaboratory.googleapis.com/v1';
const CLOUD_RESOURCE_MANAGER_BASE = 'https://cloudresourcemanager.googleapis.com/v1';
const HIGH_MEM_PREF_GPUS = new Set(['A100', 'H100', 'G4', 'L4', 'V5E1', 'V6E1']);
const ALLOWED_OFFICIAL_HOSTS = new Set(['colaboratory.googleapis.com', 'cloudresourcemanager.googleapis.com']);

export interface ColabQuotaProjectInfo {
  projectId: string;
  name: string;
}

export interface ColabOfficialRuntimeSpec {
  variant: string;
  accelerator: string;
  shape: string;
  eligible: boolean;
}

export interface ColabOfficialApiProbe {
  enabled: boolean;
  projectId: string;
  availableProjects: ColabQuotaProjectInfo[];
  specs: ColabOfficialRuntimeSpec[];
  reason?: string;
  activationUrl?: string;
  message?: string;
}

const quotaProjectsCache = new Map<string, { items: ColabQuotaProjectInfo[]; fetchedAt: number }>();
const officialProbeCache = new Map<string, { probe: ColabOfficialApiProbe; fetchedAt: number }>();

/** 清除官方 Colab API 探测与 GCP 项目缓存 */
export function clearOfficialColabCaches(): void {
  quotaProjectsCache.clear();
  officialProbeCache.clear();
}

function assertOfficialUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:' || !ALLOWED_OFFICIAL_HOSTS.has(parsed.hostname)) {
    throw new Error(`拒绝访问非 Google 官方 API 域名：${parsed.hostname}`);
  }
  return parsed.toString();
}

function summarizeRawError(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '空响应';
  if (/^<!doctype html|^<html/i.test(trimmed)) {
    const match = trimmed.match(/<title>([^<]+)<\/title>/i);
    return match ? match[1]!.trim() : 'Google 服务端 HTML 错误页';
  }
  return trimmed.slice(0, 220);
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('用户已取消操作')); return; }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(new Error('用户已取消操作')); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function tokenCacheKey(accessToken: string): string {
  return crypto.createHash('sha256').update(accessToken).digest('hex').slice(0, 16);
}

/** 请求 Google 官方 Colab REST API (colaboratory.googleapis.com) */
export async function officialApiJson(
  accessToken: string,
  quotaProject: string,
  httpClient: SafeHttpClientPort,
  apiPath: string,
  opts: { method?: 'GET' | 'POST' | 'DELETE'; body?: Record<string, unknown>; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<{ status: number; ok: boolean; data: Record<string, unknown>; rawText: string }> {
  const url = assertOfficialUrl(apiPath.startsWith('https://') ? apiPath : `${COLAB_OFFICIAL_API_BASE}/${apiPath.replace(/^\/+/, '')}`);
  const resp = await httpClient.request({
    url,
    method: opts.method ?? 'GET',
    timeoutMs: opts.timeoutMs ?? 60_000,
    signal: opts.signal,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      ...(quotaProject ? { 'X-Goog-User-Project': quotaProject } : {}),
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data: Record<string, unknown>;
  try {
    data = resp.bodyText ? (JSON.parse(resp.bodyText) as Record<string, unknown>) : {};
  } catch {
    data = { raw: resp.bodyText };
  }
  return { status: resp.status, ok: resp.ok, data, rawText: resp.bodyText };
}

/** 归一化官方 API 返回的 Runtime 对象为统一 ColabRuntimeDetail */
export function normalizeOfficialRuntime(raw: Record<string, unknown>, quotaProject: string): ColabRuntimeDetail | null {
  const state = typeof raw.state === 'string' ? raw.state.trim().toUpperCase() : '';
  if (state && /(?:TERMINAT|STOPP|DELET|FAIL|ERROR|DISCONNECT|EXPIRED)/.test(state)) return null;
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  const conn = (raw.connectionInfo ?? raw.connection_info ?? raw.runtimeProxyInfo) as Record<string, unknown> | undefined;
  if (!conn || typeof conn !== 'object') return null;
  const url = typeof conn.url === 'string' ? conn.url.replace(/\/+$/, '') : '';
  const token = typeof conn.token === 'string' ? conn.token : '';
  if (!url || !token) return null;

  const spec = (raw.runtimeSpec ?? raw.runtime_spec ?? {}) as Record<string, unknown>;
  const hostMatch = url.match(/https?:\/\/\d+-((?:m|gpu|tpu)-[a-z0-9-]+?)(?:-[a-z])?\./i);
  const endpoint = hostMatch?.[1] ?? name.replace(/^runtimes\//, '');
  let ttlSec = typeof conn.tokenExpiresInSeconds === 'number' && conn.tokenExpiresInSeconds > 0 ? conn.tokenExpiresInSeconds : 3600;
  let expiresAtMs = Date.now() + ttlSec * 1000;
  const rawExpire = typeof conn.expireTime === 'string' ? conn.expireTime : typeof conn.expire_time === 'string' ? conn.expire_time : '';
  if (rawExpire) {
    const parsed = Date.parse(rawExpire.replace(/(\.\d{3})\d+/, '$1'));
    if (Number.isFinite(parsed) && parsed > Date.now()) {
      expiresAtMs = parsed;
      ttlSec = Math.max(60, Math.round((parsed - Date.now()) / 1000));
    }
  }
  return {
    endpoint,
    accelerator: typeof spec.accelerator === 'string' ? spec.accelerator : typeof raw.accelerator === 'string' ? raw.accelerator : 'NONE',
    variant: spec.variant === 'VARIANT_GPU' ? 1 : 0,
    machineShape: typeof spec.shape === 'string' && /HIGH/i.test(spec.shape) ? 1 : 0,
    proxy: { url, token, tokenExpiresInSeconds: ttlSec, expiresAtMs },
    officialRuntimeName: name || `runtimes/${endpoint}`,
    apiSource: 'official_api',
    quotaProject,
  };
}

/** 自动发现当前 OAuth 账号名下的活跃 GCP 项目（用于自动填充 X-Goog-User-Project） */
export async function discoverColabQuotaProjects(
  accessToken: string,
  httpClient: SafeHttpClientPort,
  options: { forceRefresh?: boolean; signal?: AbortSignal } = {},
): Promise<ColabQuotaProjectInfo[]> {
  const key = tokenCacheKey(accessToken);
  const cached = quotaProjectsCache.get(key);
  if (!options.forceRefresh && cached && Date.now() - cached.fetchedAt < 5 * 60_000) return cached.items;
  try {
    const resp = await httpClient.request({
      url: assertOfficialUrl(`${CLOUD_RESOURCE_MANAGER_BASE}/projects?filter=lifecycleState:ACTIVE`),
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
      timeoutMs: 12_000,
      signal: options.signal,
    });
    if (!resp.ok) return cached?.items ?? [];
    const json = (resp.bodyText ? JSON.parse(resp.bodyText) : {}) as { projects?: Array<{ projectId?: string; name?: string }> };
    const items = (Array.isArray(json.projects) ? json.projects : [])
      .map((p) => ({ projectId: String(p.projectId ?? '').trim(), name: String(p.name ?? p.projectId ?? '').trim() }))
      .filter((p) => p.projectId.length > 0);
    quotaProjectsCache.set(key, { items, fetchedAt: Date.now() });
    return items;
  } catch {
    return cached?.items ?? [];
  }
}

function parseRuntimeSpecs(data: Record<string, unknown>): ColabOfficialRuntimeSpec[] {
  const rawList = Array.isArray(data.runtimeSpecs) ? data.runtimeSpecs : Array.isArray(data.runtimespecs) ? data.runtimespecs : [];
  return rawList
    .map((item) => {
      const rec = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      const k = ((rec.key ?? rec.runtimeSpec ?? rec) as Record<string, unknown>) ?? {};
      return {
        variant: String(k.variant ?? ''),
        accelerator: String(k.accelerator ?? ''),
        shape: String(k.shape ?? ''),
        eligible: rec.eligible !== false,
      };
    })
    .filter((s) => Boolean(s.variant || s.accelerator));
}

/** 探测 Google 官方 Colab API v1beta 可用性（优先检查指定项目，否则自动遍历活跃 GCP 项目找到已启用的项目） */
export async function probeOfficialColabApi(
  accessToken: string,
  httpClient: SafeHttpClientPort,
  options: { quotaProject?: string; forceRefresh?: boolean; signal?: AbortSignal } = {},
): Promise<ColabOfficialApiProbe> {
  const preferred = (options.quotaProject ?? '').trim();
  const key = `${tokenCacheKey(accessToken)}::${preferred}`;
  const cached = officialProbeCache.get(key);
  if (!options.forceRefresh && cached && Date.now() - cached.fetchedAt < 60_000) return cached.probe;

  const availableProjects = await discoverColabQuotaProjects(accessToken, httpClient, options);
  const candidates = preferred
    ? [preferred]
    : availableProjects.map((p) => p.projectId).slice(0, 5);

  if (candidates.length === 0) {
    const probe: ColabOfficialApiProbe = {
      enabled: false, projectId: '', availableProjects, specs: [], reason: 'NO_QUOTA_PROJECT',
      message: '当前账号未发现可用 GCP 项目，将使用传统隧道模式。',
    };
    officialProbeCache.set(key, { probe, fetchedAt: Date.now() });
    return probe;
  }

  let firstFailure: ColabOfficialApiProbe | null = null;
  for (const projectId of candidates) {
    try {
      const res = await officialApiJson(accessToken, projectId, httpClient, 'runtimespecs', { method: 'GET', timeoutMs: 15_000, signal: options.signal });
      if (res.ok) {
        const probe: ColabOfficialApiProbe = { enabled: true, projectId, availableProjects, specs: parseRuntimeSpecs(res.data) };
        officialProbeCache.set(key, { probe, fetchedAt: Date.now() });
        return probe;
      }
      const errObj = (res.data.error ?? {}) as Record<string, unknown>;
      const details = Array.isArray(errObj.details) ? (errObj.details as Array<Record<string, unknown>>) : [];
      const disabledInfo = details.find((d) => d.reason === 'SERVICE_DISABLED');
      const meta = (disabledInfo?.metadata ?? {}) as Record<string, unknown>;
      const activationUrl = typeof meta.activationUrl === 'string'
        ? meta.activationUrl
        : `https://console.developers.google.com/apis/api/colaboratory.googleapis.com/overview?project=${encodeURIComponent(projectId)}`;
      const failure: ColabOfficialApiProbe = {
        enabled: false,
        projectId,
        availableProjects,
        specs: [],
        reason: typeof disabledInfo?.reason === 'string' ? disabledInfo.reason : String(errObj.status ?? `HTTP_${res.status}`),
        activationUrl,
        message: typeof errObj.message === 'string' ? errObj.message : summarizeRawError(res.rawText),
      };
      if (!firstFailure) firstFailure = failure;
    } catch (err) {
      if (!firstFailure) {
        firstFailure = {
          enabled: false, projectId, availableProjects, specs: [], reason: 'NETWORK_ERROR',
          message: err instanceof Error ? err.message : '探测官方 Colab API 失败',
        };
      }
    }
  }

  const finalProbe = firstFailure!;
  officialProbeCache.set(key, { probe: finalProbe, fetchedAt: Date.now() });
  return finalProbe;
}

/** 按官方 runtimespecs 真实清单匹配最优合法规格（修复 G4/H100/L4 仅支持 SHAPE_STANDARD 错发 HIGHMEM 的问题） */
export function pickOfficialRuntimeSpec(
  gpu: ColabGpuTier,
  specs: readonly ColabOfficialRuntimeSpec[],
  highMem?: boolean,
): { variant: string; accelerator: string; shape: string } {
  const upper = gpu.toUpperCase();
  const targetVariant = upper === 'CPU' ? 'VARIANT_CPU' : 'VARIANT_GPU';
  const targetAcc = upper === 'CPU' ? 'NONE' : upper;
  const matching = specs.filter(
    (s) => s.variant.toUpperCase() === targetVariant && s.accelerator.toUpperCase() === targetAcc && s.eligible,
  );
  if (matching.length > 0) {
    const preferHigh = Boolean(highMem || HIGH_MEM_PREF_GPUS.has(upper));
    const chosen = preferHigh
      ? (matching.find((s) => /HIGH/i.test(s.shape)) ?? matching[0]!)
      : (matching.find((s) => /STANDARD/i.test(s.shape)) ?? matching[0]!);
    return { variant: chosen.variant, accelerator: chosen.accelerator, shape: chosen.shape || 'SHAPE_STANDARD' };
  }
  return {
    variant: targetVariant,
    accelerator: targetAcc,
    shape: highMem || upper === 'A100' ? 'SHAPE_HIGHMEM' : 'SHAPE_STANDARD',
  };
}

/** 通过官方 Colab API v1beta 列出活跃运行时 */
export async function listOfficialColabRuntimes(
  accessToken: string,
  quotaProject: string,
  httpClient: SafeHttpClientPort,
  signal?: AbortSignal,
): Promise<ColabRuntimeDetail[]> {
  if (!quotaProject) return [];
  const res = await officialApiJson(accessToken, quotaProject, httpClient, 'runtimes', { method: 'GET', timeoutMs: 20_000, signal });
  if (!res.ok || !Array.isArray(res.data.runtimes)) return [];
  const results: ColabRuntimeDetail[] = [];
  for (const item of res.data.runtimes) {
    if (!item || typeof item !== 'object') continue;
    const mapped = normalizeOfficialRuntime(item as Record<string, unknown>, quotaProject);
    if (mapped) results.push(mapped);
  }
  return results;
}

/** 通过官方 Colab API (v1beta/runtimes + v1/operations) 异步创建并轮询 GPU 实例（无 30s 同步网关 503） */
export async function createOfficialColabRuntime(params: {
  accessToken: string;
  quotaProject: string;
  accelerator: ColabGpuTier;
  specs: readonly ColabOfficialRuntimeSpec[];
  httpClient: SafeHttpClientPort;
  highMem?: boolean;
  pollDelayMs?: number;
  signal?: AbortSignal;
  onProgress?: (msg: string) => void;
}): Promise<ColabRuntimeDetail> {
  const spec = pickOfficialRuntimeSpec(params.accelerator, params.specs, params.highMem);
  const requestId = crypto.randomUUID();
  params.onProgress?.(`正在通过官方 Colab API (v1beta) 申请 ${params.accelerator} (${spec.shape}, 项目 ${params.quotaProject})…`);

  let opOrRuntime: Record<string, unknown> | null = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    if (params.signal?.aborted) throw new Error('用户已取消操作');
    const res = await officialApiJson(params.accessToken, params.quotaProject, params.httpClient, `runtimes?requestId=${encodeURIComponent(requestId)}`, {
      method: 'POST', body: { runtimeSpec: spec }, timeoutMs: 90_000, signal: params.signal,
    });
    if (res.ok) { opOrRuntime = res.data; break; }
    const errObj = (res.data.error ?? {}) as Record<string, unknown>;
    const errStatus = typeof errObj.status === 'string' ? errObj.status : '';
    const errMsg = typeof errObj.message === 'string' ? errObj.message : summarizeRawError(res.rawText);
    if (errStatus === 'FAILED_PRECONDITION') {
      throw new ColabHttpError(`官方 Colab API 拒绝分配 ${params.accelerator} (FAILED_PRECONDITION)：${errMsg}`, res.status, res.rawText);
    }
    if ((errStatus === 'DEADLINE_EXCEEDED' || errStatus === 'RESOURCE_EXHAUSTED' || res.status >= 500) && attempt < 3) {
      params.onProgress?.(`官方 Colab API 返回 ${errStatus || `HTTP ${res.status}`}，幂等重试第 ${attempt + 1}/3 次…`);
      await sleepAbortable(Math.min(3000 * attempt, (params.pollDelayMs ?? 2500) * attempt), params.signal);
      continue;
    }
    throw new ColabHttpError(`官方 Colab API 申请 ${params.accelerator} 失败 (${errStatus || `HTTP ${res.status}`})：${errMsg}`, res.status, res.rawText);
  }

  const direct = opOrRuntime ? normalizeOfficialRuntime(opOrRuntime, params.quotaProject) : null;
  if (direct) {
    params.onProgress?.(`官方 Colab API 已分配 ${direct.accelerator} 实例 (${direct.endpoint})`);
    return direct;
  }

  const opName = typeof opOrRuntime?.name === 'string' ? opOrRuntime.name.trim() : '';
  if (!opName) throw new Error('官方 Colab API 返回缺少 Operation 名称与连接信息。');
  const opUrl = opName.startsWith('https://') ? opName : `${COLAB_OFFICIAL_OPS_BASE}/${opName.replace(/^\/+/, '')}`;
  const pollStart = Date.now();
  const pollDelay = params.pollDelayMs ?? 2500;

  for (let i = 0; i < 72; i += 1) {
    const cur = i === 0 && opOrRuntime?.done === true ? opOrRuntime : await (async () => {
      await sleepAbortable(pollDelay, params.signal);
      const poll = await officialApiJson(params.accessToken, params.quotaProject, params.httpClient, opUrl, { timeoutMs: 25_000, signal: params.signal });
      if (!poll.ok) throw new ColabHttpError(`轮询官方 Colab Operation 失败 (HTTP ${poll.status})`, poll.status, poll.rawText);
      return poll.data;
    })();

    if (cur.done === true) {
      if (cur.error) {
        const errObj = cur.error as Record<string, unknown>;
        const details = Array.isArray(errObj.details) ? (errObj.details as Array<Record<string, unknown>>) : [];
        const reason = String(details.find((d) => typeof d.reason === 'string')?.reason ?? '');
        const rawMsg = typeof errObj.message === 'string' ? errObj.message : JSON.stringify(errObj).slice(0, 200);
        if (reason === 'NO_RUNTIMES' || /NO_RUNTIMES|resource_exhausted/i.test(rawMsg)) {
          throw new ColabHttpError(`Google Colab 当前机房 ${params.accelerator} 暂无空闲库存（官方返回 NO_RUNTIMES，云端 0 实例未扣费）。`, 503, JSON.stringify(errObj));
        }
        throw new ColabHttpError(`官方 Colab API 分配 ${params.accelerator} 失败${reason ? ` (${reason})` : ''}：${rawMsg}`, 503, JSON.stringify(errObj));
      }
      const mapped = normalizeOfficialRuntime((cur.response ?? cur) as Record<string, unknown>, params.quotaProject);
      if (!mapped) throw new Error('官方 Colab API Operation 完成但未返回有效代理凭据。');
      params.onProgress?.(`官方 Colab API 已分配 ${mapped.accelerator} 实例 (${mapped.endpoint})`);
      return mapped;
    }
    if (i > 0 && i % 3 === 0) {
      params.onProgress?.(`官方 Colab API 正在排队分配 ${params.accelerator}（已等待 ${Math.round((Date.now() - pollStart) / 1000)}s）…`);
    }
  }
  throw new ColabHttpError(`官方 Colab API 分配 ${params.accelerator} 超时（180s），当前机房库存紧张。`, 504, 'TIMEOUT');
}
