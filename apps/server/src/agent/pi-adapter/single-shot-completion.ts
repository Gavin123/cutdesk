import { createInitialSystemMessage, normalizeContext, type UserMessage } from '@earendil-works/pi-ai';
import type { Logger } from 'pino';
import { ensureModelRuntimeForHandle } from './provider-bridge.js';
import type { DirectorRuntimeHandle } from './session-port.js';

const DEFAULT_SINGLE_SHOT_TIMEOUT_MS = 30_000;
const SINGLE_SHOT_MAX_TOKENS = 2_048;

export interface SingleShotTextCompletionParams {
  runtime: DirectorRuntimeHandle;
  systemPrompt: string;
  userPrompt: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  logger?: Logger;
}

/** 基于当前会话模型经 ModelRuntime 执行单次零工具文本补全（15s 硬超时，失败/超时返回 null 触发确定性回退） */
export async function runSingleShotTextCompletion(
  params: SingleShotTextCompletionParams,
): Promise<string | null> {
  // 铁律：Mock / Faux 测试运行时绝不触发额外辅助请求，避免消费测试断言步队列
  if (params.runtime.isMock || params.signal?.aborted) return null;

  const controller = new AbortController();
  const timeoutMs = Math.max(100, params.timeoutMs ?? DEFAULT_SINGLE_SHOT_TIMEOUT_MS);
  let timedOut = false;

  const onExternalAbort = (): void => { controller.abort(); };
  if (params.signal) params.signal.addEventListener('abort', onExternalAbort, { once: true });
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  timer.unref();

  const leadingSystem = createInitialSystemMessage(params.systemPrompt, []);
  const userMessage: UserMessage = {
    role: 'user',
    content: [{ type: 'text', text: params.userPrompt }],
    timestamp: Date.now(),
  };
  const context = normalizeContext({
    messages: [...(leadingSystem ? [leadingSystem] : []), userMessage],
  });

  const abortPromise = new Promise<null>((resolve) => {
    controller.signal.addEventListener('abort', () => resolve(null), { once: true });
  });

  const consumePromise = (async (): Promise<string | null> => {
    const { modelRuntime, model } = await ensureModelRuntimeForHandle(params.runtime);
    const stream = modelRuntime.streamSimple(model, context, {
      signal: controller.signal,
      maxTokens: SINGLE_SHOT_MAX_TOKENS,
      // 摘要归档类单发补全关闭深度思考，避免思考模型耗时过长触发超时回退
      metadata: { disableReasoning: true },
    });
    for await (const _event of stream) {
      if (controller.signal.aborted) return null;
    }
    const finalMessage = await stream.result();
    if (finalMessage.stopReason === 'error' || finalMessage.stopReason === 'aborted') {
      params.logger?.warn(
        { stopReason: finalMessage.stopReason, errorMessage: finalMessage.errorMessage },
        '单发文本补全返回异常终态，已回退确定性路径',
      );
      return null;
    }
    const text = finalMessage.content
      .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('')
      .trim();
    return text.length > 0 ? text : null;
  })().catch((err: unknown) => {
    params.logger?.warn(
      { err, timedOut },
      timedOut ? '单发文本补全超时，已回退确定性路径' : '单发文本补全异常，已回退确定性路径',
    );
    return null;
  });

  try {
    const result = await Promise.race([consumePromise, abortPromise]);
    if (result === null && timedOut) {
      params.logger?.warn({ timeoutMs }, '单发文本补全触发硬超时，已回退确定性路径');
    }
    return result;
  } finally {
    clearTimeout(timer);
    if (params.signal) params.signal.removeEventListener('abort', onExternalAbort);
  }
}
