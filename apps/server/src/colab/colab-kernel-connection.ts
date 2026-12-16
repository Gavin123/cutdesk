import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { safeFetch } from '../security/ssrf.js';
import type { ColabActiveRuntime } from './colab-runtime-exec.js';

export interface KernelOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  onStdout?: (chunk: string) => void;
  onRetry?: (message: string) => void;
}

export class ColabConnectError extends Error {}
export class ColabRuntimeGoneError extends Error {}

async function readShortErrorSnippet(response: Response): Promise<string> {
  try {
    const raw = (await response.text()).trim();
    if (!raw) return '';
    const cleaned = /^<!doctype html|^<html/i.test(raw)
      ? (raw.match(/<title>([^<]+)<\/title>/i)?.[1]?.trim() ?? 'HTML 错误页')
      : raw.replace(/\s+/g, ' ');
    return cleaned ? `：${cleaned.slice(0, 120)}` : '';
  } catch {
    return '';
  }
}

export function assertProxyUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('非法的 Colab Runtime Proxy 地址');
  }
  return parsed.toString().replace(/\/+$/, '');
}

const CONNECT_TIMEOUT = 60_000;

/** 仅在尚未发送执行指令时重连，不重放远程操作。 */
export async function withKernelConnectionRetry<T>(connect: () => Promise<T>, options: KernelOptions): Promise<T> {
  for (let retry = 0; ; retry++) {
    options.signal?.throwIfAborted();
    try {
      return await connect();
    } catch (err) {
      options.signal?.throwIfAborted();
      if (!(err instanceof ColabConnectError) || retry >= 2) throw err;
      options.onRetry?.(err.message + '，5 秒后重连原实例（' + (retry + 1) + '/2）。');
      await delay(5000, undefined, { signal: options.signal });
    }
  }
}

interface KernelInfo { id: string; execution_state: string }

/** 查询内核失败时禁止直接创建新内核。 */
export async function ensureRuntimeKernel(runtime: ColabActiveRuntime, signal?: AbortSignal) {
  const base = assertProxyUrl(runtime.proxy.url) + '/api/kernels';
  const headers = { Accept: 'application/json', 'Content-Type': 'application/json', 'X-Colab-Runtime-Proxy-Token': runtime.proxy.token };
  const query = `authuser=0&colab-runtime-proxy-token=${encodeURIComponent(runtime.proxy.token)}`;

  async function request<T>(phase: string, suffix: string, create = false): Promise<T> {
    const timeout = AbortSignal.timeout(CONNECT_TIMEOUT);
    const start = Date.now();
    try {
      const response = await safeFetch(base + suffix + '?' + query, {
        headers, signal: signal ? AbortSignal.any([timeout, signal]) : timeout, timeoutMs: CONNECT_TIMEOUT,
        ...(create ? { method: 'POST', body: JSON.stringify({ name: 'python3' }) } : {}),
      });
      if (!response.ok) {
        const snippet = await readShortErrorSnippet(response);
        if (response.status === 404) {
          runtime.kernelId = undefined;
          runtime.sessionId = undefined;
          if (!suffix) {
            throw new ColabRuntimeGoneError(phase + '失败（HTTP 404，云端实例代理已失联或已被回收）' + snippet);
          }
          // 单内核 404 时再探测一次根列表，区分“单内核重启”与“整台实例代理已失效”
          try {
            const listResp = await safeFetch(base + '?' + query, {
              headers, signal: signal ? AbortSignal.any([AbortSignal.timeout(10_000), signal]) : AbortSignal.timeout(10_000), timeoutMs: 10_000,
            });
            if (listResp.status === 404) {
              const listSnippet = await readShortErrorSnippet(listResp);
              throw new ColabRuntimeGoneError('云端实例代理已失联或已被回收（HTTP 404）' + listSnippet);
            }
            await listResp.body?.cancel();
          } catch (probeErr) {
            if (probeErr instanceof ColabRuntimeGoneError) throw probeErr;
          }
          throw new Error('原内核已不存在，请重新预热。');
        }
        const reason = phase + '失败（HTTP ' + response.status + '）' + snippet;
        if (!create && [502, 503, 504].includes(response.status)) throw new ColabConnectError(reason);
        throw new Error(reason);
      }
      return await response.json() as T;
    } catch (err) {
      signal?.throwIfAborted();
      const timedOut = timeout.aborted || (err instanceof Error && err.message === '出站请求超时');
      if (!timedOut && !(err instanceof TypeError)) throw err;
      const message = phase + (timedOut ? '超时' : '连接失败') + '（' + Math.round((Date.now() - start) / 1000) + ' 秒）';
      if (create) throw new Error(message + '，创建结果未确认，请刷新后核对。', { cause: err });
      throw new ColabConnectError(message, { cause: err });
    }
  }

  if (runtime.kernelId) {
    const status = await request<KernelInfo>('查询已有内核', '/' + encodeURIComponent(runtime.kernelId));
    if (status.execution_state === 'dead') {
      runtime.kernelId = undefined;
      runtime.sessionId = undefined;
      throw new Error('原内核已停止，请重新预热。');
    }
    if (status.execution_state !== 'idle') throw new ColabConnectError('原内核暂未空闲');
  } else {
    const kernels = await request<KernelInfo[]>('读取内核列表', '');
    const idle = kernels.find(item => item.execution_state === 'idle');
    if (!idle && kernels.length) throw new ColabConnectError('云端内核正在启动或忙碌');
    const kernel = idle ?? await request<KernelInfo>('创建内核', '', true);
    if (!kernel.id) throw new Error('云端未返回内核标识。');
    runtime.kernelId = kernel.id;
  }
  runtime.sessionId ??= randomUUID();
  return { kernelId: runtime.kernelId, sessionId: runtime.sessionId };
}
