import os from 'node:os';
import path from 'node:path';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type InlineExtension,
} from '@earendil-works/pi-coding-agent';
import { ensureModelRuntimeForHandle } from './provider-bridge.js';
import {
  BUILTIN_CODING_TOOLS,
  detectPiContextOverflow,
  negotiateThinkingLevel,
  toPiToolDefinition,
  type EngineTool,
  type EngineUsage,
  type HeadlessTaskRunOptions,
  type HeadlessTaskRunResult,
} from './session-port.js';

const EMPTY_USAGE: EngineUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, costUsd: 0 };

/** 脱敏无头子任务错误信息，防止上游报错泄露 API Key、Bearer Token 或敏感凭据 */
function sanitizeHeadlessErrorMessage(raw: string | undefined): string {
  const cleaned = (raw ?? '')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk|tvly|BSA|xai)-[A-Za-z0-9._-]{8,}\b/gi, '[REDACTED]')
    .replace(/\bAIza[A-Za-z0-9_-]{16,}\b/g, '[REDACTED]')
    .replace(/((?:api[_-]?key|token|secret|password)\s*[=:]\s*)([^\s,;'"`]+)/gi, '$1[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || '无头模型执行失败').slice(0, 300);
}

/**
 * 态 B 无头子运行原语（供 PiTaskRunner 拆镜 / 资产提炼 / 剧本工坊 / 爆款拉片 / 视觉审片共用）：
 * 使用 SessionManager.inMemory() + 双保险禁用 coding 内置工具 + 禁用 photon-node 图片缩放，执行即 dispose()。
 */
export async function runHeadlessPiSession(opts: HeadlessTaskRunOptions): Promise<HeadlessTaskRunResult> {
  const cwd = opts.cwd ?? process.cwd();
  const agentDir = opts.agentDir ?? path.join(os.tmpdir(), 'cutdesk-pi-isolated');
  const { modelRuntime, model } = await ensureModelRuntimeForHandle(opts.runtime);

  const toolMap = new Map<string, EngineTool>(opts.tools.map((t) => [t.name, t]));
  const customTools = opts.tools.map((t) => toPiToolDefinition(t));

  const gateExtension: InlineExtension = {
    name: 'cutdesk-headless-gate',
    factory(pi) {
      pi.on('tool_call', (ev, ctx) => {
        if (ctx.signal?.aborted || opts.signal?.aborted) {
          return { block: true, reason: '任务已中止', terminate: true };
        }
        const registered = toolMap.get(ev.toolName);
        if (!registered || !opts.beforeToolGate) return undefined;
        const decision = opts.beforeToolGate({
          toolName: ev.toolName,
          args: ev.input,
          safetyClass: registered.safetyClass,
        });
        return decision ? { block: true, reason: decision.reason } : undefined;
      });
    },
  };

  const retryEnabled = opts.retry?.enabled ?? !opts.runtime.isMock;
  const settingsManager = SettingsManager.inMemory({
    images: { autoResize: false },
    compaction: { enabled: false },
    retry: {
      enabled: retryEnabled,
      maxRetries: retryEnabled ? Math.max(0, opts.retry?.maxRetries ?? 2) : 0,
      baseDelayMs: opts.retry?.baseDelayMs ?? 800,
      maxAgentDelayMs: opts.retry?.maxDelayMs ?? 6_000,
    },
    cacheWarming: 'off',
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [gateExtension],
    systemPrompt: opts.systemPrompt,
  });
  await resourceLoader.reload();

  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    model,
    thinkingLevel: negotiateThinkingLevel(model, opts.runtime.reasoningEffort ?? 'off'),
    settingsManager,
    resourceLoader,
    sessionManager: SessionManager.inMemory(cwd, { id: `sub_${opts.taskRunId}` }),
    noTools: 'builtin',
    excludeTools: [...BUILTIN_CODING_TOOLS],
    customTools,
  });

  let overflowDetected = false;
  let aborted = false;
  let retryFinalError: string | undefined;
  let usage: EngineUsage = { ...EMPTY_USAGE };

  const onExternalAbort = () => {
    aborted = true;
    void session.abort();
  };
  if (opts.signal) {
    if (opts.signal.aborted) {
      session.dispose();
      return { status: 'aborted', finalText: '', overflowDetected: false, aborted: true, errorMessage: '无头子任务已取消', usage };
    }
    opts.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const unsubRetry = session.subscribe((ev) => {
    if (ev.type === 'auto_retry_end') {
      retryFinalError = ev.success ? undefined : ev.finalError;
    }
  });

  const origFinishTurn = session.agent.finishTurn;
  session.agent.finishTurn = async (turn, signal) => {
    const prev = await origFinishTurn?.(turn, signal);
    const msg = turn.message as AssistantMessage;
    if (msg.role === 'assistant') {
      usage = {
        input: msg.usage.input,
        output: msg.usage.output,
        cacheRead: msg.usage.cacheRead,
        cacheWrite: msg.usage.cacheWrite,
        totalTokens: msg.usage.totalTokens,
        costUsd: msg.usage.cost.total,
      };
      if (detectPiContextOverflow(msg, model.contextWindow)) overflowDetected = true;
      if (signal?.aborted || msg.stopReason === 'aborted') {
        aborted = true;
        return { action: 'end' as const };
      }
    }
    return prev ?? undefined;
  };

  try {
    await session.prompt(opts.userInstruction, {
      expandPromptTemplates: false,
      ...(opts.userImages && opts.userImages.length > 0
        ? { images: opts.userImages.map((img) => ({ type: 'image' as const, data: img.data, mimeType: img.mimeType })) }
        : {}),
    });

    let lastAssistant: AssistantMessage | null = null;
    for (let i = session.messages.length - 1; i >= 0; i -= 1) {
      const m = session.messages[i]!;
      if (m.role === 'assistant') {
        lastAssistant = m as AssistantMessage;
        break;
      }
    }
    const finalText = lastAssistant
      ? lastAssistant.content.filter((b) => b.type === 'text').map((b) => b.text).join('')
      : '';

    if (aborted || opts.signal?.aborted || lastAssistant?.stopReason === 'aborted') {
      return { status: 'aborted', finalText: '', overflowDetected, aborted: true, errorMessage: '无头子任务已取消', usage };
    }
    if (lastAssistant?.stopReason === 'error') {
      const isOverflow = detectPiContextOverflow(lastAssistant, model.contextWindow);
      const safeErr = sanitizeHeadlessErrorMessage(lastAssistant.errorMessage ?? retryFinalError);
      if (isOverflow) {
        return { status: 'overflow', finalText, overflowDetected: true, aborted: false, errorMessage: safeErr, usage };
      }
      return { status: 'error', finalText, overflowDetected: false, aborted: false, errorMessage: safeErr, usage };
    }
    if (overflowDetected) {
      return { status: 'overflow', finalText, overflowDetected: true, aborted: false, usage };
    }
    return { status: 'completed', finalText, overflowDetected: false, aborted: false, usage };
  } catch (err) {
    const isAbortErr = aborted || Boolean(opts.signal?.aborted) || (err instanceof Error && err.name === 'AbortError');
    if (isAbortErr) {
      return { status: 'aborted', finalText: '', overflowDetected, aborted: true, errorMessage: '无头子任务已取消', usage };
    }
    return {
      status: 'error',
      finalText: '',
      overflowDetected: false,
      aborted: false,
      errorMessage: sanitizeHeadlessErrorMessage(err instanceof Error ? err.message : String(err)),
      usage,
    };
  } finally {
    unsubRetry();
    if (opts.signal) opts.signal.removeEventListener('abort', onExternalAbort);
    session.dispose();
  }
}
