import { ID_PREFIXES, type DirectorMemoryCategory } from '@cutdesk/shared';
import { and, desc, eq } from 'drizzle-orm';
import { createEntityId } from '../db/client.js';
import { directorMemories } from '../db/schema/agent.js';
import type { DirectorToolBuildDeps } from './director-tools.js';
import { publishProjectMemoriesUpdated } from './memory-diff.js';
import type { EngineTool } from './pi-adapter/session-port.js';

const MEMORY_CATEGORIES: readonly DirectorMemoryCategory[] = [
  'world_rule', 'style_decree', 'character_arc', 'user_preference',
];

function isMemoryCategory(value: unknown): value is DirectorMemoryCategory {
  return typeof value === 'string' && MEMORY_CATEGORIES.includes(value as DirectorMemoryCategory);
}

function readTrimmed(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/** 若指定了同剧目旧记忆且不同于当前保留 ID，则将其停用作废 */
function revokeSupersededMemory(
  deps: DirectorToolBuildDeps,
  supersedesMemoryId: string | undefined,
  keepMemoryId: string,
  now: string,
): { revokedId?: string; missingId?: string } {
  if (!supersedesMemoryId || supersedesMemoryId === keepMemoryId) return {};
  const target = deps.db
    .select().from(directorMemories)
    .where(and(eq(directorMemories.id, supersedesMemoryId), eq(directorMemories.projectId, deps.projectId)))
    .get();
  if (!target) return { missingId: supersedesMemoryId };
  if (target.enabled) {
    deps.db.update(directorMemories).set({ enabled: false, updatedAt: now }).where(eq(directorMemories.id, target.id)).run();
  }
  return { revokedId: target.id };
}

/** 构建总导演长期记忆增、查、改、废、复原完整闭环工具集 */
export function buildDirectorMemoryTools(deps: DirectorToolBuildDeps): EngineTool[] {
  const saveDirectorMemory: EngineTool = {
    name: 'save_director_memory',
    label: '记录项目长期记忆',
    description:
      '将用户拍板的世界观、画风铁律、人设弧光或偏好持久化写入 director_memories（支持同内容幂等去重与 supersedesMemoryId 取代旧规则），跨会话生效并实时同步前端。',
    safetyClass: 'reversible_mutation',
    executionMode: 'sequential',
    parameters: {
      type: 'object',
      properties: {
        category: { type: 'string', enum: [...MEMORY_CATEGORIES] },
        content: { type: 'string', description: '长期记忆正文（最多 600 字）' },
        supersedesMemoryId: { type: 'string', description: '可选：被本条新决定取代的旧记忆 ID，将自动置为停用' },
      },
      required: ['category', 'content'],
    },
    execute: async (_callId, params) => {
      const content = String(params['content'] ?? '').trim().slice(0, 600);
      if (!content) return { isError: true, content: [{ type: 'text', text: '记忆内容不能为空。' }] };
      const category: DirectorMemoryCategory = isMemoryCategory(params['category']) ? params['category'] : 'world_rule';
      const supersedesMemoryId = readTrimmed(params['supersedesMemoryId']);
      const now = new Date().toISOString();

      const duplicate = deps.db
        .select().from(directorMemories)
        .where(eq(directorMemories.projectId, deps.projectId))
        .all()
        .find((row) => row.content.trim() === content);

      if (duplicate) {
        const sup = revokeSupersededMemory(deps, supersedesMemoryId, duplicate.id, now);
        const supNote = sup.revokedId ? `，并已作废旧记忆 ${sup.revokedId}` : '';
        if (duplicate.enabled) {
          publishProjectMemoriesUpdated(deps.db, deps.sseHub, deps.projectId);
          return {
            content: [{ type: 'text', text: `已存在相同生效记忆（${duplicate.id}），已幂等去重：[${duplicate.category}] ${duplicate.content}${supNote}。` }],
            details: { memoryId: duplicate.id, deduplicated: true, revokedId: sup.revokedId ?? null },
          };
        }
        deps.db.update(directorMemories).set({ enabled: true, category, updatedAt: now }).where(eq(directorMemories.id, duplicate.id)).run();
        publishProjectMemoriesUpdated(deps.db, deps.sseHub, deps.projectId);
        return {
          content: [{ type: 'text', text: `已重新启用同内容长期记忆（${duplicate.id}）：[${category}] ${duplicate.content}${supNote}。` }],
          details: { memoryId: duplicate.id, restored: true, revokedId: sup.revokedId ?? null },
        };
      }

      const id = createEntityId(ID_PREFIXES.directorMemory);
      const sup = revokeSupersededMemory(deps, supersedesMemoryId, id, now);
      deps.db.insert(directorMemories).values({
        id, projectId: deps.projectId, category, content, source: 'user', enabled: true, createdAt: now, updatedAt: now,
      }).run();
      publishProjectMemoriesUpdated(deps.db, deps.sseHub, deps.projectId);
      const supNote = sup.revokedId ? `（已自动作废旧记忆 ${sup.revokedId}）` : sup.missingId ? `（未找到待取代的旧记忆 ${sup.missingId}）` : '';
      return {
        content: [{ type: 'text', text: `已沉淀长期记忆（${id}）：[${category}] ${content}${supNote}` }],
        details: { memoryId: id, revokedId: sup.revokedId ?? null },
      };
    },
  };

  const manageDirectorMemory: EngineTool = {
    name: 'manage_director_memory',
    label: '管理与修订长期记忆',
    description:
      '查看、修订、作废或恢复当前剧目的长期记忆（action=list|update|revoke|restore），写操作实时同步前端记忆抽屉并驱动后续轮次热同步。',
    safetyClass: 'reversible_mutation',
    executionMode: 'sequential',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'update', 'revoke', 'restore'] },
        memoryId: { type: 'string', description: '目标记忆 ID（update / revoke / restore 必填）' },
        category: { type: 'string', enum: [...MEMORY_CATEGORIES], description: '修订后的记忆分类' },
        content: { type: 'string', description: '修订后的记忆正文（最多 600 字）' },
        includeDisabled: { type: 'boolean', description: 'list 时是否包含已作废记忆，默认 true' },
      },
      required: ['action'],
    },
    execute: async (_callId, params) => {
      const action = readTrimmed(params['action']);
      if (action === 'list') {
        const includeDisabled = params['includeDisabled'] !== false;
        const allRows = deps.db
          .select().from(directorMemories)
          .where(eq(directorMemories.projectId, deps.projectId))
          .orderBy(desc(directorMemories.updatedAt))
          .all();
        const rows = includeDisabled ? allRows : allRows.filter((r) => r.enabled);
        if (rows.length === 0) {
          return { content: [{ type: 'text', text: '当前剧目暂无长期记忆记录。' }], details: { count: 0, memories: [] } };
        }
        const lines = rows.map((r) => `- [${r.id}|${r.category}|${r.enabled ? '生效' : '已作废'}] ${r.content}`);
        return {
          content: [{ type: 'text', text: `当前剧目长期记忆（共 ${rows.length} 条）：\n${lines.join('\n')}` }],
          details: { count: rows.length, memories: rows },
        };
      }

      const memoryId = readTrimmed(params['memoryId']);
      if (!memoryId) return { isError: true, content: [{ type: 'text', text: `执行 ${action ?? '未知'} 操作必须提供 memoryId。` }] };
      const existing = deps.db
        .select().from(directorMemories)
        .where(and(eq(directorMemories.id, memoryId), eq(directorMemories.projectId, deps.projectId)))
        .get();
      if (!existing) return { isError: true, content: [{ type: 'text', text: `未在当前剧目中找到长期记忆 ${memoryId}。` }] };

      const now = new Date().toISOString();
      if (action === 'update') {
        const rawCategory = params['category'];
        if (rawCategory !== undefined && !isMemoryCategory(rawCategory)) {
          return { isError: true, content: [{ type: 'text', text: `非法记忆分类：${String(rawCategory)}。` }] };
        }
        const nextCategory = isMemoryCategory(rawCategory) ? rawCategory : undefined;
        const nextContent = readTrimmed(params['content'])?.slice(0, 600);
        if (!nextCategory && !nextContent) {
          return { isError: true, content: [{ type: 'text', text: '修订记忆至少需要提供新的 category 或非空 content。' }] };
        }
        deps.db.update(directorMemories).set({
          ...(nextCategory ? { category: nextCategory } : {}),
          ...(nextContent ? { content: nextContent } : {}),
          updatedAt: now,
        }).where(eq(directorMemories.id, memoryId)).run();
        publishProjectMemoriesUpdated(deps.db, deps.sseHub, deps.projectId);
        const finalCategory = nextCategory ?? existing.category;
        const finalContent = nextContent ?? existing.content;
        return {
          content: [{ type: 'text', text: `已修订长期记忆（${memoryId}）：[${finalCategory}] ${finalContent}` }],
          details: { memoryId, category: finalCategory, content: finalContent },
        };
      }

      if (action === 'revoke' || action === 'restore') {
        const enabled = action === 'restore';
        deps.db.update(directorMemories).set({ enabled, updatedAt: now }).where(eq(directorMemories.id, memoryId)).run();
        publishProjectMemoriesUpdated(deps.db, deps.sseHub, deps.projectId);
        return {
          content: [{ type: 'text', text: `${enabled ? '已恢复' : '已作废'}长期记忆（${memoryId}）：[${existing.category}] ${existing.content}` }],
          details: { memoryId, enabled },
        };
      }

      return { isError: true, content: [{ type: 'text', text: `不支持的记忆管理操作：${String(params['action'])}` }] };
    },
  };

  return [saveDirectorMemory, manageDirectorMemory];
}
