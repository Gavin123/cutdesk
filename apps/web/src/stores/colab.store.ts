import { defineStore } from 'pinia';
import { ref } from 'vue';
import { apiRequest } from '../api/http.js';
import type {
  ColabCatalogSnapshot,
  ColabCustomSpecGuide,
  ColabDriveLayoutInitResult,
  ColabDriveLayoutInspectResult,
  ColabDriveModelScanResult,
  ColabDriveSyncResult,
  ColabGpuTier,
  ColabLocalCredentialCandidate,
  ColabOAuthSession,
  ColabRuntimeStatus,
  ColabSuiteConfig,
  ColabWorkflowModelItem,
} from './colab-types.js';

export type {
  ColabAccountMeta,
  ColabAdultLevel,
  ColabApiMode,
  ColabCatalogSnapshot,
  ColabCustomSpecGuide,
  ColabDriveLayoutInitResult,
  ColabDriveLayoutInspectResult,
  ColabDriveModelEntry,
  ColabDriveModelScanResult,
  ColabDriveSyncResult,
  ColabDriveWorkflowReadiness,
  ColabGpuStrategyPresetId,
  ColabGpuTier,
  ColabH3Recipe,
  ColabLocalCredentialCandidate,
  ColabOAuthSession,
  ColabQuickCombo,
  ColabRuntimeAssignment,
  ColabRuntimeStatus,
  ColabSuiteConfig,
  ColabWorkflowCategory,
  ColabWorkflowModelItem,
  ColabWorkflowSource,
} from './colab-types.js';

/** Google Colab 开源 OAuth、自定义工作流规范与直连 GPU 算力桥前端 Store */
export const useColabStore = defineStore('colab', () => {
  const config = ref<ColabSuiteConfig | null>(null);
  const catalog = ref<ColabCatalogSnapshot | null>(null);
  const customSpecGuide = ref<ColabCustomSpecGuide | null>(null);
  const status = ref<ColabRuntimeStatus | null>(null);
  const hasEnvOAuthClient = ref(false);
  const localCandidates = ref<ColabLocalCredentialCandidate[]>([]);
  const oauthSession = ref<ColabOAuthSession | null>(null);
  const loading = ref(false);
  const syncingDrive = ref(false);
  const lastDriveSync = ref<ColabDriveSyncResult | null>(null);
  const scanningDriveModels = ref(false);
  const driveModelScan = ref<ColabDriveModelScanResult | null>(null);
  const initializingDrive = ref(false);
  const driveLayoutInit = ref<ColabDriveLayoutInitResult | null>(null);
  const driveLayoutInspect = ref<ColabDriveLayoutInspectResult | null>(null);

  async function loadConfig(): Promise<void> {
    loading.value = true;
    try {
      const res = await apiRequest<{
        config: ColabSuiteConfig;
        catalog: ColabCatalogSnapshot;
        hasEnvOAuthClient: boolean;
        customSpecGuide?: ColabCustomSpecGuide;
      }>('/api/v1/colab/config');
      config.value = res.config;
      catalog.value = res.catalog;
      hasEnvOAuthClient.value = res.hasEnvOAuthClient;
      if (res.customSpecGuide) customSpecGuide.value = res.customSpecGuide;
    } finally {
      loading.value = false;
    }
  }

  async function loadWorkflows(): Promise<void> {
    const res = await apiRequest<{
      workflows: ColabWorkflowModelItem[];
      customSpecGuide: ColabCustomSpecGuide;
    }>('/api/v1/colab/workflows');
    if (catalog.value) {
      catalog.value = { ...catalog.value, models: res.workflows };
    }
    customSpecGuide.value = res.customSpecGuide;
  }

  async function saveCustomWorkflow(payload: {
    meta: string | Record<string, unknown>;
    workflowJson: string | Record<string, unknown>;
  }): Promise<ColabWorkflowModelItem> {
    const res = await apiRequest<{
      workflow: ColabWorkflowModelItem;
      workflows: ColabWorkflowModelItem[];
    }>('/api/v1/colab/workflows/custom', {
      method: 'POST',
      body: payload,
    });
    if (catalog.value) {
      catalog.value = { ...catalog.value, models: res.workflows };
    }
    return res.workflow;
  }

  async function deleteCustomWorkflow(id: string): Promise<void> {
    const res = await apiRequest<{ workflows: ColabWorkflowModelItem[] }>(
      `/api/v1/colab/workflows/custom/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    );
    if (catalog.value) {
      catalog.value = { ...catalog.value, models: res.workflows };
    }
  }

  /** 直连 Google Drive API 同步远端自定义工作流并刷新目录 */
  async function syncDriveWorkflows(): Promise<ColabDriveSyncResult> {
    syncingDrive.value = true;
    try {
      const res = await apiRequest<ColabDriveSyncResult>('/api/v1/colab/workflows/sync', { method: 'POST' });
      lastDriveSync.value = res;
      if (catalog.value) {
        catalog.value = { ...catalog.value, models: res.workflows };
      }
      return res;
    } finally {
      syncingDrive.value = false;
    }
  }

  /** 直连 Google Drive API 扫描网盘权重目录并计算工作流就绪度 */
  async function scanDriveModels(): Promise<ColabDriveModelScanResult> {
    scanningDriveModels.value = true;
    try {
      const res = await apiRequest<ColabDriveModelScanResult>('/api/v1/colab/models/scan');
      driveModelScan.value = res;
      return res;
    } finally {
      scanningDriveModels.value = false;
    }
  }

  /** 只读核查 Google Drive 标准目录完整性 */
  async function inspectDriveLayout(): Promise<ColabDriveLayoutInspectResult> {
    const res = await apiRequest<ColabDriveLayoutInspectResult>('/api/v1/colab/drive/layout');
    driveLayoutInspect.value = res;
    return res;
  }

  /** 一键幂等初始化 Google Drive 标准 CutDesk/ComfyUI 目录树与说明文档 */
  async function initDriveLayout(): Promise<ColabDriveLayoutInitResult> {
    initializingDrive.value = true;
    try {
      const res = await apiRequest<ColabDriveLayoutInitResult>('/api/v1/colab/drive/init-layout', { method: 'POST' });
      driveLayoutInit.value = res;
      return res;
    } finally {
      initializingDrive.value = false;
    }
  }

  let statusRevision = 0;
  async function loadStatus(probeRemote = false): Promise<void> {
    const qs = probeRemote ? '?probe=1' : '';
    const revision = ++statusRevision;
    const snapshot = await apiRequest<ColabRuntimeStatus>(`/api/v1/colab/status${qs}`);
    if (revision === statusRevision) status.value = snapshot;
  }

  async function saveConfig(patch: Record<string, unknown>): Promise<ColabSuiteConfig> {
    const saved = await apiRequest<ColabSuiteConfig>('/api/v1/colab/config', {
      method: 'PUT',
      body: patch,
    });
    config.value = saved;
    return saved;
  }

  async function loadLocalCandidates(): Promise<void> {
    localCandidates.value = await apiRequest<ColabLocalCredentialCandidate[]>(
      '/api/v1/colab/oauth/local-candidates',
    );
  }

  async function importLocalCredential(payload: {
    candidateId?: string;
    alias?: string;
    tier?: string;
  }): Promise<void> {
    const res = await apiRequest<{ config: ColabSuiteConfig }>('/api/v1/colab/oauth/import-local', {
      method: 'POST',
      body: payload,
    });
    config.value = res.config;
    await loadStatus(false);
  }

  async function startOAuth(payload: {
    alias?: string;
    tier?: string;
    credentialsJson?: string;
    clientId?: string;
    clientSecret?: string;
  }): Promise<ColabOAuthSession> {
    const session = await apiRequest<ColabOAuthSession>('/api/v1/colab/oauth/start', {
      method: 'POST',
      body: payload,
    });
    oauthSession.value = session;
    return session;
  }

  async function pollOAuthStatus(sessionId: string): Promise<ColabOAuthSession> {
    const session = await apiRequest<ColabOAuthSession>(
      `/api/v1/colab/oauth/status/${encodeURIComponent(sessionId)}`,
    );
    oauthSession.value = session;
    if (session.status === 'authorized') {
      await Promise.all([loadConfig(), loadStatus(false)]);
    }
    return session;
  }

  async function cancelOAuth(sessionId: string): Promise<void> {
    await apiRequest(`/api/v1/colab/oauth/cancel/${encodeURIComponent(sessionId)}`, {
      method: 'POST',
    });
    oauthSession.value = null;
  }

  async function upsertAccount(payload: {
    alias: string;
    email?: string;
    tier?: string;
    tokenJson?: string;
  }): Promise<void> {
    config.value = await apiRequest<ColabSuiteConfig>('/api/v1/colab/accounts/upsert', {
      method: 'POST',
      body: payload,
    });
  }

  async function switchAccount(alias: string): Promise<void> {
    config.value = await apiRequest<ColabSuiteConfig>('/api/v1/colab/accounts/switch', {
      method: 'POST',
      body: { alias },
    });
  }

  async function deleteAccount(alias: string): Promise<void> {
    config.value = await apiRequest<ColabSuiteConfig>(
      `/api/v1/colab/accounts/${encodeURIComponent(alias)}`,
      { method: 'DELETE' },
    );
  }

  async function saveRclone(content: string): Promise<void> {
    const res = await apiRequest<{ config: ColabSuiteConfig }>('/api/v1/colab/rclone', {
      method: 'POST',
      body: { content },
    });
    config.value = res.config;
  }

  function previewBundle(raw: string) {
    return apiRequest<{
      config: ColabSuiteConfig;
      hasRcloneConf: boolean;
      accountsWithToken: number;
      accountAliases: string[];
    }>('/api/v1/colab/bundle/parse', { method: 'POST', body: { raw } });
  }

  async function applyBundle(raw: string): Promise<void> {
    const res = await apiRequest<{ config: ColabSuiteConfig }>('/api/v1/colab/bundle/apply', {
      method: 'POST',
      body: { raw },
    });
    config.value = res.config;
    lastDriveSync.value = null;
    driveModelScan.value = null;
  }

  async function startGpu(payload?: {
    gpu?: ColabGpuTier;
    selectedModes?: string[];
    accountAlias?: string;
  }): Promise<void> {
    await apiRequest('/api/v1/colab/gpu/start', { method: 'POST', body: payload ?? {} });
    await loadStatus(false);
  }

  async function stopGpu(): Promise<void> {
    await apiRequest('/api/v1/colab/gpu/stop', { method: 'POST', body: {} });
    await loadStatus(false);
  }

  async function cancelGpu(): Promise<void> {
    await apiRequest('/api/v1/colab/gpu/cancel', { method: 'POST' });
    await loadStatus(false);
  }

  async function toggleKeepAlive(enabled: boolean): Promise<void> {
    await apiRequest('/api/v1/colab/gpu/keep-alive', { method: 'POST', body: { enabled } });
    await loadStatus(false);
  }

  async function startAutoAcquire(payload?: {
    gpuPriority?: ColabGpuTier[];
    intervalSec?: number;
    maxAttempts?: number;
    maxDurationMin?: number;
    autoWarmup?: boolean;
    keepAliveHold?: boolean;
  }): Promise<void> {
    await apiRequest('/api/v1/colab/gpu/auto-acquire/start', { method: 'POST', body: payload ?? {} });
    await loadStatus(false);
  }

  async function stopAutoAcquire(): Promise<void> {
    await apiRequest('/api/v1/colab/gpu/auto-acquire/stop', { method: 'POST' });
    await loadStatus(false);
  }

  async function clearLogs(): Promise<void> {
    await apiRequest('/api/v1/colab/logs', { method: 'DELETE' });
    await loadStatus(false);
  }

  return {
    config,
    catalog,
    customSpecGuide,
    status,
    hasEnvOAuthClient,
    localCandidates,
    oauthSession,
    loading,
    syncingDrive,
    lastDriveSync,
    scanningDriveModels,
    driveModelScan,
    initializingDrive,
    driveLayoutInit,
    driveLayoutInspect,
    loadConfig,
    loadWorkflows,
    saveCustomWorkflow,
    deleteCustomWorkflow,
    syncDriveWorkflows,
    scanDriveModels,
    inspectDriveLayout,
    initDriveLayout,
    loadStatus,
    saveConfig,
    loadLocalCandidates,
    importLocalCredential,
    startOAuth,
    pollOAuthStatus,
    cancelOAuth,
    upsertAccount,
    switchAccount,
    deleteAccount,
    saveRclone,
    previewBundle,
    applyBundle,
    startGpu,
    stopGpu,
    cancelGpu,
    toggleKeepAlive,
    startAutoAcquire,
    stopAutoAcquire,
    clearLogs,
  };
});
