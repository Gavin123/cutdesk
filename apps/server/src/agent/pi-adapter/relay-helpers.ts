import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type TranscriptContext,
} from '@earendil-works/pi-ai';

const REDACTED_TOOL_ARGS_ERROR = '工具参数必须是完整的 JSON 对象，请重新生成。';
const GEMINI_NO_FINISH_RE = /Google stream ended without a finish reason/i;
const GEMINI_UNSUPPORTED_SCHEMA_KEYS = new Set([
  'additionalProperties', '$schema', 'exclusiveMinimum', 'exclusiveMaximum',
  'propertyNames', 'default', 'const', '$defs', 'definitions', 'examples',
]);

/** 递归清洗为 Vertex/Gemini functionDeclarations 兼容 OpenAPI 3.0 Schema 子集 */
export function sanitizeGeminiToolParameters(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(sanitizeGeminiToolParameters);
  if (schema !== null && typeof schema === 'object') {
    const src = schema as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(src)) {
      if (GEMINI_UNSUPPORTED_SCHEMA_KEYS.has(key)) {
        if (key === 'exclusiveMinimum' && typeof value === 'number' && src['minimum'] === undefined) out['minimum'] = value;
        else if (key === 'exclusiveMaximum' && typeof value === 'number' && src['maximum'] === undefined) out['maximum'] = value;
        else if (key === 'const' && src['enum'] === undefined) out['enum'] = [value];
        continue;
      }
      if (key === 'type' && Array.isArray(value)) {
        const nonNull = value.filter((t) => t !== 'null');
        out['type'] = nonNull[0] ?? 'string';
        if (value.includes('null')) out['nullable'] = true;
        continue;
      }
      out[key] = sanitizeGeminiToolParameters(value);
    }
    return out;
  }
  return schema;
}

/** 规范化 Anthropic 中转 baseUrl：剥除尾部 `/v1/messages` 与 `/v1`，避免 SDK 拼出 `/v1/v1/messages` */
export function normalizeAnthropicBaseUrl(rawUrl: string): string {
  return rawUrl.trim().replace(/\/+$/, '').replace(/\/v1\/messages$/i, '').replace(/\/v1$/i, '');
}

/** 规范化 OpenAI 兼容中转 baseUrl：移除误填端点路径后缀并补齐 `/v1` */
export function normalizeOpenAiBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '').replace(/\/chat\/completions$/i, '').replace(/\/responses$/i, '');
  try {
    const parsed = new URL(trimmed);
    return parsed.pathname === '/' || parsed.pathname === '' ? `${trimmed}/v1` : trimmed;
  } catch {
    return trimmed;
  }
}

/** 规范化 Gemini / 中转 baseUrl：非 Vertex 端点缺失版本前缀时补齐 `/v1beta`（pi-ai 显式清空 apiVersion） */
export function normalizeGeminiBaseUrl(rawUrl: string, isVertex: boolean): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (isVertex || /\/v1(?:beta|alpha)?$/i.test(trimmed)) return trimmed;
  return `${trimmed}/v1beta`;
}

/** 剥除 OpenAI Chat Completions 请求体 messages 中的 image_url / input_image 片段（供 400/422 视觉降级） */
export function stripOpenAiBodyImages(payload: Record<string, unknown>): boolean {
  const messages = payload['messages'];
  if (!Array.isArray(messages)) return false;
  let removed = false;
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const rec = msg as Record<string, unknown>;
    if (!Array.isArray(rec['content'])) continue;
    const filtered = (rec['content'] as Array<Record<string, unknown>>).filter((part) => {
      const isImg = part['type'] === 'image_url' || part['type'] === 'input_image';
      if (isImg) removed = true;
      return !isImg;
    });
    if (filtered.length !== rec['content'].length) {
      rec['content'] = filtered.length > 0 ? filtered : [{ type: 'text', text: '[图片已因通道不支持视觉自动跳过]' }];
    }
  }
  return removed;
}

/** 剥除 OpenAI Responses 请求体 input 中的用户图与工具回图（保留顺序、call_id 与文本，按协议补 input_text / 纯文本输出） */
export function stripOpenAiResponsesBodyImages(payload: Record<string, unknown>): boolean {
  const input = payload['input'];
  if (!Array.isArray(input)) return false;
  let removed = false;
  for (const item of input) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (Array.isArray(rec['content'])) {
      const orig = rec['content'] as Array<Record<string, unknown>>;
      const filtered = orig.filter((part) => {
        const isImg = Boolean(part && typeof part === 'object' && (part['type'] === 'input_image' || part['type'] === 'image_url'));
        if (isImg) removed = true;
        return !isImg;
      });
      if (filtered.length !== orig.length) {
        rec['content'] =
          filtered.length > 0 ? filtered : [{ type: 'input_text', text: '[图片已因通道不支持视觉自动跳过]' }];
      }
      continue;
    }
    if (
      (rec['type'] === 'function_call_output' || rec['type'] === 'custom_tool_call_output') &&
      Array.isArray(rec['output'])
    ) {
      const orig = rec['output'] as Array<Record<string, unknown>>;
      let toolRemoved = false;
      const texts: string[] = [];
      for (const part of orig) {
        if (part && typeof part === 'object' && (part['type'] === 'input_image' || part['type'] === 'image_url')) {
          toolRemoved = true;
          continue;
        }
        if (part && typeof part === 'object' && typeof part['text'] === 'string' && part['text'].trim()) {
          texts.push(part['text']);
        }
      }
      if (toolRemoved) {
        removed = true;
        rec['output'] = texts.length > 0 ? texts.join('\n') : '[图片已因通道不支持视觉自动跳过]';
      }
    }
  }
  return removed;
}

/** 将紧跟在工具图片合成 user 消息后的用户插话合并到同一 user 轮次，保证单次 user 收口 */
export function mergeOpenAiToolImageAndSteerMessages(payload: Record<string, unknown>): void {
  const messages = payload['messages'];
  if (!Array.isArray(messages) || messages.length < 2) return;
  const merged: unknown[] = [];
  for (const item of messages) {
    const prev = merged[merged.length - 1] as { role?: string; content?: unknown } | undefined;
    const cur = item as { role?: string; content?: unknown };
    const prevIsToolImageUser =
      prev?.role === 'user' &&
      Array.isArray(prev.content) &&
      prev.content.some((p) => (p as Record<string, unknown>)['text'] === 'Attached image(s) from tool result:');
    if (cur.role === 'user' && prevIsToolImageUser) {
      const prevArr = prev.content as Array<Record<string, unknown>>;
      if (typeof cur.content === 'string') prevArr.push({ type: 'text', text: cur.content });
      else if (Array.isArray(cur.content)) prevArr.push(...(cur.content as Array<Record<string, unknown>>));
      continue;
    }
    merged.push(item);
  }
  payload['messages'] = merged;
}

/** 合并紧跟 functionResponse 后的连续 user 轮次（多模态工具结果图/并行回执/用户插话），绝不误合并两条独立用户发言 */
export function mergeGeminiToolResponseAndSteerContents(payload: { contents?: unknown }): void {
  if (!Array.isArray(payload.contents) || payload.contents.length < 2) return;
  const merged: Array<{ role?: string; parts?: Array<Record<string, unknown>> }> = [];
  for (const raw of payload.contents as Array<{ role?: string; parts?: Array<Record<string, unknown>> }>) {
    const prev = merged[merged.length - 1];
    if (
      raw.role === 'user' &&
      prev?.role === 'user' &&
      Array.isArray(prev.parts) &&
      prev.parts.some((p) => 'functionResponse' in p) &&
      Array.isArray(raw.parts)
    ) {
      prev.parts.push(...raw.parts);
      continue;
    }
    merged.push(raw);
  }
  payload.contents = merged;
}

/** 在渠道不支持视觉输入时预先剥除上下文中的图片块 */
export function stripContextImages(context: TranscriptContext): TranscriptContext {
  let changed = false;
  const messages = context.messages.map((msg) => {
    if ((msg.role !== 'user' && msg.role !== 'toolResult') || !Array.isArray(msg.content)) return msg;
    if (!msg.content.some((b) => b.type === 'image')) return msg;
    changed = true;
    const kept = msg.content.filter((b) => b.type !== 'image');
    return {
      ...msg,
      content: kept.length > 0 ? kept : [{ type: 'text' as const, text: '[当前文本模型未开启视觉输入，图片已跳过]' }],
    };
  });
  return changed ? { ...context, messages } : context;
}

/** 剥离 Anthropic Messages 请求体中的图片块用于 400 不支持视觉降级重试 */
export function stripImagesFromAnthropicPayload(payload: Record<string, unknown>): boolean {
  const messages = payload['messages'];
  if (!Array.isArray(messages)) return false;
  let changed = false;
  for (const raw of messages) {
    if (!raw || typeof raw !== 'object') continue;
    const msg = raw as { content?: unknown };
    if (!Array.isArray(msg.content)) continue;
    let msgChanged = false;
    const nextContent = msg.content.map((block) => {
      if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'image') {
        msgChanged = true;
        return { type: 'text', text: '[当前文本模型未开启视觉输入，图片已跳过]' };
      }
      if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'tool_result') {
        const tr = block as { content?: unknown };
        if (Array.isArray(tr.content) && tr.content.some((b) => b && typeof b === 'object' && (b as { type?: unknown }).type === 'image')) {
          msgChanged = true;
          const kept = tr.content.filter((b) => !(b && typeof b === 'object' && (b as { type?: unknown }).type === 'image'));
          return {
            ...tr,
            content: kept.length > 0 ? kept : [{ type: 'text', text: '[当前文本模型未开启视觉输入，图片已跳过]' }],
          };
        }
      }
      return block;
    });
    if (msgChanged) {
      msg.content = nextContent;
      changed = true;
    }
  }
  return changed;
}

/** 剥离 Gemini / Vertex 请求体中的 inlineData 图片块用于 400 不支持视觉降级重试 */
export function stripImagesFromGeminiPayload(payload: Record<string, unknown>): boolean {
  const contents = payload['contents'];
  if (!Array.isArray(contents)) return false;
  let changed = false;
  for (const raw of contents) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as { parts?: unknown };
    if (!Array.isArray(item.parts)) continue;
    let itemChanged = false;
    const nextParts = item.parts.map((part) => {
      if (part && typeof part === 'object' && ('inlineData' in part || 'inline_data' in part)) {
        itemChanged = true;
        return { text: '[当前文本模型未开启视觉输入，图片已跳过]' };
      }
      return part;
    });
    if (itemChanged) {
      item.parts = nextParts;
      changed = true;
    }
  }
  return changed;
}

function buildRelayStreamErrorMessage(
  model: Model<Api>,
  err: unknown,
  lastPartial?: AssistantMessage,
): AssistantMessage {
  const message = err instanceof Error ? err.message : String(err);
  if (lastPartial) {
    return { ...lastPartial, stopReason: 'error', errorMessage: message };
  }
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'error',
    errorMessage: message,
    timestamp: Date.now(),
  };
}

/** 拦截 OpenAI 空参/非法工具 JSON 参数并脱敏错误文案，严禁回显模型原始敏感入参或抛出未处理拒绝 */
export function wrapOpenAiRelayStream(
  inner: AssistantMessageEventStream,
  model: Model<Api>,
): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  const nonEmptyDeltaIndices = new Set<number>();
  let lastPartial: AssistantMessage | undefined;
  void (async () => {
    try {
      for await (const ev of inner) {
        if ('partial' in ev && ev.partial) lastPartial = ev.partial;
        if (ev.type === 'toolcall_delta' && ev.delta.trim().length > 0) {
          nonEmptyDeltaIndices.add(ev.contentIndex);
        } else if (ev.type === 'toolcall_end') {
          if (ev.toolCall.argumentsError || !nonEmptyDeltaIndices.has(ev.contentIndex)) {
            ev.toolCall.arguments = {};
            ev.toolCall.argumentsError = REDACTED_TOOL_ARGS_ERROR;
          }
        } else if (ev.type === 'done') {
          ev.message.content.forEach((b, idx) => {
            if (b.type === 'toolCall' && (b.argumentsError || !nonEmptyDeltaIndices.has(idx))) {
              b.arguments = {};
              b.argumentsError = REDACTED_TOOL_ARGS_ERROR;
            }
          });
        }
        out.push(ev);
      }
      out.end();
    } catch (err) {
      const errMsg = buildRelayStreamErrorMessage(model, err, lastPartial);
      out.push({ type: 'error', reason: 'error', error: errMsg });
      out.end(errMsg);
    }
  })();
  return out;
}

/** 兼容部分 Gemini 网关/单发 JSON 响应省略 finishReason，异常转为标准错误事件避免进程未处理拒绝 */
export function wrapGeminiRelayStream(
  inner: AssistantMessageEventStream,
  model: Model<Api>,
): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  let lastPartial: AssistantMessage | undefined;
  void (async () => {
    try {
      for await (const ev of inner) {
        if ('partial' in ev && ev.partial) lastPartial = ev.partial;
        if (
          ev.type === 'error' &&
          ev.reason === 'error' &&
          GEMINI_NO_FINISH_RE.test(ev.error.errorMessage ?? '') &&
          lastPartial &&
          lastPartial.content.length > 0 &&
          !lastPartial.content.some((b) => b.type === 'toolCall')
        ) {
          const recovered: AssistantMessage = { ...lastPartial, stopReason: 'stop', errorMessage: undefined };
          out.push({ type: 'done', reason: 'stop', message: recovered });
          out.end(recovered);
          return;
        }
        out.push(ev);
      }
      out.end();
    } catch (err) {
      const errMsg = buildRelayStreamErrorMessage(model, err, lastPartial);
      out.push({ type: 'error', reason: 'error', error: errMsg });
      out.end(errMsg);
    }
  })();
  return out;
}
