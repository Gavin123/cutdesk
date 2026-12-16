import type { DirectorAttachmentRef } from '@cutdesk/shared';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { hasActiveWorkspaceBaseline } from './context-lifecycle.js';
import { CUSTOM_ENTRY_TURN_ATTACHMENTS } from './session-jsonl-view.js';
import { compactAgedWorkspaceDeltaText } from './transcript-projection.js';

const MAX_HYDRATED_IMAGES_PER_TURN = 4;
const LARGE_TEXT_AGING_THRESHOLD = 1500;
const AGED_USER_IMAGE_NOTICE = '[历史参考图已自动老化，原 mediaFileId 见上文记录]';

export function extractUserMessagePlainText(
  content: string | ReadonlyArray<TextContent | ImageContent>,
): string {
  if (typeof content === 'string') return content;
  return content.filter((b): b is TextContent => b.type === 'text').map((b) => b.text).join('\n');
}

function appendHydratedImages(
  target: Array<TextContent | ImageContent>,
  mediaFileIds: readonly string[],
  resolveMediaBase64: (mediaFileId: string) => { data: string; mimeType: string } | null,
): void {
  const seen = new Set<string>();
  let count = target.filter((b) => b.type === 'image').length;
  for (const id of mediaFileIds) {
    if (count >= MAX_HYDRATED_IMAGES_PER_TURN) return;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const loaded = resolveMediaBase64(id);
    if (loaded) {
      target.push({ type: 'image', data: loaded.data, mimeType: loaded.mimeType });
      count += 1;
    }
  }
}

function collectAttachmentsIndex(entries: readonly SessionEntry[]): {
  byTsAndText: Map<string, DirectorAttachmentRef[]>;
  legacyByTs: Map<number, DirectorAttachmentRef[]>;
} {
  const byTsAndText = new Map<string, DirectorAttachmentRef[]>();
  const legacyByTs = new Map<number, DirectorAttachmentRef[]>();
  for (const entry of entries) {
    if (entry.type === 'custom' && entry.customType === CUSTOM_ENTRY_TURN_ATTACHMENTS && entry.data && typeof entry.data === 'object') {
      const data = entry.data as Record<string, unknown>;
      if (typeof data['timestamp'] === 'number' && Array.isArray(data['items'])) {
        const items = (data['items'] as DirectorAttachmentRef[]).slice(0, MAX_HYDRATED_IMAGES_PER_TURN);
        if (typeof data['text'] === 'string') byTsAndText.set(`${data['timestamp']}::${data['text']}`, items);
        else legacyByTs.set(data['timestamp'], items);
      }
    }
  }
  return { byTsAndText, legacyByTs };
}

/** 构造发往 LLM 的临时上下文投影（零失忆基线重建 + 3 轮图片双向水合 + 超 3 轮老化释放内存） */
export function buildProjectedLlmContextMessages(params: {
  messages: readonly AgentMessage[];
  branchEntries: readonly SessionEntry[];
  imageTtlTurns: number;
  pulseByUserTs: Map<number, string | null>;
  volatileUserImagesByTs: Map<number, ImageContent[]>;
  volatileToolContentByCallId: Map<string, Array<TextContent | ImageContent>>;
  computeWorkspacePulseXml?: (opts?: { forceBaseline?: boolean }) => string | null;
  resolveMediaBase64?: (mediaFileId: string) => { data: string; mimeType: string } | null;
}): AgentMessage[] {
  const { messages, imageTtlTurns, pulseByUserTs, volatileUserImagesByTs, volatileToolContentByCallId } = params;
  const attachmentsIdx = collectAttachmentsIndex(params.branchEntries);
  const findAttachments = (ts: number, text: string): DirectorAttachmentRef[] | undefined =>
    attachmentsIdx.byTsAndText.get(`${ts}::${text}`) ?? attachmentsIdx.legacyByTs.get(ts);

  const turnNumbers: number[] = [];
  let currentTurn = 0;
  let latestUserIdx = -1;
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]!.role === 'user') {
      currentTurn += 1;
      latestUserIdx = i;
    }
    turnNumbers.push(currentTurn);
  }
  const latestTurn = currentTurn;

  // 队尾为新 user 消息时计算一次脉冲并冻结；若重载/重启导致上下文缺失 baseline，强制重建完整基线防变瞎
  if (latestUserIdx === messages.length - 1 && params.computeWorkspacePulseXml) {
    const latestUser = messages[latestUserIdx]!;
    if (latestUser.role === 'user' && !pulseByUserTs.has(latestUser.timestamp)) {
      const needBaseline = !hasActiveWorkspaceBaseline(messages, pulseByUserTs);
      pulseByUserTs.set(
        latestUser.timestamp,
        params.computeWorkspacePulseXml(needBaseline ? { forceBaseline: true } : undefined),
      );
    }
  }

  let latestSurfaceTurn = 0;
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]!;
    if (m.role !== 'user') continue;
    const pulseXml = pulseByUserTs.get(m.timestamp) ?? '';
    const combined = `${extractUserMessagePlainText(m.content)}\n${pulseXml}`;
    if (combined.includes('<workspace_delta ') && combined.includes('- [surface_selection]')) {
      latestSurfaceTurn = turnNumbers[i]!;
    }
  }

  const activeUserTs = new Set<number>();
  const activeToolCallIds = new Set<string>();
  const projected: AgentMessage[] = [];

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    const turnNum = turnNumbers[i] ?? latestTurn;
    const turnAge = latestTurn - turnNum;

    if (msg.role === 'user') {
      activeUserTs.add(msg.timestamp);
      const pulseXml = pulseByUserTs.get(msg.timestamp) ?? null;
      const baseBlocks: Array<TextContent | ImageContent> =
        typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : [...msg.content];
      if (pulseXml && pulseXml.trim().length > 0) {
        const alreadyHas = baseBlocks.some((b) => b.type === 'text' && b.text.includes(pulseXml.trim()));
        if (!alreadyHas) baseBlocks.push({ type: 'text', text: pulseXml.trim() });
      }

      const msgPlainText = extractUserMessagePlainText(msg.content);
      if (turnAge <= imageTtlTurns) {
        const memImages = volatileUserImagesByTs.get(msg.timestamp);
        if (memImages && memImages.length > 0) {
          for (const img of memImages) {
            if (baseBlocks.filter((b) => b.type === 'image').length < MAX_HYDRATED_IMAGES_PER_TURN) baseBlocks.push(img);
          }
        } else if (params.resolveMediaBase64) {
          const atts = findAttachments(msg.timestamp, msgPlainText);
          if (atts && atts.length > 0) {
            const ids = atts.map((a) => a.mediaFileId).filter((id): id is string => typeof id === 'string' && id.length > 0);
            appendHydratedImages(baseBlocks, ids, params.resolveMediaBase64);
          }
        }
        projected.push({ ...msg, content: baseBlocks });
      } else {
        const hadMedia = baseBlocks.some((b) => b.type === 'image') ||
          volatileUserImagesByTs.has(msg.timestamp) ||
          Boolean(findAttachments(msg.timestamp, msgPlainText));
        volatileUserImagesByTs.delete(msg.timestamp);
        const keepSurface = turnNum === latestSurfaceTurn;
        const agedBlocks: Array<TextContent | ImageContent> = baseBlocks
          .filter((b): b is TextContent => b.type === 'text')
          .map((b) => ({ type: 'text', text: compactAgedWorkspaceDeltaText(b.text, keepSurface) }));
        if (hadMedia) agedBlocks.push({ type: 'text', text: AGED_USER_IMAGE_NOTICE });
        projected.push({ ...msg, content: agedBlocks });
      }
      continue;
    }

    if (msg.role === 'toolResult') {
      activeToolCallIds.add(msg.toolCallId);
      const details = (msg.details ?? {}) as Record<string, unknown>;
      if (turnAge <= imageTtlTurns) {
        const memContent = volatileToolContentByCallId.get(msg.toolCallId);
        if (memContent) { projected.push({ ...msg, content: memContent }); continue; }
        const mediaIds = Array.isArray(details['mediaFileIds'])
          ? details['mediaFileIds'].filter((id): id is string => typeof id === 'string')
          : [];
        if (mediaIds.length > 0 && params.resolveMediaBase64) {
          const hydrated: Array<TextContent | ImageContent> = [...msg.content];
          appendHydratedImages(hydrated, mediaIds, params.resolveMediaBase64);
          projected.push({ ...msg, content: hydrated });
          continue;
        }
        projected.push(msg);
        continue;
      }

      const memContent = volatileToolContentByCallId.get(msg.toolCallId);
      const activeContent = memContent ?? msg.content;
      const hasImage = activeContent.some((b) => b.type === 'image') ||
        (Array.isArray(details['mediaFileIds']) && details['mediaFileIds'].length > 0);
      const textLen = activeContent.reduce((s, b) => s + (b.type === 'text' ? b.text.length : 0), 0);
      volatileToolContentByCallId.delete(msg.toolCallId);
      if (!hasImage && textLen <= LARGE_TEXT_AGING_THRESHOLD) { projected.push(msg); continue; }
      const fixedSummary = typeof details['__compactSummary'] === 'string' && details['__compactSummary'].trim().length > 0
        ? details['__compactSummary'].trim()
        : `[已老化工具摘要] ${msg.toolName} 执行已完成（原多模态/长输出已归档至历史记录）。`;
      projected.push({ ...msg, content: [{ type: 'text', text: fixedSummary }] });
      continue;
    }

    projected.push(msg);
  }

  for (const ts of volatileUserImagesByTs.keys()) if (!activeUserTs.has(ts)) volatileUserImagesByTs.delete(ts);
  for (const id of volatileToolContentByCallId.keys()) if (!activeToolCallIds.has(id)) volatileToolContentByCallId.delete(id);
  for (const ts of pulseByUserTs.keys()) if (!activeUserTs.has(ts)) pulseByUserTs.delete(ts);

  return projected;
}
