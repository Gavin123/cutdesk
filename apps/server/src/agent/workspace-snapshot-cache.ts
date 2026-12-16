import type {
  ClientWorkspaceSnapshotUpsert,
  DirectorScope,
  WorkspaceViralSnapshot,
  WorkspaceWriterSnapshot,
} from '@cutdesk/shared';

const DEFAULT_SNAPSHOT_TTL_MS = 10 * 60_000;
const SCENE_HEADER_RE = /^(?:#{1,3}\s+.+|第\s*[0-9一二三四五六七八九十百千]+\s*[场幕集回].*|场次\s*[0-9一二三四五六七八九十]+.*|(?:INT|EXT|INT\.\/EXT)\.\s+.+)$/i;

export interface ScriptOutlineEntry {
  index: number;
  heading: string;
  startOffset: number;
  endOffset: number;
  charCount: number;
  previewFirstLine: string;
}

export interface StoredWorkspaceSnapshotEntry {
  clientInstanceId: string;
  workspaceId: string;
  scope: DirectorScope;
  writer: WorkspaceWriterSnapshot | null;
  viral: WorkspaceViralSnapshot | null;
  updatedAtMs: number;
}

function sameScope(a: DirectorScope, b: DirectorScope): boolean {
  return a.scope === b.scope && a.projectId === b.projectId;
}

/** 从剧本正文提取场次/章节大纲索引（若无标准场次头则按约 2000 字自然段分块，不截断半行） */
export function buildScriptOutlineIndex(scriptText: string, fallbackChunkChars = 2000): ScriptOutlineEntry[] {
  const total = scriptText.length;
  if (total === 0) return [];

  const lines = scriptText.split('\n');
  const headerMatches: Array<{ heading: string; offset: number }> = [];
  let cursor = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed && SCENE_HEADER_RE.test(trimmed)) {
      headerMatches.push({ heading: trimmed.slice(0, 64), offset: cursor });
    }
    cursor += line.length + 1;
  }

  if (headerMatches.length >= 2) {
    const entries: ScriptOutlineEntry[] = [];
    if (headerMatches[0]!.offset > 0) {
      const slice = scriptText.slice(0, headerMatches[0]!.offset);
      entries.push({
        index: 1,
        heading: '开篇前置内容',
        startOffset: 0,
        endOffset: headerMatches[0]!.offset,
        charCount: slice.length,
        previewFirstLine: slice.trim().split('\n')[0]?.slice(0, 60) ?? '',
      });
    }
    for (let i = 0; i < headerMatches.length; i += 1) {
      const start = headerMatches[i]!.offset;
      const end = i + 1 < headerMatches.length ? headerMatches[i + 1]!.offset : total;
      const body = scriptText.slice(start, end);
      const nonEmptyLines = body.split('\n').map((l) => l.trim()).filter(Boolean);
      entries.push({
        index: entries.length + 1,
        heading: headerMatches[i]!.heading,
        startOffset: start,
        endOffset: end,
        charCount: end - start,
        previewFirstLine: (nonEmptyLines[1] ?? nonEmptyLines[0] ?? '').slice(0, 60),
      });
    }
    return entries;
  }

  // 无标准场次头时按自然段边界切块
  const entries: ScriptOutlineEntry[] = [];
  let pos = 0;
  while (pos < total) {
    let end = Math.min(total, pos + fallbackChunkChars);
    if (end < total) {
      const nextNl = scriptText.indexOf('\n', end);
      if (nextNl > end && nextNl - end <= 300) end = nextNl + 1;
    }
    const slice = scriptText.slice(pos, end);
    entries.push({
      index: entries.length + 1,
      heading: `片段 #${entries.length + 1}（字符 ${pos}–${end}）`,
      startOffset: pos,
      endOffset: end,
      charCount: end - pos,
      previewFirstLine: slice.trim().split('\n')[0]?.slice(0, 60) ?? '',
    });
    pos = end;
  }
  return entries;
}

/**
 * 纯内存单窗口工作区临时快照缓存（零 SQLite 写盘、零磁盘残留、10 分钟 TTL 懒回收）：
 * - 严格按 clientInstanceId + scope 双重校验，杜绝跨窗口与跨项目读取未落库草稿；
 * - 仅用于剧本工坊长文本分片读审与爆款拉片台媒体/报告单源感知。
 */
export class WorkspaceSnapshotCache {
  private readonly byWindow = new Map<string, StoredWorkspaceSnapshotEntry>();

  constructor(private readonly ttlMs = DEFAULT_SNAPSHOT_TTL_MS) {}

  private evictExpired(nowMs: number): void {
    for (const [winId, entry] of this.byWindow.entries()) {
      if (nowMs - entry.updatedAtMs > this.ttlMs) {
        this.byWindow.delete(winId);
      }
    }
  }

  upsertSnapshot(payload: ClientWorkspaceSnapshotUpsert, nowMs = Date.now()): StoredWorkspaceSnapshotEntry {
    this.evictExpired(nowMs);
    const existing = this.byWindow.get(payload.clientInstanceId);
    const sameExistingScope = existing && sameScope(existing.scope, payload.scope);

    const nextWriter =
      payload.writer !== undefined
        ? payload.writer
        : sameExistingScope
          ? existing.writer
          : null;
    const nextViral =
      payload.viral !== undefined
        ? payload.viral
        : sameExistingScope
          ? existing.viral
          : null;

    const entry: StoredWorkspaceSnapshotEntry = {
      clientInstanceId: payload.clientInstanceId,
      workspaceId: payload.workspaceId,
      scope: payload.scope,
      writer: nextWriter,
      viral: nextViral,
      updatedAtMs: nowMs,
    };
    this.byWindow.set(payload.clientInstanceId, entry);
    return entry;
  }

  getEntry(params: {
    clientInstanceId: string | null | undefined;
    scope: DirectorScope;
    nowMs?: number;
  }): StoredWorkspaceSnapshotEntry | null {
    if (!params.clientInstanceId) return null;
    const nowMs = params.nowMs ?? Date.now();
    const entry = this.byWindow.get(params.clientInstanceId);
    if (!entry) return null;
    if (nowMs - entry.updatedAtMs > this.ttlMs) {
      this.byWindow.delete(params.clientInstanceId);
      return null;
    }
    if (!sameScope(entry.scope, params.scope)) return null;
    return entry;
  }

  getWriterSnapshot(params: {
    clientInstanceId: string | null | undefined;
    scope: DirectorScope;
    nowMs?: number;
  }): WorkspaceWriterSnapshot | null {
    return this.getEntry(params)?.writer ?? null;
  }

  getViralSnapshot(params: {
    clientInstanceId: string | null | undefined;
    scope: DirectorScope;
    nowMs?: number;
  }): WorkspaceViralSnapshot | null {
    return this.getEntry(params)?.viral ?? null;
  }

  clearWindow(clientInstanceId: string): void {
    this.byWindow.delete(clientInstanceId);
  }
}
