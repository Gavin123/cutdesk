import type { ApiErrorDetail, ApiResponse } from '@cutdesk/shared';

export class ApiClientError extends Error {
  readonly code: ApiErrorDetail['code'];
  readonly status: number;
  readonly retryable: boolean;

  constructor(detail: ApiErrorDetail, status: number) {
    super(detail.message);
    this.name = 'ApiClientError';
    this.code = detail.code;
    this.status = status;
    this.retryable = detail.retryable ?? false;
  }
}

let activeAccessToken = '';
let clientErrorReporter: ((err: { code?: string; message: string }) => void) | null = null;

/** 设置可选本机握手令牌（桌面端注入或远程访问使用） */
export function setApiAccessToken(token: string): void {
  activeAccessToken = token.trim();
}

export function getApiAccessToken(): string {
  return activeAccessToken;
}

/** 为 <img> / <video> / <audio> 标签的只读媒体地址自动附带访问令牌（兼容桌面端与远程鉴权模式） */
export function withMediaAuthToken(url: string | null | undefined): string {
  if (!url) return '';
  if (!activeAccessToken) return url;
  if (!url.startsWith('/api/v1/media/') && !url.startsWith('/api/v1/studio/tts/sample-audio')) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}token=${encodeURIComponent(activeAccessToken)}`;
}

/** 通过带 Authorization Header 的 fetch 下载受鉴权保护的导出文件（FCPXML/SRT/ASS/剪映/MP4） */
export async function downloadAuthorizedFile(
  url: string,
  fallbackFilename: string,
): Promise<void> {
  const headers: Record<string, string> = {};
  if (activeAccessToken) {
    headers['Authorization'] = `Bearer ${activeAccessToken}`;
  }
  const response = await fetch(url, { method: 'GET', headers });
  if (!response.ok) {
    let message = `下载失败（HTTP ${response.status}）`;
    try {
      const json = (await response.json()) as { error?: { message?: string } };
      if (json.error?.message) message = json.error.message;
    } catch {
      // 非 JSON 错误体按 HTTP 状态提示
    }
    throw new Error(message);
  }

  const disp = response.headers.get('content-disposition') ?? '';
  const nameMatch = disp.match(/filename="?([^";]+)"?/i);
  const filename = nameMatch?.[1] ?? fallbackFilename;

  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  }
}

/** 挂接全局错误上报器（供 workspaceTelemetryStore 捕获近 60 秒前端报错） */
export function registerClientErrorReporter(
  reporter: (err: { code?: string; message: string }) => void,
): void {
  clientErrorReporter = reporter;
}

/** 严禁传入 JSON.stringify 后的字符串（客户端内部自动序列化，且兼容无索引签名 interface） */
export type JsonRequestBody = object | number | boolean | null;

export interface ApiRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: JsonRequestBody;
  signal?: AbortSignal;
}

/** 强类型 CutDesk HTTP API 客户端（严格按 ApiResponse<T> 信封解包并 Fail-Fast） */
export async function apiRequest<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
  if (typeof options.body === 'string') {
    throw new Error('apiRequest 禁止传入已序列化的字符串 body，请直接传递纯 JSON 对象。');
  }
  const headers: Record<string, string> = {};
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (activeAccessToken) {
    headers['Authorization'] = `Bearer ${activeAccessToken}`;
  }

  let response: Response;
  try {
    response = await fetch(path, {
      method: options.method ?? 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: options.signal,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : '网络连接失败，请确认服务端已启动。';
    clientErrorReporter?.({ code: 'NETWORK_ERROR', message });
    throw err;
  }

  let envelope: ApiResponse<T>;
  try {
    envelope = (await response.json()) as ApiResponse<T>;
  } catch (_err) {
    const message = `服务端返回非 JSON 响应（HTTP ${response.status}），请确认后端服务已启动。`;
    clientErrorReporter?.({ code: 'INTERNAL_ERROR', message });
    throw new ApiClientError({ code: 'INTERNAL_ERROR', message, retryable: true }, response.status);
  }

  if (!response.ok || !envelope.ok) {
    const detail: ApiErrorDetail = envelope.ok
      ? { code: 'INTERNAL_ERROR', message: `请求失败（HTTP ${response.status}）` }
      : envelope.error;
    clientErrorReporter?.({ code: detail.code, message: detail.message });
    throw new ApiClientError(detail, response.status);
  }

  return envelope.data;
}
