<script setup lang="ts">
import type { CanvasNode } from '@cutdesk/shared';
import { SelectionMode, VueFlow, useVueFlow, type Connection, type EdgeMouseEvent, type NodeDragEvent, type NodeMouseEvent, type ViewportTransform } from '@vue-flow/core';
import '@vue-flow/core/dist/style.css';
import '@vue-flow/core/dist/theme-default.css';
import { RefreshCw, Unlink2, X } from 'lucide-vue-next';
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { apiRequest } from '../../api/http.js';
import ImageEditStudioModal from '../../components/image-edit/ImageEditStudioModal.vue';
import StudioSplitter from '../../components/shared/StudioSplitter.vue';
import { useCanvasStore, type CanvasFreeformRole, type CanvasFreeformTakeItem } from '../../stores/canvas.store.js';
import { useDirectorBridgeStore } from '../../stores/director-bridge.store.js';
import { useHistoryStore } from '../../stores/history.store.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import { useTelemetryStore } from '../../stores/telemetry.store.js';
import StoryboardStage from '../studio-pipeline/StoryboardStage.vue';
import { buildCanvasFlowEdges, buildCanvasFlowNodes, CANVAS_GROUP_PALETTE, readFreeformPayload, resolveCanvasRole } from './canvas-graph-builder.js';
import { computeNodesBoundingRect, getSelectionRootNodes, type NodeBoxSize } from './canvas-layout.js';
import CanvasAnchorSidebar from './CanvasAnchorSidebar.vue';
import CanvasContextMenu, { type CanvasContextAction, type CanvasContextMenuState } from './CanvasContextMenu.vue';
import CanvasControlsDock, { type CanvasPointerTool } from './CanvasControlsDock.vue';
import CanvasEntityNode from './CanvasEntityNode.vue';
import CanvasFreeformNode from './CanvasFreeformNode.vue';
import CanvasNodeSearch from './CanvasNodeSearch.vue';
import CanvasOverlayHud from './CanvasOverlayHud.vue';
import CanvasSelectionToolbar from './CanvasSelectionToolbar.vue';
import CanvasTextGroupNode from './CanvasTextGroupNode.vue';
import CanvasTopBar, { type StudioCanvasViewMode } from './CanvasTopBar.vue';
import CharacterRelationGraph from './CharacterRelationGraph.vue';
import { useCanvasActions } from './useCanvasActions.js';
import { useCanvasShortcuts } from './useCanvasShortcuts.js';

const route = useRoute();
const router = useRouter();
const graph = useProjectGraphStore();
const history = useHistoryStore();
const canvas = useCanvasStore();
const telemetry = useTelemetryStore();
const system = useSystemStore();
const bridge = useDirectorBridgeStore();

const { fitView, zoomTo, setCenter, findNode, screenToFlowCoordinate, getSelectedNodes } =
  useVueFlow('cutdesk-canvas');

const canvasWrapRef = ref<HTMLElement | null>(null);
const canvasSize = ref({ width: 1200, height: 760 });
const viewportState = ref({ x: 0, y: 0, zoom: 1 });
const parseCanvasTab = (tab: unknown): StudioCanvasViewMode => (tab === 'graph' ? 'relations' : tab === 'split_dual' ? 'split_dual' : 'canvas');
const viewMode = ref<StudioCanvasViewMode>(parseCanvasTab(route.query['tab']));
const sidebarCollapsed = ref(true);
const splitWidth = ref(500);
const pointerTool = ref<CanvasPointerTool>('move');
const spacePressed = ref(false);
const showMinimap = ref(true);
const snapToGrid = ref(true);
const showEdges = ref(true);
const searchOpen = ref(false);
const selectedIds = ref<string[]>([]);
const highlightedNodeId = ref<string | null>(null);
const contextMenu = ref<CanvasContextMenuState | null>(null);
const edgeDisconnect = ref<{ id: string; x: number; y: number } | null>(null);
const previewImageUrl = ref<string | null>(null);
const freeformEditTarget = ref<{ nodeId: string; sourceMediaId: string; title: string; subtitle: string; aspectRatio: string } | null>(null);

const effectivePointerTool = computed<CanvasPointerTool>(() => (spacePressed.value ? 'hand' : pointerTool.value));
const selectedIdSet = computed(() => new Set(selectedIds.value));

const measuredDims = computed(() => {
  const map = new Map<string, NodeBoxSize>();
  for (const cn of canvas.nodes) {
    const vfNode = findNode(cn.id);
    if (vfNode && vfNode.dimensions.width > 16 && vfNode.dimensions.height > 16) {
      map.set(cn.id, { width: vfNode.dimensions.width, height: vfNode.dimensions.height });
    }
  }
  return map;
});

const actions = useCanvasActions({ selectedIds, highlightedNodeId, measuredDims, canvasSize, setCenter, fitView });

useCanvasShortcuts({
  isActive: () => viewMode.value !== 'relations',
  canvasWrapRef, canvasSize, pointerTool, spacePressed, selectedIds,
  onOpenSearch: () => { searchOpen.value = true; },
  onDuplicate: () => { void actions.handleDuplicateSelection(); },
  onDeleteSelected: () => { void actions.handleDeleteNodes([...selectedIds.value]); },
  onEscape: () => { contextMenu.value = null; edgeDisconnect.value = null; previewImageUrl.value = null; selectedIds.value = []; syncTelemetrySelection([]); },
  onGlobalClick: () => { if (contextMenu.value) contextMenu.value = null; if (edgeDisconnect.value) edgeDisconnect.value = null; },
});

async function ensureProjectLoaded(): Promise<void> {
  const paramId = typeof route.params['projectId'] === 'string' ? route.params['projectId'] : null;
  let pid = paramId || graph.project?.id || telemetry.activeProjectId;
  if (!pid) {
    const projects = await apiRequest<Array<{ id: string }>>('/api/v1/projects');
    pid = projects[0]?.id ?? null;
  }
  if (!pid) return;
  if (graph.project?.id !== pid) await graph.loadProjectGraph(pid);
  telemetry.setActiveProject(pid);
  telemetry.activeEpisodeId = graph.activeEpisodeId;
  if (route.params['projectId'] !== pid) {
    await router.replace({ path: `/canvas/${pid}`, query: route.query });
  }
  await Promise.all([canvas.loadCanvas(pid, graph.activeEpisodeId), history.loadHistory(pid)]);
}

watch(() => route.query['tab'], (tab) => { viewMode.value = parseCanvasTab(tab); });
watch(() => route.params['projectId'], () => { void ensureProjectLoaded(); });
watch(() => graph.activeEpisodeId, (epId) => {
  if (graph.project?.id) void canvas.loadCanvas(graph.project.id, epId);
});
watch(viewMode, (mode) => {
  telemetry.surface = mode === 'split_dual' ? 'split_dual' : 'canvas';
  telemetry.setActiveTab(mode === 'relations' ? 'graph' : mode);
  if (mode === 'split_dual') sidebarCollapsed.value = true;
}, { immediate: true });

// 响应总导演 focus_canvas_node 聚焦定位
watch(() => [telemetry.selectedCanvasNodeIds[0] ?? null, canvas.nodes.length] as const, ([focusedId]) => {
  if (!focusedId || selectedIds.value[0] === focusedId) return;
  if (!canvas.nodes.some((n) => n.id === focusedId)) return;
  if (viewMode.value === 'relations') switchViewMode('canvas');
  actions.focusNodeById(focusedId, 1);
}, { immediate: true });

// 响应 set_control(canvas_tab) 切换无限画布 / 关系图谱 / 双栏
watch(() => bridge.pendingControl, (ctrl) => {
  if (!ctrl || ctrl.controlKey !== 'canvas_tab') return;
  const val = typeof ctrl.controlValue === 'string' ? ctrl.controlValue : '';
  if (val === 'graph' || val === 'relations') { switchViewMode('relations'); bridge.reportControlResult(ctrl.id, 'applied'); }
  else if (val === 'split_dual') { switchViewMode('split_dual'); bridge.reportControlResult(ctrl.id, 'applied'); }
  else if (val === 'canvas') { switchViewMode('canvas'); bridge.reportControlResult(ctrl.id, 'applied'); }
  else bridge.reportControlResult(ctrl.id, 'invalid_target', `无效的画布标签页 "${val}"`);
}, { immediate: true });

// 消费 canvas_node_prompt 安全预填到指定或当前选中的自由节点
watch(() => [bridge.pendingFormFill, canvas.nodes.length] as const, ([fill]) => {
  if (!fill || fill.formTarget !== 'canvas_node_prompt') return;
  const targetId = fill.entityId ?? selectedIds.value[0] ?? null;
  const target = (targetId ? canvas.nodes.find((n) => n.id === targetId && n.nodeKind === 'freeform') : null)
    ?? canvas.nodes.find((n) => n.nodeKind === 'freeform');
  if (!target || target.nodeKind !== 'freeform') return;
  if (telemetry.dirtyEntityIds.includes(target.id)) {
    system.pushToast('目标画布节点正处于未保存编辑态，已保护内容不被 AI 覆盖', 'warn', 3000);
    bridge.reportFormFillResult(fill.id, 'dirty_blocked', '目标画布节点存在未保存编辑');
    return;
  }
  const f = fill.formFields;
  if (typeof f['prompt'] !== 'string' && typeof f['title'] !== 'string') {
    bridge.reportFormFillResult(fill.id, 'invalid_target', '未提供有效的画布节点标题或提示词字段');
    return;
  }
  const nextPayload: Record<string, unknown> = { ...target.freeformPayload };
  if (typeof f['prompt'] === 'string') nextPayload['prompt'] = f['prompt'];
  if (typeof f['title'] === 'string') nextPayload['title'] = f['title'];
  void canvas.updateFreeformNode(target.id, nextPayload).catch((err) => {
    system.pushToast(err instanceof Error ? err.message : '预填画布节点失败', 'error', 3000);
  });
  if (viewMode.value === 'relations') switchViewMode('canvas');
  actions.focusNodeById(target.id, 1);
  bridge.reportFormFillResult(fill.id, 'applied', '已预填画布自由节点');
  system.pushToast('AI 总导演已预填画布节点提示词', 'info', 2400);
}, { immediate: true });

const projectedAssetIds = computed(() => {
  const set = new Set<string>();
  for (const cn of canvas.nodes) {
    if (cn.nodeKind === 'entity_projection' && cn.refEntityType === 'asset') set.add(cn.refEntityId);
  }
  return set;
});

const flowNodes = computed(() => buildCanvasFlowNodes(canvas.nodes));
const flowEdges = computed(() =>
  buildCanvasFlowEdges(canvas.nodes, canvas.edges, graph.activeEpisodeShots, graph.shotRefsByShotId, showEdges.value),
);
const selectedNodesList = computed(() => canvas.nodes.filter((n) => selectedIdSet.value.has(n.id)));
const selectedRootNodes = computed(() => getSelectionRootNodes(selectedIds.value, canvas.nodes));
const selectedGroups = computed(() => selectedNodesList.value.filter((n) => resolveCanvasRole(n) === 'group'));
const activeGroupColor = computed(() =>
  selectedGroups.value[0] ? readFreeformPayload(selectedGroups.value[0]).groupColor : CANVAS_GROUP_PALETTE[1]!.value,
);
const selectionBounds = computed(() =>
  computeNodesBoundingRect(selectedNodesList.value, canvas.nodes, measuredDims.value),
);

function syncTelemetrySelection(ids: string[]): void {
  telemetry.selectedCanvasNodeIds = ids;
  const shotIds: string[] = [];
  const assetIds: string[] = [];
  for (const cn of canvas.nodes) {
    if (!ids.includes(cn.id) || cn.nodeKind !== 'entity_projection') continue;
    if (cn.refEntityType === 'shot') shotIds.push(cn.refEntityId);
    else if (cn.refEntityType === 'asset') assetIds.push(cn.refEntityId);
  }
  telemetry.selectedShotIds = shotIds;
  telemetry.selectedAssetIds = assetIds;
}

function handleNodeClick(evt: NodeMouseEvent): void {
  contextMenu.value = null;
  edgeDisconnect.value = null;
  const native = evt.event as MouseEvent;
  const id = evt.node.id;
  if (native.shiftKey || native.metaKey || native.ctrlKey) {
    selectedIds.value = selectedIds.value.includes(id)
      ? selectedIds.value.filter((x) => x !== id)
      : [...selectedIds.value, id];
  } else {
    selectedIds.value = [id];
  }
  syncTelemetrySelection(selectedIds.value);
}

function handleSelectionEnd(): void {
  const ids = getSelectedNodes.value.map((n) => n.id);
  if (ids.length > 0) {
    selectedIds.value = ids;
    syncTelemetrySelection(ids);
  }
}

function handlePaneClick(): void { selectedIds.value = []; contextMenu.value = null; edgeDisconnect.value = null; syncTelemetrySelection([]); }
function openBlankMenu(event: MouseEvent): void {
  edgeDisconnect.value = null;
  const flowPos = screenToFlowCoordinate({ x: event.clientX, y: event.clientY });
  contextMenu.value = { screenX: event.clientX, screenY: event.clientY, flowPos: { x: Math.round(flowPos.x), y: Math.round(flowPos.y) } };
}
function handlePaneContextMenu(event: MouseEvent): void { event.preventDefault(); openBlankMenu(event); }
function handlePaneDoubleClick(event: MouseEvent): void {
  const target = event.target as HTMLElement | null;
  if (target?.classList.contains('vue-flow__pane')) openBlankMenu(event);
}

function handleEdgeClick(evt: EdgeMouseEvent): void {
  contextMenu.value = null;
  if ((evt.edge.data as { derived?: boolean } | undefined)?.derived) {
    system.pushToast('这是由分镜资产绑定或尾帧衔接单源派生的连线，请在分镜检查器调整', 'info', 2400);
    return;
  }
  const mouse = evt.event as MouseEvent;
  edgeDisconnect.value = { id: evt.edge.id, x: mouse.clientX, y: mouse.clientY - 14 };
}

function handleNodeDragStart(evt: NodeDragEvent): void {
  contextMenu.value = null;
  edgeDisconnect.value = null;
  actions.beginGroupAwareDrag(evt);
}

function handleNodeDragStop(evt: NodeDragEvent): void {
  actions.finishGroupAwareDrag(evt);
}

function handleConnect(conn: Connection): void {
  if (conn.source && conn.target) void actions.handleConnectNodes(conn.source, conn.target);
}

function handleViewportChange(vp: ViewportTransform): void {
  canvas.zoomLevel = vp.zoom;
  viewportState.value = { x: vp.x, y: vp.y, zoom: vp.zoom };
  edgeDisconnect.value = null;
}

function handleAddNode(role: CanvasFreeformRole): void {
  void actions.createNodeAt(role);
}

function handleZoomTo(z: number): void {
  void zoomTo(z, { duration: 160 });
}

function handleContextAction(payload: CanvasContextAction): void {
  if (payload.type === 'add') void actions.createNodeAt(payload.role, payload.flowPos);
  else if (payload.type === 'undo') void actions.handleUndo();
  else if (payload.type === 'redo') void actions.handleRedo();
  else if (payload.type === 'arrange') void actions.handleAutoArrange();
  else if (payload.type === 'fit') void fitView({ padding: 0.16, duration: 280 });
  else if (payload.type === 'ask_director') void actions.handleAskDirector();
}

function handleFocusAsset(assetId: string): void {
  const hit = canvas.nodes.find((n) => n.nodeKind === 'entity_projection' && n.refEntityType === 'asset' && n.refEntityId === assetId);
  if (hit) actions.focusNodeById(hit.id, 1);
}

function handleOpenInspector(shotId: string): void {
  telemetry.selectedShotIds = [shotId];
  if (graph.project) void router.push(`/studio/${graph.project.id}`);
}

function switchViewMode(mode: StudioCanvasViewMode): void {
  viewMode.value = mode;
  const nextQuery = { ...route.query };
  if (mode === 'relations') nextQuery['tab'] = 'graph';
  else if (mode === 'split_dual') nextQuery['tab'] = 'split_dual';
  else delete nextQuery['tab'];
  void router.replace({ query: nextQuery });
}

function openFreeformImageEdit(p: { nodeId: string; take: CanvasFreeformTakeItem; title: string; prompt: string; aspectRatio: string }): void {
  freeformEditTarget.value = { nodeId: p.nodeId, sourceMediaId: p.take.mediaFileId, title: `${p.title} · v${p.take.versionNo}`, subtitle: p.prompt.slice(0, 80), aspectRatio: p.aspectRatio };
}
function refreshCanvasAfterEdit(): void {
  if (graph.project?.id) void canvas.loadCanvas(graph.project.id, graph.activeEpisodeId);
}
onMounted(() => { void ensureProjectLoaded(); });
onUnmounted(() => { actions.disposeTimers(); telemetry.setActiveTab(null); telemetry.selectedCanvasNodeIds = []; });
</script>

<template>
  <div class="flex h-full w-full flex-col overflow-hidden bg-[var(--cd-bg-base)]">
    <CanvasTopBar
      :project-id="graph.project?.id ?? null"
      :project-title="graph.project?.title ?? '未选择剧目'"
      :episodes="graph.episodeList"
      :active-episode-id="graph.activeEpisodeId"
      :view-mode="viewMode"
      :sidebar-collapsed="sidebarCollapsed"
      :node-count="canvas.nodes.length"
      :edge-count="canvas.edges.length"
      @back-studio="graph.project && router.push(`/studio/${graph.project.id}`)"
      @toggle-sidebar="sidebarCollapsed = !sidebarCollapsed"
      @select-episode="(epId) => graph.selectEpisode(epId)"
      @switch-mode="switchViewMode"
    />

    <div class="flex min-h-0 flex-1 overflow-hidden">
      <CharacterRelationGraph v-if="viewMode === 'relations'" />

      <template v-else>
        <CanvasAnchorSidebar :collapsed="sidebarCollapsed" :projected-asset-ids="projectedAssetIds" @toggle-collapse="sidebarCollapsed = !sidebarCollapsed" @drop-asset="actions.handleDropAsset" @focus-asset="handleFocusAsset" />

        <template v-if="viewMode === 'split_dual'">
          <div class="shrink-0 overflow-y-auto border-r border-[var(--cd-border)] bg-[var(--cd-bg-base)] p-3" :style="{ width: `${splitWidth}px` }"><StoryboardStage /></div>
          <StudioSplitter orientation="vertical" :hud-text="`${splitWidth}px`" @drag-delta="(d) => (splitWidth = Math.max(320, Math.min(720, splitWidth + d)))" />
        </template>

        <div ref="canvasWrapRef" data-tour="canvas-viewport" class="relative min-w-0 flex-1 overflow-hidden bg-[var(--cd-bg-base)]" :class="effectivePointerTool === 'hand' ? 'cursor-grab active:cursor-grabbing' : ''" style="background-image: radial-gradient(circle, var(--cd-border-strong) 1px, transparent 1px); background-size: 20px 20px" @dblclick="handlePaneDoubleClick">
          <button type="button" class="cd-glass-popover absolute right-4 top-3 z-20 inline-flex items-center gap-1.5 rounded-full border border-[var(--cd-border-strong)] bg-[var(--cd-header-bg)] px-3 py-1.5 text-[12.5px] font-medium text-[var(--cd-text-primary)] shadow-[var(--cd-shadow-card)] transition hover:border-[var(--cd-accent-border)] hover:text-[var(--cd-accent-text)] disabled:opacity-50" :disabled="actions.syncing.value" @click="actions.handleSyncProjections">
            <RefreshCw class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" :class="actions.syncing.value ? 'animate-spin' : ''" />
            <span>同步剧目资产与分镜</span>
          </button>

          <VueFlow id="cutdesk-canvas" :nodes="flowNodes" :edges="flowEdges" :only-render-visible-elements="true" :snap-to-grid="snapToGrid" :snap-grid="[16, 16]" :min-zoom="0.2" :max-zoom="2" :pan-on-drag="effectivePointerTool === 'select' ? [1, 2] : true" :selection-key-code="effectivePointerTool === 'select' ? true : 'Shift'" :selection-mode="SelectionMode.Partial" :nodes-draggable="effectivePointerTool !== 'hand'" fit-view-on-init class="h-full w-full" @node-drag-start="handleNodeDragStart" @node-drag-stop="handleNodeDragStop" @connect="handleConnect" @viewport-change="handleViewportChange" @node-click="handleNodeClick" @edge-click="handleEdgeClick" @pane-click="handlePaneClick" @pane-context-menu="handlePaneContextMenu" @selection-end="handleSelectionEnd">
            <template #node-entity="nodeProps">
              <CanvasEntityNode :data="(nodeProps.data as { canvasNode: CanvasNode })" :selected="selectedIdSet.has(nodeProps.id)" :highlighted="highlightedNodeId === nodeProps.id" @spawn-downstream="actions.handleSpawnDownstream" @open-inspector="handleOpenInspector" @preview-image="(url) => (previewImageUrl = url)" />
            </template>
            <template #node-textGroup="nodeProps">
              <CanvasTextGroupNode :data="(nodeProps.data as { canvasNode: CanvasNode })" :selected="selectedIdSet.has(nodeProps.id)" :highlighted="highlightedNodeId === nodeProps.id" @spawn-downstream="actions.handleSpawnDownstream" @ungroup="(gid) => actions.handleUngroupByIds([gid])" @delete-node="(nid) => actions.handleDeleteNodes([nid])" @resize-group="actions.handleResizeGroup" />
            </template>
            <template #node-freeform="nodeProps">
              <CanvasFreeformNode :data="(nodeProps.data as { canvasNode: CanvasNode })" :selected="selectedIdSet.has(nodeProps.id)" :highlighted="highlightedNodeId === nodeProps.id" @fork-node="actions.handleForkNode" @delete-node="(nid) => actions.handleDeleteNodes([nid])" @ask-director-node="(nid) => actions.handleAskDirector([nid])" @preview-image="(url) => (previewImageUrl = url)" @edit-take="openFreeformImageEdit" />
            </template>
          </VueFlow>

          <CanvasSelectionToolbar :visible="selectedNodesList.length > 0 && !contextMenu" :selected-count="selectedNodesList.length" :can-align="selectedRootNodes.length >= 2" :has-group="selectedGroups.length > 0" :active-group-color="activeGroupColor" :bounds="selectionBounds" :viewport="viewportState" :canvas-size="canvasSize" @set-group-color="actions.handleSetSelectedGroupColor" @align-selection="actions.handleAlignSelection" @duplicate="actions.handleDuplicateSelection" @group="actions.handleGroupSelection" @ungroup="actions.handleUngroupByIds(selectedGroups.map((g) => g.id))" @ask-director="actions.handleAskDirector()" @delete="actions.handleDeleteNodes([...selectedIds])" />

          <CanvasOverlayHud :show-minimap="showMinimap" :nodes="canvas.nodes" :edges="canvas.edges" :selected-ids="selectedIds" :shots-by-id="graph.shotsById" :assets-by-id="graph.assetsById" :viewport="viewportState" :canvas-size="canvasSize" :measured-dims="measuredDims" @navigate="(pos) => setCenter(pos.x, pos.y, { zoom: viewportState.zoom, duration: 120 })" />

          <CanvasControlsDock v-model:pointer-tool="pointerTool" data-tour="canvas-controls-dock" :zoom-percent="Math.round(canvas.zoomLevel * 100)" :show-minimap="showMinimap" :snap-to-grid="snapToGrid" :show-edges="showEdges" :has-nodes="canvas.nodes.length > 0" :can-undo-arrange="Boolean(actions.lastArrangeUndo.value)" :can-undo="history.canUndo" :can-redo="history.canRedo" @add-node="handleAddNode" @undo="actions.handleUndo" @redo="actions.handleRedo" @open-search="searchOpen = true" @arrange="actions.handleAutoArrange" @undo-arrange="actions.handleUndoArrange" @toggle-minimap="showMinimap = !showMinimap" @toggle-snap="snapToGrid = !snapToGrid" @toggle-edges="showEdges = !showEdges" @fit-view="fitView({ padding: 0.16, duration: 280 })" @zoom-to="handleZoomTo" />
        </div>
      </template>
    </div>

    <Teleport to="body">
      <button v-if="edgeDisconnect" type="button" class="fixed z-[215] inline-flex -translate-x-1/2 -translate-y-full items-center gap-1.5 rounded-full border border-red-400/50 bg-red-600 px-3 py-1.5 text-[12.5px] font-semibold text-white shadow-[0_8px_24px_rgba(220,38,38,0.45)] transition hover:bg-red-500" :style="{ left: `${edgeDisconnect.x}px`, top: `${edgeDisconnect.y}px` }" @pointerdown.stop @click.stop="actions.handleDeleteEdge(edgeDisconnect.id); edgeDisconnect = null">
        <Unlink2 class="h-3.5 w-3.5" />断开连线
      </button>
    </Teleport>

    <CanvasContextMenu :menu="contextMenu" :can-undo="history.canUndo" :can-redo="history.canRedo" @close="contextMenu = null" @action="handleContextAction" />
    <CanvasNodeSearch :open="searchOpen" :nodes="canvas.nodes" :shots-by-id="graph.shotsById" :assets-by-id="graph.assetsById" @close="searchOpen = false" @focus-node="(id) => actions.focusNodeById(id, 1)" />

    <Teleport to="body">
      <div v-if="previewImageUrl" class="fixed inset-0 z-[230] flex items-center justify-center bg-black/80 p-6 backdrop-blur-sm" @click="previewImageUrl = null">
        <button type="button" class="absolute right-5 top-5 rounded-full bg-white/10 p-2 text-white transition hover:bg-white/20" @click="previewImageUrl = null"><X class="h-5 w-5" /></button>
        <img :src="previewImageUrl" alt="大图预览" class="max-h-[88vh] max-w-[90vw] rounded-2xl object-contain shadow-2xl" @click.stop />
      </div>
    </Teleport>
    <ImageEditStudioModal v-if="freeformEditTarget && graph.project" :open="true" :project-id="graph.project.id" edit-slot="canvas_freeform" :target-entity-id="freeformEditTarget.nodeId" :source-media-id="freeformEditTarget.sourceMediaId" :title="freeformEditTarget.title" :subtitle="freeformEditTarget.subtitle" :aspect-ratio="freeformEditTarget.aspectRatio" @close="freeformEditTarget = null" @edited="refreshCanvasAfterEdit" @adopted="refreshCanvasAfterEdit(); freeformEditTarget = null" />
  </div>
</template>
