import { defineStore } from 'pinia';
import { ref } from 'vue';
import { apiRequest } from '../api/http.js';

export interface GrokAuthStatus {
  state: 'unconfigured' | 'valid' | 'needs_refresh' | 'expired';
  configured: boolean;
  email: string | null;
  displayName: string | null;
  source: 'vault' | 'grok_cli' | 'custom_file' | 'inline_json' | null;
  expiresAt: string | null;
  remainingSec: number | null;
  canAutoRefresh: boolean;
  vaultExists: boolean;
  localCliExists: boolean;
  localCliPath: string;
  lastError: string | null;
  summary: string;
}

export interface GrokDeviceSession {
  sessionId: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  intervalSec: number;
  expiresAt: string;
}

export interface GrokProvisionedChannelItem {
  id: string;
  name: string;
  defaultModel: string;
  availableModels: string[];
  action: 'created' | 'updated';
}

export interface GrokProvisionSummary {
  createdCount: number;
  updatedCount: number;
  probedFromRemote: boolean;
  probeWarning?: string;
  discoveredCount: number;
  channels: {
    text: GrokProvisionedChannelItem;
    image: GrokProvisionedChannelItem;
    video: GrokProvisionedChannelItem;
  };
  summary: string;
}

export interface GrokDevicePollResult {
  status: 'pending' | 'authorized' | 'expired' | 'denied' | 'failed' | 'not_found';
  intervalSec?: number;
  email?: string;
  authStatus?: GrokAuthStatus;
  provisioned?: GrokProvisionSummary;
  summary?: string;
  message: string;
}

/** Grok Build（SuperGrok 订阅 OAuth 通道）前端状态与授权 Store */
export const useGrokStore = defineStore('grok', () => {
  const status = ref<GrokAuthStatus | null>(null);
  const deviceSession = ref<GrokDeviceSession | null>(null);
  const lastProvision = ref<GrokProvisionSummary | null>(null);
  const loading = ref(false);

  async function loadStatus(): Promise<GrokAuthStatus> {
    loading.value = true;
    try {
      const res = await apiRequest<GrokAuthStatus>('/api/v1/grok-auth/status');
      status.value = res;
      return res;
    } finally {
      loading.value = false;
    }
  }

  async function importLocal(): Promise<{ status: GrokAuthStatus; provisioned: GrokProvisionSummary; summary: string }> {
    const res = await apiRequest<{ status: GrokAuthStatus; provisioned: GrokProvisionSummary; summary: string }>(
      '/api/v1/grok-auth/import-local',
      { method: 'POST', body: {} },
    );
    status.value = res.status;
    lastProvision.value = res.provisioned;
    return res;
  }

  async function importJson(rawJson: string): Promise<{ status: GrokAuthStatus; provisioned: GrokProvisionSummary; summary: string }> {
    const res = await apiRequest<{ status: GrokAuthStatus; provisioned: GrokProvisionSummary; summary: string }>(
      '/api/v1/grok-auth/import-json',
      { method: 'POST', body: { rawJson } },
    );
    status.value = res.status;
    lastProvision.value = res.provisioned;
    return res;
  }

  async function startDeviceAuth(): Promise<GrokDeviceSession> {
    const session = await apiRequest<GrokDeviceSession>('/api/v1/grok-auth/device/start', {
      method: 'POST',
      body: {},
    });
    deviceSession.value = session;
    return session;
  }

  async function pollDeviceAuth(sessionId: string): Promise<GrokDevicePollResult> {
    const res = await apiRequest<GrokDevicePollResult>(
      `/api/v1/grok-auth/device/poll/${encodeURIComponent(sessionId)}`,
      { method: 'POST' },
    );
    if (res.authStatus) status.value = res.authStatus;
    if (res.provisioned) lastProvision.value = res.provisioned;
    if (res.status !== 'pending') {
      deviceSession.value = null;
    }
    return res;
  }

  async function cancelDeviceAuth(sessionId: string): Promise<void> {
    await apiRequest(`/api/v1/grok-auth/device/cancel/${encodeURIComponent(sessionId)}`, {
      method: 'POST',
    });
    deviceSession.value = null;
  }

  async function refreshAndProbe(): Promise<{
    status: GrokAuthStatus;
    provisioned: GrokProvisionSummary;
    probeOk: boolean;
    modelCount: number;
    summary: string;
  }> {
    const res = await apiRequest<{
      status: GrokAuthStatus;
      provisioned: GrokProvisionSummary;
      probeOk: boolean;
      modelCount: number;
      summary: string;
    }>('/api/v1/grok-auth/refresh-and-probe', { method: 'POST', body: {} });
    status.value = res.status;
    lastProvision.value = res.provisioned;
    return res;
  }

  async function provisionChannels(): Promise<{ status: GrokAuthStatus; provisioned: GrokProvisionSummary; summary: string }> {
    const res = await apiRequest<{ status: GrokAuthStatus; provisioned: GrokProvisionSummary; summary: string }>(
      '/api/v1/grok-auth/provision-channels',
      { method: 'POST', body: {} },
    );
    status.value = res.status;
    lastProvision.value = res.provisioned;
    return res;
  }

  async function clearVault(): Promise<void> {
    const res = await apiRequest<{ status: GrokAuthStatus }>('/api/v1/grok-auth/vault', {
      method: 'DELETE',
    });
    status.value = res.status;
  }

  return {
    status,
    deviceSession,
    lastProvision,
    loading,
    loadStatus,
    importLocal,
    importJson,
    startDeviceAuth,
    pollDeviceAuth,
    cancelDeviceAuth,
    refreshAndProbe,
    provisionChannels,
    clearVault,
  };
});
