import type { Asset, CanvasNode } from '@cutdesk/shared';
import { ref, type ComputedRef, type Ref } from 'vue';
import {
  useCanvasStore,
  type CanvasBatchNodeUpdate,
  type CanvasFreeformRole,
} from '../../stores/canvas.store.js';
import { useDirectorStore } from '../../stores/director.store.js';
import { useHistoryStore } from '../../stores/history.store.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import { useTelemetryStore } from '../../stores/telemetry.store.js';
import {
  CANVAS_GROUP_PALETTE,
  resolveCanvasNodeSnippet,
  resolveCanvasNodeTitle,
  resolveCanvasRole,
  roleZhLabel,
  validateCanvasConnection,
} from './canvas-graph-builder.js';
import {
  collectGroupIdSet,
  computeSmartLayeredLayout,
  estimateCanvasNodeSize,
  getAbsoluteNodePosition,
  type NodeBoxSize,
} from './canvas-layout.js';
import { useCanvasGrouping } from './useCanvasGrouping.js';

export interface CanvasActionsContext {
  selectedIds: Ref<string[]>;
  highlightedNodeId: Ref<string | null>;
  measuredDims: ComputedRef<Map<string, NodeBoxSize>>;
  canvasSize: Ref<{ width: number; height: number }>;
  setCenter: (x: number, y: number, opts?: { zoom?: number; duration?: number }) => Promise<boolean>;
  fitView: (opts?: { padding?: number; duration?: number }) => Promise<boolean>;
}

/** 无限画布节点创作、连线校验、扇出对比、智能整理、聚光灯聚焦与总导演协同编排 */
export function useCanvasActions(ctx: CanvasActionsContext) {
  const canvas = useCanvasStore();
  const graph = useProjectGraphStore();
  const history = useHistoryStore();
  const director = useDirectorStore();
  const system = useSystemStore();
  const telemetry = useTelemetryStore();

  const grouping = useCanvasGrouping({
    selectedIds: ctx.selectedIds,
    measuredDims: ctx.measuredDims,
  });

  const syncing = ref(false);
  const lastArrangeUndo = ref<CanvasBatchNodeUpdate[] | null>(null);
  let spotlightTimer: number | null = null;

  function triggerSpotlight(nodeId: string): void {
    if (spotlightTimer !== null) window.clearTimeout(spotlightTimer);
    ctx.highlightedNodeId.value = nodeId;
    spotlightTimer = window.setTimeout(() => {
      ctx.highlightedNodeId.value = null;
      spotlightTimer = null;
    }, 2000);
  }

  function disposeTimers(): void {
    if (spotlightTimer !== null) {
      window.clearTimeout(spotlightTimer);
      spotlightTimer = null;
    }
  }

  function refreshHistory(): void {
    if (graph.project?.id) void history.loadHistory(graph.project.id);
  }

  function focusNodeById(nodeId: string, zoom = 0.98): void {
    const target = canvas.nodes.find((n) => n.id === nodeId);
    if (!target) return;
    const byId = new Map(canvas.nodes.map((n) => [n.id, n]));
    const groupIds = collectGroupIdSet(canvas.nodes);
    const abs = getAbsoluteNodePosition(target, byId, groupIds);
    const sz = estimateCanvasNodeSize(target, ctx.measuredDims.value);
    ctx.selectedIds.value = [nodeId];
    triggerSpotlight(nodeId);
    void ctx.setCenter(abs.x + sz.width / 2, abs.y + sz.height / 2, { zoom, duration: 340 });
  }

  async function handleSyncProjections(): Promise<void> {
    if (!graph.project) return;
    syncing.value = true;
    try {
      const created = await canvas.syncProjections(graph.project.id, graph.activeEpisodeId);
      system.pushToast(created > 0 ? `已同步 ${created} 个剧目资产与分镜` : '全部资产与分镜已同步', 'success', 2200);
    } catch (err) {
      system.pushToast(err instanceof Error ? err.message : '同步剧目实体失败', 'error', 3000);
    } finally {
      syncing.value = false;
    }
  }

  async function createNodeAt(role: CanvasFreeformRole, pos?: { x: number; y: number }): Promise<CanvasNode | null> {
    if (!graph.project) return null;
    const roleCount = canvas.nodes.filter((n) => resolveCanvasRole(n) === role).length + 1;
    const titlePrefix =
      role === 'group' ? '场次分组' : role === 'text' ? '文本提示词卡' : role === 'video' ? 'AI 视频试验' : 'AI 生图试验';
    const x = pos?.x ?? 160 + (canvas.nodes.length % 5) * 56;
    const y = pos?.y ?? 120 + (canvas.nodes.length % 4) * 56;
    try {
      const created = await canvas.createFreeformNode({
        projectId: graph.project.id,
        episodeId: graph.activeEpisodeId,
        title: `${titlePrefix} #${roleCount}`,
        nodeRole: role,
        modality: role === 'video' ? 'video' : role === 'text' || role === 'group' ? 'text' : 'image',
        x,
        y,
        ...(role === 'group' ? { width: 560, height: 360, groupColor: CANVAS_GROUP_PALETTE[1]!.value } : {}),
        skipReload: true,
      });
      ctx.selectedIds.value = [created.id];
      refreshHistory();
      return created;
    } catch (err) {
      system.pushToast(err instanceof Error ? err.message : '新建节点失败', 'error', 3000);
      return null;
    }
  }

  async function handleDropAsset(asset: Asset): Promise<void> {
    if (!graph.project) return;
    try {
      const created = await canvas.dropAssetNode({
        projectId: graph.project.id,
        assetId: asset.id,
        x: 80 + (canvas.nodes.length % 5) * 290,
        y: 60 + Math.floor(canvas.nodes.length / 5) * 240,
      });
      refreshHistory();
      focusNodeById(created.id, 0.95);
      system.pushToast(`已将「${asset.name}」投放到画布`, 'success', 1800);
    } catch (err) {
      system.pushToast(err instanceof Error ? err.message : '投放资产失败', 'error', 3000);
    }
  }

  async function handleSpawnDownstream(payload: {
    sourceNodeId: string;
    targetRole: 'image' | 'video';
    prompt?: string;
  }): Promise<void> {
    if (!graph.project) return;
    const src = canvas.nodes.find((n) => n.id === payload.sourceNodeId);
    if (!src) return;
    const byId = new Map(canvas.nodes.map((n) => [n.id, n]));
    const groupIds = collectGroupIdSet(canvas.nodes);
    const abs = getAbsoluteNodePosition(src, byId, groupIds);
    const sz = estimateCanvasNodeSize(src, ctx.measuredDims.value);
    const created = await createNodeAt(payload.targetRole, { x: abs.x + sz.width + 110, y: abs.y });
    if (!created) return;
    if (payload.prompt && created.nodeKind === 'freeform') {
      await canvas.updateFreeformNode(created.id, { ...created.freeformPayload, prompt: payload.prompt });
    }
    try {
      await canvas.createEdge(src.id, created.id, '', true);
      focusNodeById(created.id, 0.95);
      system.pushToast(`已派生并连入「${payload.targetRole === 'video' ? 'AI 视频' : 'AI 生图'}」节点`, 'success', 1800);
    } catch (err) {
      system.pushToast(err instanceof Error ? err.message : '派生连线失败', 'error', 2800);
    }
  }

  async function handleForkNode(sourceNodeId: string): Promise<void> {
    try {
      const forked = await canvas.forkFreeformNode(sourceNodeId);
      if (!forked) return;
      refreshHistory();
      focusNodeById(forked.id, 0.92);
      system.pushToast('已克隆同输入分支与上游连线，切换模型即可多模 PK', 'success', 2400);
    } catch (err) {
      system.pushToast(err instanceof Error ? err.message : '扇出分支失败', 'error', 3000);
    }
  }

  async function handleConnectNodes(sourceId: string, targetId: string): Promise<void> {
    const src = canvas.nodes.find((n) => n.id === sourceId);
    const dst = canvas.nodes.find((n) => n.id === targetId);
    const check = validateCanvasConnection(src, dst, canvas.edges);
    if (!check.allowed) {
      system.pushToast(check.reason ?? '不支持该连线方向', 'warn', 2400);
      return;
    }
    try {
      await canvas.createEdge(sourceId, targetId, '', true);
      refreshHistory();
    } catch (err) {
      system.pushToast(err instanceof Error ? err.message : '创建连线失败', 'error', 2800);
    }
  }

  async function handleDeleteEdge(edgeId: string): Promise<void> {
    try {
      await canvas.deleteEdge(edgeId);
      refreshHistory();
      system.pushToast('已断开连线', 'info', 1600);
    } catch (err) {
      system.pushToast(err instanceof Error ? err.message : '断开连线失败', 'error', 2800);
    }
  }

  async function handleDeleteNodes(nodeIds: string[]): Promise<void> {
    if (nodeIds.length === 0) return;
    try {
      await Promise.all(nodeIds.map((id) => canvas.deleteNode(id)));
      ctx.selectedIds.value = ctx.selectedIds.value.filter((id) => !nodeIds.includes(id));
      telemetry.selectedCanvasNodeIds = ctx.selectedIds.value;
      refreshHistory();
      system.pushToast(`已删除 ${nodeIds.length} 个画布节点（支持 ⌘Z 撤销）`, 'info', 2000);
    } catch (err) {
      system.pushToast(err instanceof Error ? err.message : '删除节点失败', 'error', 3000);
    }
  }

  async function handleAutoArrange(): Promise<void> {
    const ratio = ctx.canvasSize.value.height > 0 ? ctx.canvasSize.value.width / ctx.canvasSize.value.height : 1.6;
    const { updates, undoSnapshot } = computeSmartLayeredLayout(
      canvas.nodes,
      canvas.edges,
      ctx.measuredDims.value,
      { aspectRatio: ratio },
    );
    if (updates.length === 0) return;
    try {
      await canvas.batchUpdateNodes(updates);
      lastArrangeUndo.value = undoSnapshot;
      refreshHistory();
      void ctx.fitView({ padding: 0.16, duration: 320 });
      system.pushToast('已完成拓扑分层智能整理', 'success', 2000);
    } catch (err) {
      system.pushToast(err instanceof Error ? err.message : '智能整理失败', 'error', 3000);
    }
  }

  async function handleUndoArrange(): Promise<void> {
    if (!lastArrangeUndo.value) return;
    try {
      await canvas.batchUpdateNodes(lastArrangeUndo.value);
      lastArrangeUndo.value = null;
      refreshHistory();
      system.pushToast('已恢复智能整理前的布局', 'info', 1800);
    } catch (err) {
      system.pushToast(err instanceof Error ? err.message : '恢复布局失败', 'error', 2800);
    }
  }

  async function handleAskDirector(explicitNodeIds?: string[]): Promise<void> {
    const pid = graph.project?.id ?? telemetry.activeProjectId;
    if (!pid) {
      system.pushToast('请先进入剧目后再召唤总导演', 'warn', 2400);
      return;
    }
    const targetIds = explicitNodeIds ?? ctx.selectedIds.value;
    const picked = canvas.nodes.filter((n) => targetIds.includes(n.id));
    system.directorOpen = true;
    if (picked.length === 0) {
      system.pushToast('已展开 AI 总导演协同抽屉', 'info', 1600);
      return;
    }
    const lines = picked.slice(0, 8).map((n, idx) => {
      const role = roleZhLabel(resolveCanvasRole(n));
      const title = resolveCanvasNodeTitle(n, graph.shotsById, graph.assetsById);
      const snippet = resolveCanvasNodeSnippet(n, graph.shotsById, graph.assetsById).trim().slice(0, 180);
      return `${idx + 1}. [${role}] ${title}${snippet ? `：${snippet}` : ''}`;
    });
    const message = `我在无限画布中选中了以下 ${picked.length} 个节点，请结合剧目资产与上下文帮我审视、优化提示词或推进后续生成：\n${lines.join('\n')}`;
    telemetry.selectedCanvasNodeIds = picked.map((n) => n.id);
    try {
      await director.sendMessage(pid, message);
    } catch (err) {
      system.pushToast(err instanceof Error ? err.message : '向总导演发送上下文失败', 'error', 3000);
    }
  }

  async function handleUndo(): Promise<void> {
    const undone = await history.undoLatest();
    if (!undone) return;
    if (graph.project?.id) await canvas.loadCanvas(graph.project.id, graph.activeEpisodeId);
    system.pushToast(`已撤销：${undone.label}`, 'info', 2000);
  }

  async function handleRedo(): Promise<void> {
    const redone = await history.redoLatest();
    if (!redone) return;
    if (graph.project?.id) await canvas.loadCanvas(graph.project.id, graph.activeEpisodeId);
    system.pushToast(`已重做：${redone.label}`, 'info', 2000);
  }

  return {
    ...grouping,
    syncing,
    lastArrangeUndo,
    disposeTimers,
    focusNodeById,
    handleSyncProjections,
    createNodeAt,
    handleDropAsset,
    handleSpawnDownstream,
    handleForkNode,
    handleConnectNodes,
    handleDeleteEdge,
    handleDeleteNodes,
    handleAutoArrange,
    handleUndoArrange,
    handleAskDirector,
    handleUndo,
    handleRedo,
  };
}
