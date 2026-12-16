import type { DirectorMemory, DirectorMemoryCategory } from '@cutdesk/shared';
import { asc, desc, eq } from 'drizzle-orm';
import type { CutDeskDb } from '../db/client.js';
import { directorMemories } from '../db/schema/agent.js';
import type { SseHub } from '../engine/sse-hub.js';

/** 长期记忆轻量指纹（用于 State-Diff Pulse 零缓存击穿热同步比对） */
export interface MemoryFingerprint {
  id: string;
  category: DirectorMemoryCategory;
  content: string;
  enabled: boolean;
  updatedAt: string;
}

/** 将记忆正文压缩为单行文本，防止多行内容破坏 <workspace_delta> 行级结构 */
function normalizeSingleLine(text: string): string {
  return text.replace(/\r?\n+/g, ' ').trim();
}

/** 采集项目全部长期记忆指纹并按 id 升序排列 */
export function captureProjectMemoryFingerprints(
  db: CutDeskDb,
  projectId: string,
): MemoryFingerprint[] {
  return db
    .select({
      id: directorMemories.id,
      category: directorMemories.category,
      content: directorMemories.content,
      enabled: directorMemories.enabled,
      updatedAt: directorMemories.updatedAt,
    })
    .from(directorMemories)
    .where(eq(directorMemories.projectId, projectId))
    .orderBy(asc(directorMemories.id))
    .all()
    .map((row) => ({ ...row, category: row.category as DirectorMemoryCategory }));
}

/** 对比前后两帧长期记忆指纹：无实际生效规则变动返回 null（0 token），有变动输出精准摘要 */
export function diffMemoryFingerprints(
  prev: readonly MemoryFingerprint[],
  next: readonly MemoryFingerprint[],
): string | null {
  const prevMap = new Map(prev.map((item) => [item.id, item]));
  const nextMap = new Map(next.map((item) => [item.id, item]));
  const diffs: string[] = [];

  for (const cur of next) {
    const old = prevMap.get(cur.id);
    const body = normalizeSingleLine(cur.content);
    if (!old) {
      if (cur.enabled) diffs.push(`新增记忆 [${cur.id}|${cur.category}] ${body}`);
      continue;
    }
    if (old.enabled && !cur.enabled) {
      diffs.push(`已作废记忆 [${cur.id}]（原规则不再适用，严禁再遵守）`);
      continue;
    }
    if (!old.enabled && cur.enabled) {
      diffs.push(`恢复记忆 [${cur.id}|${cur.category}] ${body}`);
      continue;
    }
    if (cur.enabled && (old.content !== cur.content || old.category !== cur.category)) {
      diffs.push(`修订记忆 [${cur.id}|${cur.category}] ${body}`);
    }
  }

  for (const old of prev) {
    if (!nextMap.has(old.id) && old.enabled) {
      diffs.push(`已作废记忆 [${old.id}]（原规则不再适用，严禁再遵守）`);
    }
  }

  return diffs.length > 0 ? diffs.join('；') : null;
}

/** 查询项目最新全部长期记忆并通过 SSE 广播给前端实时刷新记忆抽屉 */
export function publishProjectMemoriesUpdated(
  db: CutDeskDb,
  sseHub: SseHub,
  projectId: string,
): DirectorMemory[] {
  const memories: DirectorMemory[] = db
    .select()
    .from(directorMemories)
    .where(eq(directorMemories.projectId, projectId))
    .orderBy(desc(directorMemories.updatedAt))
    .all()
    .map((row) => ({
      id: row.id,
      projectId: row.projectId,
      category: row.category as DirectorMemoryCategory,
      content: row.content,
      source: row.source === 'auto_extracted' ? 'auto_extracted' : 'user',
      enabled: row.enabled,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }));

  sseHub.publish({ type: 'director.memories_updated', projectId, memories }, projectId);
  return memories;
}
