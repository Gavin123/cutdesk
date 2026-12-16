import type { ClientUiBeacon, DirectorScope, DirectorSessionDetail } from '@cutdesk/shared';
import type { Ref } from 'vue';
import { ApiClientError } from '../api/http.js';
import { directorApi } from '../features/director/director-api.js';
import type { useTelemetryStore } from './telemetry.store.js';

function beaconContentSignature(beacon: ClientUiBeacon): string {
  const { userActivity: _ua, workspace, ...rest } = beacon;
  return JSON.stringify({
    ...rest,
    workspace: workspace
      ? { workspaceId: workspace.workspaceId, scope: workspace.scope, focus: workspace.focus }
      : undefined,
  });
}

export function scopeKeyOf(scope: DirectorScope): string {
  return scope.scope === 'global' ? 'global' : `project:${scope.projectId}`;
}

export function sameScope(a: DirectorScope, b: DirectorScope): boolean {
  return a.scope === b.scope && a.projectId === b.projectId;
}

export function sessionScopeOf(session: { scope: 'global' | 'project'; projectId: string | null }): DirectorScope {
  return session.scope === 'project' && session.projectId
    ? { scope: 'project', projectId: session.projectId }
    : { scope: 'global', projectId: null };
}

/** 封装总导演前端信标防抖上报、即时同步与防 seq_conflict 幂等心跳控制器 */
export function createDirectorBeaconSync(params: {
  telemetry: ReturnType<typeof useTelemetryStore>;
  activeSession: Ref<DirectorSessionDetail | null>;
}) {
  const { telemetry, activeSession } = params;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let lastSentBeacon: ClientUiBeacon | null = null;
  let lastSentContentKey: string | null = null;
  let workspaceSnapshotFlusher: (() => Promise<void>) | null = null;

  function registerWorkspaceSnapshotFlusher(fn: (() => Promise<void>) | null): void {
    workspaceSnapshotFlusher = fn;
  }

  async function flushWorkspaceSnapshotIfNeeded(): Promise<void> {
    if (!workspaceSnapshotFlusher) return;
    try {
      await workspaceSnapshotFlusher();
    } catch (err) {
      console.debug('[workspace-snapshot-flush]', err);
    }
  }

  function cancelPendingBeaconSync(): void {
    if (debounceTimer !== null) {
      globalThis.clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  }

  /** 记录最近一次已成功随消息或信标发出的快照，供后续心跳幂等续期比对 */
  function recordBeaconSent(beacon: ClientUiBeacon): void {
    lastSentBeacon = beacon;
    lastSentContentKey = beaconContentSignature(beacon);
    telemetry.markBeaconSynced();
  }

  async function sendImmediateBeaconSync(opts?: { heartbeatOnly?: boolean }): Promise<void> {
    const hadPendingEdit = debounceTimer !== null;
    cancelPendingBeaconSync();

    const scope = telemetry.workspaceScope;
    const pid = scope.scope === 'project' ? scope.projectId : null;
    const activeMatchesScope = activeSession.value && sameScope(sessionScopeOf(activeSession.value), scope);
    const sid = activeMatchesScope ? activeSession.value!.id : null;

    const currentSnapshot = telemetry.beacon;
    const currentKey = beaconContentSignature(currentSnapshot);
    const canReuseHeartbeat =
      opts?.heartbeatOnly === true &&
      !hadPendingEdit &&
      lastSentBeacon !== null &&
      lastSentContentKey === currentKey;

    const payloadBeacon = canReuseHeartbeat
      ? lastSentBeacon!
      : telemetry.buildImmediateBeaconSnapshot();

    telemetry.markBeaconSyncing();
    try {
      await directorApi.sendBeacon({ sessionId: sid, projectId: pid, beacon: payloadBeacon });
      recordBeaconSent(payloadBeacon);
    } catch (err) {
      // 若绑定的旧会话已被删或后端换库返回 404，立刻清空失效引用并降级为无会话信标，斩断 500ms 404 正反馈循环
      if (err instanceof ApiClientError && err.status === 404 && sid && activeSession.value?.id === sid) {
        activeSession.value = null;
        try {
          await directorApi.sendBeacon({ sessionId: null, projectId: pid, beacon: payloadBeacon });
          recordBeaconSent(payloadBeacon);
          return;
        } catch (retryErr) {
          console.debug('[director-beacon-fallback]', retryErr);
        }
      }
      telemetry.markBeaconOffline();
      console.debug('[director-beacon]', err);
    }
  }

  function scheduleBeaconSync(): void {
    cancelPendingBeaconSync();
    debounceTimer = globalThis.setTimeout(() => {
      debounceTimer = null;
      void sendImmediateBeaconSync();
    }, 500);
  }

  return {
    cancelPendingBeaconSync,
    recordBeaconSent,
    sendImmediateBeaconSync,
    scheduleBeaconSync,
    registerWorkspaceSnapshotFlusher,
    flushWorkspaceSnapshotIfNeeded,
  };
}
