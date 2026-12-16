import type { CutDeskErrorCode } from '@cutdesk/shared';
import { ProviderError, type SafeHttpResponse } from '../transports/ports.js';
import type { VideoPollResult, VideoSubmitResult } from '../types.js';

const MAX_UNWRAP_DEPTH = 4;

/** 识别 Cloudflare 等反向代理返回整页 HTML 错误并归一化为简洁中文 */
export function translateHtmlGatewayError(status: number, bodyText: string): string | null {
  const trimmed = bodyText.trim();
  if (!/^<!doctype\s+html|^<html\b/i.test(trimmed)) {
    return null;
  }

  const isCloudflare = /cloudflare|cf-ray|attention required|a timeout occurred/i.test(trimmed);
  const titleMatch = trimmed.match(/<title[^>]*>([^<]+)<\/title>/i);
  const rawTitle = titleMatch?.[1]?.trim();

  if (status === 524 || /524\b/.test(rawTitle ?? '')) {
    return '上游网关请求超时（HTTP 524 Cloudflare），请稍后重试或适当压缩参考素材体积。';
  }
  if (status === 504 || /504\b/.test(rawTitle ?? '')) {
    return '上游网关响应超时（HTTP 504），请稍后重试。';
  }
  if (status === 502 || /502\b/.test(rawTitle ?? '')) {
    return '上游网关暂时不可用（HTTP 502 Bad Gateway），请检查中转站状态或稍后重试。';
  }
  if (status === 503 || status === 520 || status === 522) {
    return `上游网关服务异常（HTTP ${status}${isCloudflare ? ' Cloudflare' : ''}），请稍后重试。`;
  }

  return `上游网关返回异常 HTML 页面（HTTP ${status}${rawTitle ? `：${rawTitle}` : ''}），请检查接口地址与路径规范。`;
}

/** 递归解包嵌套 JSON-in-string 错误与 "FAILED: ..." 前缀，提取最内层真实原因 */
export function unwrapNestedErrorMessage(raw: unknown, depth = 0): string {
  if (depth >= MAX_UNWRAP_DEPTH || raw === null || raw === undefined) {
    return typeof raw === 'string' ? raw : '';
  }

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return '';

    const htmlMsg = translateHtmlGatewayError(500, trimmed);
    if (htmlMsg) return htmlMsg;

    // 剥离常见上游错误前缀后继续尝试解包内层 JSON
    const withoutPrefix = trimmed.replace(/^(?:FAILED|ERROR|UPSTREAM_ERROR)\s*[:：]\s*/i, '').trim();
    if (withoutPrefix.startsWith('{') || withoutPrefix.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(withoutPrefix);
        const unwrapped = unwrapNestedErrorMessage(parsed, depth + 1);
        if (unwrapped) return unwrapped;
      } catch (_err) {
        // 非合法 JSON 文本时直接返回清理后的原文
        return withoutPrefix;
      }
    }

    return withoutPrefix;
  }

  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    const candidates = [
      obj['error'],
      obj['message'],
      obj['msg'],
      obj['detail'],
      obj['fail_reason'],
      obj['reason'],
      obj['data'],
    ];
    for (const candidate of candidates) {
      if (candidate !== undefined && candidate !== null) {
        const extracted = unwrapNestedErrorMessage(candidate, depth + 1);
        if (extracted) return extracted;
      }
    }
  }

  return '';
}

/** 从 HTTP 错误响应推断全站标准 CutDeskErrorCode 与可读中文提示 */
export function extractHttpFailure(res: SafeHttpResponse): {
  code: CutDeskErrorCode;
  message: string;
  retryable: boolean;
} {
  const htmlTranslated = translateHtmlGatewayError(res.status, res.bodyText);
  if (htmlTranslated) {
    return {
      code: res.status === 524 || res.status === 504 ? 'PROVIDER_TIMEOUT' : 'PROVIDER_UPSTREAM_ERROR',
      message: htmlTranslated,
      retryable: true,
    };
  }

  let parsedMessage: string;
  try {
    const json: unknown = JSON.parse(res.bodyText);
    parsedMessage = unwrapNestedErrorMessage(json);
  } catch (_err) {
    parsedMessage = unwrapNestedErrorMessage(res.bodyText);
  }

  const fallback = parsedMessage || `上游接口返回 HTTP ${res.status}`;
  if (res.status === 401 || res.status === 403) {
    return { code: 'PROVIDER_AUTH_FAILED', message: `渠道鉴权失败：${fallback}`, retryable: false };
  }
  if (res.status === 429) {
    return { code: 'PROVIDER_RATE_LIMITED', message: `上游触发限流（429）：${fallback}`, retryable: true };
  }
  if (res.status === 408 || res.status === 504 || res.status === 524) {
    return { code: 'PROVIDER_TIMEOUT', message: `上游请求超时：${fallback}`, retryable: true };
  }

  return {
    code: 'PROVIDER_UPSTREAM_ERROR',
    message: fallback,
    retryable: res.status >= 500,
  };
}

/** 归一化各中转站/厂商杂糅的任务状态字符串 */
export function normalizeUpstreamTaskStatus(
  rawStatus: unknown,
): 'queued' | 'polling' | 'succeeded' | 'failed' {
  if (typeof rawStatus !== 'string') return 'polling';
  const s = rawStatus.trim().toLowerCase();

  if (['queued', 'pending', 'submitted', 'waiting', 'not_start', 'created'].includes(s)) {
    return 'queued';
  }
  if (['processing', 'running', 'in_progress', 'generating', 'executing', 'started'].includes(s)) {
    return 'polling';
  }
  if (['succeeded', 'success', 'completed', 'complete', 'finished', 'done'].includes(s)) {
    return 'succeeded';
  }
  if (['failed', 'fail', 'error', 'rejected', 'expired', 'cancelled', 'canceled', 'timeout'].includes(s)) {
    return 'failed';
  }

  return 'polling';
}

/** 从多层嵌套响应体中按候选路径提取第一个非空字符串 */
function pickFirstString(root: Record<string, unknown>, paths: readonly (readonly string[])[]): string | undefined {
  for (const path of paths) {
    let cursor: unknown = root;
    for (const seg of path) {
      if (cursor === null || typeof cursor !== 'object') {
        cursor = undefined;
        break;
      }
      if (Array.isArray(cursor)) {
        const idx = Number(seg);
        cursor = Number.isInteger(idx) ? cursor[idx] : undefined;
      } else {
        cursor = (cursor as Record<string, unknown>)[seg];
      }
    }
    if (typeof cursor === 'string' && cursor.trim().length > 0) {
      return cursor.trim();
    }
  }
  return undefined;
}

/** 从多层嵌套响应体中按候选路径提取第一个非空标识（兼容字符串与非负整数 ID） */
function pickFirstId(root: Record<string, unknown>, paths: readonly (readonly string[])[]): string | undefined {
  for (const path of paths) {
    let cursor: unknown = root;
    for (const seg of path) {
      if (cursor === null || typeof cursor !== 'object') {
        cursor = undefined;
        break;
      }
      if (Array.isArray(cursor)) {
        const idx = Number(seg);
        cursor = Number.isInteger(idx) ? cursor[idx] : undefined;
      } else {
        cursor = (cursor as Record<string, unknown>)[seg];
      }
    }
    if (typeof cursor === 'string' && cursor.trim().length > 0) {
      return cursor.trim();
    }
    if (typeof cursor === 'number' && Number.isSafeInteger(cursor) && cursor >= 0) {
      return String(cursor);
    }
  }
  return undefined;
}

/** 从多层嵌套响应体提取数值进度（支持 0~100、0~1 浮点与 "65%"/"0.65" 字符串） */
function pickProgressPct(root: Record<string, unknown>): number | undefined {
  const dataObj =
    root['data'] !== null && typeof root['data'] === 'object' && !Array.isArray(root['data'])
      ? (root['data'] as Record<string, unknown>)
      : undefined;
  const candidates: unknown[] = [root['progress'], root['progress_pct'], dataObj?.['progress']];

  for (const val of candidates) {
    if (typeof val === 'number' && Number.isFinite(val)) {
      // 严格用 < 1 区分小数比例（0.65 -> 65%），防止进度 1% 被误判为 100%
      const pct = val > 0 && val < 1 ? Math.round(val * 100) : Math.round(val);
      return Math.max(0, Math.min(100, pct));
    }
    if (typeof val === 'string') {
      const trimmed = val.trim();
      const hasPercent = trimmed.includes('%');
      const numMatch = trimmed.match(/(\d+(?:\.\d+)?)/);
      if (numMatch?.[1]) {
        const parsed = Number(numMatch[1]);
        if (Number.isFinite(parsed)) {
          const pct = !hasPercent && parsed > 0 && parsed < 1 ? Math.round(parsed * 100) : Math.round(parsed);
          return Math.max(0, Math.min(100, pct));
        }
      }
    }
  }
  return undefined;
}

const TASK_ID_PATHS = [
  ['task_id'],
  ['id'],
  ['data', 'task_id'],
  ['data', 'id'],
  ['output', 'task_id'],
] as const;

const VIDEO_URL_PATHS = [
  ['video_url'],
  ['url'],
  ['output', 'video_url'],
  ['output', 'url'],
  ['result', 'video_url'],
  ['result', 'url'],
  ['content', 'video_url'],
  ['data', 'video_url'],
  ['data', 'url'],
  ['data', 'output', 'video_url'],
  ['data', '0', 'url'],
  ['videos', '0', 'url'],
  ['assets', '0', 'url'],
] as const;

const VIDEO_BASE64_PATHS = [
  ['video_base64'],
  ['b64_json'],
  ['data', 'video_base64'],
  ['data', '0', 'b64_json'],
] as const;

const STATUS_PATHS = [
  ['status'],
  ['state'],
  ['task_status'],
  ['data', 'status'],
  ['data', 'state'],
  ['data', 'task_status'],
  ['output', 'task_status'],
] as const;

/** L5 提交响应解包：同时兼容同步直返视频、HTTP 200 业务失败与异步返回 task_id */
export function extractVideoSubmitResult(
  payload: Record<string, unknown>,
  compiledPrompt: string,
  warnings: string[],
): VideoSubmitResult {
  const rawStatus = pickFirstString(payload, STATUS_PATHS);
  const normalizedStatus = rawStatus ? normalizeUpstreamTaskStatus(rawStatus) : undefined;
  const videoUrl = pickFirstString(payload, VIDEO_URL_PATHS);
  const videoBase64 = pickFirstString(payload, VIDEO_BASE64_PATHS);

  // 优先识别中转站 HTTP 200 载荷内嵌业务失败（如内容审核拦截/余额不足）
  const hasExplicitError =
    normalizedStatus === 'failed' ||
    (payload['error'] !== undefined && payload['error'] !== null) ||
    (payload['fail_reason'] !== undefined && payload['fail_reason'] !== null);
  if (hasExplicitError && !videoUrl && !videoBase64) {
    const reason = unwrapNestedErrorMessage(payload) || '上游视频任务提交失败。';
    throw new ProviderError('PROVIDER_UPSTREAM_ERROR', reason);
  }

  if (videoUrl || videoBase64) {
    return {
      status: 'succeeded',
      videoUrl,
      videoBase64,
      compiledPrompt,
      warnings,
    };
  }

  const externalTaskId = pickFirstId(payload, TASK_ID_PATHS);
  if (!externalTaskId) {
    const nestedErr = unwrapNestedErrorMessage(payload);
    throw new ProviderError(
      'PROVIDER_UPSTREAM_ERROR',
      nestedErr || '上游视频提交接口未返回视频产物或有效任务 ID（task_id），请检查网关报文规范。',
    );
  }

  return {
    status: normalizedStatus === 'polling' ? 'polling' : 'queued',
    externalTaskId,
    compiledPrompt,
    warnings,
  };
}

/** L5 轮询响应解包：统一归一化状态、进度、视频产物与递归错误 */
export function extractVideoPollResult(payload: Record<string, unknown>): VideoPollResult {
  const rawStatus = pickFirstString(payload, STATUS_PATHS);
  const status = normalizeUpstreamTaskStatus(rawStatus);
  const videoUrl = pickFirstString(payload, VIDEO_URL_PATHS);
  const videoBase64 = pickFirstString(payload, VIDEO_BASE64_PATHS);
  const progressPct = pickProgressPct(payload);

  if (status === 'failed') {
    const errorMessage = unwrapNestedErrorMessage(payload) || '上游视频生成任务失败。';
    return {
      status: 'failed',
      progressPct,
      errorCode: 'PROVIDER_UPSTREAM_ERROR',
      errorMessage,
    };
  }

  if (videoUrl || videoBase64) {
    return {
      status: 'succeeded',
      progressPct: 100,
      videoUrl,
      videoBase64,
    };
  }

  if (status === 'succeeded') {
    return {
      status: 'failed',
      progressPct: 100,
      errorCode: 'PROVIDER_UPSTREAM_ERROR',
      errorMessage: '上游标记视频任务已完成，但响应中未返回视频 URL 或 Base64 数据。',
    };
  }

  return {
    status,
    progressPct,
  };
}
