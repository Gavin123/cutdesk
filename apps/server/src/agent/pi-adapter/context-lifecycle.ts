import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ImageContent, TextContent, ToolCall, ToolResultMessage } from '@earendil-works/pi-ai';
import {
  estimateTokens,
  type CompactionEntryDraft,
  type ContextEditEntryDraft,
  type ProjectedSessionEntry,
  type SessionEntry,
} from '@earendil-works/pi-coding-agent';
import { CUTDESK_ENTITY_ID_REGEX } from '../context-compactor.js';
import type {
  DirectorCompactionHookFn,
  DirectorDiagnosticLogger,
  PlainHistoryEntry,
} from './session-port.js';
import { findCutEntryIdForFallbackCompaction } from './session-jsonl-view.js';

const SUPERSEDED_PREFIX = '[已由后续读取/修改覆盖]';

/** 可按目标键追踪并去噪的幂等快照读工具 */
const SNAPSHOT_READ_TOOLS = new Set([
  'read_shot_detail',
  'read_asset_detail',
  'read_episode_script',
  'get_episode_overview',
  'get_continuity_audit',
  'read_canvas_state',
  'inspect_workspace',
]);

function extractPlainText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b): b is TextContent => Boolean(b && typeof b === 'object' && (b as { type?: unknown }).type === 'text' && typeof (b as { text?: unknown }).text === 'string'))
    .map((b) => b.text)
    .join('\n');
}

/** 检测当前发往 LLM 的投影上下文中是否已包含有效 <workspace_baseline>（解决 15m 重载/重启变瞎断层） */
export function hasActiveWorkspaceBaseline(
  messages: readonly AgentMessage[],
  pulseByUserTs: ReadonlyMap<number, string | null>,
): boolean {
  for (const msg of messages) {
    if (msg.role === 'compactionSummary') {
      const summary = (msg as { summary?: unknown }).summary;
      if (typeof summary === 'string' && summary.includes('<workspace_baseline')) return true;
      continue;
    }
    if (msg.role === 'user') {
      const pulse = pulseByUserTs.get(msg.timestamp);
      if (pulse && pulse.includes('<workspace_baseline')) return true;
      const raw = extractPlainText(msg.content);
      if (raw.includes('<workspace_baseline')) return true;
    }
  }
  return false;
}

/** 从 Pi 原生准备好的待归档消息列表中，在截断前全量提取实体 ID 并生成紧凑历史条目 */
export function extractCompactionInputsFromMessages(
  messages: readonly AgentMessage[],
): { olderPlain: PlainHistoryEntry[]; allEntityIds: string[] } {
  const olderPlain: PlainHistoryEntry[] = [];
  const entityIds = new Set<string>();

  for (const msg of messages) {
    if (msg.role !== 'user' && msg.role !== 'assistant' && msg.role !== 'toolResult') continue;
    const fullText = extractPlainText(msg.content as string | ReadonlyArray<TextContent | ImageContent>).trim();
    if (!fullText) continue;

    for (const match of fullText.matchAll(CUTDESK_ENTITY_ID_REGEX)) {
      entityIds.add(match[0]);
    }
    if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      for (const b of msg.content) {
        if (b.type === 'toolCall') {
          const serializedArgs = JSON.stringify(b.arguments);
          for (const match of serializedArgs.matchAll(CUTDESK_ENTITY_ID_REGEX)) {
            entityIds.add(match[0]);
          }
        }
      }
    }

    olderPlain.push({
      role: msg.role === 'toolResult' ? `tool:${msg.toolName}` : msg.role,
      text: fullText.slice(0, msg.role === 'toolResult' ? 400 : 800),
    });
  }

  return { olderPlain, allEntityIds: Array.from(entityIds) };
}

/** 构造可覆盖快照读工具的目标键（用于识别同一实体被重读或修改后的过期旧结果） */
function resolveReadTargetKey(toolName: string, args: Record<string, unknown>): string | null {
  if (!SNAPSHOT_READ_TOOLS.has(toolName)) return null;
  if (toolName === 'read_shot_detail') {
    const id = typeof args['shotId'] === 'string' ? args['shotId'].trim() : '';
    return id ? `shot:${id}` : null;
  }
  if (toolName === 'read_asset_detail') {
    const id = typeof args['assetId'] === 'string' ? args['assetId'].trim() : '';
    return id ? `asset:${id}` : null;
  }
  if (toolName === 'read_episode_script') {
    const id = typeof args['episodeId'] === 'string' ? args['episodeId'].trim() : 'active';
    return `episode_script:${id || 'active'}`;
  }
  if (toolName === 'get_episode_overview') {
    const id = typeof args['episodeId'] === 'string' ? args['episodeId'].trim() : 'active';
    return `episode_overview:${id || 'active'}`;
  }
  if (toolName === 'get_continuity_audit') {
    const ep = typeof args['episodeId'] === 'string' ? args['episodeId'].trim() : 'active';
    const kind = typeof args['kind'] === 'string' ? args['kind'].trim() : 'video';
    return `continuity:${ep || 'active'}:${kind}`;
  }
  if (toolName === 'read_canvas_state') {
    const ep = typeof args['episodeId'] === 'string' ? args['episodeId'].trim() : 'all';
    return `canvas:${ep || 'all'}`;
  }
  return 'workspace:global';
}

/** 计算写工具成功后应使哪些历史快照读键失效（支持精确键与前缀通配） */
function resolveInvalidatedReadPrefixes(toolName: string, args: Record<string, unknown>): string[] {
  if (toolName === 'update_shot' || toolName === 'delete_shot' || toolName === 'select_shot_take' || toolName === 'promote_take_to_shot') {
    const shotId = typeof args['shotId'] === 'string' ? args['shotId'].trim() : '';
    return [shotId ? `shot:${shotId}` : 'shot:', 'episode_overview:', 'continuity:'];
  }
  if (toolName === 'create_shot' || toolName === 'apply_episode_breakdown') {
    return ['episode_overview:', 'continuity:', 'episode_script:'];
  }
  if (toolName === 'update_asset' || toolName === 'delete_asset' || toolName === 'upsert_asset_wardrobe' || toolName === 'bind_asset_voice') {
    const assetId = typeof args['assetId'] === 'string' ? args['assetId'].trim() : '';
    return [assetId ? `asset:${assetId}` : 'asset:', 'continuity:', 'workspace:global'];
  }
  if (toolName === 'create_asset' || toolName === 'batch_upsert_extracted_assets') {
    return ['workspace:global', 'continuity:'];
  }
  if (
    toolName === 'sync_and_manage_canvas' ||
    toolName === 'upsert_canvas_node' ||
    toolName === 'move_canvas_node' ||
    toolName === 'delete_canvas_node' ||
    toolName === 'upsert_canvas_edge' ||
    toolName === 'delete_canvas_edge'
  ) {
    return ['canvas:'];
  }
  return [];
}

function matchesInvalidation(readKey: string, patterns: readonly string[]): boolean {
  for (const pat of patterns) {
    if (pat.endsWith(':')) {
      if (readKey.startsWith(pat)) return true;
    } else if (readKey === pat) {
      return true;
    }
  }
  return false;
}

/** 基于 Pi 原生 context_edit：当同一实体被重读或修改后，将更早的过时只读 toolResult 替换为紧凑摘要 */
export function buildSupersededReadContextEdits(params: {
  contextEntries: readonly ProjectedSessionEntry[];
  currentToolResults: readonly ToolResultMessage[];
  currentToolResultEntryIds: readonly string[];
  currentAssistantMessage: AgentMessage;
}): { drafts: ContextEditEntryDraft[]; supersededToolCallIds: string[] } {
  if (params.currentToolResults.length === 0) return { drafts: [], supersededToolCallIds: [] };

  // 索引分支中全部 toolCallId -> 参数对象（从 assistant.content 还原准确入参）
  const callArgsById = new Map<string, Record<string, unknown>>();
  const collectToolCalls = (msg: AgentMessage) => {
    if (msg.role !== 'assistant' || !Array.isArray(msg.content)) return;
    for (const block of msg.content) {
      if (block.type === 'toolCall') {
        const tc = block as ToolCall;
        callArgsById.set(tc.id, (tc.arguments ?? {}) as Record<string, unknown>);
      }
    }
  };
  for (const pe of params.contextEntries) {
    for (const m of pe.messages) collectToolCalls(m);
  }
  collectToolCalls(params.currentAssistantMessage);

  // 收集本轮产生的失效键/前缀（仅成功执行且非错误的读取/写入触发）
  const invalidationPatterns: string[] = [];
  for (const res of params.currentToolResults) {
    if (res.isError) continue;
    const args = callArgsById.get(res.toolCallId) ?? {};
    const readKey = resolveReadTargetKey(res.toolName, args);
    if (readKey) invalidationPatterns.push(readKey);
    invalidationPatterns.push(...resolveInvalidatedReadPrefixes(res.toolName, args));
  }
  if (invalidationPatterns.length === 0) return { drafts: [], supersededToolCallIds: [] };

  const currentIdSet = new Set(params.currentToolResultEntryIds);
  const drafts: ContextEditEntryDraft[] = [];
  const supersededToolCallIds: string[] = [];

  for (const pe of params.contextEntries) {
    if (pe.sourceEntry.type !== 'message' || currentIdSet.has(pe.sourceEntry.id)) continue;
    const msg = pe.messages[0];
    if (!msg || msg.role !== 'toolResult' || msg.isError) continue;

    const currentText = extractPlainText(msg.content);
    if (currentText.startsWith(SUPERSEDED_PREFIX)) continue;

    const args = callArgsById.get(msg.toolCallId) ?? {};
    const earlierReadKey = resolveReadTargetKey(msg.toolName, args);
    if (!earlierReadKey || !matchesInvalidation(earlierReadKey, invalidationPatterns)) continue;

    const details = (msg.details ?? {}) as Record<string, unknown>;
    const summary =
      typeof details['__compactSummary'] === 'string' && details['__compactSummary'].trim().length > 0
        ? details['__compactSummary'].trim()
        : `${msg.toolName} 旧版快照已过时，请以最新读取/修改结果为准。`;

    drafts.push({
      type: 'context_edit',
      targetId: pe.sourceEntry.id,
      replacement: { content: [{ type: 'text', text: `${SUPERSEDED_PREFIX} ${summary}` }] },
    });
    supersededToolCallIds.push(msg.toolCallId);
  }

  return { drafts, supersededToolCallIds };
}

/** 精确对齐 Pi 原生 findProjectedCutPoint：仅当从尾回溯达到 keepRecentTokens 后仍有非 system 前序条目可切出时返回 true */
export function canPiNativeCompactionCut(
  contextEntries: readonly ProjectedSessionEntry[],
  keepRecentTokens: number,
): boolean {
  const conv: Array<{ tokens: number; isCuttable: boolean }> = [];
  for (const pe of contextEntries) {
    if (pe.sourceEntry.type === 'compaction') continue;
    const nonSys = pe.messages.filter((m) => m.role !== 'system');
    if (nonSys.length === 0) continue;
    const tokens = nonSys.reduce((sum, msg) => sum + estimateTokens(msg), 0);
    const isCuttable = pe.sourceEntry.type === 'message' && pe.sourceEntry.message.role !== 'toolResult';
    conv.push({ tokens, isCuttable });
  }
  const cutPoints: number[] = [];
  for (let i = 0; i < conv.length; i += 1) {
    if (conv[i]!.isCuttable) cutPoints.push(i);
  }
  if (cutPoints.length < 2) return false;
  let accumulated = 0;
  let cutIdx = cutPoints[0]!;
  for (let i = conv.length - 1; i >= 0; i -= 1) {
    accumulated += conv[i]!.tokens;
    if (accumulated >= keepRecentTokens) {
      cutIdx = cutPoints.find((c) => c >= i) ?? cutPoints[cutPoints.length - 1]!;
      break;
    }
  }
  return cutIdx > 0;
}

/** 极端短历史/单轮大输入导致 Pi 原生 prepareCompaction 返回空时，走官方 turn_end 边界草稿落盘压缩 */
export async function buildShortHistoryCompactionDraft(params: {
  branchEntries: readonly SessionEntry[];
  reason: 'threshold' | 'overflow';
  effectivePromptTokens: number;
  contextWindow: number;
  onCompactContext: DirectorCompactionHookFn;
  signal?: AbortSignal;
}): Promise<{
  draft: CompactionEntryDraft;
  refreshedSystemPrompt?: string;
  retainedToolNames?: string[];
} | null> {
  const keepRecentTurns = params.reason === 'overflow' ? 2 : 4;
  const cut = findCutEntryIdForFallbackCompaction(params.branchEntries, keepRecentTurns);
  if (!cut) return null;

  const hookRes = await params.onCompactContext({
    olderPlain: cut.olderPlain,
    previousSummary: cut.previousSummary,
    allEntityIds: cut.allEntityIds,
    effectivePromptTokens: params.effectivePromptTokens,
    contextWindow: params.contextWindow,
    keepRecentTurns,
    reason: params.reason,
    signal: params.signal,
  });
  const combinedSummary = hookRes.workspaceBaselineXml
    ? `${hookRes.summary}\n\n${hookRes.workspaceBaselineXml}`
    : hookRes.summary;

  return {
    draft: {
      type: 'compaction',
      summary: combinedSummary,
      firstKeptEntryId: cut.firstKeptEntryId,
    },
    refreshedSystemPrompt: hookRes.refreshedSystemPrompt,
    retainedToolNames: hookRes.retainedToolNames,
  };
}

const CACHE_MISS_NOISE_FLOOR_TOKENS = 1024;

/** 基于公开 AssistantMessage.usage 计算与上轮相比的 Prompt Cache 未命中并输出脱敏诊断日志 */
export function reportAssistantCacheMiss(params: {
  sessionId: string;
  entries: readonly SessionEntry[];
  message: AssistantMessage;
  logger?: DirectorDiagnosticLogger;
  isMock: boolean;
}): void {
  if (params.isMock || !params.logger) return;
  if (params.message.stopReason === 'aborted' || params.message.stopReason === 'error') return;

  let prev: { promptTokens: number; modelKey: string; timestamp: number; reportedCache: boolean } | undefined;
  for (const entry of params.entries) {
    if (entry.type === 'compaction' || entry.type === 'branch_summary') {
      prev = undefined;
      continue;
    }
    if (entry.type !== 'message' || entry.message.role !== 'assistant') continue;
    const m = entry.message;
    if (m.stopReason === 'aborted' || m.stopReason === 'error') continue;
    const pt = m.usage.input + m.usage.cacheRead + m.usage.cacheWrite;
    if (pt <= 0) continue;
    prev = {
      promptTokens: pt,
      modelKey: `${m.provider}/${m.model}`,
      timestamp: m.timestamp,
      reportedCache: (prev?.reportedCache ?? false) || m.usage.cacheRead + m.usage.cacheWrite > 0,
    };
  }

  const u = params.message.usage;
  const promptTokens = u.input + u.cacheRead + u.cacheWrite;
  if (!prev || promptTokens <= 0 || (u.cacheRead + u.cacheWrite === 0 && !prev.reportedCache)) return;
  const missedTokens = Math.min(prev.promptTokens, promptTokens) - u.cacheRead;
  if (missedTokens <= CACHE_MISS_NOISE_FLOOR_TOKENS) return;

  params.logger.warn(
    {
      sessionId: params.sessionId,
      modelId: params.message.model,
      provider: params.message.provider,
      missedTokens,
      cacheRead: u.cacheRead,
      promptTokens,
      idleMs: Math.max(0, params.message.timestamp - prev.timestamp),
      modelChanged: `${params.message.provider}/${params.message.model}` !== prev.modelKey,
    },
    '总导演 Prompt Cache 未命中诊断',
  );
}
