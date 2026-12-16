<script setup lang="ts">
import type { Asset, CanvasEdge, CanvasNode, Shot } from '@cutdesk/shared';
import { computed, ref } from 'vue';
import { readFreeformPayload, resolveCanvasRole } from './canvas-graph-builder.js';
import {
  collectGroupIdSet,
  estimateCanvasNodeSize,
  getAbsoluteNodePosition,
  type NodeBoxSize,
} from './canvas-layout.js';

const props = defineProps<{
  showMinimap: boolean;
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  selectedIds: string[];
  shotsById: Record<string, Shot>;
  assetsById: Record<string, Asset>;
  viewport: { x: number; y: number; zoom: number };
  canvasSize: { width: number; height: number };
  measuredDims: Map<string, NodeBoxSize>;
}>();

const emit = defineEmits<{
  (e: 'navigate', pos: { x: number; y: number }): void;
}>();

const svgRef = ref<SVGSVGElement | null>(null);
const dragging = ref(false);

function resolveNodeFill(cn: CanvasNode): string {
  const role = resolveCanvasRole(cn);
  if (role === 'group') return readFreeformPayload(cn).groupColor;
  if (role === 'text') return '#f59e0b';
  if (role === 'image') return '#3b82f6';
  if (role === 'video') return '#a855f7';
  if (role === 'asset' && cn.nodeKind === 'entity_projection') {
    const assetType = props.assetsById[cn.refEntityId]?.assetType;
    if (assetType === 'scene') return '#0ea5e9';
    if (assetType === 'prop') return '#f59e0b';
    return '#10b981';
  }
  if (role === 'shot' && cn.nodeKind === 'entity_projection') {
    return props.shotsById[cn.refEntityId]?.activeVideoTakeId ? '#8b5cf6' : '#6366f1';
  }
  return '#6366f1';
}

const selectedSet = computed(() => new Set(props.selectedIds));

const nodeRects = computed(() => {
  const byId = new Map(props.nodes.map((n) => [n.id, n]));
  const groupIds = collectGroupIdSet(props.nodes);
  const items = props.nodes.map((cn) => {
    const pos = getAbsoluteNodePosition(cn, byId, groupIds);
    const sz = estimateCanvasNodeSize(cn, props.measuredDims);
    const role = resolveCanvasRole(cn);
    const fill = resolveNodeFill(cn);
    return {
      id: cn.id,
      x: pos.x,
      y: pos.y,
      w: sz.width,
      h: sz.height,
      fill,
      isGroup: role === 'group',
      selected: selectedSet.value.has(cn.id),
    };
  });
  return items.sort((a, b) => Number(b.isGroup) - Number(a.isGroup));
});

const viewRect = computed(() => {
  const zoom = Math.max(0.1, props.viewport.zoom);
  const w = (props.canvasSize.width > 0 ? props.canvasSize.width : 1200) / zoom;
  const h = (props.canvasSize.height > 0 ? props.canvasSize.height : 720) / zoom;
  return {
    x: -props.viewport.x / zoom,
    y: -props.viewport.y / zoom,
    w,
    h,
  };
});

const bounds = computed(() => {
  let minX = viewRect.value.x;
  let minY = viewRect.value.y;
  let maxX = viewRect.value.x + viewRect.value.w;
  let maxY = viewRect.value.y + viewRect.value.h;
  for (const r of nodeRects.value) {
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.w);
    maxY = Math.max(maxY, r.y + r.h);
  }
  const pad = Math.max(200, Math.max(maxX - minX, maxY - minY) * 0.12);
  return {
    x: minX - pad,
    y: minY - pad,
    w: Math.max(600, maxX - minX + pad * 2),
    h: Math.max(400, maxY - minY + pad * 2),
  };
});

const edgeLines = computed(() => {
  const byId = new Map(nodeRects.value.map((r) => [r.id, r]));
  const lines: Array<{ id: string; x1: number; y1: number; x2: number; y2: number }> = [];
  for (const edge of props.edges) {
    const s = byId.get(edge.sourceNodeId);
    const t = byId.get(edge.targetNodeId);
    if (!s || !t) continue;
    lines.push({
      id: edge.id,
      x1: s.x + s.w,
      y1: s.y + s.h / 2,
      x2: t.x,
      y2: t.y + t.h / 2,
    });
  }
  return lines;
});

function pointerToFlow(event: PointerEvent): { x: number; y: number } | null {
  const svg = svgRef.value;
  if (!svg) return null;
  const rect = svg.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  const vb = bounds.value;
  const scale = Math.min(rect.width / vb.w, rect.height / vb.h);
  const renderedW = vb.w * scale;
  const renderedH = vb.h * scale;
  const offsetX = rect.left + (rect.width - renderedW) / 2;
  const offsetY = rect.top + (rect.height - renderedH) / 2;
  return {
    x: vb.x + (event.clientX - offsetX) / scale,
    y: vb.y + (event.clientY - offsetY) / scale,
  };
}

function handlePointerDown(event: PointerEvent): void {
  if (event.button !== 0) return;
  dragging.value = true;
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  const pos = pointerToFlow(event);
  if (pos) emit('navigate', pos);
}

function handlePointerMove(event: PointerEvent): void {
  if (!dragging.value) return;
  const pos = pointerToFlow(event);
  if (pos) emit('navigate', pos);
}

function handlePointerUp(event: PointerEvent): void {
  if (!dragging.value) return;
  dragging.value = false;
  const el = event.currentTarget as HTMLElement;
  if (el.hasPointerCapture(event.pointerId)) {
    el.releasePointerCapture(event.pointerId);
  }
}
</script>

<template>
  <div
    v-if="props.showMinimap && props.nodes.length > 0"
    class="cd-glass-popover absolute bottom-16 right-4 z-10 w-[216px] select-none overflow-hidden rounded-xl border border-[var(--cd-border-strong)] bg-[var(--cd-header-bg)] shadow-[var(--cd-shadow-panel)]"
    @pointerdown.stop="handlePointerDown"
    @pointermove.stop="handlePointerMove"
    @pointerup.stop="handlePointerUp"
    @pointercancel.stop="handlePointerUp"
  >
    <div class="flex items-center justify-between border-b border-[var(--cd-border-subtle)] px-2.5 py-1 text-[11.5px] font-semibold text-[var(--cd-text-secondary)]">
      <span>画布小地图</span>
      <span class="font-mono text-[var(--cd-text-muted)]">{{ props.nodes.length }} 节点</span>
    </div>
    <svg
      ref="svgRef"
      class="block h-[126px] w-full cursor-crosshair bg-[var(--cd-bg-base)]/80"
      :viewBox="`${bounds.x} ${bounds.y} ${bounds.w} ${bounds.h}`"
      preserveAspectRatio="xMidYMid meet"
    >
      <line
        v-for="l in edgeLines"
        :key="l.id"
        :x1="l.x1"
        :y1="l.y1"
        :x2="l.x2"
        :y2="l.y2"
        stroke="var(--cd-text-muted)"
        stroke-opacity="0.45"
        :stroke-width="Math.max(8, bounds.w * 0.005)"
      />
      <rect
        v-for="r in nodeRects"
        :key="r.id"
        :x="r.x"
        :y="r.y"
        :width="r.w"
        :height="r.h"
        :rx="r.isGroup ? 18 : 12"
        :fill="r.fill"
        :fill-opacity="r.isGroup ? 0.22 : r.selected ? 0.96 : 0.78"
        :stroke="r.selected ? '#ffffff' : r.fill"
        :stroke-width="r.selected ? Math.max(10, bounds.w * 0.008) : Math.max(4, bounds.w * 0.004)"
      />
      <rect
        :x="viewRect.x"
        :y="viewRect.y"
        :width="viewRect.w"
        :height="viewRect.h"
        fill="rgba(99, 102, 241, 0.14)"
        stroke="var(--cd-accent)"
        :stroke-width="Math.max(7, bounds.w * 0.006)"
      />
    </svg>
  </div>
</template>
