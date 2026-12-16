import {
  CanvasFreeformPayloadSchema,
  CanvasNodeKindSchema,
  CanvasRefEntityTypeSchema,
  ID_PREFIXES,
  type CanvasNode,
} from '@cutdesk/shared';
import type Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { createEntityId, type CutDeskDb } from '../../db/client.js';
import { canvasEdges, canvasNodes } from '../../db/schema/agent.js';
import { CommandExecutionError, type CommandDispatcher } from '../command-dispatcher.js';
import { registerCanvasPromoteCommand } from './canvas-promote-command.js';
import { registerCanvasSyncCommand } from './canvas-sync-command.js';

export {
  DeleteCanvasEdgeCommandInputSchema,
  PromoteTakeToShotCommandInputSchema,
  toCanvasEdgeRecord,
  UpsertCanvasEdgeCommandInputSchema,
} from './canvas-promote-command.js';

export const UpsertCanvasNodeCommandInputSchema = z.object({
  nodeId: z.string().min(1).optional(),
  projectId: z.string().min(1),
  episodeId: z.string().min(1).nullable().optional(),
  nodeKind: CanvasNodeKindSchema.default('freeform'),
  refEntityType: CanvasRefEntityTypeSchema.nullable().optional(),
  refEntityId: z.string().min(1).nullable().optional(),
  x: z.number().finite().default(80),
  y: z.number().finite().default(80),
  width: z.number().positive().max(1200).default(280),
  collapsed: z.boolean().default(false),
  freeformPayload: CanvasFreeformPayloadSchema.nullable().optional(),
});

export const MoveCanvasNodeCommandInputSchema = z.object({
  nodeId: z.string().min(1),
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().positive().max(1200).optional(),
  collapsed: z.boolean().optional(),
});

export const DeleteCanvasNodeCommandInputSchema = z.object({
  nodeId: z.string().min(1),
});

/** 将画布节点行转换为共享契约 CanvasNode */
export function toCanvasNodeRecord(row: typeof canvasNodes.$inferSelect): CanvasNode {
  if (row.nodeKind === 'entity_projection') {
    return {
      id: row.id,
      projectId: row.projectId,
      episodeId: row.episodeId,
      nodeKind: 'entity_projection',
      refEntityType: CanvasRefEntityTypeSchema.parse(row.refEntityType),
      refEntityId: row.refEntityId ?? '',
      x: row.x,
      y: row.y,
      width: row.width,
      collapsed: row.collapsed,
      freeformPayload: null,
    };
  }
  return {
    id: row.id,
    projectId: row.projectId,
    episodeId: row.episodeId,
    nodeKind: 'freeform',
    refEntityType: null,
    refEntityId: null,
    x: row.x,
    y: row.y,
    width: row.width,
    collapsed: row.collapsed,
    freeformPayload: row.freeformPayloadJson
      ? (JSON.parse(row.freeformPayloadJson) as Record<string, unknown>)
      : {},
  };
}

/** 注册无限画布全部领域命令（含自由节点晋升 PromoteTakeToShot 与完整 Undo/Redo） */
export function registerCanvasCommands(
  sqlite: Database.Database,
  db: CutDeskDb,
  dispatcher: CommandDispatcher,
): void {
  dispatcher.register({
    definition: {
      type: 'canvas.node_upsert',
      toolName: 'upsert_canvas_node',
      label: '新增或更新画布节点',
      description: '在无限画布新增/更新实体投影节点或自由试验节点，支持撤销。',
      toolset: 'studio-canvas',
      safetyClass: 'reversible_mutation',
      executionMode: 'sequential',
      undoScope: 'single_entity',
      inputSchema: UpsertCanvasNodeCommandInputSchema,
    },
    execute: (input) => {
      const now = new Date().toISOString();
      if (input.nodeId) {
        const existing = db.select().from(canvasNodes).where(eq(canvasNodes.id, input.nodeId)).get();
        if (!existing) {
          throw new CommandExecutionError('NOT_FOUND', `画布节点 "${input.nodeId}" 不存在。`);
        }
        const nextRow: typeof canvasNodes.$inferSelect = {
          ...existing,
          x: input.x,
          y: input.y,
          width: input.width,
          collapsed: input.collapsed,
          freeformPayloadJson:
            input.nodeKind === 'freeform' && input.freeformPayload !== undefined
              ? JSON.stringify(input.freeformPayload)
              : existing.freeformPayloadJson,
          updatedAt: now,
        };
        db.update(canvasNodes)
          .set({
            x: nextRow.x,
            y: nextRow.y,
            width: nextRow.width,
            collapsed: nextRow.collapsed,
            freeformPayloadJson: nextRow.freeformPayloadJson,
            updatedAt: now,
          })
          .where(eq(canvasNodes.id, existing.id))
          .run();
        return {
          beforeSnapshot: { existed: true, row: existing },
          afterSnapshot: { existed: true, row: nextRow },
          affectedEntities: [{ entityType: 'canvas_node', entityId: existing.id }],
          output: toCanvasNodeRecord(nextRow),
        };
      }

      if (input.nodeKind === 'entity_projection' && (!input.refEntityType || !input.refEntityId)) {
        throw new CommandExecutionError('VALIDATION_ERROR', '实体投影节点必须指定 refEntityType 与 refEntityId。');
      }

      const id = createEntityId(ID_PREFIXES.canvasNode);
      const row: typeof canvasNodes.$inferInsert = {
        id,
        projectId: input.projectId,
        episodeId: input.episodeId ?? null,
        nodeKind: input.nodeKind,
        refEntityType: input.nodeKind === 'entity_projection' ? (input.refEntityType ?? null) : null,
        refEntityId: input.nodeKind === 'entity_projection' ? (input.refEntityId ?? null) : null,
        x: input.x,
        y: input.y,
        width: input.width,
        collapsed: input.collapsed,
        freeformPayloadJson:
          input.nodeKind === 'freeform'
            ? JSON.stringify(input.freeformPayload ?? CanvasFreeformPayloadSchema.parse({}))
            : null,
        createdAt: now,
        updatedAt: now,
      };
      db.insert(canvasNodes).values(row).run();
      const inserted = db.select().from(canvasNodes).where(eq(canvasNodes.id, id)).get()!;
      return {
        beforeSnapshot: { existed: false, nodeId: id },
        afterSnapshot: { existed: true, row: inserted },
        affectedEntities: [{ entityType: 'canvas_node', entityId: id }],
        output: toCanvasNodeRecord(inserted),
      };
    },
    undo: (before) => {
      if (before['existed'] && before['row']) {
        const r = before['row'] as typeof canvasNodes.$inferSelect;
        db.update(canvasNodes)
          .set({
            x: r.x,
            y: r.y,
            width: r.width,
            collapsed: r.collapsed,
            freeformPayloadJson: r.freeformPayloadJson,
            updatedAt: r.updatedAt,
          })
          .where(eq(canvasNodes.id, r.id))
          .run();
      } else {
        db.delete(canvasNodes).where(eq(canvasNodes.id, String(before['nodeId']))).run();
      }
    },
    redo: (_before, after) => {
      const r = after['row'] as typeof canvasNodes.$inferSelect;
      const hit = db.select().from(canvasNodes).where(eq(canvasNodes.id, r.id)).get();
      if (hit) {
        db.update(canvasNodes)
          .set({
            x: r.x,
            y: r.y,
            width: r.width,
            collapsed: r.collapsed,
            freeformPayloadJson: r.freeformPayloadJson,
            updatedAt: r.updatedAt,
          })
          .where(eq(canvasNodes.id, r.id))
          .run();
      } else {
        db.insert(canvasNodes).values(r).run();
      }
    },
  });

  dispatcher.register({
    definition: {
      type: 'canvas.node_move',
      toolName: 'move_canvas_node',
      label: '移动画布节点位置',
      description: '更新画布节点坐标、宽度或折叠状态，支持撤销。',
      toolset: 'studio-canvas',
      safetyClass: 'reversible_mutation',
      executionMode: 'sequential',
      undoScope: 'single_entity',
      inputSchema: MoveCanvasNodeCommandInputSchema,
    },
    execute: (input) => {
      const existing = db.select().from(canvasNodes).where(eq(canvasNodes.id, input.nodeId)).get();
      if (!existing) {
        throw new CommandExecutionError('NOT_FOUND', `画布节点 "${input.nodeId}" 不存在。`);
      }
      const now = new Date().toISOString();
      const nextWidth = input.width ?? existing.width;
      const nextCollapsed = input.collapsed ?? existing.collapsed;
      db.update(canvasNodes)
        .set({ x: input.x, y: input.y, width: nextWidth, collapsed: nextCollapsed, updatedAt: now })
        .where(eq(canvasNodes.id, existing.id))
        .run();
      const updated = db.select().from(canvasNodes).where(eq(canvasNodes.id, existing.id)).get()!;
      return {
        beforeSnapshot: { id: existing.id, x: existing.x, y: existing.y, width: existing.width, collapsed: existing.collapsed },
        afterSnapshot: { id: updated.id, x: updated.x, y: updated.y, width: updated.width, collapsed: updated.collapsed },
        affectedEntities: [{ entityType: 'canvas_node', entityId: existing.id }],
        output: toCanvasNodeRecord(updated),
      };
    },
    undo: (before) => {
      db.update(canvasNodes)
        .set({
          x: Number(before['x']),
          y: Number(before['y']),
          width: Number(before['width']),
          collapsed: Boolean(before['collapsed']),
        })
        .where(eq(canvasNodes.id, String(before['id'])))
        .run();
    },
    redo: (_before, after) => {
      db.update(canvasNodes)
        .set({
          x: Number(after['x']),
          y: Number(after['y']),
          width: Number(after['width']),
          collapsed: Boolean(after['collapsed']),
        })
        .where(eq(canvasNodes.id, String(after['id'])))
        .run();
    },
  });

  dispatcher.register({
    definition: {
      type: 'canvas.node_delete',
      toolName: 'delete_canvas_node',
      label: '删除画布节点',
      description: '删除指定画布节点并快照其关联自由连线，支持完整撤销恢复。',
      toolset: 'studio-canvas',
      safetyClass: 'reversible_mutation',
      executionMode: 'sequential',
      undoScope: 'single_entity',
      inputSchema: DeleteCanvasNodeCommandInputSchema,
    },
    execute: (input) => {
      const existing = db.select().from(canvasNodes).where(eq(canvasNodes.id, input.nodeId)).get();
      if (!existing) {
        throw new CommandExecutionError('NOT_FOUND', `画布节点 "${input.nodeId}" 不存在。`);
      }
      const relatedEdges = db
        .select()
        .from(canvasEdges)
        .where(eq(canvasEdges.projectId, existing.projectId))
        .all()
        .filter((e) => e.sourceNodeId === existing.id || e.targetNodeId === existing.id);
      db.delete(canvasNodes).where(eq(canvasNodes.id, existing.id)).run();
      return {
        beforeSnapshot: { row: existing, edges: relatedEdges },
        afterSnapshot: { deletedId: existing.id },
        affectedEntities: [{ entityType: 'canvas_node', entityId: existing.id }],
        output: { deleted: true, id: existing.id },
      };
    },
    undo: (before) => {
      const row = before['row'] as typeof canvasNodes.$inferSelect;
      const edges = (before['edges'] as Array<typeof canvasEdges.$inferSelect>) ?? [];
      sqlite.transaction(() => {
        db.insert(canvasNodes).values(row).run();
        for (const e of edges) db.insert(canvasEdges).values(e).run();
      })();
    },
    redo: (_before, after) => {
      db.delete(canvasNodes).where(eq(canvasNodes.id, String(after['deletedId']))).run();
    },
  });

  registerCanvasPromoteCommand(sqlite, db, dispatcher);
  registerCanvasSyncCommand(dispatcher, db);
}
