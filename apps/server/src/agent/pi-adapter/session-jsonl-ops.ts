import { closeSync, existsSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  CanonicalTranscriptEnvelopeSchema,
  type BatchApprovalCard,
  type CanonicalTranscriptEnvelope,
  type CanonicalTurnContentPart,
} from '@cutdesk/shared';
import type { AssistantMessage, TextContent, ToolCall, ToolResultMessage, UserMessage } from '@earendil-works/pi-ai';
import { SessionManager, type SessionEntry } from '@earendil-works/pi-coding-agent';
import {
  collectOmittedEntryIds,
  CUSTOM_ENTRY_APPROVAL_CARD,
  CUSTOM_ENTRY_TOOL_ARTIFACTS,
  CUSTOM_ENTRY_TURN_ATTACHMENTS,
  openOrCreateSessionManager,
  projectSessionEntriesToCanonical,
  resolveCompactionAwareEntries,
  sanitizeDetailsForStorage,
} from './session-jsonl-view.js';
import type { AppendBatchAssistantJsonlParams, ForkSessionJsonlParams } from './session-port.js';

const ZERO_USAGE = {
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** 闭合活动上下文中任意未配对的 toolCall（同时覆盖单步截断与并行工具调用中途截断） */
function closeDanglingToolCallsInSession(sm: SessionManager): void {
  const { activeEntries } = resolveCompactionAwareEntries(sm.getBranch());
  const omitted = collectOmittedEntryIds(activeEntries);
  const pendingCalls: ToolCall[] = [];
  const answeredIds = new Set<string>();
  for (const entry of activeEntries) {
    if (entry.type !== 'message' || omitted.has(entry.id)) continue;
    if (entry.message.role === 'assistant') {
      pendingCalls.length = 0;
      for (const b of entry.message.content) {
        if (b.type === 'toolCall') pendingCalls.push(b);
      }
    } else if (entry.message.role === 'toolResult') {
      answeredIds.add(entry.message.toolCallId);
    } else if (entry.message.role === 'user') {
      pendingCalls.length = 0;
    }
  }
  for (const tc of pendingCalls) {
    if (answeredIds.has(tc.id)) continue;
    sm.appendMessage({
      role: 'toolResult',
      toolCallId: tc.id,
      toolName: tc.name,
      content: [{ type: 'text', text: '[分支截断] 该工具调用在分支点尚未返回结果。' }],
      isError: true,
      timestamp: Date.now(),
    });
  }
}

/** 若新建分支仅含压缩检查点/元数据而无 message，Pi 会延迟写盘，此处原子写出标准 Header 与全部条目 */
function ensureBranchedFileFlushed(sm: SessionManager, fileAbs: string): void {
  if (existsSync(fileAbs)) return;
  const header = sm.getHeader();
  if (!header) throw new Error(`分支会话缺少标准 Header，无法落盘（file=${fileAbs}）。`);
  mkdirSync(dirname(fileAbs), { recursive: true });
  const fd = openSync(fileAbs, 'wx');
  try {
    writeFileSync(fd, `${JSON.stringify(header)}\n`);
    for (const entry of sm.getEntries()) writeFileSync(fd, `${JSON.stringify(entry)}\n`);
  } finally {
    closeSync(fd);
  }
}

function getUserMessageText(msg: UserMessage): string {
  return typeof msg.content === 'string'
    ? msg.content
    : msg.content.filter((b): b is TextContent => b.type === 'text').map((b) => b.text).join('\n');
}

/** 按 Pi buildContextEntries 有效上下文顺序物化压缩后的可见轮次分支（绝不复活旧消息或伪装摘要为 user） */
function buildCompactedBranchedSession(params: {
  tempSm: SessionManager;
  branchEntries: readonly SessionEntry[];
  targetEntryId: string;
  cwd: string;
  targetSessionDir: string;
  newSessionId: string;
}): { sessionFileAbs: string; turnCount: number; hasCheckpoint: boolean; checkpointSummary: string } {
  const { tempSm, branchEntries, targetEntryId, cwd, targetSessionDir, newSessionId } = params;
  const contextEntries = tempSm.buildContextEntries();
  const latestCompaction = contextEntries.find((e): e is Extract<SessionEntry, { type: 'compaction' }> => e.type === 'compaction');
  if (!latestCompaction) {
    throw new Error('压缩会话缺少有效 compaction 条目，无法构建压缩后分支。');
  }

  const cutIdx = contextEntries.findIndex((e) => e.id === targetEntryId);
  if (cutIdx < 0) {
    throw new Error(`目标分支节点 "${targetEntryId}" 不在有效压缩上下文中。`);
  }

  const omittedIds = collectOmittedEntryIds(contextEntries);
  const latestNonNullEdits = new Map<string, Extract<SessionEntry, { type: 'context_edit' }>>();
  for (const e of contextEntries) {
    if (e.type !== 'context_edit') continue;
    if (e.replacement === null) latestNonNullEdits.delete(e.targetId);
    else latestNonNullEdits.set(e.targetId, e);
  }

  // 从完整源分支索引自定义元数据（附件引用、审批卡与工具产物），按需迁移至保留消息
  const attachmentsByKey = new Map<string, Record<string, unknown>>();
  const attachmentsByTs = new Map<number, Record<string, unknown>>();
  const approvalByMsgId = new Map<string, BatchApprovalCard>();
  const artifactsByCallId = new Map<string, Record<string, unknown>>();
  for (const entry of branchEntries) {
    if (entry.type !== 'custom' || !entry.data || typeof entry.data !== 'object') continue;
    const d = entry.data as Record<string, unknown>;
    if (entry.customType === CUSTOM_ENTRY_TURN_ATTACHMENTS && typeof d['timestamp'] === 'number') {
      if (typeof d['text'] === 'string') attachmentsByKey.set(`${d['timestamp']}::${d['text']}`, d);
      else attachmentsByTs.set(d['timestamp'], d);
    } else if (entry.customType === CUSTOM_ENTRY_APPROVAL_CARD && typeof d['messageEntryId'] === 'string' && d['card']) {
      approvalByMsgId.set(d['messageEntryId'], d['card'] as BatchApprovalCard);
    } else if (entry.customType === CUSTOM_ENTRY_TOOL_ARTIFACTS && typeof d['toolCallId'] === 'string') {
      artifactsByCallId.set(d['toolCallId'], d);
    }
  }

  const sessionCtx = tempSm.buildSessionContext();
  const newSm = SessionManager.create(cwd, targetSessionDir, { id: newSessionId });
  const newFileAbs = newSm.getSessionFile();
  if (!newFileAbs) throw new Error(`无法为压缩分支 "${newSessionId}" 生成持久化 JSONL 路径。`);

  if (sessionCtx.model) newSm.appendModelChange(sessionCtx.model.provider, sessionCtx.model.modelId);
  if (sessionCtx.thinkingLevel && sessionCtx.thinkingLevel !== 'off') {
    newSm.appendThinkingLevelChange(sessionCtx.thinkingLevel);
  }

  // 传 null 由 Pi 原生 appendCompaction 将 firstKeptEntryId 指向该检查点自身，其后追加的保留消息自动进入有效上下文
  newSm.appendCompaction(
    latestCompaction.summary,
    null,
    latestCompaction.tokensBefore,
    latestCompaction.details,
    latestCompaction.fromHook,
    latestCompaction.usage,
  );

  const oldToNewId = new Map<string, string>();
  const selectedAfterCompaction = contextEntries.slice(1, cutIdx + 1);
  for (const entry of selectedAfterCompaction) {
    if (entry.type !== 'message' || omittedIds.has(entry.id)) continue;
    const role = entry.message.role;
    if (role !== 'user' && role !== 'assistant' && role !== 'toolResult') continue;
    const newId = newSm.appendMessage(entry.message);
    oldToNewId.set(entry.id, newId);

    if (entry.message.role === 'user') {
      const userMsg = entry.message as UserMessage;
      const fullText = getUserMessageText(userMsg);
      const attData = attachmentsByKey.get(`${userMsg.timestamp}::${fullText}`) ?? attachmentsByTs.get(userMsg.timestamp);
      if (attData) newSm.appendCustomEntry(CUSTOM_ENTRY_TURN_ATTACHMENTS, attData);
    } else if (entry.message.role === 'assistant') {
      const card = approvalByMsgId.get(entry.id);
      if (card) newSm.appendCustomEntry(CUSTOM_ENTRY_APPROVAL_CARD, { messageEntryId: newId, card });
    } else if (entry.message.role === 'toolResult') {
      const art = artifactsByCallId.get(entry.message.toolCallId);
      if (art) newSm.appendCustomEntry(CUSTOM_ENTRY_TOOL_ARTIFACTS, art);
    }
  }

  for (const [oldTargetId, edit] of latestNonNullEdits.entries()) {
    const mappedId = oldToNewId.get(oldTargetId);
    if (mappedId && edit.replacement !== null) newSm.appendContextEdit(mappedId, edit.replacement);
  }

  closeDanglingToolCallsInSession(newSm);
  ensureBranchedFileFlushed(newSm, newFileAbs);

  return {
    sessionFileAbs: newFileAbs,
    turnCount: projectSessionEntriesToCanonical(newSm.getBranch()).turnCount,
    hasCheckpoint: true,
    checkpointSummary: latestCompaction.summary,
  };
}

/** 复用 Pi 原生 SessionManager 公开 API 截断分支（未压缩走 createBranchedSession；已压缩按有效上下文保摘要精准截断） */
export function forkSessionJsonl(params: ForkSessionJsonlParams): {
  sessionFileAbs: string;
  turnCount: number;
  hasCheckpoint: boolean;
  checkpointSummary?: string;
} {
  if (!existsSync(params.sourceAbsPath)) {
    throw new Error(`源会话 JSONL 文件不存在，无法执行分支截断（fromTurnIndex=${params.fromTurnIndex}）。`);
  }
  const tempSm = SessionManager.open(params.sourceAbsPath, params.targetSessionDir, params.cwd);
  const branchEntries = tempSm.getBranch();
  const { envelope, entryIdByTurnIndex } = projectSessionEntriesToCanonical(branchEntries);
  if (!Number.isInteger(params.fromTurnIndex) || params.fromTurnIndex < 0 || params.fromTurnIndex >= envelope.turns.length) {
    throw new Error(`分支截断轮次 fromTurnIndex=${params.fromTurnIndex} 超出范围（当前共 ${envelope.turns.length} 条记录）。`);
  }

  const targetEntryId = entryIdByTurnIndex[params.fromTurnIndex]!;
  if (branchEntries.some((e) => e.type === 'compaction')) {
    return buildCompactedBranchedSession({
      tempSm,
      branchEntries,
      targetEntryId,
      cwd: params.cwd,
      targetSessionDir: params.targetSessionDir,
      newSessionId: params.newSessionId,
    });
  }

  const targetIdx = branchEntries.findIndex((e) => e.id === targetEntryId);
  let cutEnd = targetIdx;
  while (cutEnd + 1 < branchEntries.length && branchEntries[cutEnd + 1]!.type === 'custom') cutEnd += 1;
  const leafId = branchEntries[cutEnd]!.id;

  const newFileAbs = tempSm.createBranchedSession(leafId);
  if (!newFileAbs) {
    throw new Error(`无法为分支节点 leafId=${leafId} 生成持久化 JSONL 文件。`);
  }

  closeDanglingToolCallsInSession(tempSm);
  ensureBranchedFileFlushed(tempSm, newFileAbs);

  const finalEntries = tempSm.getBranch();
  return {
    sessionFileAbs: newFileAbs,
    turnCount: projectSessionEntriesToCanonical(finalEntries).turnCount,
    hasCheckpoint: false,
  };
}

/** 将批次终态验收报告或审批取消回执写入 JSONL 尾部 */
export function appendBatchAssistantToJsonl(params: AppendBatchAssistantJsonlParams): { sessionFileAbs: string; turnCount: number } {
  const sm = openOrCreateSessionManager({
    cwd: params.cwd, sessionDir: params.sessionDir, sessionFilePath: params.absPath, sessionId: params.sessionId,
  });
  const msg: AssistantMessage = {
    role: 'assistant', content: [{ type: 'text', text: params.summaryText }],
    api: 'openai-completions', provider: 'cutdesk-batch', model: 'batch-handoff',
    usage: ZERO_USAGE, stopReason: 'stop', timestamp: Date.now(),
  };
  const msgEntryId = sm.appendMessage(msg);
  if (params.approvalCard) sm.appendCustomEntry(CUSTOM_ENTRY_APPROVAL_CARD, { messageEntryId: msgEntryId, card: params.approvalCard });
  return { sessionFileAbs: sm.getSessionFile()!, turnCount: projectSessionEntriesToCanonical(sm.getBranch()).turnCount };
}

/** 启动崩溃恢复：检查 JSONL 尾部是否存在未配对 toolCall 并追加错误 toolResult 闭合 */
export function repairSessionJsonlOnStartup(absPath: string): { repaired: boolean; turnCount: number } {
  if (!absPath || !existsSync(absPath)) return { repaired: false, turnCount: 0 };
  const sm = SessionManager.open(absPath);
  const answeredIds = new Set<string>();
  const pendingCalls: ToolCall[] = [];
  for (const entry of sm.getBranch()) {
    if (entry.type !== 'message') continue;
    if (entry.message.role === 'assistant') {
      pendingCalls.length = 0;
      for (const b of entry.message.content) if (b.type === 'toolCall') pendingCalls.push(b);
    } else if (entry.message.role === 'toolResult') answeredIds.add(entry.message.toolCallId);
    else if (entry.message.role === 'user') pendingCalls.length = 0;
  }
  let repaired = false;
  for (const tc of pendingCalls) {
    if (answeredIds.has(tc.id)) continue;
    sm.appendMessage({
      role: 'toolResult', toolCallId: tc.id, toolName: tc.name,
      content: [{ type: 'text', text: '[系统恢复] 上一次服务中断导致该工具调用未收到结果。' }],
      isError: true, timestamp: Date.now(),
    });
    repaired = true;
  }
  return { repaired, turnCount: projectSessionEntriesToCanonical(sm.getBranch()).turnCount };
}

/** 将版本化 CanonicalTranscriptEnvelope 灌入任意 SessionManager（供冷迁移与测试水合共用） */
export function seedSessionManagerFromEnvelope(sm: SessionManager, envelope: CanonicalTranscriptEnvelope): void {
  const parsed = CanonicalTranscriptEnvelopeSchema.parse(envelope);
  let lastTs = 0;
  for (const turn of parsed.turns) {
    const rawTs = Date.parse(turn.createdAt) || Date.now();
    const ts = rawTs > lastTs ? rawTs : lastTs + 1;
    lastTs = ts;
    if (turn.role === 'user' || turn.role === 'checkpoint') {
      const texts = turn.parts.filter((p): p is Extract<CanonicalTurnContentPart, { kind: 'text' }> => p.kind === 'text').map((p) => ({ type: 'text' as const, text: p.text }));
      const attPart = turn.parts.find((p): p is Extract<CanonicalTurnContentPart, { kind: 'attachments' }> => p.kind === 'attachments');
      sm.appendMessage({ role: 'user', content: texts.length > 0 ? texts : [{ type: 'text', text: '' }], timestamp: ts } as UserMessage);
      if (attPart && attPart.items.length > 0) sm.appendCustomEntry(CUSTOM_ENTRY_TURN_ATTACHMENTS, { timestamp: ts, items: attPart.items.slice(0, 4) });
    } else if (turn.role === 'assistant') {
      const content: AssistantMessage['content'] = [];
      let card: BatchApprovalCard | undefined;
      for (const p of turn.parts) {
        if (p.kind === 'text') content.push({ type: 'text', text: p.text });
        else if (p.kind === 'thinking') content.push({ type: 'thinking', thinking: p.text });
        else if (p.kind === 'tool_call') content.push({ type: 'toolCall', id: p.toolCallId, name: p.toolName, arguments: p.args as ToolCall['arguments'] });
        else if (p.kind === 'approval_card') card = p.card;
      }
      const entryId = sm.appendMessage({
        role: 'assistant', content, api: 'openai-completions', provider: 'cutdesk-migrated',
        model: 'legacy-migrated', usage: ZERO_USAGE, stopReason: content.some((b) => b.type === 'toolCall') ? 'toolUse' : 'stop', timestamp: ts,
      });
      if (card) sm.appendCustomEntry(CUSTOM_ENTRY_APPROVAL_CARD, { messageEntryId: entryId, card });
    } else if (turn.role === 'tool_result') {
      for (const p of turn.parts) {
        if (p.kind !== 'tool_result') continue;
        const details = (sanitizeDetailsForStorage(p.details ?? {}) as Record<string, unknown>) ?? {};
        if (p.compactSummary) details['__compactSummary'] = p.compactSummary;
        if (p.mediaFileIds.length > 0) details['mediaFileIds'] = p.mediaFileIds;
        sm.appendMessage({
          role: 'toolResult', toolCallId: p.toolCallId, toolName: p.toolName,
          content: [{ type: 'text', text: p.text }], details: details as ToolResultMessage['details'], isError: p.isError, timestamp: ts,
        });
      }
    }
  }
}

/** 将老库 SQLite CanonicalTranscriptEnvelope 幂等迁移写入标准 Pi v3 JSONL（零 base64） */
export function migrateLegacyEnvelopeToJsonl(params: {
  cwd: string;
  sessionDir: string;
  sessionId: string;
  envelope: CanonicalTranscriptEnvelope;
}): { sessionFileAbs: string; turnCount: number } {
  const sm = SessionManager.create(params.cwd, params.sessionDir, { id: params.sessionId });
  seedSessionManagerFromEnvelope(sm, params.envelope);
  return { sessionFileAbs: sm.getSessionFile()!, turnCount: projectSessionEntriesToCanonical(sm.getBranch()).turnCount };
}
