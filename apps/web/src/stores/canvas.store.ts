import type { CanvasEdge, CanvasNode, CutDeskSseEvent } from '@cutdesk/shared';
import { defineStore } from 'pinia';
import { ref, shallowRef } from 'vue';
import { apiRequest } from '../api/http.js';

export interface CanvasFreeformTakeItem {
  id: string;
  mediaFileId: string;
  modelId: string | null;
  versionNo: number;
}

export type CanvasFreeformRole = 'image' | 'video' | 'text' | 'group';

export interface CreateFreeformNodeParams {
  projectId: string;
  episodeId?: string | null;
  title: string;
  prompt?: string;
  nodeRole?: CanvasFreeformRole;
  modality?: 'image' | 'video' | 'text';
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  groupColor?: string;
  parentGroupId?: string | null;
  aspectRatio?: string;
  durationSec?: number;
  providerConfigId?: string | null;
  modelId?: string | null;
  targetShotId?: string | null;
  notes?: string;
  skipReload?: boolean;
}

export interface CanvasBatchNodeUpdate {
  nodeId: string;
  x: number;
  y: number;
  width?: number;
  freeformPayload?: Record<string, unknown>;
}

/** 钳制服务端顶层 width 上限（后端命令约束 <= 1200，分组真实宽高另存于 freeformPayload） */
function clampNodeColumnWidth(width: number): number {
  return Math.max(160, Math.min(1200, Math.round(width)));
}

/** 单源双视图无限画布 Store（shallowRef 隔离大数组，实体投影零冗余直接消费 projectGraphStore） */
export const useCanvasStore = defineStore('canvas', () => {
  const projectId = ref<string | null>(null);
  const episodeId = ref<string | null>(null);
  const loading = ref(false);
  const nodes = shallowRef<CanvasNode[]>([]);
  const edges = shallowRef<CanvasEdge[]>([]);
  const freeformTakesByNodeId = shallowRef<Record<string, CanvasFreeformTakeItem[]>>({});
  const zoomLevel = ref(1);

  let loadSeq = 0;

  async function loadCanvas(pid: string, epId?: string | null): Promise<void> {
    const seq = ++loadSeq;
    loading.value = true;
    projectId.value = pid;
    episodeId.value = epId ?? null;
    try {
      const qs = epId ? `?episodeId=${encodeURIComponent(epId)}` : '';
      const data = await apiRequest<{
        nodes: CanvasNode[];
        edges: CanvasEdge[];
        freeformTakesByNodeId: Record<string, CanvasFreeformTakeItem[]>;
      }>(`/api/v1/studio/projects/${pid}/canvas${qs}`);
      if (seq !== loadSeq) return;
      nodes.value = data.nodes;
      edges.value = data.edges;
      freeformTakesByNodeId.value = data.freeformTakesByNodeId;
    } finally {
      if (seq === loadSeq) loading.value = false;
    }
  }

  async function syncProjections(pid: string, epId?: string | null): Promise<number> {
    const res = await apiRequest<{ createdCount: number }>(
      `/api/v1/studio/projects/${pid}/canvas/sync-projections`,
      { method: 'POST', body: { ...(epId ? { episodeId: epId } : {}) } },
    );
    await loadCanvas(pid, epId);
    return res.createdCount;
  }

  async function dropAssetNode(params: { projectId: string; assetId: string; x: number; y: number }): Promise<CanvasNode> {
    const res = await apiRequest<{ output: CanvasNode }>(
      `/api/v1/studio/projects/${params.projectId}/canvas/nodes`,
      {
        method: 'POST',
        body: {
          episodeId: null,
          nodeKind: 'entity_projection',
          refEntityType: 'asset',
          refEntityId: params.assetId,
          x: Math.round(params.x),
          y: Math.round(params.y),
          width: 260,
        },
      },
    );
    nodes.value = [...nodes.value, res.output];
    return res.output;
  }

  async function createFreeformNode(params: CreateFreeformNodeParams): Promise<CanvasNode> {
    const role: CanvasFreeformRole =
      params.nodeRole ?? (params.modality === 'video' ? 'video' : params.modality === 'text' ? 'text' : 'image');
    const modality: 'image' | 'video' | 'text' =
      params.modality ?? (role === 'video' ? 'video' : role === 'text' || role === 'group' ? 'text' : 'image');
    const rawWidth = params.width ?? (role === 'group' ? 560 : role === 'text' ? 290 : 320);
    const payload: Record<string, unknown> = {
      title: params.title,
      prompt: params.prompt ?? '',
      modality,
      nodeRole: role,
      takeIds: [],
      notes: params.notes ?? '',
      ...(params.groupColor ? { groupColor: params.groupColor } : {}),
      ...(params.parentGroupId !== undefined ? { parentGroupId: params.parentGroupId } : {}),
      ...(role === 'group' ? { width: Math.round(rawWidth), height: Math.round(params.height ?? 360) } : {}),
      ...(params.aspectRatio ? { aspectRatio: params.aspectRatio } : {}),
      ...(params.durationSec !== undefined ? { durationSec: params.durationSec } : {}),
      ...(params.providerConfigId !== undefined ? { providerConfigId: params.providerConfigId } : {}),
      ...(params.modelId !== undefined ? { modelId: params.modelId } : {}),
      ...(params.targetShotId !== undefined ? { targetShotId: params.targetShotId } : {}),
    };

    const res = await apiRequest<{ output: CanvasNode }>(
      `/api/v1/studio/projects/${params.projectId}/canvas/nodes`,
      {
        method: 'POST',
        body: {
          episodeId: params.episodeId ?? null,
          nodeKind: 'freeform',
          x: Math.round(params.x ?? 360),
          y: Math.round(params.y ?? 140),
          width: clampNodeColumnWidth(rawWidth),
          freeformPayload: payload,
        },
      },
    );
    if (params.skipReload) nodes.value = [...nodes.value, res.output];
    else await loadCanvas(params.projectId, params.episodeId);
    return res.output;
  }

  async function moveNode(nodeId: string, x: number, y: number): Promise<void> {
    const rx = Math.round(x);
    const ry = Math.round(y);
    nodes.value = nodes.value.map((n) => (n.id === nodeId ? { ...n, x: rx, y: ry } : n));
    await apiRequest(`/api/v1/studio/canvas/nodes/${nodeId}`, { method: 'PATCH', body: { x: rx, y: ry } });
  }

  async function updateNode(
    nodeId: string,
    patch: { x?: number; y?: number; width?: number; freeformPayload?: Record<string, unknown> },
  ): Promise<void> {
    const body: Record<string, unknown> = {};
    if (patch.x !== undefined) body['x'] = Math.round(patch.x);
    if (patch.y !== undefined) body['y'] = Math.round(patch.y);
    if (patch.width !== undefined) body['width'] = clampNodeColumnWidth(patch.width);
    if (patch.freeformPayload !== undefined) body['freeformPayload'] = patch.freeformPayload;

    nodes.value = nodes.value.map((n) => {
      if (n.id !== nodeId) return n;
      const nextX = patch.x !== undefined ? Math.round(patch.x) : n.x;
      const nextY = patch.y !== undefined ? Math.round(patch.y) : n.y;
      const nextW = patch.width !== undefined ? clampNodeColumnWidth(patch.width) : n.width;
      return n.nodeKind === 'freeform'
        ? { ...n, x: nextX, y: nextY, width: nextW, freeformPayload: patch.freeformPayload ?? n.freeformPayload }
        : { ...n, x: nextX, y: nextY, width: nextW };
    });
    await apiRequest(`/api/v1/studio/canvas/nodes/${nodeId}`, { method: 'PATCH', body });
  }

  async function updateFreeformNode(nodeId: string, payload: Record<string, unknown>): Promise<void> {
    await updateNode(nodeId, { freeformPayload: payload });
  }

  async function batchUpdateNodes(updates: CanvasBatchNodeUpdate[]): Promise<void> {
    if (updates.length === 0) return;
    const byId = new Map(updates.map((u) => [u.nodeId, u]));
    nodes.value = nodes.value.map((n) => {
      const hit = byId.get(n.id);
      if (!hit) return n;
      const nextX = Math.round(hit.x);
      const nextY = Math.round(hit.y);
      const nextW = hit.width !== undefined ? clampNodeColumnWidth(hit.width) : n.width;
      return n.nodeKind === 'freeform'
        ? { ...n, x: nextX, y: nextY, width: nextW, freeformPayload: hit.freeformPayload ?? n.freeformPayload }
        : { ...n, x: nextX, y: nextY, width: nextW };
    });
    await Promise.all(
      updates.map((u) => {
        const body: Record<string, unknown> = { x: Math.round(u.x), y: Math.round(u.y) };
        if (u.width !== undefined) body['width'] = clampNodeColumnWidth(u.width);
        if (u.freeformPayload !== undefined) body['freeformPayload'] = u.freeformPayload;
        return apiRequest(`/api/v1/studio/canvas/nodes/${u.nodeId}`, { method: 'PATCH', body });
      }),
    );
  }

  async function deleteNode(nodeId: string): Promise<void> {
    await apiRequest(`/api/v1/studio/canvas/nodes/${nodeId}`, { method: 'DELETE' });
    nodes.value = nodes.value.filter((n) => n.id !== nodeId);
    edges.value = edges.value.filter((e) => e.sourceNodeId !== nodeId && e.targetNodeId !== nodeId);
  }

  async function createEdge(
    sourceNodeId: string,
    targetNodeId: string,
    edgeLabel = '',
    skipReload = false,
  ): Promise<CanvasEdge | null> {
    if (!projectId.value) return null;
    const res = await apiRequest<{ output: CanvasEdge }>(
      `/api/v1/studio/projects/${projectId.value}/canvas/edges`,
      { method: 'POST', body: { episodeId: episodeId.value, sourceNodeId, targetNodeId, edgeLabel } },
    );
    if (skipReload) edges.value = [...edges.value, res.output];
    else await loadCanvas(projectId.value, episodeId.value);
    return res.output;
  }

  async function deleteEdge(edgeId: string): Promise<void> {
    edges.value = edges.value.filter((e) => e.id !== edgeId);
    await apiRequest(`/api/v1/studio/canvas/edges/${edgeId}`, { method: 'DELETE' });
  }

  /** 扇出对比（Fork Branch）：复制同提示词同配置的兄弟节点并自动克隆全部上游入边 */
  async function forkFreeformNode(sourceNodeId: string): Promise<CanvasNode | null> {
    const src = nodes.value.find((n) => n.id === sourceNodeId);
    if (!src || src.nodeKind !== 'freeform' || !projectId.value) return null;
    const p = src.freeformPayload;
    const role = (typeof p['nodeRole'] === 'string'
      ? p['nodeRole']
      : p['modality'] === 'video' ? 'video' : p['modality'] === 'text' ? 'text' : 'image') as CanvasFreeformRole;
    const baseTitle = (typeof p['title'] === 'string' ? p['title'] : '自由节点').replace(/\s*·\s*分支\d*$/, '');
    const created = await createFreeformNode({
      projectId: projectId.value,
      episodeId: src.episodeId ?? episodeId.value,
      title: `${baseTitle} · 分支`,
      prompt: typeof p['prompt'] === 'string' ? p['prompt'] : '',
      nodeRole: role,
      modality: role === 'video' ? 'video' : role === 'text' ? 'text' : 'image',
      x: src.x,
      y: src.y + 420,
      width: src.width,
      parentGroupId: typeof p['parentGroupId'] === 'string' ? p['parentGroupId'] : null,
      aspectRatio: typeof p['aspectRatio'] === 'string' ? p['aspectRatio'] : undefined,
      durationSec: typeof p['durationSec'] === 'number' ? p['durationSec'] : undefined,
      providerConfigId: typeof p['providerConfigId'] === 'string' ? p['providerConfigId'] : null,
      modelId: typeof p['modelId'] === 'string' ? p['modelId'] : null,
      targetShotId: typeof p['targetShotId'] === 'string' ? p['targetShotId'] : null,
      notes: typeof p['notes'] === 'string' ? p['notes'] : '',
      skipReload: true,
    });
    const incoming = edges.value.filter((e) => e.targetNodeId === sourceNodeId);
    await Promise.all(incoming.map((e) => createEdge(e.sourceNodeId, created.id, e.edgeLabel ?? '', true)));
    return created;
  }

  async function generateFreeform(
    nodeId: string,
    prompt?: string,
    providerConfigIds?: string[],
    modelId?: string,
  ): Promise<void> {
    await apiRequest(`/api/v1/studio/canvas/nodes/${nodeId}/generate`, {
      method: 'POST',
      body: {
        ...(prompt ? { prompt } : {}),
        ...(providerConfigIds && providerConfigIds.length > 0 ? { providerConfigIds } : {}),
        ...(modelId ? { modelId } : {}),
      },
    });
  }

  async function promoteTakeToShot(sourceTakeId: string, targetShotId: string): Promise<void> {
    await apiRequest('/api/v1/studio/canvas/promote-take', {
      method: 'POST',
      body: { sourceTakeId, targetShotId },
    });
  }

  function applySseEventsBatch(events: CutDeskSseEvent[]): void {
    if (!projectId.value) return;
    const hit = events.some((evt) => {
      const p = evt.payload;
      return (
        p.type === 'entity.updated' &&
        p.projectId === projectId.value &&
        (p.entityType === 'canvas_node' || p.entityType === 'canvas_edge')
      );
    });
    if (hit) void loadCanvas(projectId.value, episodeId.value);
  }

  return {
    projectId,
    episodeId,
    loading,
    nodes,
    edges,
    freeformTakesByNodeId,
    zoomLevel,
    loadCanvas,
    syncProjections,
    dropAssetNode,
    createFreeformNode,
    moveNode,
    updateNode,
    updateFreeformNode,
    batchUpdateNodes,
    deleteNode,
    createEdge,
    deleteEdge,
    forkFreeformNode,
    generateFreeform,
    promoteTakeToShot,
    applySseEventsBatch,
  };
});
