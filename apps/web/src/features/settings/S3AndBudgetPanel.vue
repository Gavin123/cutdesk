<script setup lang="ts">
import type { S3AddressingStyle, S3StagingBucketPublic } from '@cutdesk/shared';
import { ArrowUpRight, Coins, HardDriveUpload, Plus, Save, Trash2 } from 'lucide-vue-next';
import { computed, onMounted, ref, watch } from 'vue';
import { apiRequest } from '../../api/http.js';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useProvidersStore } from '../../stores/providers.store.js';
import { useSystemStore } from '../../stores/system.store.js';

interface BudgetSnapshotPayload {
  incrementalLedgerUsd: number;
  snapshot: {
    budgetUsd: number;
    totalSpentUsd: number;
    remainingUsd: number;
    usageRatio: number;
    creditsPortalUrl: string | null;
  };
}

const providers = useProvidersStore();
const system = useSystemStore();

const buckets = ref<S3StagingBucketPublic[]>([]);
const bId = ref('r2-default');
const bName = ref('Cloudflare R2 临时中转桶');
const bEndpoint = ref('https://account.r2.cloudflarestorage.com');
const bBucket = ref('cutdesk-staging');
const bRegion = ref('auto');
const bAddressingStyle = ref<S3AddressingStyle>('path');
const bKeyPrefix = ref('cutdesk-staging');
const bAccessKey = ref('');
const bSecretKey = ref('');
const bPublicBase = ref('https://cdn.example.com');

const selectedBudgetProviderId = ref('');
const budgetUsd = ref(300);
const calibratedSpentUsd = ref(0);
const billingAccountId = ref('');
const budgetSnapshot = ref<BudgetSnapshotPayload | null>(null);

const budgetBarClass = computed(() => {
  const ratio = budgetSnapshot.value?.snapshot.usageRatio ?? 0;
  if (ratio >= 0.9) return 'bg-[var(--cd-danger)]';
  if (ratio >= 0.7) return 'bg-[var(--cd-warn)]';
  return 'bg-[var(--cd-ok)]';
});

const { onKeydown: onBucketEnter } = useImeSafeEnter({ onSubmit: () => void handleAddBucket() });
const { onKeydown: onBudgetEnter } = useImeSafeEnter({ onSubmit: () => void saveBudgetCalibration() });

async function loadBuckets(): Promise<void> {
  try {
    buckets.value = await apiRequest<S3StagingBucketPublic[]>('/api/v1/settings/s3-buckets');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '加载 S3 临时桶列表失败', 'error', 3500);
  }
}

async function handleAddBucket(): Promise<void> {
  try {
    await apiRequest<S3StagingBucketPublic>('/api/v1/settings/s3-buckets', {
      method: 'POST',
      body: {
        id: bId.value.trim(), name: bName.value.trim(), endpoint: bEndpoint.value.trim(),
        bucket: bBucket.value.trim(), region: bRegion.value.trim() || 'auto',
        addressingStyle: bAddressingStyle.value, accessKeyId: bAccessKey.value.trim(),
        secretAccessKey: bSecretKey.value.trim(), publicBaseUrl: bPublicBase.value.trim(),
        keyPrefix: bKeyPrefix.value.trim(),
      },
    });
    bSecretKey.value = '';
    await loadBuckets();
    system.pushToast('S3 临时桶配置已加密保存', 'success');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '保存临时桶失败', 'error', 3500);
  }
}

async function handleDeleteBucket(id: string): Promise<void> {
  try {
    await apiRequest(`/api/v1/settings/s3-buckets/${id}`, { method: 'DELETE' });
    await loadBuckets();
    system.pushToast('已删除临时桶配置', 'info');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '删除临时桶失败', 'error', 3500);
  }
}

function resetBudgetForm(): void {
  budgetUsd.value = 300;
  calibratedSpentUsd.value = 0;
  billingAccountId.value = '';
  budgetSnapshot.value = null;
}

async function loadBudgetSnapshot(providerId: string): Promise<void> {
  selectedBudgetProviderId.value = providerId;
  resetBudgetForm();
  if (!providerId) return;
  const cfg = providers.configs.find((c) => c.id === providerId);
  if (cfg?.budget) {
    budgetUsd.value = cfg.budget.budgetUsd;
    calibratedSpentUsd.value = cfg.budget.calibratedSpentUsd;
    billingAccountId.value = cfg.budget.billingAccountId ?? '';
  }
  try {
    budgetSnapshot.value = await apiRequest<BudgetSnapshotPayload | null>(`/api/v1/settings/budget/${providerId}`);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '加载赠金预算快照失败', 'error', 3500);
  }
}

async function saveBudgetCalibration(): Promise<void> {
  if (!selectedBudgetProviderId.value) return;
  try {
    await providers.updateProvider(selectedBudgetProviderId.value, {
      budget: {
        budgetUsd: budgetUsd.value,
        calibratedSpentUsd: calibratedSpentUsd.value,
        calibratedAt: new Date().toISOString(),
        ...(billingAccountId.value.trim() ? { billingAccountId: billingAccountId.value.trim() } : {}),
      },
    });
    await loadBudgetSnapshot(selectedBudgetProviderId.value);
    system.pushToast('云赠金实测校准基线已更新', 'success');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '校准保存失败', 'error', 3500);
  }
}

watch(
  () => providers.configs,
  (list) => {
    if (!selectedBudgetProviderId.value && list[0]) void loadBudgetSnapshot(list[0].id);
    else if (selectedBudgetProviderId.value && !list.some((item) => item.id === selectedBudgetProviderId.value)) {
      selectedBudgetProviderId.value = '';
      resetBudgetForm();
    }
  },
  { immediate: true },
);

onMounted(() => void loadBuckets());
</script>

<template>
  <div class="grid grid-cols-1 gap-4 text-xs lg:grid-cols-2">
    <section class="cd-card space-y-3.5 p-4">
      <div class="flex items-center gap-2">
        <HardDriveUpload class="h-4 w-4 text-[var(--cd-accent-text)]" />
        <h3 class="text-sm font-semibold text-[var(--cd-text-primary)]">通用 S3 / R2 / OSS / COS 临时中转桶</h3>
      </div>
      <p class="text-[11.5px] text-[var(--cd-text-secondary)]">
        用于仅接收公网 HTTPS URL 且无官方上传接口的视频中转站；Secret Key 加密落库并由服务端原生 SigV4 直传。
      </p>

      <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <label class="flex flex-col gap-1">
          <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">桶标识 ID</span>
          <input v-model="bId" type="text" placeholder="r2-default" class="cd-input font-mono" @keydown="onBucketEnter" />
        </label>
        <label class="flex flex-col gap-1">
          <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">显示名称</span>
          <input v-model="bName" type="text" placeholder="Cloudflare R2 临时中转桶" class="cd-input" @keydown="onBucketEnter" />
        </label>
        <label class="flex flex-col gap-1 sm:col-span-2">
          <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">S3 Endpoint URL</span>
          <input v-model="bEndpoint" type="url" placeholder="https://account.r2.cloudflarestorage.com" class="cd-input font-mono" @keydown="onBucketEnter" />
        </label>
        <label class="flex flex-col gap-1">
          <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">Bucket 名称</span>
          <input v-model="bBucket" type="text" placeholder="cutdesk-staging" class="cd-input font-mono" @keydown="onBucketEnter" />
        </label>
        <label class="flex flex-col gap-1">
          <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">Region（R2 填 auto）</span>
          <input v-model="bRegion" type="text" placeholder="auto" class="cd-input font-mono" @keydown="onBucketEnter" />
        </label>
        <label class="flex flex-col gap-1">
          <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">寻址模式</span>
          <select v-model="bAddressingStyle" class="cd-select">
            <option value="path">Path-Style（R2 / MinIO）</option>
            <option value="virtual-hosted">Virtual-Hosted（OSS / COS）</option>
          </select>
        </label>
        <label class="flex flex-col gap-1">
          <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">对象键前缀（可选）</span>
          <input v-model="bKeyPrefix" type="text" placeholder="cutdesk-staging" class="cd-input font-mono" @keydown="onBucketEnter" />
        </label>
        <label class="flex flex-col gap-1">
          <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">Access Key ID</span>
          <input v-model="bAccessKey" type="text" placeholder="AKIA..." class="cd-input font-mono" @keydown="onBucketEnter" />
        </label>
        <label class="flex flex-col gap-1">
          <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">Secret Access Key</span>
          <input v-model="bSecretKey" type="password" placeholder="加密保存，不回显" class="cd-input font-mono" @keydown="onBucketEnter" />
        </label>
        <label class="flex flex-col gap-1 sm:col-span-2">
          <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">公网访问域名 (Public Base URL)</span>
          <input v-model="bPublicBase" type="url" placeholder="https://cdn.example.com" class="cd-input font-mono" @keydown="onBucketEnter" />
        </label>
      </div>

      <div class="flex justify-end">
        <button type="button" class="cd-btn cd-btn-primary" @click="handleAddBucket">
          <Plus class="h-3.5 w-3.5" />
          <span>保存临时桶</span>
        </button>
      </div>

      <div v-if="buckets.length > 0" class="space-y-2 border-t border-[var(--cd-border)] pt-3">
        <div v-for="item in buckets" :key="item.id" class="flex items-center justify-between gap-2 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-3 py-2">
          <div class="min-w-0">
            <div class="font-medium text-[var(--cd-text-primary)]">{{ item.name }} <span class="font-mono text-[10.5px] text-[var(--cd-text-muted)]">({{ item.id }})</span></div>
            <div class="truncate font-mono text-[10.5px] text-[var(--cd-text-secondary)]">{{ item.bucket }} · {{ item.addressingStyle }} · Key {{ item.maskedAccessKeyId }}</div>
          </div>
          <button type="button" class="cd-btn cd-btn-sm cd-btn-danger shrink-0" title="删除临时桶" @click="handleDeleteBucket(item.id)">
            <Trash2 class="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </section>

    <section class="cd-card space-y-3.5 p-4">
      <div class="flex items-center gap-2">
        <Coins class="h-4 w-4 text-[var(--cd-warn)]" />
        <h3 class="text-sm font-semibold text-[var(--cd-text-primary)]">通用云赠金实测校准</h3>
      </div>
      <p class="text-[11.5px] text-[var(--cd-text-secondary)]">
        录入官网总赠金与实测已消耗基线，系统自动叠加校准后的本地流水；GCP Vertex 渠道亦可在模型中枢内嵌卡片一键校准。
      </p>

      <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <label class="flex flex-col gap-1 sm:col-span-2">
          <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">目标模型渠道</span>
          <select :value="selectedBudgetProviderId" class="cd-select" @change="loadBudgetSnapshot(($event.target as HTMLSelectElement).value)">
            <option value="">选择需要校准预算的渠道...</option>
            <option v-for="c in providers.configs" :key="c.id" :value="c.id">{{ c.name }} ({{ c.modality }})</option>
          </select>
        </label>
        <label class="flex flex-col gap-1">
          <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">赠金总额度 (USD)</span>
          <input v-model.number="budgetUsd" type="number" step="0.01" min="0" class="cd-input font-mono" @keydown="onBudgetEnter" />
        </label>
        <label class="flex flex-col gap-1">
          <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">官网实测已用 (USD)</span>
          <input v-model.number="calibratedSpentUsd" type="number" step="0.01" min="0" class="cd-input font-mono" @keydown="onBudgetEnter" />
        </label>
        <label class="flex flex-col gap-1 sm:col-span-2">
          <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">GCP Billing Account ID（可选，自动生成直达链接）</span>
          <input v-model="billingAccountId" type="text" placeholder="01A2B3-C4D5E6-F78901" class="cd-input font-mono" @keydown="onBudgetEnter" />
        </label>
      </div>

      <div class="flex justify-end">
        <button type="button" class="cd-btn cd-btn-primary" :disabled="!selectedBudgetProviderId" @click="saveBudgetCalibration">
          <Save class="h-3.5 w-3.5" />
          <span>保存实测校准</span>
        </button>
      </div>

      <div v-if="budgetSnapshot" class="space-y-2 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] p-3.5">
        <div class="flex items-center justify-between">
          <span class="text-[var(--cd-text-secondary)]">估算剩余赠金</span>
          <span class="tabular-nums font-mono text-sm font-semibold text-[var(--cd-ok)]">
            ${{ budgetSnapshot.snapshot.remainingUsd.toFixed(2) }} / ${{ budgetSnapshot.snapshot.budgetUsd.toFixed(2) }}
          </span>
        </div>
        <div class="h-2 w-full overflow-hidden rounded-full bg-[var(--cd-seg-track)]">
          <div class="h-full rounded-full transition-all" :class="budgetBarClass" :style="{ width: `${Math.min(100, Math.round(budgetSnapshot.snapshot.usageRatio * 100))}%` }" />
        </div>
        <div class="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--cd-text-secondary)]">
          <span class="tabular-nums">校准后本地增量：${{ budgetSnapshot.incrementalLedgerUsd.toFixed(4) }}</span>
          <a v-if="budgetSnapshot.snapshot.creditsPortalUrl" :href="budgetSnapshot.snapshot.creditsPortalUrl" target="_blank" rel="noreferrer" class="inline-flex items-center gap-0.5 text-[var(--cd-accent-text)] hover:underline">
            <span>直达 GCP 赠金页</span>
            <ArrowUpRight class="h-3 w-3" />
          </a>
        </div>
      </div>
    </section>
  </div>
</template>
