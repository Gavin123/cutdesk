import type { ClientWorkspaceSnapshotUpsert } from '@cutdesk/shared';
import { onBeforeUnmount, watch } from 'vue';
import { directorApi } from '../features/director/director-api.js';
import { useDirectorStore } from '../stores/director.store.js';
import { useTelemetryStore } from '../stores/telemetry.store.js';

const SNAPSHOT_DEBOUNCE_MS = 600;

/**
 * 独立工坊纯内存快照同步器：
 * - 编辑期 600ms 防抖推送至服务端单窗口内存缓存（零 SQLite 写盘）；
 * - 向 directorStore 注册发消息前强制刷新钩子，确保改完长剧本立即发问时服务端已持有最新 revision。
 */
export function useWorkshopSnapshotSync(
  buildPayload: () => Pick<ClientWorkspaceSnapshotUpsert, 'writer' | 'viral'>,
): { flushNow: () => Promise<void> } {
  const telemetry = useTelemetryStore();
  const director = useDirectorStore();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastPayloadJson = '';
  let disposed = false;

  async function flushNow(force = false): Promise<void> {
    if (disposed) return;
    if (timer !== null) {
      globalThis.clearTimeout(timer);
      timer = null;
    }
    const partial = buildPayload();
    const payload: ClientWorkspaceSnapshotUpsert = {
      version: 1,
      clientInstanceId: telemetry.clientInstanceId,
      workspaceId: telemetry.workspaceId,
      scope: telemetry.workspaceScope,
      ...partial,
    };
    const serialized = JSON.stringify(payload);
    if (!force && serialized === lastPayloadJson) return;
    lastPayloadJson = serialized;
    try {
      await directorApi.upsertWorkspaceSnapshot(payload);
    } catch (err) {
      lastPayloadJson = '';
      console.debug('[workshop-snapshot]', err);
    }
  }

  function scheduleFlush(): void {
    if (disposed) return;
    if (timer !== null) globalThis.clearTimeout(timer);
    timer = globalThis.setTimeout(() => {
      timer = null;
      void flushNow(false);
    }, SNAPSHOT_DEBOUNCE_MS);
  }

  const flusher = () => flushNow(false);
  director.registerWorkspaceSnapshotFlusher(flusher);

  watch(
    () => [telemetry.workspaceId, telemetry.workspaceScope.scope, telemetry.workspaceScope.projectId, buildPayload()] as const,
    () => {
      scheduleFlush();
    },
    { deep: true, immediate: true },
  );

  onBeforeUnmount(() => {
    disposed = true;
    if (timer !== null) {
      globalThis.clearTimeout(timer);
      timer = null;
    }
    director.registerWorkspaceSnapshotFlusher(null);
  });

  return { flushNow: () => flushNow(true) };
}
