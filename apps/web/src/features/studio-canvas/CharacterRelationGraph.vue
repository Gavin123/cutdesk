<script setup lang="ts">
import { ConnectionMode, MarkerType, VueFlow, useVueFlow, type Connection, type Edge, type Node, type NodeDragEvent } from '@vue-flow/core';
import { ArrowRight, ChevronDown, ChevronUp, Clapperboard, Compass, ExternalLink, Layers, ListTree, Maximize2, Plus, Sparkles, Trash2, Users, X } from 'lucide-vue-next';
import { computed, nextTick, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { apiRequest } from '../../api/http.js';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useHistoryStore } from '../../stores/history.store.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import { useTelemetryStore } from '../../stores/telemetry.store.js';
import RelationStarNode, { type RelationStarNodeData } from './RelationStarNode.vue';

const router = useRouter();
const graph = useProjectGraphStore();
const history = useHistoryStore();
const system = useSystemStore();
const telemetry = useTelemetryStore();
const { fitView, setCenter } = useVueFlow('cutdesk-relation-graph');

const QUICK_RELATIONS = ['宿敌', '搭档', '恋人', '师徒', '亲属', '线人', '所在场景'] as const;
const layoutMode = ref<'constellation' | 'layered'>('constellation');
const nodePositions = ref<Record<string, { x: number; y: number }>>({});
const hoveredNodeId = ref<string | null>(null);
const selectedNodeId = ref<string | null>(null);
const showQuickAddBar = ref(false);
const showAllDrawer = ref(false);
const saving = ref(false);
const sourceAssetId = ref('');
const targetAssetId = ref('');
const relationLabel = ref('');
const pendingLink = ref<{ sourceId: string; targetId: string } | null>(null);
const pendingLabel = ref('');
const drawerTargetId = ref('');
const drawerLabel = ref('');

const isDark = computed(() => system.effectiveTheme === 'dark');
const characterAssets = computed(() => graph.characterAssets);
const sceneAssets = computed(() => graph.sceneAssets);
const graphAssets = computed(() => [...characterAssets.value, ...sceneAssets.value]);

/** 统计每个角色/场景资产在全剧分镜中的出场次数 */
const shotCountByAssetId = computed<Record<string, number>>(() => {
  const shotSets: Record<string, Set<string>> = {};
  const addShot = (assetId: string, shotId: string) => {
    if (!shotSets[assetId]) shotSets[assetId] = new Set();
    shotSets[assetId]!.add(shotId);
  };
  for (const refItem of graph.shotAssetRefs) addShot(refItem.assetId, refItem.shotId);
  for (const shot of Object.values(graph.shotsById)) {
    const scene = shot.sceneId ? graph.scenesById[shot.sceneId] : null;
    if (scene?.sceneAssetId) addShot(scene.sceneAssetId, shot.id);
  }
  return Object.fromEntries(Object.entries(shotSets).map(([id, set]) => [id, set.size]));
});

/** 根据排布模式计算星图坐标（资产变化或切换排布时重排，保留拖拽微调） */
function computeLayoutPositions(mode: 'constellation' | 'layered'): Record<string, { x: number; y: number }> {
  const pos: Record<string, { x: number; y: number }> = {};
  const chars = characterAssets.value;
  const scenes = sceneAssets.value;
  if (mode === 'constellation') {
    const charRadius = chars.length <= 1 ? 0 : Math.max(175, chars.length * 46);
    chars.forEach((a, i) => {
      const ang = (i / Math.max(1, chars.length)) * Math.PI * 2 - Math.PI / 2;
      pos[a.id] = { x: Math.round(480 + Math.cos(ang) * charRadius) - 72, y: Math.round(320 + Math.sin(ang) * charRadius) - 66 };
    });
    const sceneRadius = (charRadius || 130) + 195;
    scenes.forEach((a, i) => {
      const ang = (i / Math.max(1, scenes.length)) * Math.PI * 2 - Math.PI / 4;
      pos[a.id] = { x: Math.round(480 + Math.cos(ang) * sceneRadius) - 76, y: Math.round(320 + Math.sin(ang) * sceneRadius) - 62 };
    });
    return pos;
  }
  const cStart = Math.round(480 - ((chars.length - 1) * 196) / 2);
  chars.forEach((a, i) => { pos[a.id] = { x: cStart + i * 196 - 72, y: 96 }; });
  const sStart = Math.round(480 - ((scenes.length - 1) * 210) / 2);
  scenes.forEach((a, i) => { pos[a.id] = { x: sStart + i * 210 - 76, y: 348 }; });
  return pos;
}

const assetKeySignature = computed(() => graphAssets.value.map((a) => a.id).join(','));
watch([assetKeySignature, layoutMode], () => {
  nodePositions.value = computeLayoutPositions(layoutMode.value);
  void nextTick(() => void fitView({ padding: 0.22, duration: 320 }));
}, { immediate: true });

/** 根据关系语义关键词自动赋予电影感边色与动效 */
function resolveRelationStyle(label: string, srcType?: string, dstType?: string): { color: string; animated: boolean } {
  if (/(敌对|宿敌|仇恨|对抗|背叛|反派|死敌|仇敌|追杀)/.test(label)) return { color: '#ef4444', animated: true };
  if (/(恋人|暗恋|情感|羁绊|爱人|夫妻|青梅|心动)/.test(label)) return { color: '#ec4899', animated: false };
  if (/(亲情|亲属|盟友|好友|搭档|同门|兄|妹|弟|姐|父|母|友)/.test(label)) return { color: '#10b981', animated: false };
  if (/(师徒|上下级|保护|主仆|守护|线人)/.test(label)) return { color: '#818cf8', animated: false };
  if (srcType === 'scene' || dstType === 'scene' || /(场景|常驻|出没|居所|所在|地点)/.test(label)) return { color: '#38bdf8', animated: false };
  return { color: '#818cf8', animated: false };
}

const focusNodeId = computed(() => hoveredNodeId.value ?? selectedNodeId.value);
const connectedSet = computed(() => {
  const focus = focusNodeId.value;
  if (!focus) return null;
  const nodes = new Set<string>([focus]);
  const edges = new Set<string>();
  for (const r of graph.relationList) {
    if (r.sourceAssetId === focus || r.targetAssetId === focus) {
      nodes.add(r.sourceAssetId);
      nodes.add(r.targetAssetId);
      edges.add(r.id);
    }
  }
  return { nodes, edges };
});

const relationNodes = computed<Array<Node<RelationStarNodeData>>>(() =>
  graphAssets.value.map((asset, idx) => {
    const pos = nodePositions.value[asset.id] ?? { x: 160 + idx * 140, y: 180 };
    const connected = connectedSet.value;
    const isConnected = connected ? connected.nodes.has(asset.id) : false;
    return {
      id: asset.id,
      type: 'star',
      position: pos,
      data: {
        asset,
        thumbUrl: graph.getMediaUrl(asset.identityPortraitMediaId, 'thumb'),
        shotCount: shotCountByAssetId.value[asset.id] ?? 0,
        relationCount: graph.relationList.filter((r) => r.sourceAssetId === asset.id || r.targetAssetId === asset.id).length,
        dimmed: Boolean(connected && !isConnected),
        highlighted: Boolean(connected && isConnected),
        isSelected: selectedNodeId.value === asset.id,
        gradientIndex: idx,
      },
    };
  }),
);

const relationEdges = computed<Edge[]>(() => {
  const connected = connectedSet.value;
  return graph.relationList.map((r) => {
    const meta = resolveRelationStyle(r.relationLabel, graph.assetsById[r.sourceAssetId]?.assetType, graph.assetsById[r.targetAssetId]?.assetType);
    const isHi = connected ? connected.edges.has(r.id) : false;
    const isDim = Boolean(connected && !isHi);
    return {
      id: r.id,
      source: r.sourceAssetId,
      target: r.targetAssetId,
      type: 'smoothstep',
      label: r.relationLabel,
      animated: meta.animated || isHi,
      markerEnd: { type: MarkerType.ArrowClosed, color: meta.color, width: 16, height: 16 },
      style: { stroke: meta.color, strokeWidth: isHi ? 2.8 : 2, opacity: isDim ? 0.14 : 0.92, transition: 'opacity 180ms ease' },
      labelStyle: { fill: isDark.value ? '#f8fafc' : '#0f172a', fontSize: 12, fontWeight: 600, opacity: isDim ? 0.16 : 1 },
      labelBgStyle: { fill: isDark.value ? 'rgba(15, 19, 32, 0.9)' : 'rgba(255, 255, 255, 0.94)', stroke: meta.color, strokeWidth: isHi ? 1.5 : 1, opacity: isDim ? 0.16 : 1 },
      labelBgPadding: [8, 4],
      labelBgBorderRadius: 999,
    };
  });
});

const selectedAsset = computed(() => (selectedNodeId.value ? (graph.assetsById[selectedNodeId.value] ?? null) : null));
const drawerLinkableAssets = computed(() => (selectedAsset.value ? graphAssets.value.filter((a) => a.id !== selectedAsset.value!.id) : []));
const selectedAssetRelations = computed(() => (selectedNodeId.value ? graph.relationList.filter((r) => r.sourceAssetId === selectedNodeId.value || r.targetAssetId === selectedNodeId.value) : []));

function edgeDotColor(label: string, srcId: string, dstId: string): string {
  return resolveRelationStyle(label, graph.assetsById[srcId]?.assetType, graph.assetsById[dstId]?.assetType).color;
}

async function saveRelation(srcId: string, dstId: string, rawLabel: string): Promise<boolean> {
  const pid = graph.project?.id;
  const label = rawLabel.trim();
  if (!pid || !srcId || !dstId || !label) { system.pushToast('请选择源实体、目标实体并填写关系标签', 'warn', 2200); return false; }
  if (srcId === dstId) { system.pushToast('不能与自身建立关系边', 'warn', 2000); return false; }
  saving.value = true;
  try {
    await apiRequest(`/api/v1/studio/projects/${pid}/relations`, { method: 'POST', body: { sourceAssetId: srcId, targetAssetId: dstId, relationLabel: label } });
    await Promise.all([graph.refreshCurrent(), history.loadHistory(pid)]);
    system.pushToast(`已保存关系「${label}」`, 'success', 1800);
    return true;
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '保存关系边失败', 'error', 3000);
    return false;
  } finally {
    saving.value = false;
  }
}

async function handleDeleteRelation(relationId: string): Promise<void> {
  const pid = graph.project?.id;
  if (!pid) return;
  try {
    await apiRequest(`/api/v1/studio/relations/${relationId}`, { method: 'DELETE' });
    await Promise.all([graph.refreshCurrent(), history.loadHistory(pid)]);
    system.pushToast('已移除关系边（可按 ⌘Z 撤销）', 'info', 1800);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '删除关系边失败', 'error', 3000);
  }
}

async function submitTopAdd(): Promise<void> {
  if (await saveRelation(sourceAssetId.value, targetAssetId.value, relationLabel.value)) { relationLabel.value = ''; showQuickAddBar.value = false; }
}

async function submitPendingLink(): Promise<void> {
  if (pendingLink.value && (await saveRelation(pendingLink.value.sourceId, pendingLink.value.targetId, pendingLabel.value))) { pendingLink.value = null; pendingLabel.value = ''; }
}

async function submitDrawerAdd(): Promise<void> {
  if (selectedNodeId.value && (await saveRelation(selectedNodeId.value, drawerTargetId.value, drawerLabel.value))) { drawerTargetId.value = ''; drawerLabel.value = ''; }
}

function handleFlowConnect(conn: Connection): void {
  if (!conn.source || !conn.target || conn.source === conn.target) return;
  pendingLink.value = { sourceId: conn.source, targetId: conn.target };
  pendingLabel.value = '';
}

function handleNodeDragStop(evt: NodeDragEvent): void {
  nodePositions.value = { ...nodePositions.value, [evt.node.id]: { x: Math.round(evt.node.position.x), y: Math.round(evt.node.position.y) } };
}

function focusNode(assetId: string): void {
  selectedNodeId.value = assetId;
  const pos = nodePositions.value[assetId];
  if (pos) void setCenter(pos.x + 76, pos.y + 64, { zoom: 1.05, duration: 320 });
}

function goRefineAsset(assetId: string): void {
  if (!graph.project) return;
  telemetry.selectedAssetIds = [assetId];
  telemetry.pipelineStage = 'assets';
  void router.push({ path: `/studio/${graph.project.id}`, query: { stage: 'assets', assetId } });
}

const { onKeydown: onTopEnter } = useImeSafeEnter({ onSubmit: () => void submitTopAdd() });
const { onKeydown: onPendingEnter } = useImeSafeEnter({ onSubmit: () => void submitPendingLink() });
const { onKeydown: onDrawerEnter } = useImeSafeEnter({ onSubmit: () => void submitDrawerAdd() });
</script>

<template>
  <div class="relative flex h-full w-full overflow-hidden bg-[var(--cd-bg-base)]" style="background-image: radial-gradient(circle, var(--cd-border-strong) 1px, transparent 1px); background-size: 22px 22px">
    <div v-if="graphAssets.length === 0" class="flex h-full w-full flex-col items-center justify-center gap-3 text-[14px] text-[var(--cd-text-muted)]">
      <Users class="h-10 w-10 opacity-45" /><span>当前剧目暂无角色或场景资产，请先在资产创作台提炼或新建。</span>
    </div>

    <VueFlow v-else id="cutdesk-relation-graph" :nodes="relationNodes" :edges="relationEdges" :connection-mode="ConnectionMode.Loose" :min-zoom="0.25" :max-zoom="2" :only-render-visible-elements="true" :fit-view-params="{ padding: 0.36 }" fit-view-on-init class="h-full w-full" @connect="handleFlowConnect" @node-drag-stop="handleNodeDragStop" @node-mouse-enter="(e) => (hoveredNodeId = e.node.id)" @node-mouse-leave="hoveredNodeId = null" @node-click="(e) => (selectedNodeId = e.node.id)" @pane-click="selectedNodeId = null">
      <template #node-star="nodeProps"><RelationStarNode :data="nodeProps.data" :selected="nodeProps.selected" /></template>
    </VueFlow>

    <!-- 顶部悬浮毛玻璃控制条 + 添加关系/拉线命名浮条 -->
    <div class="pointer-events-none absolute inset-x-4 top-4 z-20 flex flex-col items-center gap-2.5">
      <div class="cd-glass-popover pointer-events-auto flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--cd-border-strong)] bg-[var(--cd-overlay-bg)]/88 px-3.5 py-2 shadow-[var(--cd-shadow-panel)]">
        <div class="flex items-center gap-3 text-[12.5px] text-[var(--cd-text-secondary)]">
          <span class="inline-flex items-center gap-1.5"><span class="h-2.5 w-2.5 rounded-full bg-emerald-500" />角色 {{ characterAssets.length }}</span>
          <span class="inline-flex items-center gap-1.5"><span class="h-2.5 w-2.5 rounded-full bg-sky-400" />场景 {{ sceneAssets.length }}</span>
          <span class="inline-flex items-center gap-1.5"><span class="h-0.5 w-3.5 rounded bg-[var(--cd-accent)]" />关系 {{ graph.relationList.length }}</span>
          <span class="hidden text-[11.5px] text-[var(--cd-text-muted)] xl:inline">· 悬停节点圆点拖线即可建关系</span>
        </div>

        <div class="cd-seg">
          <button type="button" class="cd-seg-btn !h-7 !px-2.5 !text-[12px]" :class="{ 'cd-seg-btn-active': layoutMode === 'constellation' }" @click="layoutMode = 'constellation'"><Compass class="h-3.5 w-3.5" />环形星图</button>
          <button type="button" class="cd-seg-btn !h-7 !px-2.5 !text-[12px]" :class="{ 'cd-seg-btn-active': layoutMode === 'layered' }" @click="layoutMode = 'layered'"><Layers class="h-3.5 w-3.5" />双层拓扑</button>
        </div>

        <div class="flex items-center gap-1.5">
          <button type="button" class="cd-btn cd-btn-sm !h-8" title="适应视口" @click="fitView({ padding: 0.36, duration: 300 })"><Maximize2 class="h-3.5 w-3.5" /><span>适应视口</span></button>
          <button v-if="graphAssets.length >= 2" type="button" class="cd-btn cd-btn-primary cd-btn-sm !h-8" @click="showQuickAddBar = !showQuickAddBar"><Plus class="h-3.5 w-3.5" /><span>添加关系</span></button>
        </div>
      </div>

      <Transition name="cd-popover">
        <div v-if="showQuickAddBar" class="cd-glass-popover pointer-events-auto flex max-w-3xl flex-col gap-2 rounded-2xl border border-[var(--cd-accent-border)] bg-[var(--cd-overlay-bg)]/95 p-3 shadow-[var(--cd-shadow-panel)]">
          <div class="flex flex-wrap items-center gap-2">
            <select v-model="sourceAssetId" class="cd-select !h-9 !w-36 !text-[12.5px]">
              <option value="">选择源实体...</option>
              <option v-for="a in graphAssets" :key="a.id" :value="a.id">{{ a.assetType === 'character' ? '@' : '#' }}{{ a.name }}</option>
            </select>
            <input v-model="relationLabel" type="text" placeholder="关系名（如：宿敌 / 搭档）" class="cd-input !h-9 min-w-[160px] flex-1 !text-[12.5px]" @keydown="onTopEnter" />
            <select v-model="targetAssetId" class="cd-select !h-9 !w-36 !text-[12.5px]">
              <option value="">选择目标实体...</option>
              <option v-for="a in graphAssets.filter((x) => x.id !== sourceAssetId)" :key="a.id" :value="a.id">{{ a.assetType === 'character' ? '@' : '#' }}{{ a.name }}</option>
            </select>
            <button type="button" class="cd-btn cd-btn-primary cd-btn-sm !h-9" :disabled="saving" @click="submitTopAdd">保存</button>
            <button type="button" class="cd-btn cd-btn-ghost cd-btn-sm !h-9 !px-2" @click="showQuickAddBar = false"><X class="h-4 w-4" /></button>
          </div>
          <div class="flex flex-wrap items-center gap-1.5">
            <span class="text-[11.5px] text-[var(--cd-text-muted)]">快捷标签：</span>
            <button v-for="preset in QUICK_RELATIONS" :key="preset" type="button" class="rounded-full border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-2.5 py-0.5 text-[11.5px] text-[var(--cd-text-secondary)] hover:border-[var(--cd-accent-border)] hover:text-[var(--cd-accent-text)]" @click="relationLabel = preset">{{ preset }}</button>
          </div>
        </div>
      </Transition>

      <Transition name="cd-popover">
        <div v-if="pendingLink" class="cd-glass-popover pointer-events-auto flex max-w-2xl flex-col gap-2.5 rounded-2xl border border-[var(--cd-accent-border)] bg-[var(--cd-overlay-bg)]/95 p-3.5 shadow-[var(--cd-shadow-panel)]">
          <div class="flex flex-wrap items-center gap-2 text-[13px]">
            <Sparkles class="h-4 w-4 text-[var(--cd-accent-text)]" />
            <span class="font-semibold text-[var(--cd-text-primary)]">{{ graph.assetsById[pendingLink.sourceId]?.name }}</span>
            <ArrowRight class="h-3.5 w-3.5 text-[var(--cd-text-muted)]" />
            <input v-model="pendingLabel" type="text" autofocus placeholder="命名这条关系（回车保存）..." class="cd-input !h-8 !w-48 !text-[12.5px]" @keydown="onPendingEnter" />
            <ArrowRight class="h-3.5 w-3.5 text-[var(--cd-text-muted)]" />
            <span class="font-semibold text-[var(--cd-text-primary)]">{{ graph.assetsById[pendingLink.targetId]?.name }}</span>
            <button type="button" class="cd-btn cd-btn-primary cd-btn-sm !h-8" :disabled="saving || !pendingLabel.trim()" @click="submitPendingLink">建立</button>
            <button type="button" class="cd-btn cd-btn-ghost cd-btn-sm !h-8 !px-1.5" @click="pendingLink = null"><X class="h-4 w-4" /></button>
          </div>
          <div class="flex flex-wrap gap-1.5">
            <button v-for="preset in QUICK_RELATIONS" :key="preset" type="button" class="rounded-full border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-2.5 py-0.5 text-[11.5px] text-[var(--cd-text-secondary)] hover:border-[var(--cd-accent-border)] hover:text-[var(--cd-accent-text)]" @click="pendingLabel = preset">{{ preset }}</button>
          </div>
        </div>
      </Transition>
    </div>

    <!-- 右侧平滑滑出节点详情浮卡 -->
    <Transition name="cd-drawer">
      <aside v-if="selectedAsset" class="cd-glass-popover absolute bottom-16 right-4 top-20 z-20 flex w-80 flex-col overflow-hidden rounded-2xl border border-[var(--cd-border-strong)] bg-[var(--cd-overlay-bg)]/94 shadow-[var(--cd-shadow-panel)]">
        <div class="flex items-center justify-between border-b border-[var(--cd-border)] px-4 py-3">
          <div class="flex min-w-0 items-center gap-2">
            <span class="truncate text-[15px] font-semibold text-[var(--cd-text-primary)]">{{ selectedAsset.name }}</span>
            <span class="cd-pill font-mono !py-0.5 text-[11px]" :class="selectedAsset.assetType === 'character' ? 'cd-pill-ok' : 'cd-pill-accent'">{{ selectedAsset.assetType === 'character' ? '@' : '#' }}{{ selectedAsset.semanticTag }}</span>
          </div>
          <button type="button" class="rounded-lg p-1 text-[var(--cd-text-muted)] hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]" @click="selectedNodeId = null"><X class="h-4 w-4" /></button>
        </div>

        <div class="min-h-0 flex-1 space-y-3.5 overflow-y-auto p-4">
          <div class="relative flex items-center justify-center overflow-hidden rounded-xl border border-[var(--cd-border)]" :class="selectedAsset.assetType === 'character' ? 'cd-portrait-stage h-48 p-2' : 'aspect-video bg-[var(--cd-bg-media)]'">
            <img v-if="graph.getMediaUrl(selectedAsset.identityPortraitMediaId, 'preview')" :src="graph.getMediaUrl(selectedAsset.identityPortraitMediaId, 'preview')!" :alt="selectedAsset.name" class="h-full w-full" :class="selectedAsset.assetType === 'character' ? 'object-contain' : 'object-cover'" />
            <span v-else class="text-[12.5px] text-[var(--cd-text-muted)]">尚未生成定妆主图</span>
            <span class="absolute right-2 top-2 inline-flex items-center gap-1 rounded-full bg-black/70 px-2 py-0.5 font-mono text-[11px] text-white"><Clapperboard class="h-3 w-3" />出场 {{ shotCountByAssetId[selectedAsset.id] ?? 0 }} 镜</span>
          </div>

          <p class="text-[12.5px] leading-relaxed text-[var(--cd-text-secondary)]">{{ selectedAsset.continuityBrief || selectedAsset.portraitGenPrompt || '暂无身份锚定描述。' }}</p>
          <button type="button" class="cd-btn cd-btn-primary w-full justify-center" @click="goRefineAsset(selectedAsset.id)"><ExternalLink class="h-4 w-4" /><span>去资产页精修定妆</span></button>

          <div class="space-y-2 border-t border-[var(--cd-border)] pt-3">
            <div class="text-[12.5px] font-semibold text-[var(--cd-text-primary)]">关联关系 ({{ selectedAssetRelations.length }})</div>
            <div v-if="selectedAssetRelations.length > 0" class="space-y-1.5">
              <div v-for="r in selectedAssetRelations" :key="r.id" class="flex items-center justify-between gap-2 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)]/80 px-2.5 py-1.5 text-[12px]">
                <button type="button" class="flex min-w-0 flex-1 items-center gap-1.5 text-left hover:text-[var(--cd-accent-text)]" @click="focusNode(r.sourceAssetId === selectedAsset.id ? r.targetAssetId : r.sourceAssetId)">
                  <span class="h-2 w-2 shrink-0 rounded-full" :style="{ backgroundColor: edgeDotColor(r.relationLabel, r.sourceAssetId, r.targetAssetId) }" />
                  <span class="truncate font-medium">{{ graph.assetsById[r.sourceAssetId]?.name }}</span>
                  <span class="shrink-0 text-[var(--cd-accent-text)]">→ {{ r.relationLabel }} →</span>
                  <span class="truncate font-medium">{{ graph.assetsById[r.targetAssetId]?.name }}</span>
                </button>
                <button type="button" class="shrink-0 rounded p-1 text-[var(--cd-text-muted)] hover:text-[var(--cd-danger)]" title="移除关系" @click="handleDeleteRelation(r.id)"><Trash2 class="h-3.5 w-3.5" /></button>
              </div>
            </div>
            <p v-else class="text-[12px] text-[var(--cd-text-muted)]">暂未建立关联关系。</p>

            <div v-if="drawerLinkableAssets.length > 0" class="space-y-1.5 pt-1">
              <select v-model="drawerTargetId" class="cd-select !h-8 !text-[12px]">
                <option value="">快速关联其他角色 / 场景...</option>
                <option v-for="other in drawerLinkableAssets" :key="other.id" :value="other.id">{{ other.assetType === 'character' ? '@' : '#' }}{{ other.name }}</option>
              </select>
              <div class="flex items-center gap-1.5">
                <input v-model="drawerLabel" type="text" placeholder="关系词（回车新增）" class="cd-input !h-8 flex-1 !text-[12px]" @keydown="onDrawerEnter" />
                <button type="button" class="cd-btn cd-btn-primary cd-btn-sm !h-8" :disabled="saving || !drawerTargetId || !drawerLabel.trim()" @click="submitDrawerAdd">添加</button>
              </div>
            </div>
          </div>
        </div>
      </aside>
    </Transition>

    <!-- 右下角可折叠「全部关系速查抽屉」 -->
    <div class="cd-glass-popover absolute bottom-4 right-4 z-20 flex flex-col overflow-hidden rounded-2xl border border-[var(--cd-border-strong)] bg-[var(--cd-overlay-bg)]/92 shadow-[var(--cd-shadow-panel)]" :class="showAllDrawer ? 'w-80' : 'w-auto'">
      <button type="button" class="flex items-center justify-between gap-2.5 px-3.5 py-2 text-[12.5px] font-semibold text-[var(--cd-text-primary)] hover:bg-[var(--cd-bg-hover)]" @click="showAllDrawer = !showAllDrawer">
        <span class="inline-flex items-center gap-1.5"><ListTree class="h-4 w-4 text-[var(--cd-accent-text)]" />全部关系速查 ({{ graph.relationList.length }})</span>
        <ChevronDown v-if="showAllDrawer" class="h-4 w-4 text-[var(--cd-text-muted)]" />
        <ChevronUp v-else class="h-4 w-4 text-[var(--cd-text-muted)]" />
      </button>
      <div v-if="showAllDrawer" class="max-h-56 space-y-1.5 overflow-y-auto border-t border-[var(--cd-border)] p-2.5">
        <div v-for="r in graph.relationList" :key="r.id" class="flex items-center justify-between gap-2 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)]/75 px-2.5 py-1.5 text-[12px]">
          <button type="button" class="flex min-w-0 flex-1 items-center gap-1.5 text-left hover:text-[var(--cd-accent-text)]" @click="focusNode(r.sourceAssetId)">
            <span class="h-2 w-2 shrink-0 rounded-full" :style="{ backgroundColor: edgeDotColor(r.relationLabel, r.sourceAssetId, r.targetAssetId) }" />
            <span class="truncate font-medium">{{ graph.assetsById[r.sourceAssetId]?.name ?? '未知' }}</span>
            <span class="shrink-0 font-medium text-[var(--cd-accent-text)]">→ {{ r.relationLabel }} →</span>
            <span class="truncate font-medium">{{ graph.assetsById[r.targetAssetId]?.name ?? '未知' }}</span>
          </button>
          <button type="button" class="shrink-0 rounded p-1 text-[var(--cd-text-muted)] hover:text-[var(--cd-danger)]" title="删除关系" @click="handleDeleteRelation(r.id)"><Trash2 class="h-3.5 w-3.5" /></button>
        </div>
        <p v-if="graph.relationList.length === 0" class="py-3 text-center text-[12px] text-[var(--cd-text-muted)]">暂无关系边，可直接在画布拖线创建。</p>
      </div>
    </div>
  </div>
</template>
