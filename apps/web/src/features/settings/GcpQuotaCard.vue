<script setup lang="ts">
import type { Modality, ProviderConfigPublic } from '@cutdesk/shared';
import {
  ArrowUpRight, CheckCircle2, ChevronDown, ChevronUp, Coins,
  RefreshCw, ShieldAlert, SlidersHorizontal, Trash2,
} from 'lucide-vue-next';
import { computed, ref, watch } from 'vue';
import { vertexProject } from './provider-directory.js';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useProvidersStore } from '../../stores/providers.store.js';
import { useSystemStore } from '../../stores/system.store.js';

const props = defineProps<{ config: ProviderConfigPublic }>();

const providers = useProvidersStore();
const system = useSystemStore();

const MODALITY_NAMES: ReadonlyArray<{ key: Modality; label: string }> = [
  { key: 'text', label: '文本' },
  { key: 'image', label: '图像' },
  { key: 'video', label: '视频' },
  { key: 'tts', label: '语音' },
];

const querying = ref(false);
const savingCal = ref(false);
const showCalForm = ref(false);
const calBudgetUsd = ref(300);
const calRemainingUsd = ref(300);
const calBillingAccountId = ref('');

const snapshot = computed(() => providers.gcpQuotasById[props.config.id] ?? null);

const projectId = computed(() => snapshot.value?.projectId ?? vertexProject(props.config));

const creditsPortalUrl = computed(() => {
  if (snapshot.value?.creditsPortalUrl) return snapshot.value.creditsPortalUrl;
  if (props.config.budget?.creditsPortalUrl) return props.config.budget.creditsPortalUrl;
  return projectId.value
    ? `https://console.cloud.google.com/billing/credits?project=${encodeURIComponent(projectId.value)}`
    : 'https://console.cloud.google.com/billing/credits';
});

const usageSummary = computed(() => {
  if (snapshot.value) {
    const b = snapshot.value.budget;
    return { budgetUsd: b.budgetUsd, spentUsd: b.totalSpentUsd, remainingUsd: b.remainingUsd, percent: b.usagePercent };
  }
  const cal = props.config.budget;
  if (!cal) return null;
  const remaining = Math.max(0, cal.budgetUsd - cal.calibratedSpentUsd);
  const percent = cal.budgetUsd > 0 ? Math.min(100, (cal.calibratedSpentUsd / cal.budgetUsd) * 100) : 0;
  return { budgetUsd: cal.budgetUsd, spentUsd: cal.calibratedSpentUsd, remainingUsd: remaining, percent: Math.round(percent * 100) / 100 };
});

const progressBarClass = computed(() => {
  const pct = usageSummary.value?.percent ?? 0;
  if (pct >= 90) return 'bg-[var(--cd-danger)]';
  if (pct >= 70) return 'bg-[var(--cd-warn)]';
  return 'bg-[var(--cd-accent)]';
});

watch([snapshot, () => props.config.budget], () => {
  const b = snapshot.value?.budget;
  const cal = props.config.budget;
  const total = b?.budgetUsd ?? cal?.budgetUsd ?? 300;
  const rem = b?.remainingUsd ?? (cal ? Math.max(0, cal.budgetUsd - cal.calibratedSpentUsd) : total);
  calBudgetUsd.value = Number(total.toFixed(2));
  calRemainingUsd.value = Number(rem.toFixed(2));
  calBillingAccountId.value = snapshot.value?.billing.billingAccountId ?? cal?.billingAccountId ?? '';
}, { immediate: true });

async function handleQueryQuota(): Promise<void> {
  querying.value = true;
  try {
    await providers.queryGcpQuota(props.config.id);
    system.pushToast('已刷新 GCP 云端账单与用量快照（0 扣费）', 'success');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '查询 GCP 额度失败', 'error', 3600);
  } finally {
    querying.value = false;
  }
}

async function handleSaveCalibration(): Promise<void> {
  savingCal.value = true;
  try {
    const res = await providers.saveGcpCalibration(props.config.id, {
      budgetUsd: calBudgetUsd.value,
      remainingUsd: calRemainingUsd.value,
      billingAccountId: calBillingAccountId.value.trim() || null,
    });
    if (snapshot.value) await providers.queryGcpQuota(props.config.id).catch(() => undefined);
    showCalForm.value = false;
    system.pushToast(`GCP 赠金基准已保存，并同步至同项目 ${res.syncedProviderIds.length} 条渠道`, 'success');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '保存 GCP 校准失败', 'error', 3600);
  } finally {
    savingCal.value = false;
  }
}

async function handleClearCalibration(): Promise<void> {
  savingCal.value = true;
  try {
    const res = await providers.saveGcpCalibration(props.config.id, { clear: true });
    if (snapshot.value) await providers.queryGcpQuota(props.config.id).catch(() => undefined);
    showCalForm.value = false;
    system.pushToast(`已清除同项目 ${res.syncedProviderIds.length} 条渠道的手动校准基准`, 'info');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '清除校准失败', 'error', 3500);
  } finally {
    savingCal.value = false;
  }
}

const { onKeydown: onCalEnter } = useImeSafeEnter({ onSubmit: () => void handleSaveCalibration() });
</script>

<template>
  <div class="mt-3.5 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] p-3.5 text-[13px]">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex flex-wrap items-center gap-2">
        <span class="inline-flex items-center gap-1.5 text-[13.5px] font-semibold text-[var(--cd-text-primary)]">
          <Coins class="h-4 w-4 text-[var(--cd-warn)]" />
          <span>云赠金额度</span>
        </span>
        <span v-if="projectId" class="break-all font-mono text-xs text-[var(--cd-text-secondary)]">{{ projectId }}</span>
        <span
          v-if="snapshot"
          :class="snapshot.billing.accessible && snapshot.billing.billingEnabled ? 'cd-pill cd-pill-ok' : 'cd-pill cd-pill-warn'"
        >
          <CheckCircle2 v-if="snapshot.billing.accessible && snapshot.billing.billingEnabled" class="h-3 w-3" />
          <ShieldAlert v-else class="h-3 w-3" />
          <span>{{ snapshot.billing.accessible ? (snapshot.billing.billingEnabled ? 'Billing 已开启' : 'Billing 未开启') : 'Billing 受限' }}</span>
        </span>
        <span v-if="snapshot" class="cd-pill cd-pill-accent">同项目共享 {{ snapshot.ledger.sharedProviderCount }} 渠道</span>
      </div>

      <div class="flex flex-wrap items-center gap-1.5">
        <button type="button" class="cd-btn cd-btn-sm cd-btn-ghost" title="刷新 GCP 额度" aria-label="刷新 GCP 额度" :disabled="querying" @click="handleQueryQuota">
          <RefreshCw class="h-3 w-3" :class="querying ? 'animate-spin' : ''" />
        </button>
        <a :href="creditsPortalUrl" target="_blank" rel="noreferrer" class="cd-btn cd-btn-sm cd-btn-ghost">
          <span>官方赠金页</span>
          <ArrowUpRight class="h-3 w-3" />
        </a>
        <button type="button" class="cd-btn cd-btn-sm cd-btn-ghost" @click="showCalForm = !showCalForm">
          <SlidersHorizontal class="h-3 w-3" />
          <span>校准余额</span>
          <ChevronUp v-if="showCalForm" class="h-3 w-3" />
          <ChevronDown v-else class="h-3 w-3" />
        </button>
      </div>
    </div>

    <div v-if="usageSummary || snapshot" class="mt-2.5 space-y-2">
      <div v-if="usageSummary" class="space-y-1.5">
        <div class="flex flex-wrap items-center justify-between gap-2 text-[13px]">
          <span class="tabular-nums font-medium text-[var(--cd-text-primary)]">
            <template v-if="usageSummary.remainingUsd !== null && usageSummary.budgetUsd !== null">
              剩余 ${{ usageSummary.remainingUsd.toFixed(2) }} / ${{ usageSummary.budgetUsd.toFixed(2) }}
            </template>
            <template v-else>已耗 ${{ usageSummary.spentUsd.toFixed(2) }}</template>
          </span>
          <div class="flex items-center gap-2.5 font-mono text-[12.5px] text-[var(--cd-text-secondary)]">
            <span v-if="usageSummary.percent !== null" class="tabular-nums">已用 {{ usageSummary.percent.toFixed(1) }}%</span>
            <span v-if="snapshot?.monitoring.accessible" class="tabular-nums">
              24h: {{ snapshot.monitoring.requests24h ?? 0 }} · 30d: {{ snapshot.monitoring.requests30d ?? 0 }}
            </span>
          </div>
        </div>
        <div v-if="usageSummary.percent !== null && usageSummary.budgetUsd" class="h-2 w-full overflow-hidden rounded-full bg-[var(--cd-seg-track)]">
          <div class="h-full rounded-full transition-all duration-300" :class="progressBarClass" :style="{ width: `${Math.min(100, Math.max(100 - usageSummary.percent, 0))}%` }" />
        </div>
      </div>

      <div v-if="snapshot" class="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <div v-for="m in MODALITY_NAMES" :key="m.key" class="flex items-center justify-between rounded-lg border border-[var(--cd-border)] bg-[var(--cd-bg-card)] px-2.5 py-1.5 text-[12.5px]">
          <span class="text-[var(--cd-text-secondary)]">{{ m.label }}</span>
          <span class="tabular-nums font-mono text-[var(--cd-text-primary)]">
            {{ snapshot.ledger.modalities[m.key].calls }}次 · ${{ snapshot.ledger.modalities[m.key].costUsd.toFixed(3) }}
          </span>
        </div>
      </div>

      <div v-if="snapshot && snapshot.warnings.length > 0" class="text-[12.5px] text-[var(--cd-warn)]">{{ snapshot.warnings[0] }}</div>
    </div>

    <div v-if="showCalForm" class="mt-3 grid grid-cols-1 gap-2.5 rounded-lg border border-[var(--cd-border)] bg-[var(--cd-bg-card)] p-3 sm:grid-cols-3">
      <label class="flex flex-col gap-1">
        <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">总预算 (USD)</span>
        <input v-model.number="calBudgetUsd" type="number" min="0" step="0.01" class="cd-input font-mono" @keydown="onCalEnter" />
      </label>
      <label class="flex flex-col gap-1">
        <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">控制台真实剩余 (USD)</span>
        <input v-model.number="calRemainingUsd" type="number" min="0" step="0.01" class="cd-input font-mono" @keydown="onCalEnter" />
      </label>
      <label class="flex flex-col gap-1">
        <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">Billing Account ID（选填）</span>
        <input v-model="calBillingAccountId" type="text" placeholder="01A2B3-C4D5E6-F78901" class="cd-input font-mono" @keydown="onCalEnter" />
      </label>
      <div class="flex flex-wrap items-center justify-between gap-2 pt-0.5 sm:col-span-3">
        <button type="button" class="cd-btn cd-btn-sm cd-btn-danger" :disabled="savingCal" @click="handleClearCalibration">
          <Trash2 class="h-3 w-3" />
          <span>清除校准</span>
        </button>
        <div class="flex items-center gap-2">
          <button type="button" class="cd-btn cd-btn-sm cd-btn-ghost" @click="showCalForm = false">取消</button>
          <button type="button" class="cd-btn cd-btn-sm cd-btn-primary" :disabled="savingCal" @click="handleSaveCalibration">
            {{ savingCal ? '同步中...' : '保存基准并同步' }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
