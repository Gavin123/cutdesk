import type {
  BatchApprovalCard,
  CutDeskSseEvent,
  DirectorChoreographyEvent,
  DirectorMemory,
  DirectorNextAction,
  DirectorQuestionCard,
  DirectorRichMediaItem,
  DirectorScope,
  DirectorSessionDetail,
  DirectorSessionStatus,
  ProductionChecklist,
  ProposedDiffCard,
} from '@cutdesk/shared';
import type { Ref } from 'vue';
import type { ActiveToolStatus } from '../features/director/director-api.js';

export interface DirectorSseHandlerContext {
  currentScope?: DirectorScope;
  currentProjectId: string | null;
  clientInstanceId?: string | null;
  activeSession: Ref<DirectorSessionDetail | null>;
  status: Ref<DirectorSessionStatus>;
  streamingText: Ref<string>;
  streamingThinking: Ref<string>;
  liveRichMedia: Ref<DirectorRichMediaItem[]>;
  liveQuestionCard?: Ref<DirectorQuestionCard | null>;
  liveNextActions?: Ref<DirectorNextAction[]>;
  lastError: Ref<string | null>;
  turnStartedAtMs: Ref<number | null>;
  activeTools: Ref<ActiveToolStatus[]>;
  pendingApproval: Ref<BatchApprovalCard | null>;
  pendingDiffs: Ref<ProposedDiffCard[]>;
  memories?: Ref<DirectorMemory[]>;
  checklist?: Ref<ProductionChecklist | null>;
  backgroundSessionStatuses?: Ref<Record<string, DirectorSessionStatus>>;
  onStreamActivity: () => void;
  onArmWatchdog: () => void;
  onClearStreaming: () => void;
  onReconnectedWhileRunning: (sessionId: string) => void;
  onChoreography: (evt: DirectorChoreographyEvent, sessionId: string) => void;
  shouldIgnoreAbortedSessionEvent?: (sessionId: string) => boolean;
}

/** 按 id 严格原位覆盖合并富媒体条目（确保 processing 骨架平滑替换为 completed 不跳位） */
export function mergeDirectorRichMedia(
  current: DirectorRichMediaItem[],
  incoming: DirectorRichMediaItem[],
): DirectorRichMediaItem[] {
  if (incoming.length === 0) return current;
  const next = [...current];
  for (const item of incoming) {
    const existingIdx = next.findIndex((existing) => {
      if (existing.id && item.id) return existing.id === item.id;
      return Boolean(item.url && existing.url === item.url);
    });
    if (existingIdx >= 0) next[existingIdx] = item;
    else next.push(item);
  }
  return next;
}

function recordBackgroundStatus(
  ctx: DirectorSseHandlerContext,
  sessionId: string,
  nextStatus: DirectorSessionStatus,
): void {
  if (!ctx.backgroundSessionStatuses) return;
  if (nextStatus === 'idle') {
    if (sessionId in ctx.backgroundSessionStatuses.value) {
      const copy = { ...ctx.backgroundSessionStatuses.value };
      delete copy[sessionId];
      ctx.backgroundSessionStatuses.value = copy;
    }
    return;
  }
  ctx.backgroundSessionStatuses.value = {
    ...ctx.backgroundSessionStatuses.value,
    [sessionId]: nextStatus,
  };
}

/** 批量归约 rAF 合并后的总导演 SSE 事件，返回待拉取持久化详情的 sessionId */
export function applyDirectorSseEventBatch(
  events: CutDeskSseEvent[],
  ctx: DirectorSseHandlerContext,
): string | null {
  let shouldFinalizeSid: string | null = null;
  const activeProjectId = ctx.currentScope
    ? (ctx.currentScope.scope === 'project' ? ctx.currentScope.projectId : null)
    : ctx.currentProjectId;

  for (const evt of events) {
    const p = evt.payload;
    if (p.type === 'system.connected') {
      if (ctx.status.value === 'running' && ctx.activeSession.value) {
        ctx.onReconnectedWhileRunning(ctx.activeSession.value.id);
      }
      continue;
    }

    if (p.type === 'director.proposed_diff') {
      if (
        activeProjectId &&
        p.diff.projectId === activeProjectId &&
        !ctx.pendingDiffs.value.some((d) => d.id === p.diff.id)
      ) {
        ctx.pendingDiffs.value = [p.diff, ...ctx.pendingDiffs.value];
      }
      continue;
    }

    if (p.type === 'director.memories_updated') {
      if (ctx.memories && activeProjectId && p.projectId === activeProjectId) {
        ctx.memories.value = p.memories;
      }
      continue;
    }

    if (p.type === 'director.checklist_updated') {
      if (ctx.checklist && activeProjectId && p.projectId === activeProjectId) {
        ctx.checklist.value = p.checklist;
      }
      continue;
    }

    if ('sessionId' in p && ctx.shouldIgnoreAbortedSessionEvent?.(p.sessionId)) continue;

    // 后台会话状态仅写入轻量状态徽标，严禁污染当前前台会话流式输出或错误框
    if ('sessionId' in p && (!ctx.activeSession.value || p.sessionId !== ctx.activeSession.value.id)) {
      if (p.type === 'director.turn_start') recordBackgroundStatus(ctx, p.sessionId, 'running');
      else if (p.type === 'director.approval_required') recordBackgroundStatus(ctx, p.sessionId, 'awaiting_approval');
      else if (p.type === 'director.turn_end') recordBackgroundStatus(ctx, p.sessionId, p.status);
      else if (p.type === 'director.error') recordBackgroundStatus(ctx, p.sessionId, 'idle');
      continue;
    }

    if (!ctx.activeSession.value) continue;

    ctx.onStreamActivity();

    if (p.type === 'director.turn_start') {
      const wasRunning = ctx.status.value === 'running';
      ctx.status.value = 'running';
      ctx.lastError.value = null;
      if (!wasRunning) {
        ctx.liveRichMedia.value = [];
        if (ctx.liveQuestionCard) ctx.liveQuestionCard.value = null;
        if (ctx.liveNextActions) ctx.liveNextActions.value = [];
      } else if (ctx.streamingText.value.length > 0 && !ctx.streamingText.value.endsWith('\n')) {
        ctx.streamingText.value += '\n\n';
      }
      ctx.turnStartedAtMs.value = ctx.turnStartedAtMs.value ?? Date.now();
      ctx.onArmWatchdog();
    } else if (p.type === 'director.thinking_delta') {
      ctx.status.value = 'running';
      ctx.streamingThinking.value += p.delta;
    } else if (p.type === 'director.text_delta') {
      ctx.status.value = 'running';
      ctx.streamingText.value += p.delta;
    } else if (p.type === 'director.rich_media') {
      ctx.status.value = 'running';
      ctx.liveRichMedia.value = mergeDirectorRichMedia(ctx.liveRichMedia.value, p.items);
    } else if (p.type === 'director.question') {
      if (ctx.liveQuestionCard) ctx.liveQuestionCard.value = p.card;
    } else if (p.type === 'director.next_actions') {
      if (ctx.liveNextActions) ctx.liveNextActions.value = p.actions;
    } else if (p.type === 'director.tool_start') {
      ctx.activeTools.value = [
        ...ctx.activeTools.value.filter((t) => t.toolCallId !== p.toolCallId),
        { toolCallId: p.toolCallId, toolName: p.toolName, status: 'running' },
      ];
    } else if (p.type === 'director.tool_progress') {
      ctx.activeTools.value = ctx.activeTools.value.map((t) =>
        t.toolCallId === p.toolCallId
          ? { ...t, progressPct: p.progressPct ?? t.progressPct, summary: p.message || t.summary }
          : t,
      );
    } else if (p.type === 'director.tool_end') {
      ctx.activeTools.value = ctx.activeTools.value.map((t) =>
        t.toolCallId === p.toolCallId
          ? { ...t, status: p.isError ? 'error' : 'done', summary: p.summary }
          : t,
      );
    } else if (p.type === 'director.approval_required') {
      ctx.pendingApproval.value = p.card;
      ctx.status.value = 'awaiting_approval';
      ctx.onClearStreaming();
    } else if (p.type === 'director.choreography') {
      const targetWin = p.targetClientInstanceId ?? evt.targetClientInstanceId;
      if (targetWin && ctx.clientInstanceId && targetWin !== ctx.clientInstanceId) continue;
      ctx.onChoreography(p.choreography, p.sessionId);
    } else if (p.type === 'director.error') {
      ctx.lastError.value = p.message;
      ctx.status.value = 'idle';
      ctx.onClearStreaming();
    } else if (p.type === 'director.turn_end') {
      shouldFinalizeSid = ctx.activeSession.value.id;
    }
  }

  return shouldFinalizeSid;
}
