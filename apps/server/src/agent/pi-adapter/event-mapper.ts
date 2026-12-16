import type { CutDeskDirectorSseEvent } from '@cutdesk/shared';
import { isRetryableAssistantError, type AssistantMessage } from '@earendil-works/pi-ai';
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import { extractRichMediaFromToolPayload } from '../rich-media-helper.js';
import { detectPiContextOverflow, type DirectorDiagnosticLogger } from './session-port.js';

/** 将 Pi Coding Agent 1.10.0 AgentSessionEvent 映射为 CutDesk 稳定前端 SSE 事件（零 SDK 细节泄露） */
export function mapPiEventToDirectorEvents(
  sessionId: string,
  turnId: string,
  event: AgentSessionEvent,
): CutDeskDirectorSseEvent[] {
  if (event.type === 'turn_start') {
    return [{ type: 'director.turn_start', sessionId, turnId }];
  }

  if (event.type === 'message_update') {
    const sub = event.assistantMessageEvent;
    if (sub.type === 'text_delta' && sub.delta) {
      return [{ type: 'director.text_delta', sessionId, turnId, delta: sub.delta }];
    }
    if (sub.type === 'thinking_delta' && sub.delta) {
      return [{ type: 'director.thinking_delta', sessionId, turnId, delta: sub.delta }];
    }
    return [];
  }

  if (event.type === 'tool_execution_start') {
    return [
      {
        type: 'director.tool_start',
        sessionId,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: (event.args ?? {}) as Record<string, unknown>,
      },
    ];
  }

  if (event.type === 'tool_execution_update') {
    const partial = event.partialResult as
      | { content?: Array<{ type: string; text?: string }>; details?: Record<string, unknown> }
      | undefined;
    const message =
      partial?.content
        ?.filter((b) => b.type === 'text' && b.text)
        .map((b) => b.text)
        .join(' ')
        .slice(0, 200) ?? '';
    const pct =
      typeof partial?.details?.['progressPct'] === 'number'
        ? Math.max(0, Math.min(100, Math.round(partial.details['progressPct'])))
        : undefined;
    return [
      {
        type: 'director.tool_progress',
        sessionId,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        ...(pct !== undefined ? { progressPct: pct } : {}),
        message,
      },
    ];
  }

  if (event.type === 'tool_execution_end') {
    const res = event.result as
      | { content?: Array<{ type: string; text?: string }>; details?: Record<string, unknown> }
      | undefined;
    const textBlocks =
      res?.content?.filter((b) => b.type === 'text' && b.text).map((b) => b.text!) ?? [];
    const sseSummaryOverride = typeof res?.details?.['__sseSummary'] === 'string' ? res.details['__sseSummary'] : null;
    const summary = (sseSummaryOverride ?? textBlocks.join(' ')).slice(0, 200);
    const richMedia = event.isError
      ? []
      : extractRichMediaFromToolPayload(res?.details, textBlocks);

    const events: CutDeskDirectorSseEvent[] = [
      {
        type: 'director.tool_end',
        sessionId,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        isError: event.isError,
        summary,
      },
    ];
    if (richMedia.length > 0) {
      events.push({
        type: 'director.rich_media',
        sessionId,
        turnId,
        toolCallId: event.toolCallId,
        items: richMedia,
      });
    }
    return events;
  }

  if (event.type === 'turn_end') {
    const msg = event.message;
    if (msg.role === 'assistant' && msg.stopReason === 'aborted') {
      return [{ type: 'director.turn_end', sessionId, turnId, status: 'idle' }];
    }
    if (msg.role === 'assistant' && msg.stopReason === 'error') {
      return [
        {
          type: 'director.error',
          sessionId,
          code: 'PROVIDER_UPSTREAM_ERROR',
          message: msg.errorMessage ?? '模型推理发生未知错误。',
        },
        {
          type: 'director.turn_end',
          sessionId,
          turnId,
          status: 'idle',
        },
      ];
    }
    const awaitingApproval = event.toolResults.some((res) => {
      const details = (res.details ?? {}) as Record<string, unknown>;
      return res.toolName === 'propose_production_plan' || details['suspendSession'] === true;
    });
    if (awaitingApproval) {
      return [{ type: 'director.turn_end', sessionId, turnId, status: 'awaiting_approval' }];
    }
    const haltedForQuestion = event.toolResults.some((res) => {
      const details = (res.details ?? {}) as Record<string, unknown>;
      return details['haltTurn'] === true;
    });
    if (haltedForQuestion) {
      return [{ type: 'director.turn_end', sessionId, turnId, status: 'idle' }];
    }
    // 多跳工具调用中间轮次不发送 turn_end，避免前端提前清空正在流式的工具轨迹与运行态
    if (msg.role === 'assistant' && msg.stopReason === 'toolUse') {
      return [];
    }
    return [{ type: 'director.turn_end', sessionId, turnId, status: 'idle' }];
  }

  return [];
}

/** 创建带 Pi 原生 Auto Retry / 溢出恢复防抖的 SSE 桥接器（重试期间暂缓瞬态 error 防前端误闪红） */
export function createDirectorSseBridge(params: {
  sessionId: string;
  contextWindow: number;
  retryEnabled: boolean;
  maxRetries: number;
  hasCompactionHook: boolean;
  getTurnId: () => string;
  isAborted: () => boolean;
  isOverflowFallbackUsed: () => boolean;
  logger?: DirectorDiagnosticLogger;
  onDirectorEvent: (event: CutDeskDirectorSseEvent) => void;
}): {
  handleEvent: (event: AgentSessionEvent) => void;
  reset: () => void;
  clearDeferred: () => void;
  flushDeferredIfNeeded: () => void;
} {
  let activeRetryAttempt = 0;
  let deferredErrorEvents: CutDeskDirectorSseEvent[] = [];

  const emitAll = (events: readonly CutDeskDirectorSseEvent[]) => {
    for (const item of events) params.onDirectorEvent(item);
  };

  const flushDeferredIfNeeded = () => {
    if (deferredErrorEvents.length === 0 || params.isAborted()) return;
    const toFlush = deferredErrorEvents;
    deferredErrorEvents = [];
    emitAll(toFlush);
  };

  return {
    reset() {
      activeRetryAttempt = 0;
      deferredErrorEvents = [];
    },
    clearDeferred() {
      deferredErrorEvents = [];
    },
    flushDeferredIfNeeded,
    handleEvent(event) {
      if (event.type === 'auto_retry_start') {
        activeRetryAttempt = event.attempt;
        params.logger?.warn(
          { sessionId: params.sessionId, attempt: event.attempt, maxAttempts: event.maxAttempts, delayMs: event.delayMs },
          '总导演触发 Pi 原生指数退避重试',
        );
        return;
      }
      if (event.type === 'auto_retry_end') {
        activeRetryAttempt = 0;
        if (event.success) deferredErrorEvents = [];
        else flushDeferredIfNeeded();
        return;
      }
      if (event.type === 'compaction_start' || (event.type === 'message_start' && event.message.role === 'assistant')) {
        deferredErrorEvents = [];
      }
      if (event.type === 'agent_end') {
        // 若即将进入 agent_before_settle 执行溢出恢复，暂不提前刷出错误，留待 prompt() 终结或新流清零
        return;
      }
      if (event.type === 'turn_end' && event.message.role === 'assistant' && event.message.stopReason === 'error') {
        const asst = event.message as AssistantMessage;
        const willAutoRetry =
          params.retryEnabled && activeRetryAttempt < params.maxRetries && isRetryableAssistantError(asst);
        const willOverflowRecover =
          params.hasCompactionHook &&
          detectPiContextOverflow(asst, params.contextWindow) &&
          !params.isOverflowFallbackUsed();
        if (willAutoRetry || willOverflowRecover) {
          deferredErrorEvents = mapPiEventToDirectorEvents(params.sessionId, params.getTurnId(), event);
          return;
        }
      }
      emitAll(mapPiEventToDirectorEvents(params.sessionId, params.getTurnId(), event));
    },
  };
}
