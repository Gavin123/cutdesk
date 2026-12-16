<script setup lang="ts">
import type { Asset } from '@cutdesk/shared';
import { ArrowRight, GitFork, Plus, X } from 'lucide-vue-next';
import { computed, ref, watch } from 'vue';
import { apiRequest } from '../../api/http.js';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useHistoryStore } from '../../stores/history.store.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { useSystemStore } from '../../stores/system.store.js';

const props = defineProps<{ asset: Asset }>();

const graph = useProjectGraphStore();
const history = useHistoryStore();
const system = useSystemStore();

const relTargetId = ref('');
const relLabel = ref('');
const showAddRow = ref(false);

const QUICK_LABELS = ['搭档', '宿敌', '师徒', '恋人', '亲属', '所在场景'] as const;

const linkableAssets = computed(() =>
  graph.assetList.filter((a) => (a.assetType === 'character' || a.assetType === 'scene') && a.id !== props.asset.id),
);

const selectedAssetRelations = computed(() =>
  graph.relationList.filter((r) => r.sourceAssetId === props.asset.id || r.targetAssetId === props.asset.id),
);

watch(
  () => props.asset.id,
  () => {
    relTargetId.value = '';
    relLabel.value = '';
    showAddRow.value = false;
  },
);

/** 根据关系语义关键词返回与星图一致的电影感色点 */
function resolveDotClass(label: string, targetType?: string): string {
  if (/(敌|仇|对抗|背叛|追杀|反派)/.test(label)) return 'bg-red-500';
  if (/(恋|爱|暗恋|羁绊|夫妻|青梅)/.test(label)) return 'bg-pink-500';
  if (/(亲|盟|友|搭档|同门|兄|妹|弟|姐|父|母)/.test(label)) return 'bg-emerald-500';
  if (targetType === 'scene' || /(场景|常驻|出没|所在|居所)/.test(label)) return 'bg-sky-400';
  return 'bg-indigo-400';
}

async function handleAddRelation(): Promise<void> {
  const pid = graph.project?.id;
  if (!pid || !relTargetId.value || !relLabel.value.trim()) return;
  try {
    await apiRequest(`/api/v1/studio/projects/${pid}/relations`, {
      method: 'POST',
      body: { sourceAssetId: props.asset.id, targetAssetId: relTargetId.value, relationLabel: relLabel.value.trim() },
    });
    relLabel.value = '';
    showAddRow.value = false;
    await Promise.all([graph.refreshCurrent(), history.loadHistory(pid)]);
    system.pushToast('已保存关系边', 'success', 2000);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '保存关系边失败', 'error', 3500);
  }
}

async function handleDeleteRelation(relationId: string): Promise<void> {
  const pid = graph.project?.id;
  if (!pid) return;
  try {
    await apiRequest(`/api/v1/studio/relations/${relationId}`, { method: 'DELETE' });
    await Promise.all([graph.refreshCurrent(), history.loadHistory(pid)]);
    system.pushToast('已移除关系边', 'info', 2000);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '删除关系失败', 'error', 3500);
  }
}

const { onKeydown: onRelationEnter } = useImeSafeEnter({ onSubmit: () => void handleAddRelation() });
</script>

<template>
  <div
    v-if="asset.assetType === 'character' || asset.assetType === 'scene'"
    class="space-y-3 rounded-2xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)]/65 p-4 shadow-[var(--cd-shadow-card)]"
  >
    <div class="flex items-center justify-between gap-2">
      <div class="flex items-center gap-2">
        <span class="flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]">
          <GitFork class="h-4 w-4" />
        </span>
        <span class="text-[14px] font-semibold text-[var(--cd-text-primary)]">人物与场景关系速览</span>
        <span class="cd-pill font-mono !py-0.5 text-[11px]">{{ selectedAssetRelations.length }}</span>
      </div>
      <button
        v-if="linkableAssets.length > 0"
        type="button"
        class="cd-btn cd-btn-sm"
        @click="showAddRow = !showAddRow"
      >
        <Plus class="h-3.5 w-3.5" /><span>{{ showAddRow ? '收起' : '建立关联' }}</span>
      </button>
    </div>

    <div v-if="showAddRow" class="space-y-2 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-card)] p-3">
      <div class="flex flex-wrap items-center gap-2">
        <select v-model="relTargetId" class="cd-select !h-9 min-w-[136px] flex-1 !text-[12.5px]">
          <option value="">选择关联角色 / 场景...</option>
          <option v-for="other in linkableAssets" :key="other.id" :value="other.id">
            {{ other.assetType === 'character' ? '@' : '#' }}{{ other.semanticTag }} · {{ other.name }}
          </option>
        </select>
        <input
          v-model="relLabel"
          type="text"
          placeholder="关系描述（如：宿敌 / 搭档）"
          class="cd-input !h-9 min-w-[130px] flex-1 !text-[12.5px]"
          @keydown="onRelationEnter"
        />
        <button type="button" class="cd-btn cd-btn-primary cd-btn-sm !h-9" :disabled="!relTargetId || !relLabel.trim()" @click="handleAddRelation">
          保存
        </button>
      </div>
      <div class="flex flex-wrap gap-1.5">
        <button
          v-for="preset in QUICK_LABELS"
          :key="preset"
          type="button"
          class="rounded-full border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-2.5 py-0.5 text-[11.5px] text-[var(--cd-text-secondary)] transition hover:border-[var(--cd-accent-border)] hover:text-[var(--cd-accent-text)]"
          @click="relLabel = preset"
        >
          {{ preset }}
        </button>
      </div>
    </div>

    <div v-if="selectedAssetRelations.length > 0" class="flex flex-wrap gap-2">
      <span
        v-for="r in selectedAssetRelations"
        :key="r.id"
        class="inline-flex items-center gap-1.5 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-card)] px-2.5 py-1.5 text-[12.5px] text-[var(--cd-text-primary)]"
      >
        <span
          class="h-2 w-2 shrink-0 rounded-full"
          :class="resolveDotClass(r.relationLabel, graph.assetsById[r.targetAssetId]?.assetType)"
        />
        <span class="font-medium">{{ graph.assetsById[r.sourceAssetId]?.name ?? '未知' }}</span>
        <ArrowRight class="h-3 w-3 shrink-0 text-[var(--cd-text-muted)]" />
        <span class="font-medium text-[var(--cd-accent-text)]">{{ r.relationLabel }}</span>
        <ArrowRight class="h-3 w-3 shrink-0 text-[var(--cd-text-muted)]" />
        <span class="font-medium">{{ graph.assetsById[r.targetAssetId]?.name ?? '未知' }}</span>
        <button type="button" class="ml-0.5 rounded p-0.5 text-[var(--cd-text-muted)] transition hover:text-[var(--cd-danger)]" title="移除关系" @click="handleDeleteRelation(r.id)">
          <X class="h-3.5 w-3.5" />
        </button>
      </span>
    </div>
    <p v-else class="text-[12.5px] text-[var(--cd-text-muted)]">
      暂未建立关联关系，可在上方新增或在「关系图谱」中直接拖线建边。
    </p>
  </div>
</template>
