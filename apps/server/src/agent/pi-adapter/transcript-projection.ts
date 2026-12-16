import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Message } from '@earendil-works/pi-ai';

const LARGE_TEXT_AGING_THRESHOLD = 1500;
const DEFAULT_IMAGE_TTL_TURNS = 3;
const AGED_USER_IMAGE_NOTICE = '[历史参考图已自动老化，原 mediaFileId 见上文记录]';
const WORKSPACE_DELTA_BLOCK_RE = /<workspace_delta seq="(\d+)">([\s\S]*?)<\/workspace_delta>/g;
const PRESERVED_DELTA_LINE_RE = /^(?:-\s*)?\[(model_route|memory_sync)\]/;

/**
 * 确定性折叠历史 <workspace_delta> 瞬时高噪行（严禁触碰 <workspace_baseline>）：
 * - 永久保留 [model_route] 与 [memory_sync] 状态跃迁行；
 * - 剥离 [surface_selection]/[dirty_draft]/[batch]/[client_error]/[continuity]/[checklist]；
 * - 若全部为瞬时态行，折叠为固定单行 <workspace_delta seq="N" compacted="true"/>。
 */
export function compactAgedWorkspaceDeltaText(text: string, keepSurface = false): string {
  if (!text.includes('<workspace_delta ')) return text;
  return text.replace(WORKSPACE_DELTA_BLOCK_RE, (_full, seq: string, body: string) => {
    const keptLines = body
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => PRESERVED_DELTA_LINE_RE.test(line) || (keepSurface && line.startsWith('- [surface_selection]')));
    if (keptLines.length === 0) {
      return `<workspace_delta seq="${seq}" compacted="true"/>`;
    }
    return `<workspace_delta seq="${seq}">\n${keptLines.join('\n')}\n</workspace_delta>`;
  });
}

/**
 * Pi convertToLlm 投影层：3 轮不可变摘要老化降级（3-Turn TTL Aging）。
 * - 距当前最新 User Turn ≤ 3 轮：保留高清 ImageContent、完整 <workspace_delta> 与大块只读文本；
 * - 超过 3 轮：
 *   - `user` 消息折叠瞬时 <workspace_delta>（保留最新页面、[model_route]/[memory_sync] 与 <workspace_baseline>），
 *     并移除 `image` 块追加紧凑老化提示；
 *   - `toolResult` 一次性投影为工具落库时固化的不可变 compactSummary（≤ 150 字），
 *     绝不修改原始消息与 UI 历史记录。
 */
export function projectMessagesForLlm(
  messages: readonly AgentMessage[],
  ttlTurns = DEFAULT_IMAGE_TTL_TURNS,
): Message[] {
  const messageTurnNumbers: number[] = [];
  let currentTurn = 0;
  let latestSurfaceTurn = 0;
  for (const msg of messages) {
    if (msg.role === 'user') {
      currentTurn += 1;
      // 页面不变时没有新脉冲，保留最后一次视图切换，避免只剩初始项目基线。
      const hasSurface = (text: string) => text.includes('<workspace_delta ') && text.includes('- [surface_selection]');
      if (typeof msg.content === 'string' ? hasSurface(msg.content) : msg.content.some(b => b.type === 'text' && hasSurface(b.text))) {
        latestSurfaceTurn = currentTurn;
      }
    }
    messageTurnNumbers.push(currentTurn);
  }

  const latestTurn = currentTurn;
  const projected: Message[] = [];

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (
      msg.role !== 'system' &&
      msg.role !== 'user' &&
      msg.role !== 'assistant' &&
      msg.role !== 'toolResult'
    ) {
      continue;
    }

    const msgTurn = messageTurnNumbers[i] ?? latestTurn;
    const turnAge = latestTurn - msgTurn;

    if (msg.role === 'user') {
      if (turnAge > ttlTurns) {
        if (typeof msg.content === 'string') {
          const compacted = compactAgedWorkspaceDeltaText(msg.content, msgTurn === latestSurfaceTurn);
          projected.push(compacted === msg.content ? msg : { ...msg, content: compacted });
          continue;
        }
        if (Array.isArray(msg.content)) {
          const hasImage = msg.content.some((b) => b.type === 'image');
          let textChanged = false;
          const nextBlocks = msg.content
            .filter((b) => b.type !== 'image')
            .map((b) => {
              if (b.type !== 'text') return b;
              const compacted = compactAgedWorkspaceDeltaText(b.text, msgTurn === latestSurfaceTurn);
              if (compacted === b.text) return b;
              textChanged = true;
              return { ...b, text: compacted };
            });
          if (hasImage) {
            projected.push({
              ...msg,
              content: [...nextBlocks, { type: 'text', text: AGED_USER_IMAGE_NOTICE }],
            });
            continue;
          }
          if (textChanged) {
            projected.push({ ...msg, content: nextBlocks });
            continue;
          }
        }
      }
      projected.push(msg);
      continue;
    }

    if (msg.role !== 'toolResult') {
      projected.push(msg);
      continue;
    }

    if (turnAge <= ttlTurns) {
      projected.push(msg);
      continue;
    }

    const hasImage = msg.content.some((b) => b.type === 'image');
    const textLength = msg.content.reduce(
      (sum, b) => sum + (b.type === 'text' ? b.text.length : 0),
      0,
    );
    if (!hasImage && textLength <= LARGE_TEXT_AGING_THRESHOLD) {
      projected.push(msg);
      continue;
    }

    const details = (msg.details ?? {}) as Record<string, unknown>;
    const fixedSummary =
      typeof details['__compactSummary'] === 'string' && details['__compactSummary'].trim().length > 0
        ? details['__compactSummary'].trim()
        : `[已老化工具摘要] ${msg.toolName} 执行已完成（原多模态/长输出已归档至历史记录）。`;

    projected.push({
      ...msg,
      content: [{ type: 'text', text: fixedSummary }],
    });
  }

  return projected;
}

/**
 * 截取最近安全尾部消息供断点压缩后保持连贯：
 * - 多轮会话保留最近 keepRecentTurns 轮 user 消息；
 * - 单轮长工具链（user 轮数不足）按最后 1 组完整 assistant+toolResult[] 边界裁剪旧工具跳，防压不下去与孤儿 toolResult。
 */
export function extractRecentNonSystemTail(
  messages: readonly AgentMessage[],
  keepRecentTurns: number,
): AgentMessage[] {
  const nonSystem = messages.filter((m) => m.role !== 'system');
  const userIndices: number[] = [];
  for (let i = 0; i < nonSystem.length; i += 1) {
    if (nonSystem[i]!.role === 'user') userIndices.push(i);
  }
  if (userIndices.length > keepRecentTurns) {
    return nonSystem.slice(userIndices[userIndices.length - keepRecentTurns]!);
  }

  const assistantIndices: number[] = [];
  for (let i = 0; i < nonSystem.length; i += 1) {
    if (nonSystem[i]!.role === 'assistant') assistantIndices.push(i);
  }
  if (assistantIndices.length >= 1) {
    return nonSystem.slice(assistantIndices[assistantIndices.length - 1]!);
  }
  return nonSystem;
}
