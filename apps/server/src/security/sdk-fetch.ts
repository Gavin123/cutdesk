import { ProviderError, type SafeHttpClientPort, type SafeHttpRequest } from '@cutdesk/providers';
import {
  buildModelHttpError,
  maybeSynthesizeJsonSseResponse,
  sanitizeResponseHeaders,
} from './sdk-fetch-helpers.js';

export { buildModelHttpError } from './sdk-fetch-helpers.js';

export type SdkFetchFunction = typeof globalThis.fetch;

export interface CreateSdkFetchOptions {
  httpClient: SafeHttpClientPort;
  allowLocalService: boolean;
  /** 单次请求超时（ms）；设为 0 表示不额外挂整体超时定时器（如 MCP 长连接 SSE 流由外层信号控制） */
  timeoutMs?: number;
  /** 外层停止信号（如用户点击停止生成或连接关闭） */
  outerSignal?: AbortSignal;
  /** 明确链路选择：true 走 requestStream（需端口支持），false 走 request；禁止失败后切换通道 */
  preferStream?: boolean;
  /** 发送前头净化/覆盖回调（如 Bearer 场景移除 SDK 注入的 x-goog-api-key） */
  sanitizeHeaders?: (headers: Record<string, string>, url: string, method: SafeHttpRequest['method']) => void;
  /** 仅用于 OpenAI 流式兼容：当上游忽略 stream:true 返回 200 application/json 时即时合成标准 SSE 帧 */
  synthesizeOpenAiJsonAsSse?: boolean;
  /** 仅用于 Gemini 流式兼容：当无 requestStream 或上游返回 200 JSON 时即时包装为单帧 SSE */
  synthesizeGeminiJsonAsSse?: boolean;
}

const ALLOWED_METHODS = new Set<SafeHttpRequest['method']>(['GET', 'POST', 'PUT', 'DELETE']);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

function flattenHeaders(input: RequestInit['headers']): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input) return out;
  if (input instanceof Headers) {
    input.forEach((value, key) => { out[key] = value; });
    return out;
  }
  if (Array.isArray(input)) {
    for (const [key, value] of input) {
      if (key && value !== undefined) out[key] = value;
    }
    return out;
  }
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) out[key] = String(value);
  }
  return out;
}

function mergeHeadersCaseInsensitive(
  base: Record<string, string>,
  override: Record<string, string>,
): Record<string, string> {
  const lowerKeyMap = new Map<string, string>();
  const merged: Record<string, string> = {};
  const put = (k: string, v: string) => {
    const lower = k.toLowerCase();
    const prevKey = lowerKeyMap.get(lower);
    if (prevKey && prevKey !== k) delete merged[prevKey];
    lowerKeyMap.set(lower, k);
    merged[k] = v;
  };
  for (const [k, v] of Object.entries(base)) put(k, v);
  for (const [k, v] of Object.entries(override)) put(k, v);
  return merged;
}

async function normalizeRequestInput(
  input: Parameters<SdkFetchFunction>[0],
  init?: RequestInit,
): Promise<{
  url: string;
  method: SafeHttpRequest['method'];
  headers: Record<string, string>;
  body?: string;
  signals: AbortSignal[];
}> {
  let url: string;
  let baseMethod = 'GET';
  let baseHeaders: Record<string, string> = {};
  let baseBody: string | undefined;
  const signals: AbortSignal[] = [];

  if (input instanceof Request) {
    url = input.url;
    baseMethod = input.method || 'GET';
    baseHeaders = flattenHeaders(input.headers);
    if (input.signal) signals.push(input.signal);
    if (init?.body === undefined && input.body !== null) baseBody = await input.text();
  } else {
    url = input instanceof URL ? input.toString() : String(input);
  }

  const rawMethod = (init?.method ?? baseMethod).toUpperCase();
  if (!ALLOWED_METHODS.has(rawMethod as SafeHttpRequest['method'])) {
    throw new ProviderError('VALIDATION_ERROR', `受控出站适配器不支持 HTTP 方法 "${rawMethod}"。`);
  }
  const method = rawMethod as SafeHttpRequest['method'];
  const headers = mergeHeadersCaseInsensitive(baseHeaders, flattenHeaders(init?.headers));
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === 'authorization' && key !== 'Authorization') {
      headers['Authorization'] = headers[key]!;
      delete headers[key];
    }
  }
  if (init?.signal) signals.push(init.signal);

  let body = baseBody;
  if (init?.body !== undefined && init.body !== null) {
    if (typeof init.body === 'string') body = init.body;
    else if (init.body instanceof URLSearchParams) body = init.body.toString();
    else if (init.body instanceof Uint8Array) body = new TextDecoder('utf-8').decode(init.body);
    else if (init.body instanceof ArrayBuffer) body = new TextDecoder('utf-8').decode(new Uint8Array(init.body));
    else throw new ProviderError('VALIDATION_ERROR', '受控出站适配器仅支持文本/JSON/二进制缓冲区请求体。');
  }

  return { url, method, headers, ...(body !== undefined ? { body } : {}), signals };
}

interface CombinedSignalHandle {
  signal: AbortSignal;
  cleanup: () => void;
  cancel: () => void;
}

function createCombinedSignal(signals: readonly AbortSignal[], timeoutMs?: number): CombinedSignalHandle {
  const controller = new AbortController();
  const signal = AbortSignal.any([...signals, controller.signal]);
  const timer = timeoutMs && timeoutMs > 0
    ? setTimeout(() => controller.abort(new DOMException('受控出站请求超时', 'TimeoutError')), timeoutMs).unref()
    : undefined;
  return { signal, cleanup: () => clearTimeout(timer), cancel: () => controller.abort() };
}

/** 将异步文本块迭代器按需拉取编码为带背压和严格取消清理的 Web ReadableStream */
function createBackpressureReadableStream(
  chunks: AsyncIterable<string>,
  combined: CombinedSignalHandle,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const iterator = chunks[Symbol.asyncIterator]();
  let closed = false;
  let onAbort: () => void;
  const finish = () => {
    closed = true;
    combined.signal.removeEventListener('abort', onAbort);
    combined.cleanup();
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      onAbort = () => {
        finish();
        controller.error(combined.signal.reason);
        void iterator.return?.().catch((error: unknown) => {
          if (!(error instanceof Error && error.name === 'AbortError')) console.warn('中止后上游流关闭失败');
        });
      };
      if (combined.signal.aborted) onAbort();
      else combined.signal.addEventListener('abort', onAbort, { once: true });
    },
    async pull(controller) {
      try {
        const step = await iterator.next();
        if (closed) return;
        if (step.done) {
          finish();
          controller.close();
        } else {
          controller.enqueue(encoder.encode(step.value));
        }
      } catch (error) {
        if (closed) return;
        finish();
        controller.error(error);
      }
    },
    async cancel() {
      finish();
      combined.cancel();
      await iterator.return?.();
    },
  });
}

/** 基于注入的 SafeHttpClientPort 构造供 Pi SDK 与 MCP SDK 共用的受控 FetchFunction（零全局 fetch 旁路） */
export function createSdkFetchFromHttpClient(options: CreateSdkFetchOptions): SdkFetchFunction {
  return async (input, init): Promise<Response> => {
    const normalized = await normalizeRequestInput(input, init);
    options.sanitizeHeaders?.(normalized.headers, normalized.url, normalized.method);

    const allSignals = options.outerSignal ? [options.outerSignal, ...normalized.signals] : normalized.signals;
    const combined = createCombinedSignal(allSignals, options.timeoutMs);

    if (combined.signal.aborted) {
      combined.cleanup();
      throw combined.signal.reason ?? new DOMException('请求已被中止', 'AbortError');
    }

    const reqPayload: SafeHttpRequest = {
      url: normalized.url,
      method: normalized.method,
      headers: normalized.headers,
      ...(normalized.body !== undefined ? { body: normalized.body } : {}),
      ...(typeof options.timeoutMs === 'number' && options.timeoutMs > 0 ? { timeoutMs: options.timeoutMs } : {}),
      allowLocalService: options.allowLocalService,
      signal: combined.signal,
    };

    const wantsStream =
      options.preferStream !== false &&
      typeof options.httpClient.requestStream === 'function' &&
      normalized.method !== 'DELETE';

    if (wantsStream) {
      let streamRes;
      try {
        streamRes = await options.httpClient.requestStream!(reqPayload);
      } catch (err) {
        combined.cleanup();
        throw err;
      }

      if (!streamRes.ok) {
        combined.cleanup();
        const body = NULL_BODY_STATUSES.has(streamRes.status) ? null : (streamRes.errorBodyText ?? '');
        return new Response(body, { status: streamRes.status, headers: sanitizeResponseHeaders(streamRes.headers) });
      }
      if (NULL_BODY_STATUSES.has(streamRes.status) || streamRes.status === 202) {
        combined.cleanup();
        return new Response(null, { status: streamRes.status, headers: sanitizeResponseHeaders(streamRes.headers) });
      }

      const contentType = (streamRes.headers['content-type'] ?? '').toLowerCase();
      if ((options.synthesizeOpenAiJsonAsSse || options.synthesizeGeminiJsonAsSse) && contentType.includes('application/json')) {
        try {
          let fullJson = '';
          for await (const chunk of streamRes.chunks) fullJson += chunk;
          const synthetic = maybeSynthesizeJsonSseResponse(fullJson, streamRes.status, streamRes.headers, options);
          if (synthetic) return synthetic;
        } finally {
          combined.cleanup();
        }
      }

      const readable = createBackpressureReadableStream(streamRes.chunks, combined);
      return new Response(readable, { status: streamRes.status, headers: sanitizeResponseHeaders(streamRes.headers) });
    }

    try {
      const res = await options.httpClient.request(reqPayload);
      if (NULL_BODY_STATUSES.has(res.status) || res.status === 202) {
        return new Response(null, { status: res.status, headers: sanitizeResponseHeaders(res.headers) });
      }
      if (res.ok) {
        const synthetic = maybeSynthesizeJsonSseResponse(res.bodyText, res.status, res.headers, options);
        if (synthetic) return synthetic;
      }
      return new Response(res.bodyText, { status: res.status, headers: sanitizeResponseHeaders(res.headers) });
    } finally {
      combined.cleanup();
    }
  };
}

export interface CreateResilientSdkFetchOptions extends CreateSdkFetchOptions {
  /** 401 鉴权失败时执行单飞令牌刷新，返回新的 Authorization Bearer 令牌（仅尝试一次） */
  refreshBearerToken?: () => Promise<string>;
  /** 400/422 时按当前协议尝试有界剥字段降级：原地修改 payload 并返回 true 表示立即重试 */
  tryDowngradePayload?: (status: number, errorBodyText: string, payload: Record<string, unknown>) => boolean;
  /** 最大降级重试次数，默认 3 */
  maxDowngradeAttempts?: number;
}

/** 在受控 SSRF SdkFetch 之上叠加 401 令牌刷新与 400/422 有界剥字段降级重试 */
export function createResilientSdkFetch(options: CreateResilientSdkFetchOptions): SdkFetchFunction {
  const baseFetch = createSdkFetchFromHttpClient(options);
  const maxDowngrades = options.maxDowngradeAttempts ?? 3;
  return async (input, init): Promise<Response> => {
    options.outerSignal?.throwIfAborted();
    const normalized = await normalizeRequestInput(input, init);
    let currentHeaders: Record<string, string> = { ...normalized.headers };
    let currentBody = normalized.body;
    let refreshed = false;
    let downgrades = 0;

    for (;;) {
      options.outerSignal?.throwIfAborted();
      const res = await baseFetch(normalized.url, {
        ...init,
        method: normalized.method,
        headers: currentHeaders,
        ...(currentBody !== undefined ? { body: currentBody } : {}),
      });
      if (res.ok) return res;

      const errText = await res.text();
      options.outerSignal?.throwIfAborted();

      const shouldRefreshToken =
        res.status === 401 ||
        (res.status === 403 && /unauthenticated:bad-credentials|access token could not be validated/i.test(errText));
      if (shouldRefreshToken && !refreshed && options.refreshBearerToken) {
        refreshed = true;
        const nextToken = await options.refreshBearerToken();
        currentHeaders = mergeHeadersCaseInsensitive(currentHeaders, { Authorization: `Bearer ${nextToken}` });
        continue;
      }

      if (
        (res.status === 400 || res.status === 422) &&
        downgrades < maxDowngrades &&
        options.tryDowngradePayload &&
        typeof currentBody === 'string'
      ) {
        let parsed: Record<string, unknown> | null = null;
        try {
          const obj: unknown = JSON.parse(currentBody);
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) parsed = obj as Record<string, unknown>;
        } catch {
          parsed = null;
        }
        if (parsed) {
          const before = JSON.stringify(parsed);
          if (options.tryDowngradePayload(res.status, errText, parsed)) {
            const after = JSON.stringify(parsed);
            if (after !== before) {
              currentBody = after;
              downgrades += 1;
              continue;
            }
          }
        }
      }

      throw buildModelHttpError(res.status, errText);
    }
  };
}
