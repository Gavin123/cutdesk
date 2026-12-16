import type {
  SubscriptionLoginMethod,
  SubscriptionLoginSession,
  SubscriptionProviderId,
  SubscriptionStatus,
} from '@cutdesk/shared';
import { defineStore } from 'pinia';
import { ref } from 'vue';
import { apiRequest } from '../api/http.js';

export const useSubscriptionStore = defineStore('subscription', () => {
  const items = ref<SubscriptionStatus[]>([]);
  const loading = ref(false);
  const activeSession = ref<SubscriptionLoginSession | null>(null);

  async function loadAll(): Promise<SubscriptionStatus[]> {
    loading.value = true;
    try {
      const list = await apiRequest<SubscriptionStatus[]>('/api/v1/subscriptions');
      items.value = list;
      return list;
    } finally {
      loading.value = false;
    }
  }

  function replaceStatus(next: SubscriptionStatus): void {
    const idx = items.value.findIndex((i) => i.providerId === next.providerId);
    if (idx >= 0) items.value[idx] = next;
    else items.value.push(next);
  }

  async function startLogin(
    providerId: SubscriptionProviderId,
    method?: SubscriptionLoginMethod,
  ): Promise<SubscriptionLoginSession> {
    const session = await apiRequest<SubscriptionLoginSession>(
      `/api/v1/subscriptions/${providerId}/login/start`,
      { method: 'POST', body: method ? { method } : {} },
    );
    activeSession.value = session;
    return session;
  }

  async function pollSession(sessionId: string): Promise<SubscriptionLoginSession> {
    const session = await apiRequest<SubscriptionLoginSession>(
      `/api/v1/subscriptions/sessions/${sessionId}`,
    );
    activeSession.value = session;
    if (session.subscriptionStatus) replaceStatus(session.subscriptionStatus);
    return session;
  }

  async function submitPrompt(sessionId: string, value: string): Promise<SubscriptionLoginSession> {
    const session = await apiRequest<SubscriptionLoginSession>(
      `/api/v1/subscriptions/sessions/${sessionId}/submit`,
      { method: 'POST', body: { value } },
    );
    activeSession.value = session;
    return session;
  }

  async function cancelSession(sessionId: string): Promise<void> {
    try {
      await apiRequest(`/api/v1/subscriptions/sessions/${sessionId}/cancel`, {
        method: 'POST',
        body: {},
      });
    } finally {
      if (activeSession.value?.sessionId === sessionId) {
        activeSession.value = null;
      }
    }
  }

  async function importLocalCli(
    providerId: SubscriptionProviderId,
  ): Promise<{ status: SubscriptionStatus; summary: string }> {
    const res = await apiRequest<{ status: SubscriptionStatus; summary: string }>(
      `/api/v1/subscriptions/${providerId}/import-local`,
      { method: 'POST', body: {} },
    );
    replaceStatus(res.status);
    return res;
  }

  async function importRawJson(
    providerId: SubscriptionProviderId,
    rawJson: string,
  ): Promise<{ status: SubscriptionStatus; summary: string }> {
    const res = await apiRequest<{ status: SubscriptionStatus; summary: string }>(
      `/api/v1/subscriptions/${providerId}/import-json`,
      { method: 'POST', body: { rawJson } },
    );
    replaceStatus(res.status);
    return res;
  }

  async function refreshAndProbe(
    providerId: SubscriptionProviderId,
  ): Promise<{ status: SubscriptionStatus; probeOk: boolean; modelCount: number; summary: string }> {
    const res = await apiRequest<{
      status: SubscriptionStatus;
      probeOk: boolean;
      modelCount: number;
      summary: string;
    }>(`/api/v1/subscriptions/${providerId}/refresh-and-probe`, { method: 'POST', body: {} });
    replaceStatus(res.status);
    return res;
  }

  async function clearCredential(
    providerId: SubscriptionProviderId,
  ): Promise<{ cleared: boolean; status: SubscriptionStatus }> {
    const res = await apiRequest<{ cleared: boolean; status: SubscriptionStatus }>(
      `/api/v1/subscriptions/${providerId}/credential`,
      { method: 'DELETE' },
    );
    replaceStatus(res.status);
    return res;
  }

  return {
    items,
    loading,
    activeSession,
    loadAll,
    startLogin,
    pollSession,
    submitPrompt,
    cancelSession,
    importLocalCli,
    importRawJson,
    refreshAndProbe,
    clearCredential,
  };
});
