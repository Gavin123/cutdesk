import { randomUUID } from 'node:crypto';
import {
  ID_PREFIXES,
  ProductionChecklistItemSchema,
  type ProductionChecklist,
  type ProductionChecklistItem,
} from '@cutdesk/shared';
import { desc, eq } from 'drizzle-orm';
import { createEntityId, type CutDeskDb } from '../db/client.js';
import { productionChecklists } from '../db/schema/agent.js';
import type { SseHub } from '../engine/sse-hub.js';
import { resolveDirectorEpisodeId } from './director-read-tools.js';
import type { DirectorToolBuildDeps } from './director-tools.js';
import type { EngineTool } from './pi-adapter/session-port.js';

const CHECKLIST_STATUSES = ['pending', 'in_progress', 'done', 'blocked'] as const;
const STATUS_LABELS: Record<ProductionChecklistItem['status'], string> = {
  pending: '待办', in_progress: '进行中', done: '已完成', blocked: '阻塞',
};

export interface UpsertProjectChecklistParams {
  projectId: string; episodeId?: string | null; directorSessionId?: string | null; items: ProductionChecklistItem[];
}

export interface ProjectChecklistSnapshot {
  pendingCount: number; digest: string; openPreview: string[];
}

/** 解析数据库 itemsJson 为合法制片任务条目列表 */
function parseChecklistItemsJson(rawJson: string): ProductionChecklistItem[] {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];
    const items: ProductionChecklistItem[] = [];
    for (const entry of parsed) {
      const res = ProductionChecklistItemSchema.safeParse(entry);
      if (res.success) items.push(res.data);
    }
    return items;
  } catch {
    return [];
  }
}

/** 汇总任务板各状态数量 */
function summarizeChecklistStats(items: readonly ProductionChecklistItem[]) {
  let done = 0; let inProgress = 0; let pending = 0; let blocked = 0;
  for (const item of items) {
    if (item.status === 'done') done += 1;
    else if (item.status === 'in_progress') inProgress += 1;
    else if (item.status === 'blocked') blocked += 1;
    else pending += 1;
  }
  return { total: items.length, done, inProgress, pending, blocked };
}

/** 读取剧目最新持久化制片任务板 */
export function readLatestProjectChecklist(db: CutDeskDb, projectId: string): ProductionChecklist | null {
  const row = db.select().from(productionChecklists).where(eq(productionChecklists.projectId, projectId)).orderBy(desc(productionChecklists.updatedAt)).limit(1).get();
  if (!row) return null;
  return { id: row.id, projectId: row.projectId, episodeId: row.episodeId, directorSessionId: row.directorSessionId, items: parseChecklistItemsJson(row.itemsJson), updatedAt: row.updatedAt };
}

/** 采集任务板感知快照（供 State-Diff Pulse 基线与增量比对复用） */
export function captureProjectChecklistState(db: CutDeskDb, projectId: string): ProjectChecklistSnapshot {
  const checklist = readLatestProjectChecklist(db, projectId);
  if (!checklist || checklist.items.length === 0) return { pendingCount: 0, digest: '', openPreview: [] };
  const openItems = checklist.items.filter((i) => i.status !== 'done');
  return {
    pendingCount: openItems.length,
    digest: checklist.items.map((i) => `${i.id}:${i.status}:${i.title}:${i.note ?? ''}:${i.entityId ?? ''}`).join('|'),
    openPreview: openItems.slice(0, 6).map((i) => `[${i.id}|${i.status}] ${i.title}`),
  };
}

/** 查询剧目最新任务板并向前端广播 director.checklist_updated SSE */
export function publishProjectChecklistUpdated(db: CutDeskDb, sseHub: SseHub, projectId: string): ProductionChecklist | null {
  const checklist = readLatestProjectChecklist(db, projectId);
  if (!checklist) return null;
  sseHub.publish({ type: 'director.checklist_updated', projectId, checklist }, projectId);
  return checklist;
}

/** 写入或更新剧目制片任务板（同步维护 episodeId/directorSessionId 并立即广播 SSE） */
export function upsertProjectChecklist(db: CutDeskDb, sseHub: SseHub, params: UpsertProjectChecklistParams): ProductionChecklist {
  const now = new Date().toISOString();
  const existing = db.select().from(productionChecklists).where(eq(productionChecklists.projectId, params.projectId)).orderBy(desc(productionChecklists.updatedAt)).limit(1).get();
  const episodeId = params.episodeId !== undefined ? params.episodeId : (existing?.episodeId ?? null);
  const directorSessionId = params.directorSessionId !== undefined ? params.directorSessionId : (existing?.directorSessionId ?? null);
  const id = existing ? existing.id : createEntityId(ID_PREFIXES.checklist);

  if (existing) {
    db.update(productionChecklists).set({ itemsJson: JSON.stringify(params.items), episodeId, directorSessionId, updatedAt: now }).where(eq(productionChecklists.id, id)).run();
  } else {
    db.insert(productionChecklists).values({ id, projectId: params.projectId, episodeId, directorSessionId, itemsJson: JSON.stringify(params.items), updatedAt: now }).run();
  }

  const checklist: ProductionChecklist = { id, projectId: params.projectId, episodeId, directorSessionId, items: params.items, updatedAt: now };
  sseHub.publish({ type: 'director.checklist_updated', projectId: params.projectId, checklist }, params.projectId);
  return checklist;
}

/** 规范化单条输入条目（merge 模式下支持省略 title/status 沿用已有项） */
function normalizeIncomingItem(raw: unknown, existingById: ReadonlyMap<string, ProductionChecklistItem>): ProductionChecklistItem {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('任务板条目必须为对象。');
  const obj = raw as Record<string, unknown>;
  const id = typeof obj['id'] === 'string' && obj['id'].trim() ? obj['id'].trim().slice(0, 64) : `chk_item_${randomUUID().slice(0, 8)}`;
  const prev = existingById.get(id);
  const title = (typeof obj['title'] === 'string' && obj['title'].trim() ? obj['title'].trim().slice(0, 200) : undefined) ?? prev?.title;
  if (!title) throw new Error(`新增制片任务（id=${id}）缺少非空 title。`);
  const status = obj['status'] !== undefined ? obj['status'] : (prev?.status ?? 'pending');
  const note = obj['note'] === undefined ? prev?.note : typeof obj['note'] === 'string' && obj['note'].trim() ? obj['note'].trim().slice(0, 400) : undefined;
  const entityId = obj['entityId'] === undefined ? prev?.entityId : typeof obj['entityId'] === 'string' && obj['entityId'].trim() ? obj['entityId'].trim().slice(0, 80) : undefined;
  return ProductionChecklistItemSchema.parse({ id, title, status, ...(note !== undefined ? { note } : {}), ...(entityId !== undefined ? { entityId } : {}) });
}

/** 构建总导演制片任务板读写工具集（读并行 + 写增量合并并实时广播 SSE） */
export function buildDirectorChecklistTools(deps: DirectorToolBuildDeps): EngineTool[] {
  const readProductionChecklist: EngineTool = {
    name: 'read_production_checklist',
    label: '读取制片任务清单',
    description: '读取当前剧目的全部持久化制片任务板条目（含 id、title、status、note、entityId 与完成统计），推进或勾销前请先查实真实条目 ID。',
    safetyClass: 'read_only',
    executionMode: 'parallel',
    parameters: { type: 'object', properties: {}, required: [] },
    execute: async () => {
      const checklist = readLatestProjectChecklist(deps.db, deps.projectId);
      const items = checklist?.items ?? [];
      const stats = summarizeChecklistStats(items);
      if (items.length === 0) return { content: [{ type: 'text', text: '当前剧目暂无制片任务板条目。' }], details: { checklist, stats } };
      const lines = items.map((item) => `- [${item.id}|${item.status}/${STATUS_LABELS[item.status]}] ${item.title}${item.entityId ? ` (关联:${item.entityId})` : ''}${item.note ? ` — ${item.note}` : ''}`);
      return {
        content: [{ type: 'text', text: `当前制片任务板（已完成 ${stats.done}/${stats.total} 项，进行中 ${stats.inProgress}，待办 ${stats.pending}，阻塞 ${stats.blocked}）：\n${lines.join('\n')}` }],
        details: { checklist, stats },
      };
    },
  };

  const updateProductionChecklist: EngineTool = {
    name: 'update_production_checklist',
    label: '更新持久化制片任务板',
    description: '更新当前剧目持久化制片任务板并实时推送前端同步。默认 mode="merge" 按 id 增量合并（保护用户手加待办），支持 removeIds 删除条目或显式 mode="replace" 整表重置。',
    safetyClass: 'reversible_mutation',
    executionMode: 'sequential',
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['merge', 'replace'], description: '写入模式：merge（默认，按 id 增量更新或追加）；replace（整表替换）' },
        removeIds: { type: 'array', items: { type: 'string' }, description: '可选：待移除的条目 ID 列表' },
        items: {
          type: 'array',
          description: '待新增或更新的任务条目列表',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: '条目 ID（省略时自动生成 chk_item_...；更新已有项时请传原 ID）' },
              title: { type: 'string', description: '任务标题（新增必填，merge 按 id 更新已有项时可省略沿用原标题，最多 200 字）' },
              status: { type: 'string', enum: [...CHECKLIST_STATUSES], description: '状态：pending / in_progress / done / blocked' },
              note: { type: 'string', description: '可选补充说明或阻塞原因（最多 400 字）' },
              entityId: { type: 'string', description: '可选关联实体 ID（如 sht_* / ast_* / ep_* / cnd_*）' },
            },
          },
        },
      },
      required: [],
    },
    execute: async (_callId, params) => {
      const mode = params['mode'] === 'replace' ? 'replace' : 'merge';
      const rawItems = Array.isArray(params['items']) ? (params['items'] as unknown[]) : [];
      const removeIds = Array.isArray(params['removeIds']) ? params['removeIds'].map((v) => String(v).trim()).filter(Boolean) : [];
      if (mode === 'merge' && rawItems.length === 0 && removeIds.length === 0) {
        return { isError: true, content: [{ type: 'text', text: 'merge 模式下至少需要提供 items 或 removeIds。' }] };
      }

      const removeSet = new Set(removeIds);
      const currentItems = readLatestProjectChecklist(deps.db, deps.projectId)?.items ?? [];
      const existingById = new Map(currentItems.map((it) => [it.id, it]));
      let finalItems: ProductionChecklistItem[];
      try {
        if (mode === 'replace') {
          finalItems = rawItems.map((raw) => normalizeIncomingItem(raw, new Map())).filter((it) => !removeSet.has(it.id));
        } else {
          finalItems = currentItems.filter((it) => !removeSet.has(it.id));
          const indexById = new Map(finalItems.map((it, idx) => [it.id, idx]));
          for (const raw of rawItems) {
            const normalized = normalizeIncomingItem(raw, existingById);
            const idx = indexById.get(normalized.id);
            if (idx !== undefined) finalItems[idx] = normalized;
            else { indexById.set(normalized.id, finalItems.length); finalItems.push(normalized); }
          }
        }
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: err instanceof Error ? err.message : '制片任务板参数校验失败。' }] };
      }

      const checklist = upsertProjectChecklist(deps.db, deps.sseHub, {
        projectId: deps.projectId, episodeId: resolveDirectorEpisodeId(deps), directorSessionId: deps.sessionId, items: finalItems,
      });
      const stats = summarizeChecklistStats(checklist.items);
      const extra = [stats.inProgress > 0 ? `进行中 ${stats.inProgress}` : '', stats.blocked > 0 ? `阻塞 ${stats.blocked}` : ''].filter(Boolean);
      return {
        content: [{ type: 'text', text: `已更新制片任务板（模式=${mode}，已完成 ${stats.done}/${stats.total} 项${extra.length > 0 ? `，${extra.join('，')}` : ''}）。` }],
        details: { checklist, mode, stats },
      };
    },
  };

  return [readProductionChecklist, updateProductionChecklist];
}
