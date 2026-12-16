import type { Asset, CanvasEdge, CanvasNode, Shot, ShotAssetRef } from '@cutdesk/shared';
import type { Edge, Node } from '@vue-flow/core';
import type { CanvasFreeformRole } from '../../stores/canvas.store.js';

export type ResolvedCanvasRole = 'asset' | 'shot' | 'text' | 'image' | 'video' | 'group';

export interface CanvasGroupColorOption {
  label: string;
  value: string;
}

/** 8 色电影主题分组调色板 */
export const CANVAS_GROUP_PALETTE: readonly CanvasGroupColorOption[] = [
  { label: '石板灰', value: '#64748b' },
  { label: '星辰蓝', value: '#3b82f6' },
  { label: '翡翠绿', value: '#10b981' },
  { label: '琥珀橙', value: '#f59e0b' },
  { label: '绯红', value: '#ef4444' },
  { label: '霓虹紫', value: '#8b5cf6' },
  { label: '青碧', value: '#06b6d4' },
  { label: '玫瑰粉', value: '#ec4899' },
];

export interface FreeformPayloadView {
  title: string;
  prompt: string;
  modality: 'image' | 'video' | 'text';
  nodeRole: CanvasFreeformRole;
  groupColor: string;
  parentGroupId: string | null;
  width: number | undefined;
  height: number | undefined;
  aspectRatio: string;
  durationSec: number;
  mediaFileId: string | null;
  providerConfigId: string | null;
  modelId: string | null;
  targetShotId: string | null;
  notes: string;
}

export interface EntityBadgeStyle {
  label: string;
  pillClass: string;
  borderClass: string;
  handleColor: string;
}

export interface UpstreamSummary {
  count: number;
  sourceNames: string[];
  mergedPrompts: string[];
}

/** 解析自由节点载荷为稳定强类型视图 */
export function readFreeformPayload(cn: CanvasNode): FreeformPayloadView {
  const raw = cn.nodeKind === 'freeform' ? cn.freeformPayload : {};
  const rawModality = raw['modality'];
  const modality: 'image' | 'video' | 'text' =
    rawModality === 'video' || rawModality === 'text' ? rawModality : 'image';
  const rawRole = raw['nodeRole'];
  const nodeRole: CanvasFreeformRole =
    rawRole === 'group' || rawRole === 'text' || rawRole === 'image' || rawRole === 'video'
      ? rawRole
      : modality;
  return {
    title: typeof raw['title'] === 'string' && raw['title'].trim() ? raw['title'] : defaultRoleTitle(nodeRole),
    prompt: typeof raw['prompt'] === 'string' ? raw['prompt'] : '',
    modality,
    nodeRole,
    groupColor: typeof raw['groupColor'] === 'string' ? raw['groupColor'] : CANVAS_GROUP_PALETTE[1]!.value,
    parentGroupId: typeof raw['parentGroupId'] === 'string' ? raw['parentGroupId'] : null,
    width: typeof raw['width'] === 'number' && Number.isFinite(raw['width']) ? raw['width'] : undefined,
    height: typeof raw['height'] === 'number' && Number.isFinite(raw['height']) ? raw['height'] : undefined,
    aspectRatio: typeof raw['aspectRatio'] === 'string' ? raw['aspectRatio'] : '16:9',
    durationSec: typeof raw['durationSec'] === 'number' && raw['durationSec'] > 0 ? raw['durationSec'] : 5,
    mediaFileId: typeof raw['mediaFileId'] === 'string' ? raw['mediaFileId'] : null,
    providerConfigId: typeof raw['providerConfigId'] === 'string' ? raw['providerConfigId'] : null,
    modelId: typeof raw['modelId'] === 'string' ? raw['modelId'] : null,
    targetShotId: typeof raw['targetShotId'] === 'string' ? raw['targetShotId'] : null,
    notes: typeof raw['notes'] === 'string' ? raw['notes'] : '',
  };
}

function defaultRoleTitle(role: CanvasFreeformRole): string {
  if (role === 'group') return '场次分组';
  if (role === 'text') return '文本提示词卡';
  if (role === 'video') return 'AI 视频试验';
  return 'AI 生图试验';
}

/** 统一解析画布节点所属的 6 类角色 */
export function resolveCanvasRole(cn: CanvasNode): ResolvedCanvasRole {
  if (cn.nodeKind === 'entity_projection') {
    return cn.refEntityType === 'shot' ? 'shot' : 'asset';
  }
  return readFreeformPayload(cn).nodeRole;
}

/** 颜色编码顶栏胶囊：翡翠绿角色 / 天蓝场景 / 琥珀道具 / 靛蓝分镜 / 紫罗兰视频 */
export function resolveEntityBadgeMeta(
  shotEntity: Shot | null,
  assetEntity: Asset | null,
): EntityBadgeStyle {
  if (shotEntity) {
    if (shotEntity.activeVideoTakeId) {
      return {
        label: '视频',
        pillClass: 'border-violet-500/40 bg-violet-500/15 text-violet-400',
        borderClass: 'border-violet-500/45',
        handleColor: '!bg-violet-500',
      };
    }
    return {
      label: '分镜',
      pillClass: 'border-indigo-500/40 bg-indigo-500/15 text-indigo-400',
      borderClass: 'border-indigo-500/45',
      handleColor: '!bg-indigo-500',
    };
  }
  if (assetEntity?.assetType === 'character') {
    return {
      label: '角色',
      pillClass: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-500',
      borderClass: 'border-emerald-500/45',
      handleColor: '!bg-emerald-500',
    };
  }
  if (assetEntity?.assetType === 'scene') {
    return {
      label: '场景',
      pillClass: 'border-sky-500/40 bg-sky-500/15 text-sky-500',
      borderClass: 'border-sky-500/45',
      handleColor: '!bg-sky-500',
    };
  }
  return {
    label: '道具',
    pillClass: 'border-amber-500/40 bg-amber-500/15 text-amber-500',
    borderClass: 'border-amber-500/45',
    handleColor: '!bg-amber-500',
  };
}

/** 解析画布节点的友好中文标题 */
export function resolveCanvasNodeTitle(
  cn: CanvasNode,
  shotsById: Record<string, Shot>,
  assetsById: Record<string, Asset>,
): string {
  if (cn.nodeKind === 'entity_projection') {
    if (cn.refEntityType === 'shot') {
      const s = shotsById[cn.refEntityId];
      return s ? `镜头 #${s.shotNo}` : '分镜投影';
    }
    if (cn.refEntityType === 'asset') {
      return assetsById[cn.refEntityId]?.name ?? '资产投影';
    }
  }
  return readFreeformPayload(cn).title;
}

/** 解析画布节点的提示词或设定摘要（供节点搜索与总导演协同上下文使用） */
export function resolveCanvasNodeSnippet(
  cn: CanvasNode,
  shotsById: Record<string, Shot>,
  assetsById: Record<string, Asset>,
): string {
  if (cn.nodeKind === 'entity_projection') {
    if (cn.refEntityType === 'shot') return shotsById[cn.refEntityId]?.visualPrompt ?? '';
    if (cn.refEntityType === 'asset') {
      const a = assetsById[cn.refEntityId];
      return a ? a.continuityBrief || a.portraitGenPrompt : '';
    }
    return '';
  }
  const p = readFreeformPayload(cn);
  return p.prompt || p.notes;
}

const ALLOWED_CONNECTION_TARGETS: Record<ResolvedCanvasRole, ResolvedCanvasRole[]> = {
  text: ['text', 'image', 'video'],
  asset: ['image', 'video', 'shot'],
  shot: ['image', 'video', 'shot'],
  image: ['image', 'video'],
  video: ['video'],
  group: [],
};

/** 连线合法性校验（禁止自环、分组容器连线、重复边及非法流向） */
export function validateCanvasConnection(
  sourceNode: CanvasNode | undefined,
  targetNode: CanvasNode | undefined,
  existingEdges: CanvasEdge[],
): { allowed: boolean; reason?: string } {
  if (!sourceNode || !targetNode) return { allowed: false, reason: '连线端点不存在' };
  if (sourceNode.id === targetNode.id) return { allowed: false, reason: '不能将节点连接到自身' };

  const srcRole = resolveCanvasRole(sourceNode);
  const dstRole = resolveCanvasRole(targetNode);
  if (srcRole === 'group' || dstRole === 'group') {
    return { allowed: false, reason: '场次分组容器不参与数据流连线' };
  }
  if (dstRole === 'asset') {
    return { allowed: false, reason: '资产锚点仅作为上游参考输出，不能作为入边目标' };
  }
  if (!ALLOWED_CONNECTION_TARGETS[srcRole].includes(dstRole)) {
    return { allowed: false, reason: `不支持从「${roleZhLabel(srcRole)}」连接到「${roleZhLabel(dstRole)}」` };
  }
  if (existingEdges.some((e) => e.sourceNodeId === sourceNode.id && e.targetNodeId === targetNode.id)) {
    return { allowed: false, reason: '这两个节点之间已存在连线' };
  }
  return { allowed: true };
}

export function roleZhLabel(role: ResolvedCanvasRole): string {
  const map: Record<ResolvedCanvasRole, string> = {
    asset: '资产',
    shot: '分镜',
    text: '文本',
    image: '生图',
    video: '视频',
    group: '分组',
  };
  return map[role];
}

/** 沿入边汇集直接上游参考节点摘要（供 AI 生图/视频节点实时显示） */
export function collectUpstreamSummary(
  targetNodeId: string,
  nodes: CanvasNode[],
  edges: CanvasEdge[],
  shotsById: Record<string, Shot>,
  assetsById: Record<string, Asset>,
): UpstreamSummary {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const sourceNames: string[] = [];
  const mergedPrompts: string[] = [];

  for (const edge of edges) {
    if (edge.targetNodeId !== targetNodeId) continue;
    const src = byId.get(edge.sourceNodeId);
    if (!src) continue;
    sourceNames.push(resolveCanvasNodeTitle(src, shotsById, assetsById));
    const snippet = resolveCanvasNodeSnippet(src, shotsById, assetsById).trim();
    if (snippet && !mergedPrompts.includes(snippet)) {
      mergedPrompts.push(snippet);
    }
  }

  return { count: sourceNames.length, sourceNames, mergedPrompts };
}

/** 合并自由连线 + 从 shot_asset_refs 与尾帧依赖单源派生的平滑边 */
export function buildCanvasFlowEdges(
  nodes: CanvasNode[],
  edges: CanvasEdge[],
  shots: Shot[],
  shotRefsByShotId: Record<string, ShotAssetRef[]>,
  showEdges = true,
): Edge[] {
  if (!showEdges) return [];

  const out: Edge[] = edges.map((e) => ({
    id: e.id,
    source: e.sourceNodeId,
    target: e.targetNodeId,
    type: 'smoothstep',
    label: e.edgeLabel ?? '',
    interactionWidth: 24,
    data: { derived: false },
    style: { stroke: '#818cf8', strokeWidth: 2 },
  }));

  const nodeByRef = new Map<string, string>();
  for (const cn of nodes) {
    if (cn.nodeKind === 'entity_projection') {
      nodeByRef.set(`${cn.refEntityType}:${cn.refEntityId}`, cn.id);
    }
  }

  for (const shot of shots) {
    const shotNodeId = nodeByRef.get(`shot:${shot.id}`);
    if (!shotNodeId) continue;

    for (const ref of shotRefsByShotId[shot.id] ?? []) {
      const assetNodeId = nodeByRef.get(`asset:${ref.assetId}`);
      if (assetNodeId) {
        out.push({
          id: `derived_ref_${ref.id}`,
          source: assetNodeId,
          target: shotNodeId,
          type: 'smoothstep',
          data: { derived: true },
          style: { stroke: '#10b981', strokeDasharray: '5 4', strokeWidth: 1.5 },
        });
      }
    }

    if (shot.tailFrameFromShotId) {
      const prevShotNodeId = nodeByRef.get(`shot:${shot.tailFrameFromShotId}`);
      if (prevShotNodeId) {
        out.push({
          id: `derived_tail_${shot.id}`,
          source: prevShotNodeId,
          target: shotNodeId,
          type: 'smoothstep',
          label: shot.continuityStatus === 'stale_upstream' ? '尾帧过期' : '尾帧衔接',
          animated: shot.continuityStatus === 'stale_upstream',
          data: { derived: true },
          style: {
            stroke: shot.continuityStatus === 'stale_upstream' ? '#f59e0b' : '#6366f1',
            strokeWidth: 1.8,
          },
        });
      }
    }
  }

  return out;
}

/** 将画布节点列表转换为 VueFlow 节点数组（强制父分组前置并置底 zIndex:-1） */
export function buildCanvasFlowNodes(nodes: CanvasNode[]): Node[] {
  const validGroupIds = new Set<string>();
  for (const cn of nodes) {
    if (resolveCanvasRole(cn) === 'group') validGroupIds.add(cn.id);
  }
  const groups: Node[] = [];
  const others: Node[] = [];

  for (const cn of nodes) {
    const role = resolveCanvasRole(cn);
    const payload = cn.nodeKind === 'freeform' ? readFreeformPayload(cn) : null;
    const parentId =
      payload?.parentGroupId && payload.parentGroupId !== cn.id && validGroupIds.has(payload.parentGroupId)
        ? payload.parentGroupId
        : null;
    const nodeType =
      cn.nodeKind === 'entity_projection'
        ? 'entity'
        : role === 'text' || role === 'group'
          ? 'textGroup'
          : 'freeform';
    const groupW = payload?.width ?? Math.max(cn.width, 520);
    const groupH = payload?.height ?? 340;

    const item: Node = {
      id: cn.id,
      type: nodeType,
      position: { x: cn.x, y: cn.y },
      ...(parentId ? { parentNode: parentId } : {}),
      ...(role === 'group' ? { zIndex: -1, style: { width: `${groupW}px`, height: `${groupH}px` } } : {}),
      data: { canvasNode: cn },
    };
    if (role === 'group') groups.push(item);
    else others.push(item);
  }
  return [...groups, ...others];
}
