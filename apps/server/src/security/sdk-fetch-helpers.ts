const STRIPPED_RESPONSE_HEADERS = new Set(['content-encoding', 'content-length', 'transfer-encoding']);
const CONTEXT_OVERFLOW_RE =
  /context_length_exceeded|maximum context length|context window exceeded|input token count.*exceeds|prompt is too long/i;

export interface JsonSseSynthesizeOptions {
  /** 仅用于 OpenAI 流式兼容：当上游忽略 stream:true 返回 200 application/json 时即时合成标准 SSE 帧 */
  synthesizeOpenAiJsonAsSse?: boolean;
  /** 仅用于 Gemini 流式兼容：当无 requestStream 或上游返回 200 JSON 时即时包装为单帧 SSE */
  synthesizeGeminiJsonAsSse?: boolean;
}

/** 过滤上游传输编码头并叠加覆盖响应头 */
export function sanitizeResponseHeaders(raw: Record<string, string>, extra?: Record<string, string>): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (!STRIPPED_RESPONSE_HEADERS.has(key.toLowerCase())) headers.set(key, value);
  }
  if (extra) {
    for (const [key, value] of Object.entries(extra)) headers.set(key, value);
  }
  return headers;
}

/** 将忽略 stream:true 直接返回单发 JSON 的 OpenAI 兼容响应即时合成标准 SSE 文本帧 */
export function convertOpenAiJsonToSseText(jsonText: string): string {
  try {
    const parsed = JSON.parse(jsonText) as {
      id?: string;
      model?: string;
      created?: number;
      usage?: Record<string, unknown>;
      choices?: Array<{
        index?: number;
        finish_reason?: string | null;
        message?: {
          role?: string;
          content?: string | null;
          reasoning_content?: string | null;
          tool_calls?: Array<{ id?: string; type?: string; function?: { name?: string; arguments?: string } }>;
        };
      }>;
    };
    const choice = parsed.choices?.[0];
    if (!choice?.message) return `data: ${jsonText}\n\ndata: [DONE]\n\n`;

    const frames: string[] = [];
    const base = {
      id: parsed.id ?? `chatcmpl_${Date.now()}`,
      object: 'chat.completion.chunk',
      created: parsed.created ?? Math.floor(Date.now() / 1000),
      model: parsed.model ?? '',
    };
    const delta: Record<string, unknown> = { role: choice.message.role ?? 'assistant' };
    if (choice.message.reasoning_content) delta['reasoning_content'] = choice.message.reasoning_content;
    if (choice.message.content) delta['content'] = choice.message.content;
    if (Array.isArray(choice.message.tool_calls) && choice.message.tool_calls.length > 0) {
      delta['tool_calls'] = choice.message.tool_calls.map((tc, index) => ({
        index, id: tc.id, type: tc.type ?? 'function', function: tc.function,
      }));
    }
    frames.push(`data: ${JSON.stringify({ ...base, choices: [{ index: choice.index ?? 0, delta, finish_reason: null }] })}\n\n`);
    frames.push(
      `data: ${JSON.stringify({
        ...base,
        choices: [{ index: choice.index ?? 0, delta: {}, finish_reason: choice.finish_reason ?? 'stop' }],
        ...(parsed.usage ? { usage: parsed.usage } : {}),
      })}\n\n`,
    );
    frames.push('data: [DONE]\n\n');
    return frames.join('');
  } catch {
    return `data: ${jsonText}\n\ndata: [DONE]\n\n`;
  }
}

/** 按流式兼容开关将 200 JSON 响应即时合成标准 SSE 响应 */
export function maybeSynthesizeJsonSseResponse(
  bodyText: string,
  status: number,
  rawHeaders: Record<string, string>,
  options: JsonSseSynthesizeOptions,
): Response | null {
  const contentType = (rawHeaders['content-type'] ?? '').toLowerCase();
  const looksJson = contentType.includes('application/json') || (contentType === '' && bodyText.trimStart().startsWith('{'));
  if (!looksJson) return null;
  if (options.synthesizeOpenAiJsonAsSse) {
    return new Response(convertOpenAiJsonToSseText(bodyText), {
      status,
      headers: sanitizeResponseHeaders(rawHeaders, { 'content-type': 'text/event-stream; charset=utf-8' }),
    });
  }
  if (options.synthesizeGeminiJsonAsSse) {
    return new Response(`data: ${bodyText.trim()}\n\n`, {
      status,
      headers: sanitizeResponseHeaders(rawHeaders, { 'content-type': 'text/event-stream; charset=utf-8' }),
    });
  }
  return null;
}

/** 构造脱敏后的标准化上游模型 HTTP 异常（严禁回显原始响应体，仅按白名单语义分类提供排障指引） */
export function buildModelHttpError(status: number, detail: string): Error {
  if (CONTEXT_OVERFLOW_RE.test(detail)) {
    return new Error(`上游模型请求失败（HTTP ${status}）：上下文过长 (context_length_exceeded)`);
  }
  if (status === 401 || /(invalid_api_key|incorrect api key|authentication_error|invalid x-api-key|unauthorized)/i.test(detail)) {
    return new Error(`上游模型请求失败（HTTP ${status}）：鉴权失败，请检查渠道 API Key 或重新授权 (auth_error)`);
  }
  if (status === 402 || /(insufficient_quota|insufficient_balance|credit balance is too low|out of credits|quota exceeded|billing)/i.test(detail)) {
    return new Error(`上游模型请求失败（HTTP ${status}）：账户余额或配额不足，请检查渠道额度 (insufficient_quota)`);
  }
  if (status === 429 || /(rate_limit|too many requests|overloaded_error)/i.test(detail)) {
    return new Error(`上游模型请求失败（HTTP ${status}）：请求触发限流或上游繁忙，请稍后重试 (rate_limit)`);
  }
  if (/(model_not_found|does not exist|not found for api version|unknown model|invalid model|unsupported model)/i.test(detail)) {
    return new Error(`上游模型请求失败（HTTP ${status}）：模型不存在或当前渠道无权访问，请核对模型 ID (model_not_found)`);
  }
  if (/(content_filter|content_policy|prohibited_content|safety|blocked by|moderation)/i.test(detail)) {
    return new Error(`上游模型请求失败（HTTP ${status}）：请求触发上游内容安全风控，请调整输入后重试 (content_filtered)`);
  }
  if (status === 403 && /(missing required scope|api:access)/i.test(detail)) {
    return new Error(`上游模型请求失败（HTTP ${status}）：OAuth 令牌缺少 api:access 权限，请清除并在设置中心重新完成授权登录 (missing_scope)`);
  }
  if (status === 403) {
    return new Error(`上游模型请求失败（HTTP ${status}）：无权访问该模型或接口，请检查账号权限与地区限制 (forbidden)`);
  }
  if (status >= 500) {
    return new Error(`上游模型请求失败（HTTP ${status}）：上游模型服务暂时不可用，请稍后重试 (upstream_error)`);
  }
  return new Error(`上游模型请求失败（HTTP ${status}），请检查渠道配置、额度或稍后重试。`);
}
