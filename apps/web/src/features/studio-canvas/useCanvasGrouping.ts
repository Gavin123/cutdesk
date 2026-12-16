import type { NodeDragEvent } from '@vue-flow/core';
import type { ComputedRef, Ref } from 'vue';
import { useCanvasStore, type CanvasBatchNodeUpdate } from '../../stores/canvas.store.js';
import { useHistoryStore } from '../../stores/history.store.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import {
  CANVAS_GROUP_PALETTE,
  readFreeformPayload,
  resolveCanvasRole,
} from './canvas-graph-builder.js';
import {
  collectGroupIdSet,
  computeNodesBoundingRect,
  computeSelectionAlignment,
  findContainedEntityNodes,
  getAbsoluteNodePosition,
  getParentGroupId,
  getSelectionRootNodes,
  type NodeBoxSize,
  type SelectionAlignMode,
} from './canvas-layout.js';

export interface CanvasGroupingContext {
  selectedIds: Ref<string[]>;
  measuredDims: ComputedRef<Map<string, NodeBoxSize>>;
}

/** 选区多节点对齐、副本克隆、8 色打组/解组与分组尺寸持久化 */
export function useCanvasGrouping(ctx: CanvasGroupingContext) {
  const canvas = useCanvasStore();
  const graph = useProjectGraphStore();
  const history = useHistoryStore();
  const system = useSystemStore();

  function refreshHistory(): void {
    if (graph.project?.id) void history.loadHistory(graph.project.id);
  }

  async function handleAlignSelection(mode: SelectionAlignMode): Promise<void> {
    const updates = computeSelectionAlignment(
      ctx.selectedIds.value,
      canvas.nodes,
      mode,
      ctx.measuredDims.value,
    );
    if (updates.length === 0) return;
    try {
      await canvas.batchUpdateNodes(updates);
      refreshHistory();
    } catch (err) {
      system.pushToast(err instanceof Error ? err.message : '对齐节点失败', 'error', 2800);
    }
  }

  async function handleDuplicateSelection(): Promise<void> {
    if (!graph.project) return;
    const roots = getSelectionRootNodes(ctx.selectedIds.value, canvas.nodes);
    if (roots.length === 0) return;
    const createdIds: string[] = [];
    try {
      for (const n of roots) {
        if (n.nodeKind !== 'freeform') continue;
        const p = readFreeformPayload(n);
        const dup = await canvas.createFreeformNode({
          projectId: graph.project.id,
          episodeId: n.episodeId ?? graph.activeEpisodeId,
          title: `${p.title} · 副本`,
          prompt: p.prompt,
          nodeRole: p.nodeRole,
          modality: p.modality,
          x: n.x + 48,
          y: n.y + 48,
          width: p.width ?? n.width,
          height: p.height,
          groupColor: p.groupColor,
          parentGroupId: p.parentGroupId,
          aspectRatio: p.aspectRatio,
          durationSec: p.durationSec,
          providerConfigId: p.providerConfigId,
          modelId: p.modelId,
          targetShotId: p.targetShotId,
          notes: p.notes,
          skipReload: true,
        });
        createdIds.push(dup.id);
      }
      if (createdIds.length === 0) {
        system.pushToast('实体投影节点在单源画布中仅保留一份，支持对自由节点创建副本', 'info', 2400);
        return;
      }
      ctx.selectedIds.value = createdIds;
      refreshHistory();
      system.pushToast(`已创建 ${createdIds.length} 个节点副本`, 'success', 1800);
    } catch (err) {
      system.pushToast(err instanceof Error ? err.message : '创建副本失败', 'error', 2800);
    }
  }

  async function handleGroupSelection(): Promise<void> {
    if (!graph.project) return;
    const roots = getSelectionRootNodes(ctx.selectedIds.value, canvas.nodes);
    if (roots.length === 0) return;
    const rect = computeNodesBoundingRect(roots, canvas.nodes, ctx.measuredDims.value);
    if (!rect) return;
    const padX = 30;
    const padTop = 58;
    const padBottom = 30;
    const gx = Math.round(rect.x - padX);
    const gy = Math.round(rect.y - padTop);
    const gw = Math.max(360, Math.round(rect.width + padX * 2));
    const gh = Math.max(240, Math.round(rect.height + padTop + padBottom));

    try {
      const group = await canvas.createFreeformNode({
        projectId: graph.project.id,
        episodeId: graph.activeEpisodeId,
        title: `场次分组 #${canvas.nodes.filter((n) => resolveCanvasRole(n) === 'group').length + 1}`,
        nodeRole: 'group',
        modality: 'text',
        x: gx,
        y: gy,
        width: gw,
        height: gh,
        groupColor: CANVAS_GROUP_PALETTE[1]!.value,
        skipReload: true,
      });

      const byId = new Map(canvas.nodes.map((n) => [n.id, n]));
      const groupIds = collectGroupIdSet(canvas.nodes);
      const childUpdates: CanvasBatchNodeUpdate[] = [];
      for (const n of roots) {
        if (n.nodeKind !== 'freeform') continue;
        const abs = getAbsoluteNodePosition(n, byId, groupIds);
        childUpdates.push({
          nodeId: n.id,
          x: Math.round(abs.x - gx),
          y: Math.round(abs.y - gy),
          freeformPayload: { ...n.freeformPayload, parentGroupId: group.id },
        });
      }
      if (childUpdates.length > 0) await canvas.batchUpdateNodes(childUpdates);
      ctx.selectedIds.value = [group.id];
      refreshHistory();
      system.pushToast('已打包为场次分组', 'success', 1800);
    } catch (err) {
      system.pushToast(err instanceof Error ? err.message : '打组失败', 'error', 2800);
    }
  }

  async function handleUngroupByIds(groupIdsToRemove: string[]): Promise<void> {
    if (groupIdsToRemove.length === 0) return;
    const removeSet = new Set(groupIdsToRemove);
    const byId = new Map(canvas.nodes.map((n) => [n.id, n]));
    const allGroupIds = collectGroupIdSet(canvas.nodes);
    const updates: CanvasBatchNodeUpdate[] = [];

    for (const n of canvas.nodes) {
      if (n.nodeKind !== 'freeform') continue;
      const pid = getParentGroupId(n, allGroupIds);
      if (!pid || !removeSet.has(pid)) continue;
      const abs = getAbsoluteNodePosition(n, byId, allGroupIds);
      updates.push({
        nodeId: n.id,
        x: Math.round(abs.x),
        y: Math.round(abs.y),
        freeformPayload: { ...n.freeformPayload, parentGroupId: null },
      });
    }

    try {
      if (updates.length > 0) await canvas.batchUpdateNodes(updates);
      await Promise.all(groupIdsToRemove.map((id) => canvas.deleteNode(id)));
      ctx.selectedIds.value = updates.map((u) => u.nodeId);
      refreshHistory();
      system.pushToast('已解散分组并保留内部节点', 'info', 1800);
    } catch (err) {
      system.pushToast(err instanceof Error ? err.message : '解组失败', 'error', 2800);
    }
  }

  async function handleSetSelectedGroupColor(color: string): Promise<void> {
    const targets = canvas.nodes.filter(
      (n) => ctx.selectedIds.value.includes(n.id) && resolveCanvasRole(n) === 'group',
    );
    if (targets.length === 0) return;
    const updates: CanvasBatchNodeUpdate[] = targets.map((g) => ({
      nodeId: g.id,
      x: g.x,
      y: g.y,
      freeformPayload: { ...(g.nodeKind === 'freeform' ? g.freeformPayload : {}), groupColor: color },
    }));
    try {
      await canvas.batchUpdateNodes(updates);
    } catch (err) {
      system.pushToast(err instanceof Error ? err.message : '更换分组颜色失败', 'error', 2600);
    }
  }

  async function handleResizeGroup(payload: { nodeId: string; width: number; height: number }): Promise<void> {
    const group = canvas.nodes.find((n) => n.id === payload.nodeId);
    if (!group || group.nodeKind !== 'freeform') return;
    try {
      await canvas.updateNode(group.id, {
        width: payload.width,
        freeformPayload: {
          ...group.freeformPayload,
          nodeRole: 'group',
          width: payload.width,
          height: payload.height,
        },
      });
    } catch (err) {
      system.pushToast(err instanceof Error ? err.message : '保存分组尺寸失败', 'error', 2600);
    }
  }

  let dragGroupCarry: {
    groupId: string;
    startX: number;
    startY: number;
    entities: Array<{ id: string; x: number; y: number }>;
  } | null = null;

  function beginGroupAwareDrag(evt: NodeDragEvent): void {
    const cn = canvas.nodes.find((n) => n.id === evt.node.id);
    if (cn && resolveCanvasRole(cn) === 'group') {
      const inside = findContainedEntityNodes(cn, canvas.nodes, ctx.measuredDims.value);
      dragGroupCarry = {
        groupId: cn.id,
        startX: cn.x,
        startY: cn.y,
        entities: inside.map((e) => ({ id: e.id, x: e.x, y: e.y })),
      };
    } else {
      dragGroupCarry = null;
    }
  }

  function finishGroupAwareDrag(evt: NodeDragEvent): void {
    const movedNodes = evt.nodes.length > 0 ? evt.nodes : [evt.node];
    const updates: CanvasBatchNodeUpdate[] = movedNodes.map((n) => ({
      nodeId: n.id,
      x: n.position.x,
      y: n.position.y,
    }));
    if (dragGroupCarry && dragGroupCarry.groupId === evt.node.id) {
      const dx = evt.node.position.x - dragGroupCarry.startX;
      const dy = evt.node.position.y - dragGroupCarry.startY;
      if (dx !== 0 || dy !== 0) {
        for (const ent of dragGroupCarry.entities) {
          if (!updates.some((u) => u.nodeId === ent.id)) {
            updates.push({ nodeId: ent.id, x: ent.x + dx, y: ent.y + dy });
          }
        }
      }
    }
    dragGroupCarry = null;
    void canvas
      .batchUpdateNodes(updates)
      .then(() => refreshHistory())
      .catch((err) => system.pushToast(err instanceof Error ? err.message : '保存节点位置失败', 'error', 3000));
  }

  return {
    beginGroupAwareDrag,
    finishGroupAwareDrag,
    handleAlignSelection,
    handleDuplicateSelection,
    handleGroupSelection,
    handleUngroupByIds,
    handleSetSelectedGroupColor,
    handleResizeGroup,
  };
}
