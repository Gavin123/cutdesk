import type { DirectorAttachmentRef } from '@cutdesk/shared';
import type { AssistantMessage, ImageContent, TextContent, ToolResultMessage } from '@earendil-works/pi-ai';
import type {
  ExtensionAPI,
  InlineExtension,
  SessionBoundaryDraft,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import {
  buildShortHistoryCompactionDraft,
  buildSupersededReadContextEdits,
  canPiNativeCompactionCut,
  extractCompactionInputsFromMessages,
  reportAssistantCacheMiss,
} from './context-lifecycle.js';
import {
  buildProjectedLlmContextMessages,
  extractUserMessagePlainText,
} from './context-projection-hook.js';
import {
  CUSTOM_ENTRY_TOOL_ARTIFACTS,
  CUSTOM_ENTRY_TURN_ATTACHMENTS,
  extractInteractiveArtifacts,
  sanitizeDetailsForStorage,
} from './session-jsonl-view.js';
import {
  computeEffectivePromptTokens,
  detectPiContextOverflow,
  type BeforeToolGateFn,
  type DirectorCompactionHookFn,
  type DirectorDiagnosticLogger,
  type EngineContentBlock,
  type EngineTool,
} from './session-port.js';

const MAX_HYDRATED_IMAGES_PER_TURN = 4;

export type UserTurnChannel = 'prompt' | 'steer' | 'follow_up';

export interface QueuedUserTurnMeta {
  id: string;
  channel: UserTurnChannel;
  text: string;
  images?: ReadonlyArray<Extract<EngineContentBlock, { type: 'image' }>>;
  attachments?: readonly DirectorAttachmentRef[];
  onPersisted?: () => void;
}

const CHANNEL_PRIORITY: Record<UserTurnChannel, number> = { steer: 0, prompt: 1, follow_up: 2 };

/** 按文本内容 + 投递优先级（steer > prompt > follow_up）精准认领用户元数据，防混排错配 */
function claimQueuedUserMeta(queue: QueuedUserTurnMeta[], msgText: string): QueuedUserTurnMeta | undefined {
  if (queue.length === 0) return undefined;
  let bestIdx = -1;
  let bestPriority = Number.POSITIVE_INFINITY;
  for (let i = 0; i < queue.length; i += 1) {
    const item = queue[i]!;
    if (item.text !== msgText) continue;
    const prio = CHANNEL_PRIORITY[item.channel];
    if (prio < bestPriority) {
      bestPriority = prio;
      bestIdx = i;
      if (prio === 0) break;
    }
  }
  if (bestIdx >= 0) return queue.splice(bestIdx, 1)[0];
  return undefined;
}

export interface DirectorExtensionState {
  api?: ExtensionAPI;
  toolMap: Map<string, EngineTool>;
  pendingUserMetaQueue: QueuedUserTurnMeta[];
  pendingUserPersistedCallbacks: Array<() => void>;
  volatileUserImagesByTs: Map<number, ImageContent[]>;
  volatileToolContentByCallId: Map<string, Array<TextContent | ImageContent>>;
  pulseByUserTs: Map<number, string | null>;
  activeSystemPrompt: string;
  lastRetainedToolNames?: string[];
  compactedCount: number;
  overflowFallbackUsed: boolean;
}

export interface CreateDirectorExtensionDeps {
  sessionId: string;
  isMock: boolean;
  highWatermarkTokens: number;
  keepRecentTokens: number;
  state: DirectorExtensionState;
  imageTtlTurns: number;
  logger?: DirectorDiagnosticLogger;
  resolveSystemPrompt?: () => string;
  computeWorkspacePulseXml?: (opts?: { forceBaseline?: boolean }) => string | null;
  beforeToolGate?: BeforeToolGateFn;
  onCompactContext?: DirectorCompactionHookFn;
  resolveMediaBase64?: (mediaFileId: string) => { data: string; mimeType: string } | null;
  onApplyRetainedTools?: (toolNames: string[]) => void;
}

/** 立即刷新已落盘用户消息的待回调通知（供 waitForTurn: false 防竞态，零 monkey-patch） */
export function flushPendingUserPersistedCallbacks(state: DirectorExtensionState): void {
  while (state.pendingUserPersistedCallbacks.length > 0) {
    state.pendingUserPersistedCallbacks.shift()?.();
  }
}

/** 创建 CutDesk 总导演轻量 InlineExtension（B 类闸门 + 脱敏落盘 + 零失忆脉冲 + 3 轮老化 + 滚动压缩 + context_edit 去噪 + CacheStats） */
export function createCutDeskDirectorExtension(deps: CreateDirectorExtensionDeps): InlineExtension {
  const { state, imageTtlTurns } = deps;

  return {
    name: 'cutdesk-director',
    factory(pi) {
      state.api = pi;

      // 1. 每轮运行前刷新段 1 动态系统提示词
      pi.on('before_agent_start', () => {
        if (deps.resolveSystemPrompt) state.activeSystemPrompt = deps.resolveSystemPrompt();
        return { systemPrompt: state.activeSystemPrompt };
      });

      // 2. B 类计费审批硬闸门与中止拦截
      pi.on('tool_call', (ev, ctx) => {
        if (ctx.signal?.aborted) return { block: true, reason: '用户已停止生成', terminate: true };
        const registered = state.toolMap.get(ev.toolName);
        if (!registered || !deps.beforeToolGate) return undefined;
        const decision = deps.beforeToolGate({
          toolName: ev.toolName,
          args: ev.input,
          safetyClass: registered.safetyClass,
        });
        return decision ? { block: true, reason: decision.reason } : undefined;
      });

      // 3. 落盘前脱敏（零 base64 / 零草稿原文）+ CacheStats 命中率观测
      pi.on('message_end', (ev, ctx) => {
        const msg = ev.message;
        if (msg.role === 'user') {
          const msgText = extractUserMessagePlainText(msg.content);
          const meta = claimQueuedUserMeta(state.pendingUserMetaQueue, msgText);
          if (!meta) return undefined;
          if (meta.images && meta.images.length > 0) {
            state.volatileUserImagesByTs.set(
              msg.timestamp,
              meta.images.slice(0, MAX_HYDRATED_IMAGES_PER_TURN).map((img) => ({
                type: 'image', data: img.data, mimeType: img.mimeType,
              })),
            );
          }
          if (meta.attachments && meta.attachments.length > 0) {
            pi.appendEntry(CUSTOM_ENTRY_TURN_ATTACHMENTS, {
              timestamp: msg.timestamp,
              text: msgText,
              items: meta.attachments.slice(0, MAX_HYDRATED_IMAGES_PER_TURN),
            });
          }
          if (meta.onPersisted) state.pendingUserPersistedCallbacks.push(meta.onPersisted);
          return undefined;
        }

        if (msg.role === 'assistant') {
          reportAssistantCacheMiss({
            sessionId: deps.sessionId,
            entries: ctx.sessionManager.getBranch(),
            message: msg as AssistantMessage,
            logger: deps.logger,
            isMock: deps.isMock,
          });
          return undefined;
        }

        if (msg.role === 'toolResult') {
          const rawDetails = (msg.details ?? {}) as Record<string, unknown>;
          const originalContent = msg.content;
          const hasImages = originalContent.some((b) => b.type === 'image');
          const hasPersistOverride = typeof rawDetails['__persistText'] === 'string';
          const textParts = originalContent.filter((b): b is TextContent => b.type === 'text').map((b) => b.text);

          if (hasImages || hasPersistOverride) {
            state.volatileToolContentByCallId.set(msg.toolCallId, originalContent);
          }

          const persistedText = hasPersistOverride ? (rawDetails['__persistText'] as string) : textParts.join('\n');
          const compactSummary = typeof rawDetails['__compactSummary'] === 'string' ? rawDetails['__compactSummary'] : undefined;
          const mediaFileIds = Array.isArray(rawDetails['mediaFileIds'])
            ? rawDetails['mediaFileIds'].filter((id): id is string => typeof id === 'string')
            : [];
          const interactive = msg.isError ? {} : extractInteractiveArtifacts(rawDetails);

          const cleanDetails: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(rawDetails)) {
            if (k === '__persistText' || k === '__sseSummary') continue;
            const sanitized = sanitizeDetailsForStorage(v);
            if (sanitized !== undefined) cleanDetails[k] = sanitized;
          }

          if (compactSummary || mediaFileIds.length > 0 || interactive.questionCard || interactive.nextActions) {
            pi.appendEntry(CUSTOM_ENTRY_TOOL_ARTIFACTS, {
              toolCallId: msg.toolCallId,
              ...(compactSummary ? { compactSummary } : {}),
              ...(mediaFileIds.length > 0 ? { mediaFileIds } : {}),
              ...(Array.isArray(cleanDetails['richMedia']) ? { richMedia: cleanDetails['richMedia'] } : {}),
              ...(interactive.questionCard ? { questionCard: interactive.questionCard } : {}),
              ...(interactive.nextActions ? { nextActions: interactive.nextActions } : {}),
            });
          }

          const sanitizedMsg: ToolResultMessage = {
            ...msg,
            content: [{ type: 'text', text: persistedText }],
            details: cleanDetails as ToolResultMessage['details'],
          };
          return { message: sanitizedMsg };
        }
        return undefined;
      });

      // 4. LLM 请求前临时上下文视图：触发用户落盘回调 + 零失忆基线检测 + 3 轮双向水合与老化
      pi.on('context', (ev, ctx) => {
        flushPendingUserPersistedCallbacks(state);
        if (ev.messages.length === 0) return undefined;
        const projected = buildProjectedLlmContextMessages({
          messages: ev.messages,
          branchEntries: ctx.sessionManager.getBranch(),
          imageTtlTurns,
          pulseByUserTs: state.pulseByUserTs,
          volatileUserImagesByTs: state.volatileUserImagesByTs,
          volatileToolContentByCallId: state.volatileToolContentByCallId,
          computeWorkspacePulseXml: deps.computeWorkspacePulseXml,
          resolveMediaBase64: deps.resolveMediaBase64,
        });
        return { messages: projected };
      });

      // 5. Pi 原生边界钩子（turn_end）：过时只读 context_edit 去噪 + 极端短历史官方 CompactionEntryDraft
      pi.on('turn_end', async (ev, ctx) => {
        const drafts: SessionBoundaryDraft[] = [];

        const { drafts: editDrafts, supersededToolCallIds } = buildSupersededReadContextEdits({
          contextEntries: ev.context.contextEntries,
          currentToolResults: ev.toolResults,
          currentToolResultEntryIds: ev.toolResultEntryIds,
          currentAssistantMessage: ev.message,
        });
        if (editDrafts.length > 0) {
          drafts.push(...editDrafts);
          for (const id of supersededToolCallIds) state.volatileToolContentByCallId.delete(id);
        }

        if (deps.onCompactContext && ev.message.role === 'assistant' && !ctx.signal?.aborted && ev.outcome !== 'aborted') {
          const asst = ev.message as AssistantMessage;
          // 显式 stopReason='error' 溢出留给 Pi 原生 _checkCompaction 与 agent_before_settle 接管续跑
          if (asst.stopReason !== 'error') {
            const contextWindow = ctx.model?.contextWindow ?? 128_000;
            const effectiveTokens = computeEffectivePromptTokens(asst.usage);
            const allowThreshold = asst.stopReason === 'toolUse' || state.compactedCount === 0;
            if (allowThreshold && effectiveTokens >= deps.highWatermarkTokens) {
              const branch = ctx.sessionManager.getBranch();
              if (!canPiNativeCompactionCut(ev.context.contextEntries, deps.keepRecentTokens)) {
                const compacted = await buildShortHistoryCompactionDraft({
                  branchEntries: branch,
                  reason: 'threshold',
                  effectivePromptTokens: Math.max(effectiveTokens, 1),
                  contextWindow,
                  onCompactContext: deps.onCompactContext,
                  signal: ctx.signal,
                });
                const prevComp = [...branch].reverse().find((e) => e.type === 'compaction');
                const prevKept = prevComp && prevComp.type === 'compaction' ? prevComp.firstKeptEntryId : undefined;
                if (compacted && compacted.draft.firstKeptEntryId !== prevKept) {
                  drafts.push(compacted.draft);
                  state.compactedCount += 1;
                  state.pulseByUserTs.clear();
                  state.volatileUserImagesByTs.clear();
                  state.volatileToolContentByCallId.clear();
                  if (compacted.refreshedSystemPrompt) state.activeSystemPrompt = compacted.refreshedSystemPrompt;
                  if (compacted.retainedToolNames && deps.onApplyRetainedTools) {
                    deps.onApplyRetainedTools(compacted.retainedToolNames);
                  }
                }
              }
            }
          }
        }

        if (drafts.length === 0) return undefined;
        return { entries: drafts };
      });

      // 5b. Pi 原生终结前边界（agent_before_settle）：仅当 Pi 原生 _checkCompaction 因短历史跳过溢出恢复时，提交官方草稿并续跑 1 次
      pi.on('agent_before_settle', async (ev, ctx) => {
        if (!deps.onCompactContext || ev.outcome !== 'error' || ctx.signal?.aborted) return undefined;
        if (state.compactedCount > 0 || state.overflowFallbackUsed) return undefined;
        const branch = ctx.sessionManager.getBranch();
        const lastAsstEntry = [...branch].reverse().find(
          (e): e is Extract<typeof branch[number], { type: 'message' }> =>
            e.type === 'message' && e.message.role === 'assistant',
        );
        if (!lastAsstEntry) return undefined;
        const failedAsst = lastAsstEntry.message as AssistantMessage;
        const contextWindow = ctx.model?.contextWindow ?? 128_000;
        if (failedAsst.stopReason !== 'error' || !detectPiContextOverflow(failedAsst, contextWindow)) return undefined;

        const compacted = await buildShortHistoryCompactionDraft({
          branchEntries: branch,
          reason: 'overflow',
          effectivePromptTokens: Math.max(computeEffectivePromptTokens(failedAsst.usage), contextWindow),
          contextWindow,
          onCompactContext: deps.onCompactContext,
          signal: ctx.signal,
        });
        if (!compacted) return undefined;

        state.overflowFallbackUsed = true;
        state.compactedCount += 1;
        state.pulseByUserTs.clear();
        state.volatileUserImagesByTs.clear();
        state.volatileToolContentByCallId.clear();
        if (compacted.refreshedSystemPrompt) state.activeSystemPrompt = compacted.refreshedSystemPrompt;
        if (compacted.retainedToolNames && deps.onApplyRetainedTools) {
          deps.onApplyRetainedTools(compacted.retainedToolNames);
        }
        // Pi _checkCompaction 可能已提前 _omitRecoveryAttempt 省略该失败帧，仅在仍在投影中时补充 context_edit
        const stillProjected = ev.context.contextEntries.some((pe) => pe.sourceEntry.id === lastAsstEntry.id);
        const entries: SessionBoundaryDraft[] = [
          ...(stillProjected ? [{ type: 'context_edit' as const, targetId: lastAsstEntry.id, replacement: null }] : []),
          compacted.draft,
        ];
        return { entries, continue: true };
      });

      // 6. Pi 原生上下文压缩钩子：接通 previousSummary 增量滚动融合 + 全量实体 ID 保全
      pi.on('session_before_compact', async (ev, ctx) => {
        if (!deps.onCompactContext) return undefined;
        const toSummarize = [...ev.preparation.messagesToSummarize, ...ev.preparation.turnPrefixMessages];
        const { olderPlain, allEntityIds } = extractCompactionInputsFromMessages(toSummarize);
        const contextWindow = ctx.model?.contextWindow ?? 128_000;
        const result = await deps.onCompactContext({
          olderPlain,
          previousSummary: ev.preparation.previousSummary,
          allEntityIds,
          effectivePromptTokens: ev.preparation.tokensBefore,
          contextWindow,
          keepRecentTurns: ev.reason === 'overflow' ? 2 : 4,
          reason: ev.reason,
          signal: ev.signal,
        });
        if (result.refreshedSystemPrompt) state.activeSystemPrompt = result.refreshedSystemPrompt;
        if (result.retainedToolNames) state.lastRetainedToolNames = result.retainedToolNames;
        const combinedSummary = result.workspaceBaselineXml
          ? `${result.summary}\n\n${result.workspaceBaselineXml}`
          : result.summary;
        return {
          compaction: {
            summary: combinedSummary,
            firstKeptEntryId: ev.preparation.firstKeptEntryId,
            tokensBefore: ev.preparation.tokensBefore,
          },
        };
      });

      pi.on('session_compact', () => {
        state.compactedCount += 1;
        state.pulseByUserTs.clear();
        state.volatileUserImagesByTs.clear();
        state.volatileToolContentByCallId.clear();
        if (state.lastRetainedToolNames && deps.onApplyRetainedTools) {
          deps.onApplyRetainedTools(state.lastRetainedToolNames);
          state.lastRetainedToolNames = undefined;
        }
      });
    },
  };
}

/** 供运行时动态向扩展注册新工具（如外部 MCP 工具或 activate_skill 产出的动态工具） */
export function registerDynamicToolInExtension(
  state: DirectorExtensionState,
  toolDef: ToolDefinition,
): void {
  state.api?.registerTool(toolDef);
}
