import type {
  BudgetCalibration,
  DryRunPreview,
  MarketPartnerItem,
  Modality,
  ModalityDefault,
  ProviderConfigInput,
  ProviderConfigPublic,
  VideoRelayChannelProfile,
} from '@cutdesk/shared';
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { apiRequest } from '../api/http.js';

export interface ProviderPluginMeta {
  id: string;
  displayName: string;
  supportedModalities: Modality[];
}

export interface ProbeResponse {
  ok: boolean;
  latencyMs: number;
  message: string;
  modelCount?: number;
}

export interface DiscoveredModelItem {
  modelId: string;
  displayName: string;
  modality: Modality;
  description?: string;
  unitPriceUsd?: number;
}

export interface GcpQuotaSnapshot {
  providerConfigId: string;
  projectId: string;
  clientEmail: string | null;
  location: string;
  queriedAt: string;
  billing: {
    accessible: boolean;
    billingEnabled: boolean | null;
    billingAccountId: string | null;
    billingAccountName: string | null;
    accountDisplayName: string | null;
    currencyCode: string | null;
    budgets: Array<{ displayName: string; amountUsd: number | null; currencyCode: string }>;
    note: string;
  };
  monitoring: {
    accessible: boolean;
    requests24h: number | null;
    requests30d: number | null;
    note: string;
  };
  ledger: {
    sharedProviderConfigIds: string[];
    sharedProviderCount: number;
    totalLedgerUsd: number;
    incrementalLedgerUsd: number;
    modalities: Record<Modality, { calls: number; costUsd: number }>;
  };
  budget: {
    budgetUsd: number | null;
    calibratedSpentUsd: number | null;
    calibratedAt: string | null;
    totalSpentUsd: number;
    remainingUsd: number | null;
    usagePercent: number | null;
    source: 'calibration' | 'gcp_budget' | 'ledger_only';
  };
  creditsPortalUrl: string;
  warnings: string[];
}

export interface SaveGcpCalibrationInput {
  budgetUsd?: number;
  calibratedSpentUsd?: number;
  remainingUsd?: number;
  billingAccountId?: string | null;
  clear?: boolean;
}

export interface SaveGcpCalibrationResult {
  cleared: boolean;
  projectId: string | null;
  syncedProviderIds: string[];
  calibration: BudgetCalibration | null;
  remainingUsd: number | null;
  creditsPortalUrl: string | null;
}

/** 四模态模型渠道配置、2×2 默认路由、GCP 额度追踪、模型自动探测与 Dry-Run Store */
export const useProvidersStore = defineStore('providers', () => {
  const configs = ref<ProviderConfigPublic[]>([]);
  const defaults = ref<ModalityDefault[]>([]);
  const plugins = ref<ProviderPluginMeta[]>([]);
  const gcpQuotasById = ref<Record<string, GcpQuotaSnapshot>>({});
  const pendingMarketPreset = ref<MarketPartnerItem | null>(null);
  const loading = ref(false);

  const defaultByModality = computed(() => {
    const map: Partial<Record<Modality, ModalityDefault>> = {};
    for (const item of defaults.value) {
      map[item.modality] = item;
    }
    return map;
  });

  async function loadAll(): Promise<void> {
    loading.value = true;
    try {
      const [cfgList, defaultList, pluginList] = await Promise.all([
        apiRequest<ProviderConfigPublic[]>('/api/v1/providers'),
        apiRequest<ModalityDefault[]>('/api/v1/providers/defaults'),
        apiRequest<ProviderPluginMeta[]>('/api/v1/providers/plugins'),
      ]);
      configs.value = cfgList;
      defaults.value = defaultList;
      plugins.value = pluginList;
    } finally {
      loading.value = false;
    }
  }

  async function createProvider(input: ProviderConfigInput): Promise<ProviderConfigPublic> {
    const created = await apiRequest<ProviderConfigPublic>('/api/v1/providers', {
      method: 'POST',
      body: input,
    });
    configs.value.unshift(created);
    return created;
  }

  async function updateProvider(
    id: string,
    patch: Partial<ProviderConfigInput>,
  ): Promise<ProviderConfigPublic> {
    const updated = await apiRequest<ProviderConfigPublic>(`/api/v1/providers/${id}`, {
      method: 'PATCH',
      body: patch,
    });
    const idx = configs.value.findIndex((item) => item.id === id);
    if (idx >= 0) configs.value[idx] = updated;
    return updated;
  }

  async function deleteProvider(id: string): Promise<void> {
    await apiRequest<{ id: string; deleted: boolean }>(`/api/v1/providers/${id}`, {
      method: 'DELETE',
    });
    configs.value = configs.value.filter((item) => item.id !== id);
  }

  async function discoverModels(id: string): Promise<DiscoveredModelItem[]> {
    return apiRequest<DiscoveredModelItem[]>(`/api/v1/providers/${id}/models`);
  }

  function applyMarketPreset(partner: MarketPartnerItem): void {
    pendingMarketPreset.value = partner;
  }

  function consumeMarketPreset(): MarketPartnerItem | null {
    const item = pendingMarketPreset.value;
    pendingMarketPreset.value = null;
    return item;
  }

  async function setModalityDefault(
    modality: Modality,
    providerConfigId: string,
    modelId: string,
    defaultParams: Record<string, unknown> = {},
  ): Promise<ModalityDefault> {
    const updated = await apiRequest<ModalityDefault>(`/api/v1/providers/defaults/${modality}`, {
      method: 'PUT',
      body: { providerConfigId, modelId, defaultParams },
    });
    const idx = defaults.value.findIndex((item) => item.modality === modality);
    if (idx >= 0) {
      defaults.value[idx] = updated;
    } else {
      defaults.value.push(updated);
    }
    return updated;
  }

  async function probeProvider(id: string): Promise<ProbeResponse> {
    return apiRequest<ProbeResponse>(`/api/v1/providers/${id}/probe`, { method: 'POST' });
  }

  async function queryGcpQuota(id: string, forceRefreshToken = false): Promise<GcpQuotaSnapshot> {
    const snapshot = await apiRequest<GcpQuotaSnapshot>(`/api/v1/providers/${id}/gcp-quota`, {
      method: 'POST',
      body: { forceRefreshToken },
    });
    gcpQuotasById.value = { ...gcpQuotasById.value, [id]: snapshot };
    return snapshot;
  }

  async function saveGcpCalibration(
    id: string,
    payload: SaveGcpCalibrationInput,
  ): Promise<SaveGcpCalibrationResult> {
    const res = await apiRequest<SaveGcpCalibrationResult>(
      `/api/v1/providers/${id}/gcp-calibration`,
      {
        method: 'PUT',
        body: payload,
      },
    );
    await loadAll();
    return res;
  }

  async function dryRunVideo(
    id: string,
    options: {
      modelId?: string;
      semanticPrompt?: string;
      durationSec?: number;
      relayProfileOverride?: VideoRelayChannelProfile;
    },
  ): Promise<DryRunPreview> {
    return apiRequest<DryRunPreview>(`/api/v1/providers/${id}/dry-run`, {
      method: 'POST',
      body: options,
    });
  }

  return {
    configs,
    defaults,
    plugins,
    gcpQuotasById,
    pendingMarketPreset,
    loading,
    defaultByModality,
    loadAll,
    createProvider,
    updateProvider,
    deleteProvider,
    discoverModels,
    setModalityDefault,
    probeProvider,
    queryGcpQuota,
    saveGcpCalibration,
    dryRunVideo,
    applyMarketPreset,
    consumeMarketPreset,
  };
});
