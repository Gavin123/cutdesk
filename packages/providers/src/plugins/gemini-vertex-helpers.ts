import { ProviderError } from '../transports/ports.js';
import type { ProviderContext } from '../types.js';
import { joinBaseUrl } from '../wire-profiles/openai-videos-v1.js';

export const DEFAULT_GEMINI_BASE = 'https://generativelanguage.googleapis.com';
export const DEFAULT_GCP_LOCATION = 'us-central1';

export interface ResolvedGeminiCallContext {
  baseUrl: string;
  isVertex: boolean;
  projectId?: string;
  location: string;
  clientEmail?: string;
  authMode: 'service_account' | 'bearer' | 'api_key' | 'none';
  headers: Record<string, string>;
}

/** 读取非空字符串字段 */
export function readNonEmptyString(val: unknown): string | undefined {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** 按 GCP Project 与 Location 拼装 Vertex AI Publishers 根端点 */
export function buildVertexPublisherBaseUrl(projectId: string, location: string): string {
  const encodedProj = encodeURIComponent(projectId);
  const normalizedLoc = location.trim() || DEFAULT_GCP_LOCATION;
  if (normalizedLoc === 'global') {
    return `https://aiplatform.googleapis.com/v1/projects/${encodedProj}/locations/global/publishers/google`;
  }
  const encodedLoc = encodeURIComponent(normalizedLoc);
  return `https://${encodedLoc}-aiplatform.googleapis.com/v1/projects/${encodedProj}/locations/${encodedLoc}/publishers/google`;
}

/** 判断端点是否为 Vertex AI 形态 */
export function isVertexEndpointUrl(baseUrl: string): boolean {
  return (
    baseUrl.includes('aiplatform.googleapis.com') || /\/projects\/[^/]+\/locations\//.test(baseUrl)
  );
}

/** 拼接模型调用路径（Vertex 使用 /models/{id}:{action}，AI Studio 使用 /v1beta/models/{id}:{action}） */
export function buildModelEndpointUrl(
  baseUrl: string,
  isVertex: boolean,
  modelId: string,
  action: string,
): string {
  const encoded = encodeURIComponent(modelId);
  const path = isVertex ? `/models/${encoded}:${action}` : `/v1beta/models/${encoded}:${action}`;
  return joinBaseUrl(baseUrl, path);
}

/** 纯文本检测是否疑似 Service Account JSON（防止未注入 gcpAuthProvider 时把私钥当作 Header 外发） */
export function looksLikeServiceAccountJson(rawKey: string): boolean {
  const trimmed = rawKey.trim();
  if (!trimmed.startsWith('{')) return false;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    return parsed['type'] === 'service_account';
  } catch (_err) {
    // 非合法 JSON 文本时视为普通令牌
    return false;
  }
}

/** 从 Service Account JSON 文本安全提取 project_id（仅用于端点推导，绝不接触私钥） */
export function tryExtractSaProjectId(rawKey?: string): string | undefined {
  const trimmed = rawKey?.trim();
  if (!trimmed || !trimmed.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed['type'] !== 'service_account') return undefined;
    return readNonEmptyString(parsed['project_id']);
  } catch (_err) {
    // 非合法 JSON 时跳过推导
    return undefined;
  }
}

/** 拼装 Vertex AI global Interactions API 根端点（供 Gemini Omni 视频模型使用） */
export function buildVertexInteractionsBaseUrl(projectId: string): string {
  return `https://aiplatform.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/locations/global/interactions`;
}

/** 在 Vertex 模式下按目标区域覆写 Publishers 根端点（防 global/区域模型 404） */
export function resolveVertexBaseUrlForLocation(
  resolved: ResolvedGeminiCallContext,
  targetLocation: string,
): string {
  if (!resolved.isVertex || resolved.location === targetLocation || !resolved.projectId) {
    return resolved.baseUrl;
  }
  return buildVertexPublisherBaseUrl(resolved.projectId, targetLocation);
}

/** 从完整 Vertex URL 路径中提取项目 ID 与区域 */
export function extractProjectAndLocationFromUrl(url: string): {
  projectId?: string;
  location?: string;
} {
  const match = url.match(/\/projects\/([^/]+)\/locations\/([^/]+)/);
  if (!match) return {};
  return {
    projectId: match[1] ? decodeURIComponent(match[1]) : undefined,
    location: match[2] ? decodeURIComponent(match[2]) : undefined,
  };
}

/** 若 Vertex URL 止于 /projects/{p}/locations/{loc} 且未含 /publishers/，自动补全 /publishers/google */
function normalizeVertexPublisherUrl(url: string): string {
  const clean = url.replace(/\/+$/, '');
  if (/\/projects\/[^/]+\/locations\/[^/]+$/i.test(clean)) {
    return `${clean}/publishers/google`;
  }
  return clean;
}

/** 解析最终 Vertex AI / AI Studio 根地址 */
function resolveEndpointUrl(params: {
  rawBaseUrl?: string;
  projectId?: string;
  extraLocation?: string;
  isServiceAccount: boolean;
  maskSecret: boolean;
}): { baseUrl: string; isVertex: boolean; projectId?: string; location: string } {
  const raw = params.rawBaseUrl?.trim().replace(/\/+$/, '');
  const urlMeta = raw ? extractProjectAndLocationFromUrl(raw) : {};
  const location = params.extraLocation ?? urlMeta.location ?? DEFAULT_GCP_LOCATION;
  const projectId = params.projectId ?? urlMeta.projectId;

  // 留空或 SA 场景仍保留默认 AI Studio 地址时，自动推导为 Vertex AI 端点
  if (!raw || (params.isServiceAccount && raw === DEFAULT_GEMINI_BASE)) {
    if (projectId) {
      return {
        baseUrl: buildVertexPublisherBaseUrl(projectId, location),
        isVertex: true,
        projectId,
        location,
      };
    }
    if (params.isServiceAccount && !params.maskSecret) {
      throw new ProviderError(
        'VALIDATION_ERROR',
        'Vertex AI Service Account 渠道缺少 GCP Project ID，请检查凭证 JSON 或 extraConfig.gcpProject。',
      );
    }
    return { baseUrl: DEFAULT_GEMINI_BASE, isVertex: false, location };
  }

  // 支持显式填写含 {project} / {location} 占位符的 Vertex 端点模板
  if (raw.includes('{project}') || raw.includes('{location}')) {
    if (raw.includes('{project}') && !projectId && !params.maskSecret) {
      throw new ProviderError(
        'VALIDATION_ERROR',
        'Base URL 包含 {project} 占位符，请填写 extraConfig.gcpProject 或提供 Service Account 凭证。',
      );
    }
    const resolvedUrl = normalizeVertexPublisherUrl(
      raw
        .replace(/\{project\}/g, encodeURIComponent(projectId ?? 'your-project-id'))
        .replace(/\{location\}/g, encodeURIComponent(location)),
    );
    return {
      baseUrl: resolvedUrl,
      isVertex: isVertexEndpointUrl(resolvedUrl),
      projectId,
      location,
    };
  }

  // 若仅填写了 Vertex 主机根（不含 /projects/）且已有 projectId，自动补全 publishers/google 路径
  const hostOnlyMatch = raw.match(/^https:\/\/(?:([a-z0-9-]+)-)?aiplatform\.googleapis\.com$/i);
  if (hostOnlyMatch && projectId) {
    const inferredLoc = params.extraLocation ?? hostOnlyMatch[1] ?? 'global';
    return {
      baseUrl: buildVertexPublisherBaseUrl(projectId, inferredLoc),
      isVertex: true,
      projectId,
      location: inferredLoc,
    };
  }

  const normalizedRaw = isVertexEndpointUrl(raw) ? normalizeVertexPublisherUrl(raw) : raw;
  return {
    baseUrl: normalizedRaw,
    isVertex: isVertexEndpointUrl(normalizedRaw),
    projectId,
    location,
  };
}

/** 统一解析 Gemini / Vertex AI 鉴权头与端点（兼容 SA JSON、ya29 Bearer 与 AI Studio API Key） */
export async function resolveGeminiAuthAndEndpoint(
  ctx: ProviderContext,
  opts?: { maskSecret?: boolean; forceRefresh?: boolean },
): Promise<ResolvedGeminiCallContext> {
  const maskSecret = opts?.maskSecret ?? false;
  const token = ctx.config.apiKey?.trim() ?? '';
  const extraProject = readNonEmptyString(ctx.config.extraConfig['gcpProject']);
  const extraLocation = readNonEmptyString(ctx.config.extraConfig['gcpLocation']);
  const isSa =
    token.length > 0 &&
    (ctx.gcpAuthProvider
      ? ctx.gcpAuthProvider.isServiceAccountCredential(token)
      : looksLikeServiceAccountJson(token));

  let saProjectId: string | undefined;
  let clientEmail: string | undefined;
  let bearerToken: string | undefined;

  if (isSa) {
    if (maskSecret) {
      saProjectId = tryExtractSaProjectId(token);
      bearerToken = '***';
    } else {
      if (!ctx.gcpAuthProvider) {
        throw new ProviderError(
          'PROVIDER_AUTH_FAILED',
          '当前执行上下文未注入 gcpAuthProvider，无法签发 Vertex AI OAuth2 Token。',
        );
      }
      const exchanged = await ctx.gcpAuthProvider.getAccessToken(token, {
        forceRefresh: opts?.forceRefresh,
      });
      saProjectId = exchanged.projectId;
      clientEmail = exchanged.clientEmail;
      bearerToken = exchanged.accessToken;
    }
  }

  const endpoint = resolveEndpointUrl({
    rawBaseUrl: ctx.config.baseUrl ?? undefined,
    projectId: extraProject ?? saProjectId,
    extraLocation,
    isServiceAccount: isSa,
    maskSecret,
  });

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  let authMode: ResolvedGeminiCallContext['authMode'] = 'none';

  if (isSa && bearerToken) {
    headers['Authorization'] = `Bearer ${bearerToken}`;
    authMode = 'service_account';
  } else if (token.length > 0) {
    const explicitMode = String(ctx.config.extraConfig['authMode'] ?? '').toLowerCase();
    const useBearer = explicitMode === 'bearer' || endpoint.isVertex || token.startsWith('ya29.');
    const displayVal = maskSecret ? '***' : token;
    if (useBearer) {
      headers['Authorization'] = `Bearer ${displayVal}`;
      authMode = 'bearer';
    } else {
      headers['x-goog-api-key'] = displayVal;
      authMode = 'api_key';
    }
  }

  return {
    ...endpoint,
    clientEmail,
    authMode,
    headers,
  };
}

/** 从 Vertex Veo operationName 中提取模型 ID（供 :fetchPredictOperation 轮询使用） */
export function extractVeoModelIdFromOperation(
  operationName: string,
  fallbackModelId?: string | null,
): string {
  const match = operationName.match(/\/models\/([^/]+)\/operations\//);
  if (match?.[1]) {
    return decodeURIComponent(match[1]);
  }
  return fallbackModelId?.trim() || 'veo-3.1-generate-001';
}

/** 安全解析上游 JSON 响应，避免网关返回 HTML 错页时抛出未包装 SyntaxError */
export function safeParseJson<T>(bodyText: string, scene: string): T {
  try {
    return JSON.parse(bodyText) as T;
  } catch (_err) {
    throw new ProviderError(
      'PROVIDER_UPSTREAM_ERROR',
      `${scene}返回了非 JSON 响应：${bodyText.slice(0, 160)}`,
    );
  }
}
