<script setup lang="ts">
import type { AutoHealGrant, BatchApprovalCard } from '@cutdesk/shared';
import { AlertTriangle, CheckCircle2, ShieldAlert, Sparkles, XCircle } from 'lucide-vue-next';
import { computed, ref, watch } from 'vue';

const props = defineProps<{
  card: BatchApprovalCard;
  busy?: boolean;
}>();

const emit = defineEmits<{
  (
    e: 'approve',
    payload: { selectedItemIds: string[]; allowAutoHealOnce: Partial<AutoHealGrant> },
  ): void;
  (e: 'reject'): void;
}>();

const selectedIds = ref<string[]>([]);
const enableAutoHeal = ref(false);
const maxRetryShots = ref(3);
const maxBudgetUsd = ref(1.0);

watch(
  () => props.card.approvalId,
  () => {
    selectedIds.value = props.card.items.filter((i) => i.selected).map((i) => i.itemId);
    enableAutoHeal.value = false;
    maxRetryShots.value = props.card.allowAutoHealOnce.maxRetryShots;
    maxBudgetUsd.value = props.card.allowAutoHealOnce.maxBudgetUsd;
  },
  { immediate: true },
);

const currencySymbol = computed(() => (props.card.currency === 'CNY' ? '¥' : '$'));

const selectedCost = computed(() => {
  const set = new Set(selectedIds.value);
  const total = props.card.items
    .filter((i) => set.has(i.itemId))
    .reduce((acc, i) => acc + i.estimatedCostUsd, 0);
  return Math.round(total * 10000) / 10000;
});

const allSelected = computed(
  () => props.card.items.length > 0 && selectedIds.value.length === props.card.items.length,
);

function toggleAll(): void {
  if (allSelected.value) {
    selectedIds.value = [];
  } else {
    selectedIds.value = props.card.items.map((i) => i.itemId);
  }
}

function toggleItem(itemId: string): void {
  if (selectedIds.value.includes(itemId)) {
    selectedIds.value = selectedIds.value.filter((id) => id !== itemId);
  } else {
    selectedIds.value = [...selectedIds.value, itemId];
  }
}

function handleApprove(): void {
  if (selectedIds.value.length === 0) return;
  emit('approve', {
    selectedItemIds: selectedIds.value,
    allowAutoHealOnce: {
      enabled: enableAutoHeal.value,
      maxRetryShots: maxRetryShots.value,
      maxBudgetUsd: maxBudgetUsd.value,
      maxRounds: 1,
    },
  });
}
</script>

<template>
  <div
    class="overflow-hidden rounded-2xl border border-[var(--cd-warn)]/45 bg-[var(--cd-bg-card)] text-[13px] shadow-[var(--cd-shadow-card)]"
  >
    <!-- 顶部计费硬闸门警示带 -->
    <div
      class="flex items-center justify-between gap-2.5 border-b border-[var(--cd-warn)]/25 bg-[var(--cd-warn-bg)] px-3.5 py-2.5"
    >
      <div class="flex min-w-0 items-center gap-2.5">
        <div
          class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--cd-warn)]/20 text-[var(--cd-warn)]"
        >
          <ShieldAlert class="h-4 w-4" />
        </div>
        <div class="min-w-0">
          <div class="truncate text-[14px] font-semibold text-[var(--cd-text-primary)]">
            {{ props.card.title }}
          </div>
          <div class="text-[12px] text-[var(--cd-warn)]">计费操作硬闸门 · 需您确认后执行</div>
        </div>
      </div>
      <span
        class="shrink-0 rounded-full border border-[var(--cd-warn)]/35 bg-[var(--cd-bg-surface)] px-2.5 py-0.5 font-mono text-[12px] font-semibold tabular-nums text-[var(--cd-warn)]"
      >
        预估 {{ currencySymbol }}{{ selectedCost }}
      </span>
    </div>

    <div class="space-y-3 p-3.5">
      <p class="leading-relaxed text-[var(--cd-text-secondary)]">{{ props.card.summary }}</p>

      <div
        v-if="props.card.continuityReport && props.card.continuityReport.errorCount > 0"
        class="flex items-start gap-2 rounded-xl border border-[var(--cd-danger)]/35 bg-[var(--cd-danger-bg)] px-3 py-2 text-[12.5px] text-[var(--cd-danger)]"
      >
        <AlertTriangle class="mt-0.5 h-4 w-4 shrink-0" />
        <span>
          拍前检查发现 {{ props.card.continuityReport.errorCount }} 项一致性阻断风险，可取消勾选问题镜头后再批准派发。
        </span>
      </div>

      <!-- 逐项确认列表 -->
      <div class="overflow-hidden rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)]">
        <div
          class="flex items-center justify-between border-b border-[var(--cd-border)] px-3 py-2 text-[12px] text-[var(--cd-text-muted)]"
        >
          <span>待派发清单（已选 {{ selectedIds.length }}/{{ props.card.items.length }}）</span>
          <button
            type="button"
            class="font-medium text-[var(--cd-accent-text)] hover:underline"
            @click="toggleAll"
          >
            {{ allSelected ? '全部取消' : '全选' }}
          </button>
        </div>
        <div class="max-h-44 space-y-1 overflow-y-auto p-2">
          <label
            v-for="item in props.card.items"
            :key="item.itemId"
            class="flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 transition hover:bg-[var(--cd-bg-hover)]"
          >
            <div class="flex min-w-0 items-center gap-2">
              <input
                type="checkbox"
                :checked="selectedIds.includes(item.itemId)"
                class="h-4 w-4 accent-[var(--cd-accent)]"
                @change="toggleItem(item.itemId)"
              />
              <div class="min-w-0">
                <div class="truncate text-[13px] text-[var(--cd-text-primary)]">{{ item.label }}</div>
                <div v-if="item.warning" class="truncate text-[12px] text-[var(--cd-warn)]">
                  {{ item.warning }}
                </div>
              </div>
            </div>
            <span class="shrink-0 font-mono text-[12px] tabular-nums text-[var(--cd-text-muted)]">
              {{ currencySymbol }}{{ item.estimatedCostUsd }}
            </span>
          </label>
        </div>
      </div>

      <!-- 老手挂机档：默认关闭，严格单轮封顶 -->
      <label
        class="flex cursor-pointer items-start gap-2 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-base)] p-3 text-[12px] text-[var(--cd-text-secondary)] transition hover:border-[var(--cd-accent-border)]"
      >
        <input
          v-model="enableAutoHeal"
          type="checkbox"
          class="mt-0.5 h-4 w-4 accent-[var(--cd-warn)]"
        />
        <span class="leading-relaxed">
          <Sparkles class="mr-1 inline h-3.5 w-3.5 text-[var(--cd-warn)]" />
          允许审片穿帮或失败镜自动精准补拍<strong class="text-[var(--cd-text-primary)]">最多 1 轮</strong>
          （限 ≤ {{ maxRetryShots }} 镜 / {{ currencySymbol }}{{ maxBudgetUsd }}，默认关闭保安全）
        </span>
      </label>

      <div class="flex items-center justify-end gap-2 pt-0.5">
        <button
          type="button"
          class="cd-btn cd-btn-sm"
          :disabled="props.busy"
          @click="emit('reject')"
        >
          <XCircle class="h-3.5 w-3.5" />
          <span>暂不执行</span>
        </button>
        <button
          type="button"
          class="cd-btn cd-btn-sm cd-btn-primary"
          :disabled="props.busy || selectedIds.length === 0"
          @click="handleApprove"
        >
          <CheckCircle2 class="h-3.5 w-3.5" />
          <span>批准派发（{{ selectedIds.length }} 项）</span>
        </button>
      </div>
    </div>
  </div>
</template>
