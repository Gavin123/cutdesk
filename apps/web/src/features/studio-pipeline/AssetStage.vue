<script setup lang="ts">
import type { AssetType, ExecutionDigest, MutationReceipt } from '@cutdesk/shared';
import { ArrowRight, AudioLines, Images, Loader2, Plus, Save, Search, Shirt, Sparkles, Trash2 } from 'lucide-vue-next';
import { computed, onUnmounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { apiRequest } from '../../api/http.js';
import StudioSplitter from '../../components/shared/StudioSplitter.vue';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useHistoryStore } from '../../stores/history.store.js';
import { useJobsStore } from '../../stores/jobs.store.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import { useTelemetryStore } from '../../stores/telemetry.store.js';
import AssetAutoVoiceButton from './AssetAutoVoiceButton.vue';
import AssetCardSlots from './AssetCardSlots.vue';
import AssetRelationPanel from './AssetRelationPanel.vue';
import { useAssetDirectorBridge } from './useAssetDirectorBridge.js';
import VoiceBindingDrawer from './VoiceBindingDrawer.vue';

const emit = defineEmits<{ (e: 'next-stage'): void }>();
const route = useRoute();
const graph = useProjectGraphStore();
const history = useHistoryStore();
const jobs = useJobsStore();
const system = useSystemStore();
const telemetry = useTelemetryStore();

type AssetFilterTab = 'all' | 'character' | 'scene' | 'prop';
const filterType = ref<AssetFilterTab>('all');
const searchQuery = ref('');
const listWidthPx = ref(324);
const showCreateForm = ref(false);
const createType = ref<'character' | 'scene' | 'prop'>('character');
const newAssetName = ref('');
const newAssetBrief = ref('');

const selectedAssetId = ref<string | null>((typeof route.query['assetId'] === 'string' ? route.query['assetId'] : null) ?? telemetry.selectedAssetIds[0] ?? null);
const lastAppliedQueryAssetId = ref<string | null>(null);
const editName = ref('');
const editPrompt = ref('');
const editBrief = ref('');
const isDirty = ref(false);
const syncedAssetId = ref<string | null>(null);
const baseRevision = ref<number | null>(null);
const notifiedRevision = ref<number | null>(null);
const extracting = ref(false);
const batchGenerating = ref(false);
const saving = ref(false);

const TYPE_META: Record<string, { label: string; prefix: string; badgeClass: string }> = {
  character: { label: '角色', prefix: '@', badgeClass: 'cd-pill-accent' },
  scene: { label: '空镜场景', prefix: '#', badgeClass: 'cd-pill-ok' },
  prop: { label: '道具', prefix: '#', badgeClass: 'cd-pill-warn' },
};

const FILTER_TABS = computed<Array<{ id: AssetFilterTab; label: string }>>(() => [
  { id: 'all', label: `全部 (${graph.assetList.length})` },
  { id: 'character', label: `角色 (${graph.characterAssets.length})` },
  { id: 'scene', label: `空镜场景 (${graph.sceneAssets.length})` },
  { id: 'prop', label: `道具 (${graph.propAssets.length})` },
]);

const filteredAssets = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  return graph.assetList.filter((a) => {
    if (filterType.value !== 'all' && a.assetType !== filterType.value) return false;
    return !q || a.name.toLowerCase().includes(q) || a.semanticTag.toLowerCase().includes(q) || a.continuityBrief.toLowerCase().includes(q);
  });
});

/** 活跃生图任务关联的资产 ID 集合，驱动左栏卡片流光骨架与状态点 */
const generatingAssetIds = computed(() => {
  const ids = new Set<string>();
  for (const job of jobs.activeJobs) {
    if (job.jobType !== 'image_generate' && job.jobType !== 'image_edit') continue;
    if (job.targetEntityType === 'asset' && job.targetEntityId) ids.add(job.targetEntityId);
    const payloadAssetId = job.payload['assetId'];
    if (typeof payloadAssetId === 'string' && payloadAssetId) ids.add(payloadAssetId);
  }
  return ids;
});

const readyCount = computed(() => filteredAssets.value.filter((a) => Boolean(a.identityPortraitMediaId)).length);
const readyPct = computed(() => (filteredAssets.value.length > 0 ? Math.round((readyCount.value / filteredAssets.value.length) * 100) : 0));
const selectedAsset = computed(() => filteredAssets.value.find((a) => a.id === selectedAssetId.value) ?? filteredAssets.value[0] ?? null);

function clearDirtyLock(): void {
  if (syncedAssetId.value && isDirty.value) telemetry.setDirtyEntity(syncedAssetId.value, false);
}

// 消费关系图谱等外部传入的 ?assetId= 参数：待资产图谱加载完成后自动切分类 Tab 并定位选中
watch(() => [route.query['assetId'], graph.assetList] as const, ([rawId, assets]) => {
  const targetId = typeof rawId === 'string' ? rawId : '';
  if (!targetId) { lastAppliedQueryAssetId.value = null; return; }
  if (targetId === lastAppliedQueryAssetId.value) return;
  const target = assets.find((a) => a.id === targetId);
  if (!target) return;
  lastAppliedQueryAssetId.value = target.id;
  filterType.value = target.assetType === 'character' || target.assetType === 'scene' || target.assetType === 'prop' ? target.assetType : 'all';
  if (searchQuery.value.trim()) searchQuery.value = '';
  selectedAssetId.value = target.id;
}, { immediate: true });

function applyAssetFields(asset: { revision: number; name: string; portraitGenPrompt: string; continuityBrief: string }): void {
  baseRevision.value = asset.revision; notifiedRevision.value = asset.revision;
  editName.value = asset.name; editPrompt.value = asset.portraitGenPrompt; editBrief.value = asset.continuityBrief;
}

watch(selectedAsset, (next) => {
  if (!next) {
    clearDirtyLock();
    syncedAssetId.value = null; baseRevision.value = null; notifiedRevision.value = null; selectedAssetId.value = null;
    editName.value = ''; editPrompt.value = ''; editBrief.value = ''; isDirty.value = false; telemetry.selectedAssetIds = [];
    return;
  }
  selectedAssetId.value = next.id;
  telemetry.selectedAssetIds = [next.id];
  if (syncedAssetId.value !== next.id) {
    clearDirtyLock();
    syncedAssetId.value = next.id;
    applyAssetFields(next);
    isDirty.value = false;
    return;
  }
  // 脏态收到后台更新绝不刷新 baseRevision，确保保存仍按编辑前基线触发 proposed_diff
  if (isDirty.value) {
    if (notifiedRevision.value !== next.revision) {
      notifiedRevision.value = next.revision;
      system.pushToast('后台检测到当前资产设定已更新，已保留您的未保存草稿', 'warn', 3000);
    }
    return;
  }
  if (baseRevision.value !== next.revision || editName.value !== next.name || editPrompt.value !== next.portraitGenPrompt || editBrief.value !== next.continuityBrief) {
    applyAssetFields(next);
  }
}, { immediate: true });

onUnmounted(clearDirtyLock);

function markDirty(): void {
  const asset = selectedAsset.value;
  if (!asset || isDirty.value) return;
  isDirty.value = true;
  telemetry.setDirtyEntity(asset.id, true);
}

function openCreateForm(): void {
  if (filterType.value !== 'all') createType.value = filterType.value;
  showCreateForm.value = !showCreateForm.value;
}

async function handleCreateAsset(): Promise<void> {
  const pid = graph.project?.id;
  const name = newAssetName.value.trim();
  if (!pid || !name) return;
  try {
    const res = await apiRequest<{ asset: { id: string; name: string } }>(`/api/v1/studio/projects/${pid}/assets`, {
      method: 'POST',
      body: { assetType: createType.value as AssetType, name, continuityBrief: newAssetBrief.value.trim() },
    });
    newAssetName.value = '';
    newAssetBrief.value = '';
    showCreateForm.value = false;
    await Promise.all([graph.refreshCurrent(), history.loadHistory(pid)]);
    selectedAssetId.value = res.asset.id;
    system.pushToast(`已新建资产「${res.asset.name}」`, 'success');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '新建资产失败', 'error', 3500);
  }
}

async function handleSaveAssetMeta(): Promise<void> {
  const asset = selectedAsset.value;
  const pid = graph.project?.id;
  if (!asset || !pid) return;
  const trimmedName = editName.value.trim();
  if (!trimmedName) {
    system.pushToast('资产名称不能为空', 'warn', 2400);
    return;
  }
  saving.value = true;
  try {
    const res = await apiRequest<{ receipt: MutationReceipt }>(`/api/v1/studio/assets/${asset.id}`, {
      method: 'PATCH',
      body: { name: trimmedName, portraitGenPrompt: editPrompt.value, continuityBrief: editBrief.value, expectedRevision: baseRevision.value ?? asset.revision },
    });
    if (res.receipt.status === 'proposed_diff') {
      system.pushToast('检测到并发修改冲突，已生成对比建议卡（原稿未覆写）', 'warn', 3500);
      return;
    }
    isDirty.value = false;
    telemetry.setDirtyEntity(asset.id, false);
    await Promise.all([graph.refreshCurrent(), history.loadHistory(pid)]);
    system.pushToast('已保存资产设定', 'success');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '保存资产设定失败', 'error', 3500);
  } finally {
    saving.value = false;
  }
}

async function handleDeleteAsset(assetId: string): Promise<void> {
  const pid = graph.project?.id;
  if (!pid) return;
  try {
    await apiRequest(`/api/v1/studio/assets/${assetId}`, { method: 'DELETE' });
    await Promise.all([graph.refreshCurrent(), history.loadHistory(pid)]);
    system.pushToast('资产已删除（可按 ⌘Z 恢复）', 'info');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '删除资产失败', 'error', 3500);
  }
}

async function handleExtractFromScript(): Promise<void> {
  const pid = graph.project?.id;
  if (!pid) return;
  extracting.value = true;
  try {
    const res = await apiRequest<{ digest: ExecutionDigest }>(`/api/v1/studio/projects/${pid}/assets/extract`, { method: 'POST', body: {} });
    await Promise.all([graph.refreshCurrent(), history.loadHistory(pid)]);
    system.pushToast(res.digest.summary, 'success', 3500);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : 'AI 提取资产失败', 'error', 4000);
  } finally {
    extracting.value = false;
  }
}

async function handleBatchGenerateImages(): Promise<void> {
  const missing = filteredAssets.value.filter((a) => !a.identityPortraitMediaId);
  const targets = missing.length > 0 ? missing : filteredAssets.value;
  if (targets.length === 0) {
    system.pushToast('当前列表暂无可生图资产', 'warn', 2400);
    return;
  }
  batchGenerating.value = true;
  let dispatched = 0;
  try {
    for (const item of targets) {
      await apiRequest(`/api/v1/studio/assets/${item.id}/generate-image`, { method: 'POST', body: { slot: 'asset_portrait' } });
      dispatched += 1;
    }
    if (graph.project?.id) void jobs.fetchJobs(graph.project.id);
    system.pushToast(`已派发 ${dispatched} 项资产主图生成任务`, 'success', 3200);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : `批量生图中断（已派发 ${dispatched} 项）`, 'error', 4000);
  } finally {
    batchGenerating.value = false;
  }
}

const { onKeydown: onCreateEnter } = useImeSafeEnter({ onSubmit: () => void handleCreateAsset() });
useAssetDirectorBridge({ filterType, searchQuery, selectedAssetId, showCreateForm, createType, newAssetName, newAssetBrief, editName, editPrompt, editBrief, isDirty, markDirty });
</script>

<template>
  <div class="flex h-full min-h-0 flex-col gap-3.5 overflow-hidden">
    <!-- 顶部高级筛选与工具条 -->
    <div data-tour="asset-toolbar" class="cd-glass flex shrink-0 flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--cd-border)] px-3.5 py-2.5 shadow-[var(--cd-shadow-card)]">
      <div class="flex flex-wrap items-center gap-2.5">
        <div class="cd-seg">
          <button v-for="tab in FILTER_TABS" :key="tab.id" type="button" class="cd-seg-btn" :class="{ 'cd-seg-btn-active': filterType === tab.id }" @click="filterType = tab.id">{{ tab.label }}</button>
        </div>
        <span v-if="generatingAssetIds.size > 0" class="cd-pill cd-pill-accent">
          <Loader2 class="h-3.5 w-3.5 animate-spin" /><span class="font-mono tabular-nums">{{ generatingAssetIds.size }} 项绘制中</span>
        </span>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <button type="button" class="cd-btn cd-btn-sm" @click="openCreateForm"><Plus class="h-3.5 w-3.5" /><span>新建资产</span></button>
        <button type="button" class="cd-btn cd-btn-sm" :disabled="extracting" @click="handleExtractFromScript">
          <Sparkles class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" /><span>{{ extracting ? '提取中...' : 'AI 提取资产' }}</span>
        </button>
        <AssetAutoVoiceButton />
        <button type="button" class="cd-btn cd-btn-sm" :disabled="batchGenerating || filteredAssets.length === 0" @click="handleBatchGenerateImages">
          <Images class="h-3.5 w-3.5 text-[var(--cd-ok)]" /><span>{{ batchGenerating ? '派发中...' : '一键批量生图' }}</span>
        </button>
        <button type="button" class="cd-btn cd-btn-primary cd-btn-sm" @click="emit('next-stage')"><span>下一步：分镜与视频</span><ArrowRight class="h-3.5 w-3.5" /></button>
      </div>
    </div>

    <div v-if="showCreateForm" class="cd-card flex shrink-0 flex-wrap items-center gap-2.5 p-3.5">
      <select v-model="createType" class="cd-select !h-9 !w-32"><option value="character">角色</option><option value="scene">空镜场景</option><option value="prop">道具</option></select>
      <input v-model="newAssetName" type="text" placeholder="资产名称（如：陆小凡 / 青云山门）" class="cd-input !h-9 min-w-[168px] flex-1" @keydown="onCreateEnter" />
      <input v-model="newAssetBrief" type="text" placeholder="镜头内极简身份锚定词（可选）" class="cd-input !h-9 min-w-[168px] flex-1" @keydown="onCreateEnter" />
      <button type="button" class="cd-btn cd-btn-primary" :disabled="!newAssetName.trim()" @click="handleCreateAsset">确认新建</button>
    </div>

    <!-- 主体：左栏画廊流 + StudioSplitter + 右栏沉浸式主视觉大画廊舞台 -->
    <div class="flex min-h-0 flex-1 overflow-hidden">
      <aside class="cd-card flex min-h-0 shrink-0 flex-col overflow-hidden" :style="{ width: `${listWidthPx}px` }">
        <div class="shrink-0 space-y-2.5 border-b border-[var(--cd-border)] p-3.5">
          <div class="relative">
            <Search class="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-[var(--cd-text-muted)]" />
            <input v-model="searchQuery" type="text" placeholder="搜索名称、@/# 标签或简介..." class="cd-input !h-9 !pl-9 !text-[13px]" />
          </div>
          <div class="space-y-1.5">
            <div class="flex items-center justify-between text-[12px] text-[var(--cd-text-secondary)]">
              <span>共 {{ filteredAssets.length }} 项资产</span>
              <span class="font-mono font-medium tabular-nums text-[var(--cd-ok)]">已出图 {{ readyCount }}/{{ filteredAssets.length }}</span>
            </div>
            <div class="h-1.5 w-full overflow-hidden rounded-full bg-[var(--cd-bg-elevated)]">
              <div class="h-full rounded-full bg-gradient-to-r from-[var(--cd-accent)] to-[var(--cd-ok)] transition-all duration-300" :style="{ width: `${readyPct}%` }" />
            </div>
          </div>
        </div>

        <div class="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
          <div
            v-for="(item, idx) in filteredAssets"
            :key="item.id"
            class="cd-stagger-in group flex cursor-pointer items-center gap-3 rounded-xl border p-2.5 transition-all duration-200"
            :class="selectedAsset?.id === item.id ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] shadow-[var(--cd-shadow-card)]' : 'border-[var(--cd-border)] bg-[var(--cd-bg-elevated)]/80 hover:border-[var(--cd-border-strong)] hover:bg-[var(--cd-bg-elevated)]'"
            :style="{ animationDelay: `${Math.min(idx, 8) * 32}ms` }"
            @click="selectedAssetId = item.id"
          >
            <!-- 差异化比例画框：场景 16:9 电影暗角框 / 角色与道具 4:5 柔白光不裁头框 -->
            <div class="relative flex shrink-0 items-center justify-center overflow-hidden rounded-xl border border-white/15" :class="item.assetType === 'scene' ? 'aspect-video w-[72px] bg-[var(--cd-bg-media)]' : 'cd-portrait-stage aspect-[4/5] w-12 p-0.5'">
              <img v-if="graph.getMediaUrl(item.identityPortraitMediaId, 'thumb')" :src="graph.getMediaUrl(item.identityPortraitMediaId, 'thumb')!" :alt="item.name" class="h-full w-full" :class="item.assetType === 'scene' ? 'object-cover' : 'object-contain'" />
              <span v-else class="font-mono text-[13px] font-semibold" :class="item.assetType === 'scene' ? 'text-white/50' : 'text-slate-500'">{{ TYPE_META[item.assetType]?.prefix ?? '#' }}</span>
              <div v-if="item.assetType === 'scene'" class="pointer-events-none absolute inset-0 shadow-[inset_0_0_12px_rgba(0,0,0,0.45)]" />
              <div v-if="generatingAssetIds.has(item.id)" class="cd-shimmer-skeleton absolute inset-0 flex items-center justify-center bg-black/45"><Loader2 class="h-4 w-4 animate-spin text-indigo-300" /></div>
              <span class="absolute bottom-1 right-1 h-2.5 w-2.5 rounded-full ring-2 ring-black/65" :class="generatingAssetIds.has(item.id) ? 'animate-pulse bg-indigo-400' : item.identityPortraitMediaId ? 'bg-[var(--cd-ok)]' : 'bg-slate-400'" />
            </div>

            <div class="min-w-0 flex-1">
              <div class="truncate text-[14px] font-semibold text-[var(--cd-text-primary)]">{{ item.name }}</div>
              <div class="mt-0.5 flex items-center gap-1.5 font-mono text-[11.5px] text-[var(--cd-text-muted)]">
                <span class="truncate">{{ TYPE_META[item.assetType]?.prefix ?? '#' }}{{ item.semanticTag }}</span>
                <span class="shrink-0">· {{ TYPE_META[item.assetType]?.label ?? '资产' }}</span>
              </div>
              <div v-if="item.assetType === 'character'" class="mt-1.5 flex flex-wrap items-center gap-1.5">
                <span v-if="item.voiceBinding" class="inline-flex max-w-[132px] items-center gap-1 rounded-full border border-emerald-500/35 bg-[var(--cd-ok-bg)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--cd-ok)]"><AudioLines class="h-3 w-3 shrink-0" /><span class="truncate">{{ item.voiceBinding.voiceName || '已配音色' }}</span></span>
                <span class="inline-flex items-center gap-1 rounded-full border border-[var(--cd-border)] bg-[var(--cd-bg-card)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--cd-text-secondary)]"><Shirt class="h-3 w-3 text-[var(--cd-accent-text)]" /><span>{{ (graph.wardrobesByAssetId[item.id]?.length ?? 0) + 1 }} 造型</span></span>
              </div>
            </div>

            <button type="button" class="rounded-lg p-1.5 text-[var(--cd-text-muted)] opacity-0 transition hover:bg-[var(--cd-danger-bg)] hover:text-[var(--cd-danger)] group-hover:opacity-100" title="删除资产" @click.stop="handleDeleteAsset(item.id)"><Trash2 class="h-3.5 w-3.5" /></button>
          </div>
          <div v-if="filteredAssets.length === 0" class="rounded-xl border border-dashed border-[var(--cd-border)] p-6 text-center text-[13px] leading-relaxed text-[var(--cd-text-muted)]">暂无匹配资产，可点击上方「AI 提取资产」或「新建资产」。</div>
        </div>
      </aside>

      <StudioSplitter orientation="vertical" :hud-text="`${listWidthPx}px`" @drag-delta="(d) => (listWidthPx = Math.min(420, Math.max(256, listWidthPx + d)))" />

      <section class="cd-card flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <div v-if="!selectedAsset" class="flex flex-1 items-center justify-center text-[14px] text-[var(--cd-text-muted)]">请在左侧选择或新建一项角色、空镜场景或道具资产。</div>
        <div v-else class="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
          <div class="flex flex-wrap items-center justify-between gap-2.5">
            <div class="flex flex-wrap items-center gap-2.5">
              <h2 class="text-[18px] font-semibold tracking-tight text-[var(--cd-text-primary)]">{{ selectedAsset.name }}</h2>
              <span class="cd-pill font-mono" :class="TYPE_META[selectedAsset.assetType]?.badgeClass">{{ TYPE_META[selectedAsset.assetType]?.prefix ?? '#' }}{{ selectedAsset.semanticTag }}</span>
              <span v-if="isDirty" class="cd-pill cd-pill-warn">设定未保存</span>
            </div>
            <button type="button" class="cd-btn cd-btn-ghost cd-btn-sm hover:!text-[var(--cd-danger)]" @click="handleDeleteAsset(selectedAsset.id)"><Trash2 class="h-3.5 w-3.5" /><span>删除资产</span></button>
          </div>

          <AssetCardSlots :asset="selectedAsset" :wardrobes="graph.wardrobesByAssetId[selectedAsset.id] ?? []" />

          <!-- 下方双栏精致设定卡片 -->
          <div class="grid grid-cols-1 gap-4 xl:grid-cols-12">
            <div class="flex flex-col justify-between space-y-3.5 rounded-2xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)]/65 p-4 shadow-[var(--cd-shadow-card)]" :class="selectedAsset.assetType === 'prop' ? 'xl:col-span-12' : 'xl:col-span-7'">
              <div class="space-y-3.5">
                <div class="flex items-center justify-between gap-2">
                  <span class="text-[14px] font-semibold text-[var(--cd-text-primary)]">定妆与锚点设定</span>
                  <button type="button" class="cd-btn cd-btn-primary cd-btn-sm" :disabled="saving || !isDirty" @click="handleSaveAssetMeta"><Save class="h-3.5 w-3.5" /><span>{{ saving ? '保存中...' : '保存设定' }}</span></button>
                </div>
                <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label class="flex flex-col gap-1.5">
                    <span class="text-[12px] font-medium text-[var(--cd-text-secondary)]">资产名称</span>
                    <input v-model="editName" type="text" class="cd-input !h-9" @input="markDirty" />
                  </label>
                  <label class="flex flex-col gap-1.5">
                    <span class="text-[12px] font-medium text-[var(--cd-text-secondary)]">{{ TYPE_META[selectedAsset.assetType]?.prefix ?? '#' }}极简身份锚定词</span>
                    <input v-model="editBrief" type="text" placeholder="如：青年剑客 / 暴雨竹林" class="cd-input !h-9" @input="markDirty" />
                  </label>
                </div>
                <label class="flex flex-col gap-1.5">
                  <span class="text-[12px] font-medium text-[var(--cd-text-secondary)]">定妆主图提示词（Prompt）</span>
                  <textarea v-model="editPrompt" rows="4" placeholder="描述五官气质、服饰材质或场景光影构图（角色保持单人正面纯净白底）..." class="cd-textarea resize-y text-[13px]" @input="markDirty" />
                </label>
              </div>
            </div>

            <div v-if="selectedAsset.assetType !== 'prop'" class="xl:col-span-5">
              <AssetRelationPanel :asset="selectedAsset" />
            </div>
          </div>

          <VoiceBindingDrawer v-if="selectedAsset.assetType === 'character'" :asset="selectedAsset" />
        </div>
      </section>
    </div>
  </div>
</template>
