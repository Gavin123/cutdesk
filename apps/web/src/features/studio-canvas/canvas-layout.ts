import type { CanvasEdge, CanvasNode } from '@cutdesk/shared';
import type { CanvasBatchNodeUpdate } from '../../stores/canvas.store.js';
import { readFreeformPayload, resolveCanvasRole } from './canvas-graph-builder.js';

export interface NodeBoxSize {
  width: number;
  height: number;
}

export interface CanvasRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type SelectionAlignMode = 'horizontal' | 'vertical' | 'grid';

/** 获取自由节点声明的父分组 ID（自动过滤悬空引用） */
export function getParentGroupId(cn: CanvasNode, validGroupIds: Set<string>): string | null {
  if (cn.nodeKind !== 'freeform') return null;
  const pid = readFreeformPayload(cn).parentGroupId;
  return pid && pid !== cn.id && validGroupIds.has(pid) ? pid : null;
}

/** 估算或读取节点的真实尺寸（优先采用 VueFlow 实测 dimensions） */
export function estimateCanvasNodeSize(cn: CanvasNode, measuredDims?: Map<string, NodeBoxSize>): NodeBoxSize {
  const measured = measuredDims?.get(cn.id);
  if (measured && measured.width > 16 && measured.height > 16) return measured;
  const role = resolveCanvasRole(cn);
  if (role === 'group') {
    const p = readFreeformPayload(cn);
    return { width: p.width ?? Math.max(cn.width, 520), height: p.height ?? 340 };
  }
  if (role === 'text') return { width: Math.max(cn.width, 280), height: 220 };
  if (role === 'asset') return { width: Math.max(cn.width, 250), height: 320 };
  if (role === 'shot') return { width: Math.max(cn.width, 290), height: 290 };
  if (role === 'video') return { width: Math.max(cn.width, 320), height: 390 };
  return { width: Math.max(cn.width, 320), height: 400 };
}

/** 计算节点在画布上的绝对坐标（支持父分组相对坐标换算） */
export function getAbsoluteNodePosition(
  cn: CanvasNode,
  nodeById: Map<string, CanvasNode>,
  validGroupIds: Set<string>,
): { x: number; y: number } {
  let x = cn.x;
  let y = cn.y;
  const visited = new Set<string>([cn.id]);
  let parentId = getParentGroupId(cn, validGroupIds);
  while (parentId && !visited.has(parentId)) {
    visited.add(parentId);
    const parent = nodeById.get(parentId);
    if (!parent) break;
    x += parent.x;
    y += parent.y;
    parentId = getParentGroupId(parent, validGroupIds);
  }
  return { x, y };
}

/** 收集画布中全部合法分组节点 ID */
export function collectGroupIdSet(nodes: CanvasNode[]): Set<string> {
  const set = new Set<string>();
  for (const n of nodes) if (resolveCanvasRole(n) === 'group') set.add(n.id);
  return set;
}

/** 过滤选区顶层根节点（父分组已选中时剔除隐式子节点） */
export function getSelectionRootNodes(selectedIds: string[], allNodes: CanvasNode[]): CanvasNode[] {
  const selectedSet = new Set(selectedIds);
  const byId = new Map(allNodes.map((n) => [n.id, n]));
  const groupIds = collectGroupIdSet(allNodes);
  return allNodes.filter((n) => {
    if (!selectedSet.has(n.id)) return false;
    let pid = getParentGroupId(n, groupIds);
    const seen = new Set<string>([n.id]);
    while (pid && !seen.has(pid)) {
      seen.add(pid);
      if (selectedSet.has(pid)) return false;
      const parent = byId.get(pid);
      pid = parent ? getParentGroupId(parent, groupIds) : null;
    }
    return true;
  });
}

/** 计算指定节点集合的绝对包围盒 */
export function computeNodesBoundingRect(
  targetNodes: CanvasNode[],
  allNodes: CanvasNode[],
  measuredDims?: Map<string, NodeBoxSize>,
): CanvasRect | null {
  if (targetNodes.length === 0) return null;
  const byId = new Map(allNodes.map((n) => [n.id, n]));
  const groupIds = collectGroupIdSet(allNodes);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const n of targetNodes) {
    const pos = getAbsoluteNodePosition(n, byId, groupIds);
    const sz = estimateCanvasNodeSize(n, measuredDims);
    minX = Math.min(minX, pos.x);
    minY = Math.min(minY, pos.y);
    maxX = Math.max(maxX, pos.x + sz.width);
    maxY = Math.max(maxY, pos.y + sz.height);
  }
  if (!Number.isFinite(minX)) return null;
  return { x: minX, y: minY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) };
}

/** 尺寸感知 + 连通分量 Kahn 拓扑分层智能整理，返回新坐标及「撤销整理」快照 */
export function computeSmartLayeredLayout(
  nodes: CanvasNode[],
  edges: CanvasEdge[],
  measuredDims?: Map<string, NodeBoxSize>,
  options: { colGap?: number; rowGap?: number; componentGap?: number; aspectRatio?: number } = {},
): { updates: CanvasBatchNodeUpdate[]; undoSnapshot: CanvasBatchNodeUpdate[] } {
  const groupIds = collectGroupIdSet(nodes);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const topNodes = nodes.filter((n) => !getParentGroupId(n, groupIds));
  if (topNodes.length === 0) return { updates: [], undoSnapshot: [] };

  const colGap = options.colGap ?? 96;
  const rowGap = options.rowGap ?? 56;
  const componentGap = options.componentGap ?? 120;
  const aspectRatio = Math.max(0.8, Math.min(2.2, options.aspectRatio ?? 1.6));

  const rootOf = (id: string): string | null => {
    let cur = byId.get(id);
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      const pid = getParentGroupId(cur, groupIds);
      if (!pid) return cur.id;
      cur = byId.get(pid);
    }
    return null;
  };

  const topIds = new Set(topNodes.map((n) => n.id));
  const sizeMap = new Map(topNodes.map((n) => [n.id, estimateCanvasNodeSize(n, measuredDims)]));
  const undirected = new Map<string, Set<string>>(topNodes.map((n) => [n.id, new Set()]));
  const outEdges = new Map<string, Set<string>>(topNodes.map((n) => [n.id, new Set()]));
  const inEdges = new Map<string, Set<string>>(topNodes.map((n) => [n.id, new Set()]));

  for (const edge of edges) {
    const s = rootOf(edge.sourceNodeId);
    const t = rootOf(edge.targetNodeId);
    if (!s || !t || s === t || !topIds.has(s) || !topIds.has(t)) continue;
    undirected.get(s)!.add(t);
    undirected.get(t)!.add(s);
    outEdges.get(s)!.add(t);
    inEdges.get(t)!.add(s);
  }

  const orderedTop = [...topNodes].sort((a, b) => a.y - b.y || a.x - b.x);
  const visited = new Set<string>();
  const components: string[][] = [];
  for (const n of orderedTop) {
    if (visited.has(n.id)) continue;
    const comp: string[] = [];
    const queue = [n.id];
    visited.add(n.id);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      comp.push(cur);
      for (const nb of undirected.get(cur) ?? []) {
        if (!visited.has(nb)) {
          visited.add(nb);
          queue.push(nb);
        }
      }
    }
    components.push(comp);
  }

  const laidOut = components.map((compIds) => {
    const compSet = new Set(compIds);
    const indeg = new Map<string, number>();
    const level = new Map<string, number>();
    for (const id of compIds) {
      let deg = 0;
      for (const prev of inEdges.get(id) ?? []) if (compSet.has(prev)) deg += 1;
      indeg.set(id, deg);
      level.set(id, 0);
    }

    const queue = compIds.filter((id) => (indeg.get(id) ?? 0) === 0);
    const topo: string[] = [];
    while (queue.length > 0) {
      const id = queue.shift()!;
      topo.push(id);
      const lv = level.get(id) ?? 0;
      for (const next of outEdges.get(id) ?? []) {
        if (!compSet.has(next)) continue;
        level.set(next, Math.max(level.get(next) ?? 0, lv + 1));
        const rem = (indeg.get(next) ?? 1) - 1;
        indeg.set(next, rem);
        if (rem === 0) queue.push(next);
      }
    }

    const seenTopo = new Set(topo);
    const maxLv = Math.max(0, ...level.values());
    for (const id of compIds) {
      if (!seenTopo.has(id)) {
        level.set(id, maxLv + 1);
        topo.push(id);
      }
    }

    const cols = new Map<number, string[]>();
    for (const id of topo) {
      const col = level.get(id) ?? 0;
      const list = cols.get(col) ?? [];
      list.push(id);
      cols.set(col, list);
    }

    const localPos = new Map<string, { x: number; y: number }>();
    let curX = 0;
    let maxH = 0;
    for (const colIdx of [...cols.keys()].sort((a, b) => a - b)) {
      const list = cols.get(colIdx)!;
      if (colIdx > 0) {
        list.sort((a, b) => {
          const avgY = (id: string) => {
            const parents = [...(inEdges.get(id) ?? [])].filter((p) => localPos.has(p));
            if (parents.length === 0) return byId.get(id)?.y ?? 0;
            return parents.reduce((s, p) => s + localPos.get(p)!.y + sizeMap.get(p)!.height / 2, 0) / parents.length;
          };
          return avgY(a) - avgY(b);
        });
      }
      let curY = 0;
      let colW = 0;
      for (const id of list) {
        const sz = sizeMap.get(id)!;
        localPos.set(id, { x: curX, y: curY });
        curY += sz.height + rowGap;
        colW = Math.max(colW, sz.width);
      }
      maxH = Math.max(maxH, Math.max(0, curY - rowGap));
      curX += colW + colGap;
    }
    return { positions: localPos, width: Math.max(0, curX - colGap), height: maxH };
  });

  const totalArea = laidOut.reduce((sum, c) => sum + (c.width + componentGap) * (c.height + componentGap), 0);
  const targetRowWidth = Math.max(...laidOut.map((c) => c.width), Math.sqrt(totalArea * aspectRatio));
  const originX = Math.min(...topNodes.map((n) => n.x), 60);
  const originY = Math.min(...topNodes.map((n) => n.y), 60);

  const updates: CanvasBatchNodeUpdate[] = [];
  const undoSnapshot: CanvasBatchNodeUpdate[] = topNodes.map((n) => ({ nodeId: n.id, x: n.x, y: n.y }));

  let offsetX = 0;
  let offsetY = 0;
  let rowMaxH = 0;
  for (const comp of laidOut) {
    if (offsetX > 0 && offsetX + comp.width > targetRowWidth) {
      offsetX = 0;
      offsetY += rowMaxH + componentGap;
      rowMaxH = 0;
    }
    for (const [id, p] of comp.positions.entries()) {
      updates.push({ nodeId: id, x: Math.round(originX + offsetX + p.x), y: Math.round(originY + offsetY + p.y) });
    }
    offsetX += comp.width + componentGap;
    rowMaxH = Math.max(rowMaxH, comp.height);
  }
  return { updates, undoSnapshot };
}

/** 对选中的多个顶层节点执行水平 / 垂直 / 宫格整齐排列 */
export function computeSelectionAlignment(
  selectedIds: string[],
  allNodes: CanvasNode[],
  mode: SelectionAlignMode,
  measuredDims?: Map<string, NodeBoxSize>,
  gap = 44,
): CanvasBatchNodeUpdate[] {
  const roots = getSelectionRootNodes(selectedIds, allNodes);
  if (roots.length < 2) return [];
  const originX = Math.min(...roots.map((n) => n.x));
  const originY = Math.min(...roots.map((n) => n.y));

  if (mode === 'horizontal') {
    const ordered = [...roots].sort((a, b) => a.x - b.x || a.y - b.y);
    let curX = originX;
    return ordered.map((n) => {
      const sz = estimateCanvasNodeSize(n, measuredDims);
      const item = { nodeId: n.id, x: Math.round(curX), y: Math.round(originY) };
      curX += sz.width + gap;
      return item;
    });
  }
  if (mode === 'vertical') {
    const ordered = [...roots].sort((a, b) => a.y - b.y || a.x - b.x);
    let curY = originY;
    return ordered.map((n) => {
      const sz = estimateCanvasNodeSize(n, measuredDims);
      const item = { nodeId: n.id, x: Math.round(originX), y: Math.round(curY) };
      curY += sz.height + gap;
      return item;
    });
  }

  const ordered = [...roots].sort((a, b) => a.y - b.y || a.x - b.x);
  const cols = Math.max(2, Math.ceil(Math.sqrt(ordered.length)));
  const rows = Math.ceil(ordered.length / cols);
  const colWidths = new Array<number>(cols).fill(0);
  const rowHeights = new Array<number>(rows).fill(0);
  ordered.forEach((n, idx) => {
    const sz = estimateCanvasNodeSize(n, measuredDims);
    colWidths[idx % cols] = Math.max(colWidths[idx % cols]!, sz.width);
    rowHeights[Math.floor(idx / cols)] = Math.max(rowHeights[Math.floor(idx / cols)]!, sz.height);
  });

  return ordered.map((n, idx) => {
    const c = idx % cols;
    const r = Math.floor(idx / cols);
    let x = originX;
    for (let k = 0; k < c; k += 1) x += colWidths[k]! + gap;
    let y = originY;
    for (let k = 0; k < r; k += 1) y += rowHeights[k]! + gap;
    return { nodeId: n.id, x: Math.round(x), y: Math.round(y) };
  });
}

/** 找出中心点落在分组矩形内的顶层实体投影节点（用于拖动分组时同步随动） */
export function findContainedEntityNodes(
  groupNode: CanvasNode,
  allNodes: CanvasNode[],
  measuredDims?: Map<string, NodeBoxSize>,
): CanvasNode[] {
  const groupSz = estimateCanvasNodeSize(groupNode, measuredDims);
  return allNodes.filter((n) => {
    if (n.id === groupNode.id || n.nodeKind !== 'entity_projection') return false;
    const sz = estimateCanvasNodeSize(n, measuredDims);
    const cx = n.x + sz.width / 2;
    const cy = n.y + sz.height / 2;
    return cx >= groupNode.x && cx <= groupNode.x + groupSz.width && cy >= groupNode.y && cy <= groupNode.y + groupSz.height;
  });
}
