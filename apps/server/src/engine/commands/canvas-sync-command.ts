import { ID_PREFIXES, prefixedIdSchema, type CanvasNode } from '@cutdesk/shared';
import { asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { createEntityId, type CutDeskDb } from '../../db/client.js';
import { canvasNodes } from '../../db/schema/agent.js';
import { assets, episodes, shots } from '../../db/schema/production.js';
import { CommandExecutionError, type CommandDispatcher } from '../command-dispatcher.js';
import { toCanvasNodeRecord } from './canvas-commands.js';

export const CANVAS_SYNC_PROJECTIONS_COMMAND = 'canvas.sync_projections';

const SyncCanvasProjectionsInputSchema = z.object({
  projectId: prefixedIdSchema(ID_PREFIXES.project),
  episodeId: prefixedIdSchema(ID_PREFIXES.episode).nullable().optional(),
});

export interface SyncCanvasProjectionsOutput {
  createdCount: number;
  created: CanvasNode[];
  episodeId: string | null;
}

interface RectBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

const COLLISION_PAD = 24;

function estimateNodeHeight(node: { nodeKind: string; refEntityType?: string | null; collapsed?: boolean }): number {
  if (node.collapsed) return 76;
  if (node.nodeKind === 'freeform') return 360;
  return node.refEntityType === 'asset' ? 220 : 280;
}

function boxesOverlap(a: RectBox, b: RectBox): boolean {
  return (
    a.x < b.x + b.w + COLLISION_PAD &&
    a.x + a.w + COLLISION_PAD > b.x &&
    a.y < b.y + b.h + COLLISION_PAD &&
    a.y + a.h + COLLISION_PAD > b.y
  );
}

/** 从期望网格坐标出发寻找首个不与已有自由/实体节点碰撞的安全坐标 */
function resolveSafeGridPosition(
  prefX: number,
  prefY: number,
  w: number,
  h: number,
  occupied: RectBox[],
  stepX: number,
  stepY: number,
): { x: number; y: number } {
  const isFree = (x: number, y: number): boolean => !occupied.some((b) => boxesOverlap({ x, y, w, h }, b));
  if (isFree(prefX, prefY)) {
    occupied.push({ x: prefX, y: prefY, w, h });
    return { x: prefX, y: prefY };
  }
  for (let row = 0; row < 20; row += 1) {
    for (let col = 0; col < 8; col += 1) {
      const cx = 40 + col * stepX;
      const cy = prefY + row * stepY;
      if (isFree(cx, cy)) {
        occupied.push({ x: cx, y: cy, w, h });
        return { x: cx, y: cy };
      }
    }
  }
  const fallbackY = occupied.reduce((maxY, b) => Math.max(maxY, b.y + b.h + COLLISION_PAD), prefY);
  occupied.push({ x: prefX, y: fallbackY, w, h });
  return { x: prefX, y: fallbackY };
}

/** 注册仅供页面路由与总导演画布工具受控调用的内部同步命令（单事务原子补建实体投影，不扩大公开工具面） */
export function registerCanvasSyncCommand(dispatcher: CommandDispatcher, db: CutDeskDb): void {
  dispatcher.registerInternalSync({
    definition: {
      type: CANVAS_SYNC_PROJECTIONS_COMMAND,
      toolName: 'sync_canvas_projections_internal',
      label: '同步画布实体投影',
      description: '为项目资产与指定剧集分镜在单事务内补建缺失的画布实体投影节点（保留已有坐标，不重复创建）。',
      toolset: 'canvas-workspace',
      safetyClass: 'reversible_mutation',
      executionMode: 'sequential',
      undoScope: 'none',
      inputSchema: SyncCanvasProjectionsInputSchema,
    },
    recordHistory: false,
    executeSync: (input) => {
      const { projectId } = input;
      const epId = input.episodeId ?? null;

      // 显式校验剧集归属当前项目，绝不允许跨项目把其他剧目的镜头投进当前画布
      if (epId) {
        const ep = db.select({ id: episodes.id, projectId: episodes.projectId }).from(episodes).where(eq(episodes.id, epId)).get();
        if (!ep || ep.projectId !== projectId) {
          throw new CommandExecutionError('VALIDATION_ERROR', `剧集 "${epId}" 不存在或不属于项目 "${projectId}"，拒绝跨项目同步画布投影。`);
        }
      }

      const existing = db.select().from(canvasNodes).where(eq(canvasNodes.projectId, projectId)).all();
      const occupied: RectBox[] = existing.map((n) => ({
        x: n.x,
        y: n.y,
        w: n.width || 300,
        h: estimateNodeHeight(n),
      }));
      const projectedKey = new Set(
        existing
          .filter((n) => n.nodeKind === 'entity_projection')
          .map((n) => `${n.refEntityType}:${n.refEntityId}`),
      );

      const now = new Date().toISOString();
      const rowsToInsert: Array<typeof canvasNodes.$inferInsert> = [];

      const projAssets = db.select().from(assets).where(eq(assets.projectId, projectId)).all();
      let assetIdx = 0;
      for (const a of projAssets) {
        if (!projectedKey.has(`asset:${a.id}`)) {
          const pos = resolveSafeGridPosition(
            40 + (assetIdx % 5) * 320,
            40 + Math.floor(assetIdx / 5) * 210,
            260,
            220,
            occupied,
            320,
            240,
          );
          rowsToInsert.push({
            id: createEntityId(ID_PREFIXES.canvasNode),
            projectId,
            episodeId: null,
            nodeKind: 'entity_projection',
            refEntityType: 'asset',
            refEntityId: a.id,
            x: pos.x,
            y: pos.y,
            width: 260,
            collapsed: false,
            freeformPayloadJson: null,
            createdAt: now,
            updatedAt: now,
          });
        }
        assetIdx += 1;
      }

      if (epId) {
        const epShots = db.select().from(shots).where(eq(shots.episodeId, epId)).orderBy(asc(shots.shotNo)).all();
        let shotIdx = 0;
        for (const s of epShots) {
          if (!projectedKey.has(`shot:${s.id}`)) {
            const pos = resolveSafeGridPosition(
              40 + (shotIdx % 4) * 340,
              480 + Math.floor(shotIdx / 4) * 300,
              300,
              280,
              occupied,
              340,
              300,
            );
            rowsToInsert.push({
              id: createEntityId(ID_PREFIXES.canvasNode),
              projectId,
              episodeId: epId,
              nodeKind: 'entity_projection',
              refEntityType: 'shot',
              refEntityId: s.id,
              x: pos.x,
              y: pos.y,
              width: 300,
              collapsed: false,
              freeformPayloadJson: null,
              createdAt: now,
              updatedAt: now,
            });
          }
          shotIdx += 1;
        }
      }

      for (const row of rowsToInsert) {
        db.insert(canvasNodes).values(row).run();
      }

      const created = rowsToInsert.map((r) => toCanvasNodeRecord(r as typeof canvasNodes.$inferSelect));
      const output: SyncCanvasProjectionsOutput = {
        createdCount: created.length,
        created,
        episodeId: epId,
      };
      return {
        beforeSnapshot: { existingCount: existing.length },
        afterSnapshot: { createdCount: created.length, createdNodeIds: created.map((c) => c.id), episodeId: epId },
        affectedEntities: created.map((c) => ({ entityType: 'canvas_node' as const, entityId: c.id })),
        output,
      };
    },
    emitAfterCommit: (result, ctx, sseHub) => {
      const first = result.affectedEntities[0];
      if (!first) return;
      sseHub.publish(
        {
          type: 'entity.updated',
          projectId: ctx.projectId,
          entityType: 'canvas_node',
          entityId: first.entityId,
          operation: 'created',
        },
        ctx.projectId,
      );
    },
  });
}
