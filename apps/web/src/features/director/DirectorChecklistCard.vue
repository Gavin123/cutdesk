<script setup lang="ts">
import type { ProductionChecklist, ProductionChecklistItem } from '@cutdesk/shared';
import {
  AlertTriangle, CheckCircle2, CheckSquare, ChevronDown, ChevronRight,
  Circle, Crosshair, Loader2, Play, Plus, Trash2,
} from 'lucide-vue-next';
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useDirectorStore } from '../../stores/director.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import { useTelemetryStore } from '../../stores/telemetry.store.js';
import { directorApi } from './director-api.js';

const props = defineProps<{ projectId: string }>();
const emit = defineEmits<{
  (e: 'focus-entity', payload: { entityType?: 'asset' | 'shot' | 'take' | 'canvas_node' | 'episode'; entityId?: string; label?: string }): void;
  (e: 'run-item', item: ProductionChecklistItem): void;
}>();

const STATUS_META: Record<ProductionChecklistItem['status'], { label: string; pillClass: string }> = {
  pending: { label: '待办', pillClass: 'bg-[var(--cd-bg-elevated)] text-[var(--cd-text-secondary)]' },
  in_progress: { label: '进行中', pillClass: 'cd-pill-accent' },
  done: { label: '已完成', pillClass: 'cd-pill-ok' },
  blocked: { label: '阻塞', pillClass: 'cd-pill-warn' },
};

const director = useDirectorStore();
const system = useSystemStore();
const telemetry = useTelemetryStore();

const expanded = ref(false);
const highlightPulse = ref(false);
const newTaskTitle = ref('');

let localMutating = false;
let lastSignature = '';
let pulseTimer: ReturnType<typeof setTimeout> | null = null;

const items = computed(() => (director.checklist?.projectId === props.projectId ? director.checklist.items : []));
const doneCount = computed(() => items.value.filter((i) => i.status === 'done').length);
const progressPct = computed(() => (items.value.length === 0 ? 0 : Math.round((doneCount.value / items.value.length) * 100)));
const nextOpenItem = computed(
  () => items.value.find((i) => i.status === 'in_progress') ?? items.value.find((i) => i.status === 'pending') ?? items.value.find((i) => i.status === 'blocked') ?? null,
);

function buildSignature(list: readonly ProductionChecklistItem[]): string {
  return list.map((i) => `${i.id}:${i.status}:${i.title}:${i.note ?? ''}:${i.entityId ?? ''}`).join('|');
}

function triggerHighlightPulse(): void {
  highlightPulse.value = true;
  if (pulseTimer !== null) globalThis.clearTimeout(pulseTimer);
  pulseTimer = globalThis.setTimeout(() => { highlightPulse.value = false; pulseTimer = null; }, 1800);
}

/** 根据实体前缀解析定位类型（兼容 cnd_ 与 cnv_ 画布节点前缀） */
function resolveEntityType(entityId: string): 'asset' | 'shot' | 'canvas_node' | 'episode' | undefined {
  if (entityId.startsWith('sht_')) return 'shot';
  if (entityId.startsWith('ast_')) return 'asset';
  if (entityId.startsWith('ep_')) return 'episode';
  if (entityId.startsWith('cnd_') || entityId.startsWith('cnv_')) return 'canvas_node';
  return undefined;
}

watch(() => props.projectId, (pid) => {
  lastSignature = buildSignature(items.value);
  // 首页查看历史会话时未触发 loadProjectDirectorContext，按需补拉该剧目任务板
  if (director.checklist?.projectId !== pid && telemetry.activeProjectId !== pid) {
    void directorApi.getChecklist(pid)
      .then((res) => { if (props.projectId === pid) { director.checklist = res; lastSignature = buildSignature(res?.items ?? []); } })
      .catch((err) => console.debug('[director-checklist-load]', err));
  }
}, { immediate: true });

watch(() => director.checklist, (next, prev) => {
  if (!next || next.projectId !== props.projectId) return;
  const nextSig = buildSignature(next.items);
  const sameProjectUpdate = prev?.projectId === props.projectId;
  const isFreshPush = Number.isFinite(Date.parse(next.updatedAt)) && Date.now() - Date.parse(next.updatedAt) < 10_000;
  const shouldAutoReveal = !localMutating && next.items.length > 0 && nextSig !== lastSignature && (sameProjectUpdate || isFreshPush);
  lastSignature = nextSig;
  if (shouldAutoReveal) { expanded.value = true; triggerHighlightPulse(); }
});

onBeforeUnmount(() => { if (pulseTimer !== null) { globalThis.clearTimeout(pulseTimer); pulseTimer = null; } });

async function persistItems(next: ProductionChecklist['items'], errFallback: string): Promise<boolean> {
  localMutating = true;
  try {
    await director.saveChecklist(props.projectId, next);
    lastSignature = buildSignature(next);
    return true;
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : errFallback, 'error', 2800);
    return false;
  } finally {
    localMutating = false;
  }
}

async function toggleItem(itemId: string): Promise<void> {
  const next: ProductionChecklist['items'] = items.value.map((item) =>
    item.id === itemId ? { ...item, status: item.status === 'done' ? 'pending' : 'done' } : item,
  );
  await persistItems(next, '更新任务状态失败');
}

async function removeItem(itemId: string): Promise<void> {
  await persistItems(items.value.filter((item) => item.id !== itemId), '删除制片任务失败');
}

async function addItem(): Promise<void> {
  const title = newTaskTitle.value.trim();
  if (!title) return;
  const next: ProductionChecklist['items'] = [...items.value, { id: `chk_item_${Date.now().toString(36)}`, title, status: 'pending' }];
  if (await persistItems(next, '新增制片任务失败')) newTaskTitle.value = '';
}

function handleFocusItem(item: ProductionChecklistItem): void {
  if (!item.entityId) return;
  emit('focus-entity', { entityType: resolveEntityType(item.entityId), entityId: item.entityId, label: item.title });
}

const { onKeydown } = useImeSafeEnter({ onSubmit: () => { void addItem(); } });
</script>

<template>
  <div
    class="shrink-0 border-b border-[var(--cd-border)] px-3.5 py-2.5 transition-colors duration-500"
    :class="highlightPulse ? 'bg-[var(--cd-accent-muted)]/40 ring-1 ring-inset ring-[var(--cd-accent-border)]' : 'bg-[var(--cd-bg-surface)]'"
  >
    <button type="button" class="flex w-full items-center justify-between gap-2 text-[13px]" @click="expanded = !expanded">
      <div class="flex items-center gap-2 font-semibold text-[var(--cd-text-primary)]">
        <ChevronDown v-if="expanded" class="h-4 w-4 text-[var(--cd-text-muted)]" />
        <ChevronRight v-else class="h-4 w-4 text-[var(--cd-text-muted)]" />
        <CheckSquare class="h-4 w-4 text-[var(--cd-ok)]" />
        <span>制片任务清单</span>
        <span v-if="highlightPulse" class="cd-pill cd-pill-accent !py-0 !text-[10.5px]">已更新</span>
      </div>
      <div class="flex items-center gap-2">
        <div class="h-1.5 w-16 overflow-hidden rounded-full bg-[var(--cd-seg-track)]">
          <div class="h-full rounded-full bg-[var(--cd-ok)] transition-all duration-300" :style="{ width: `${progressPct}%` }" />
        </div>
        <span class="font-mono text-[12px] tabular-nums text-[var(--cd-text-secondary)]">{{ doneCount }}/{{ items.length }}</span>
      </div>
    </button>

    <div v-if="expanded" class="mt-2.5 space-y-2">
      <div class="max-h-44 space-y-1.5 overflow-y-auto pr-0.5">
        <div
          v-for="item in items"
          :key="item.id"
          class="group flex items-start gap-2 rounded-lg border border-[var(--cd-border-subtle)] bg-[var(--cd-bg-card)] px-2.5 py-1.5 text-[12.5px] transition hover:border-[var(--cd-accent-border)]"
        >
          <button type="button" class="mt-0.5 shrink-0" :title="item.status === 'done' ? '标为待办' : '勾选完成'" @click="toggleItem(item.id)">
            <CheckCircle2 v-if="item.status === 'done'" class="h-4 w-4 text-[var(--cd-ok)]" />
            <Loader2 v-else-if="item.status === 'in_progress'" class="h-4 w-4 animate-spin text-[var(--cd-accent-text)]" />
            <AlertTriangle v-else-if="item.status === 'blocked'" class="h-4 w-4 text-[var(--cd-warn)]" />
            <Circle v-else class="h-4 w-4 text-[var(--cd-text-muted)]" />
          </button>

          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5">
              <span class="truncate font-medium" :class="item.status === 'done' ? 'text-[var(--cd-text-muted)] line-through' : 'text-[var(--cd-text-primary)]'" :title="item.title">
                {{ item.title }}
              </span>
              <span class="cd-pill shrink-0 !px-1.5 !py-0 !text-[10.5px]" :class="STATUS_META[item.status].pillClass">
                {{ STATUS_META[item.status].label }}
              </span>
            </div>
            <p v-if="item.note" class="mt-0.5 line-clamp-2 text-[11.5px] text-[var(--cd-text-secondary)]" :title="item.note">{{ item.note }}</p>
          </div>

          <div class="flex shrink-0 items-center gap-0.5">
            <button v-if="item.entityId" type="button" class="rounded p-1 text-[var(--cd-text-muted)] transition hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-accent-text)]" :title="`定位关联实体 (${item.entityId})`" @click="handleFocusItem(item)">
              <Crosshair class="h-3.5 w-3.5" />
            </button>
            <button v-if="item.status !== 'done'" type="button" class="rounded p-1 text-[var(--cd-text-muted)] transition hover:bg-[var(--cd-accent-muted)] hover:text-[var(--cd-accent-text)]" title="让总导演推进这项待办" @click="emit('run-item', item)">
              <Play class="h-3.5 w-3.5" />
            </button>
            <button type="button" class="rounded p-1 text-[var(--cd-text-muted)] opacity-70 transition hover:bg-[var(--cd-danger-bg)] hover:text-[var(--cd-danger)] group-hover:opacity-100" title="删除该待办" @click="removeItem(item.id)">
              <Trash2 class="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
        <div v-if="items.length === 0" class="py-2 text-center text-[12px] text-[var(--cd-text-muted)]">暂无待办项，可在此添加或由总导演规划</div>
      </div>

      <button
        v-if="nextOpenItem"
        type="button"
        class="flex w-full items-center justify-center gap-1.5 rounded-lg border border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)]/45 px-2.5 py-1.5 text-[12px] font-medium text-[var(--cd-accent-text)] transition hover:bg-[var(--cd-accent-muted)]"
        @click="emit('run-item', nextOpenItem)"
      >
        <Play class="h-3.5 w-3.5 shrink-0" />
        <span class="truncate">推进待办：{{ nextOpenItem.title }}</span>
      </button>

      <div class="flex items-center gap-1.5">
        <input v-model="newTaskTitle" type="text" placeholder="新增制片任务（Enter 添加）..." class="cd-input !h-8 flex-1 !text-[12.5px]" @keydown="onKeydown" />
        <button type="button" class="cd-btn cd-btn-sm !h-8 !px-2.5" :disabled="!newTaskTitle.trim()" @click="addItem">
          <Plus class="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  </div>
</template>
