import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  DirectorNextActionSchema,
  DirectorQuestionCardSchema,
  type BatchApprovalCard,
  type CanonicalTranscriptEnvelope,
  type CanonicalTurnContentPart,
  type CanonicalTurnRecord,
  type DirectorAttachmentRef,
  type DirectorNextAction,
  type DirectorQuestionCard,
  type DirectorRichMediaItem,
} from '@cutdesk/shared';
import type { TextContent } from '@earendil-works/pi-ai';
import { CURRENT_SESSION_VERSION, SessionManager, type SessionEntry } from '@earendil-works/pi-coding-agent';
import { CUTDESK_ENTITY_ID_REGEX } from '../context-compactor.js';
import { dedupeRichMediaItems, extractRichMediaFromToolPayload } from '../rich-media-helper.js';
import type { PlainHistoryEntry } from './session-port.js';

export const CUSTOM_ENTRY_TURN_ATTACHMENTS = 'cutdesk:turn_attachments';
export const CUSTOM_ENTRY_TOOL_ARTIFACTS = 'cutdesk:tool_artifacts';
export const CUSTOM_ENTRY_APPROVAL_CARD = 'cutdesk:approval_card';

const DATA_URI_BASE64_RE = /^data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,/i;
const RAW_BASE64_RE = /^[A-Za-z0-9+/=_-]+$/;
const CHECKPOINT_PREFIX = '[会话阶段检查点摘要]';

interface StoredToolArtifact {
  compactSummary?: string;
  mediaFileIds?: string[];
  richMedia?: DirectorRichMediaItem[];
  questionCard?: DirectorQuestionCard;
  nextActions?: DirectorNextAction[];
}

/** 判断字符串是否为 base64 / data URI 载荷，严禁落盘 JSONL / SQLite */
export function isLargeBase64String(value: string): boolean {
  return DATA_URI_BASE64_RE.test(value) || (value.length >= 256 && RAW_BASE64_RE.test(value));
}

/** 递归剔除工具 details 中的超长 base64 / data URI 字段，确保落盘零 base64 泄漏 */
export function sanitizeDetailsForStorage(value: unknown): unknown {
  if (typeof value === 'string') return isLargeBase64String(value) ? undefined : value;
  if (Array.isArray(value)) return value.map(sanitizeDetailsForStorage).filter((item) => item !== undefined);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const next = sanitizeDetailsForStorage(v);
      if (next !== undefined) out[k] = next;
    }
    return out;
  }
  return value;
}

/** 从工具执行 details 安全抽取 questionCard 与 nextActions */
export function extractInteractiveArtifacts(details: Record<string, unknown>): {
  questionCard?: DirectorQuestionCard;
  nextActions?: DirectorNextAction[];
} {
  let questionCard: DirectorQuestionCard | undefined;
  if (details['questionCard'] !== undefined) {
    const parsed = DirectorQuestionCardSchema.safeParse(details['questionCard']);
    if (parsed.success) questionCard = parsed.data;
  }
  let nextActions: DirectorNextAction[] | undefined;
  if (Array.isArray(details['nextActions'])) {
    const valid: DirectorNextAction[] = [];
    for (const raw of details['nextActions']) {
      const parsed = DirectorNextActionSchema.safeParse(raw);
      if (parsed.success && valid.length < 4) valid.push(parsed.data);
    }
    if (valid.length > 0) nextActions = valid;
  }
  return { questionCard, nextActions };
}

/** 计算符合 Pi SessionManager 命名规则的 JSONL 绝对路径（延迟落盘，不写空文件） */
export function createSessionJsonlFile(params: {
  cwd: string;
  sessionDir: string;
  sessionId: string;
}): { sessionFileAbs: string } {
  const sm = SessionManager.create(params.cwd, params.sessionDir, { id: params.sessionId });
  const sessionFileAbs = sm.getSessionFile();
  if (!sessionFileAbs) throw new Error(`无法为会话 "${params.sessionId}" 生成持久化 JSONL 文件路径。`);
  return { sessionFileAbs };
}

/** 打开已有 JSONL 或按指定路径原子初始化标准 v3 Header 后经公开 SessionManager.open 加载（零私有属性强改） */
export function openOrCreateSessionManager(params: {
  cwd: string;
  sessionDir?: string;
  sessionFilePath?: string;
  sessionId: string;
  inMemory?: boolean;
}): SessionManager {
  if (params.inMemory) return SessionManager.inMemory(params.cwd, { id: params.sessionId });
  const targetDir = params.sessionDir ?? (params.sessionFilePath ? dirname(params.sessionFilePath) : undefined);
  if (params.sessionFilePath) {
    if (!existsSync(params.sessionFilePath)) {
      mkdirSync(dirname(params.sessionFilePath), { recursive: true });
      const headerLine = `${JSON.stringify({
        type: 'session',
        version: CURRENT_SESSION_VERSION,
        id: params.sessionId,
        timestamp: new Date().toISOString(),
        cwd: params.cwd,
      })}\n`;
      try {
        writeFileSync(params.sessionFilePath, headerLine, { encoding: 'utf8', flag: 'wx' });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
    }
    return SessionManager.open(params.sessionFilePath, targetDir, params.cwd);
  }
  return SessionManager.create(params.cwd, targetDir, { id: params.sessionId });
}

/** 与 Pi SessionManager.buildContextEntries 严格同构：抽取最新压缩点及其有效上下文条目序列 */
export function resolveCompactionAwareEntries(entries: readonly SessionEntry[]): {
  latestCompaction: Extract<SessionEntry, { type: 'compaction' }> | null;
  activeEntries: SessionEntry[];
} {
  let compactionIdx = -1;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i]!.type === 'compaction') {
      compactionIdx = i;
      break;
    }
  }
  if (compactionIdx < 0) {
    return { latestCompaction: null, activeEntries: [...entries] };
  }
  const latestCompaction = entries[compactionIdx] as Extract<SessionEntry, { type: 'compaction' }>;
  const activeEntries: SessionEntry[] = [latestCompaction];
  let foundFirstKept = false;
  for (let i = 0; i < compactionIdx; i += 1) {
    const entry = entries[i]!;
    if (entry.id === latestCompaction.firstKeptEntryId) foundFirstKept = true;
    if (foundFirstKept && entry.type !== 'compaction' && !(entry.type === 'message' && entry.message.role === 'system')) {
      activeEntries.push(entry);
    }
  }
  for (let i = compactionIdx + 1; i < entries.length; i += 1) {
    activeEntries.push(entries[i]!);
  }
  return { latestCompaction, activeEntries };
}

/** 收集被 context_edit 明确删除的条目 ID（例如超限恢复中被撤回的失败 assistant 帧） */
export function collectOmittedEntryIds(entries: readonly SessionEntry[]): Set<string> {
  const omitted = new Set<string>();
  for (const entry of entries) {
    if (entry.type === 'context_edit') {
      if (entry.replacement === null) omitted.add(entry.targetId);
      else omitted.delete(entry.targetId);
    }
  }
  return omitted;
}

/** 在短历史/单轮多跳触发阈值或超限时计算安全截断点条目 ID（绝不在 toolResult 上切割，保留上轮 summary 与全量实体 ID） */
export function findCutEntryIdForFallbackCompaction(
  entries: readonly SessionEntry[],
  keepRecentTurns: number,
): { firstKeptEntryId: string; olderPlain: PlainHistoryEntry[]; previousSummary?: string; allEntityIds: string[] } | null {
  const omitted = collectOmittedEntryIds(entries);
  let lastCompactionIdx = -1;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i]!.type === 'compaction') {
      lastCompactionIdx = i;
      break;
    }
  }
  let startIdx = 0;
  let previousSummary: string | undefined;
  if (lastCompactionIdx >= 0) {
    const prevCompaction = entries[lastCompactionIdx] as Extract<SessionEntry, { type: 'compaction' }>;
    previousSummary = prevCompaction.summary;
    const found = entries.findIndex((e) => e.id === prevCompaction.firstKeptEntryId);
    startIdx = found >= 0 ? found : lastCompactionIdx + 1;
  }

  const userIndices: number[] = [];
  const assistantIndices: number[] = [];
  for (let i = startIdx; i < entries.length; i += 1) {
    const e = entries[i]!;
    if (e.type !== 'message' || omitted.has(e.id)) continue;
    if (e.message.role === 'user') userIndices.push(i);
    else if (e.message.role === 'assistant') assistantIndices.push(i);
  }

  let cutIdx = -1;
  if (userIndices.length > 1) {
    const keep = Math.max(1, Math.min(keepRecentTurns, userIndices.length - 1));
    cutIdx = userIndices[userIndices.length - keep]!;
  } else if (assistantIndices.length > 0) {
    const lastAsst = assistantIndices[assistantIndices.length - 1]!;
    if (lastAsst > startIdx) cutIdx = lastAsst;
  }
  if (cutIdx < 0) return null;

  const firstKeptEntryId = entries[cutIdx]!.id;
  const olderPlain: PlainHistoryEntry[] = [];
  const entityIds = new Set<string>();
  for (let i = startIdx; i < cutIdx; i += 1) {
    const e = entries[i]!;
    if (e.type !== 'message' || omitted.has(e.id)) continue;
    const msg = e.message;
    if (msg.role === 'user') {
      const text = typeof msg.content === 'string'
        ? msg.content
        : msg.content.filter((b): b is TextContent => b.type === 'text').map((b) => b.text).join('\n');
      for (const m of text.matchAll(CUTDESK_ENTITY_ID_REGEX)) entityIds.add(m[0]);
      if (text.trim()) olderPlain.push({ role: 'user', text: text.slice(0, 800) });
    } else if (msg.role === 'assistant') {
      const text = msg.content.filter((b): b is TextContent => b.type === 'text').map((b) => b.text).join('\n');
      for (const m of text.matchAll(CUTDESK_ENTITY_ID_REGEX)) entityIds.add(m[0]);
      for (const b of msg.content) {
        if (b.type === 'toolCall') {
          for (const m of JSON.stringify(b.arguments).matchAll(CUTDESK_ENTITY_ID_REGEX)) entityIds.add(m[0]);
        }
      }
      if (text.trim()) olderPlain.push({ role: 'assistant', text: text.slice(0, 800) });
    } else if (msg.role === 'toolResult') {
      const text = msg.content.filter((b): b is TextContent => b.type === 'text').map((b) => b.text).join('\n');
      for (const m of text.matchAll(CUTDESK_ENTITY_ID_REGEX)) entityIds.add(m[0]);
      if (text.trim()) olderPlain.push({ role: `tool:${msg.toolName}`, text: text.slice(0, 400) });
    }
  }
  return { firstKeptEntryId, olderPlain, previousSummary, allEntityIds: Array.from(entityIds) };
}

function indexCustomMetadata(entries: readonly SessionEntry[]) {
  const attachmentsByTsAndText = new Map<string, DirectorAttachmentRef[]>();
  const legacyAttachmentsByTs = new Map<number, DirectorAttachmentRef[]>();
  const approvalCardByMsgId = new Map<string, BatchApprovalCard>();
  const artifactsByToolCallId = new Map<string, StoredToolArtifact>();
  for (const entry of entries) {
    if (entry.type !== 'custom' || !entry.data || typeof entry.data !== 'object') continue;
    const d = entry.data as Record<string, unknown>;
    if (entry.customType === CUSTOM_ENTRY_TURN_ATTACHMENTS && typeof d['timestamp'] === 'number' && Array.isArray(d['items']) && d['items'].length > 0) {
      const items = (d['items'] as DirectorAttachmentRef[]).slice(0, 4);
      if (typeof d['text'] === 'string') attachmentsByTsAndText.set(`${d['timestamp']}::${d['text']}`, items);
      else legacyAttachmentsByTs.set(d['timestamp'], items);
    } else if (entry.customType === CUSTOM_ENTRY_APPROVAL_CARD && typeof d['messageEntryId'] === 'string' && d['card']) {
      approvalCardByMsgId.set(d['messageEntryId'], d['card'] as BatchApprovalCard);
    } else if (entry.customType === CUSTOM_ENTRY_TOOL_ARTIFACTS && typeof d['toolCallId'] === 'string') {
      artifactsByToolCallId.set(d['toolCallId'], d as StoredToolArtifact);
    }
  }
  return { attachmentsByTsAndText, legacyAttachmentsByTs, approvalCardByMsgId, artifactsByToolCallId };
}

/** 将 Pi SessionManager 活动分支条目单向投影为版本化 CanonicalTranscriptEnvelope（仅含最新压缩点及之后有效轮次） */
export function projectSessionEntriesToCanonical(entries: readonly SessionEntry[]): {
  envelope: CanonicalTranscriptEnvelope;
  turnCount: number;
  entryIdByTurnIndex: string[];
} {
  const { attachmentsByTsAndText, legacyAttachmentsByTs, approvalCardByMsgId, artifactsByToolCallId } = indexCustomMetadata(entries);
  const { latestCompaction, activeEntries } = resolveCompactionAwareEntries(entries);
  const omittedIds = collectOmittedEntryIds(activeEntries);
  const turns: CanonicalTurnRecord[] = [];
  const entryIdByTurnIndex: string[] = [];
  let pendingRichMedia: DirectorRichMediaItem[] = [];
  let pendingQuestionCards: DirectorQuestionCard[] = [];
  let pendingNextActions: DirectorNextAction[] = [];

  const drainPending = (): CanonicalTurnContentPart[] => {
    const out: CanonicalTurnContentPart[] = [];
    if (pendingRichMedia.length > 0) {
      out.push({ kind: 'rich_media', items: dedupeRichMediaItems(pendingRichMedia) });
      pendingRichMedia = [];
    }
    for (const card of pendingQuestionCards) out.push({ kind: 'question_card', card });
    pendingQuestionCards = [];
    if (pendingNextActions.length > 0) {
      out.push({ kind: 'next_actions', actions: pendingNextActions.slice(0, 4) });
      pendingNextActions = [];
    }
    return out;
  };

  const flushToLastAssistant = () => {
    const extra = drainPending();
    if (extra.length === 0) return;
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      if (turns[i]!.role === 'assistant') {
        turns[i] = { ...turns[i]!, parts: [...turns[i]!.parts, ...extra] };
        return;
      }
    }
  };

  const pushTurn = (entryId: string, role: CanonicalTurnRecord['role'], parts: CanonicalTurnContentPart[], createdAt: string) => {
    turns.push({ turnId: `trn_${turns.length}`, turnIndex: turns.length, role, parts, createdAt });
    entryIdByTurnIndex.push(entryId);
  };

  if (latestCompaction) {
    pushTurn(
      latestCompaction.id,
      'checkpoint',
      [{ kind: 'text', text: `${CHECKPOINT_PREFIX}\n${latestCompaction.summary}` }],
      latestCompaction.timestamp,
    );
  }

  for (const entry of activeEntries) {
    if (entry.type !== 'message' || entry.message.role === 'system' || omittedIds.has(entry.id)) continue;
    const msg = entry.message;
    const createdAt = entry.timestamp || new Date(msg.timestamp || Date.now()).toISOString();

    if (msg.role === 'user') {
      flushToLastAssistant();
      const texts = typeof msg.content === 'string'
        ? [msg.content]
        : msg.content.filter((b): b is TextContent => b.type === 'text').map((b) => b.text);
      const parts: CanonicalTurnContentPart[] = texts.map((text) => ({ kind: 'text', text }));
      const fullText = texts.join('\n');
      const atts = attachmentsByTsAndText.get(`${msg.timestamp}::${fullText}`) ?? legacyAttachmentsByTs.get(msg.timestamp);
      if (atts && atts.length > 0) parts.push({ kind: 'attachments', items: atts });
      const role = fullText.trimStart().startsWith(CHECKPOINT_PREFIX) ? 'checkpoint' : 'user';
      pushTurn(entry.id, role, parts, createdAt);
    } else if (msg.role === 'assistant') {
      const parts: CanonicalTurnContentPart[] = [];
      let hasToolCall = false;
      for (const b of msg.content) {
        if (b.type === 'text' && b.text) parts.push({ kind: 'text', text: b.text });
        else if (b.type === 'thinking' && b.thinking) parts.push({ kind: 'thinking', text: b.thinking });
        else if (b.type === 'toolCall') {
          hasToolCall = true;
          parts.push({ kind: 'tool_call', toolCallId: b.id, toolName: b.name, args: b.arguments as Record<string, unknown> });
        }
      }
      const card = approvalCardByMsgId.get(entry.id);
      if (card) parts.push({ kind: 'approval_card', card });
      if (!hasToolCall) parts.push(...drainPending());
      pushTurn(entry.id, 'assistant', parts, createdAt);
    } else if (msg.role === 'toolResult') {
      const textParts = msg.content.filter((b): b is TextContent => b.type === 'text').map((b) => b.text);
      const rawDetails = (msg.details ?? {}) as Record<string, unknown>;
      const art = artifactsByToolCallId.get(msg.toolCallId);
      const compactSummary = art?.compactSummary ?? (typeof rawDetails['__compactSummary'] === 'string' ? rawDetails['__compactSummary'] : undefined);
      const persistedText = typeof rawDetails['__persistText'] === 'string' ? rawDetails['__persistText'] : textParts.join('\n');
      const mediaFileIds = art?.mediaFileIds ?? (Array.isArray(rawDetails['mediaFileIds'])
        ? rawDetails['mediaFileIds'].filter((id): id is string => typeof id === 'string') : []);
      const richMedia = msg.isError ? [] : (art?.richMedia ?? extractRichMediaFromToolPayload(rawDetails, textParts));
      if (richMedia.length > 0) pendingRichMedia.push(...richMedia);
      if (!msg.isError) {
        const interactive = extractInteractiveArtifacts(rawDetails);
        const qCard = art?.questionCard ?? interactive.questionCard;
        const nActions = art?.nextActions ?? interactive.nextActions;
        if (qCard) pendingQuestionCards.push(qCard);
        if (nActions && nActions.length > 0) pendingNextActions = nActions;
      }
      const cleanDetails: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rawDetails)) {
        if (k.startsWith('__')) continue;
        const sanitized = sanitizeDetailsForStorage(v);
        if (sanitized !== undefined) cleanDetails[k] = sanitized;
      }
      if (richMedia.length > 0 && !cleanDetails['richMedia']) cleanDetails['richMedia'] = richMedia;
      pushTurn(entry.id, 'tool_result', [{
        kind: 'tool_result', toolCallId: msg.toolCallId, toolName: msg.toolName, isError: msg.isError,
        text: persistedText, mediaFileIds,
        ...(compactSummary ? { compactSummary } : {}),
        ...(Object.keys(cleanDetails).length > 0 ? { details: cleanDetails } : {}),
      }], createdAt);
    }
  }

  flushToLastAssistant();
  return { envelope: { schemaVersion: 1, turns }, turnCount: turns.length, entryIdByTurnIndex };
}

/** 从磁盘 JSONL 文件读取并单向投影为 CanonicalTranscriptEnvelope */
export function projectSessionFileToCanonical(absPath: string): { envelope: CanonicalTranscriptEnvelope; turnCount: number } {
  if (!absPath || !existsSync(absPath)) return { envelope: { schemaVersion: 1, turns: [] }, turnCount: 0 };
  const sm = SessionManager.open(absPath);
  const { envelope, turnCount } = projectSessionEntriesToCanonical(sm.getBranch());
  return { envelope, turnCount };
}

export {
  appendBatchAssistantToJsonl,
  forkSessionJsonl,
  migrateLegacyEnvelopeToJsonl,
  repairSessionJsonlOnStartup,
  seedSessionManagerFromEnvelope,
} from './session-jsonl-ops.js';
