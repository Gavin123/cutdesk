import type {
  DirectorMemory,
  DirectorMemoryCategory,
  DirectorSessionDetail,
  DirectorSessionStatus,
  ProductionChecklist,
  ProposedDiffCard,
} from '@cutdesk/shared';
import type { Ref } from 'vue';
import { directorApi } from '../features/director/director-api.js';
import type { useTelemetryStore } from './telemetry.store.js';

const STALL_WATCHDOG_MS = 20_000;

/** 封装项目专属记忆、修订建议、制片任务板 CRUD 与流式卡顿兜底看门狗 */
export function createDirectorProjectAux(params: {
  telemetry: ReturnType<typeof useTelemetryStore>;
  activeSession: Ref<DirectorSessionDetail | null>;
  status: Ref<DirectorSessionStatus>;
  pendingDiffs: Ref<ProposedDiffCard[]>;
  memories: Ref<DirectorMemory[]>;
  checklist: Ref<ProductionChecklist | null>;
  onSyncSettled: (sessionId: string) => Promise<void>;
}) {
  const { telemetry, activeSession, status, pendingDiffs, memories, checklist, onSyncSettled } = params;
  let stallWatchdogTimer: ReturnType<typeof setInterval> | null = null;
  let lastStreamActivityMs = 0;

  function markStreamActivity(): void {
    lastStreamActivityMs = Date.now();
  }

  function stopStallWatchdog(): void {
    if (stallWatchdogTimer !== null) {
      globalThis.clearInterval(stallWatchdogTimer);
      stallWatchdogTimer = null;
    }
  }

  function armStallWatchdog(): void {
    lastStreamActivityMs = Date.now();
    if (stallWatchdogTimer !== null) return;
    stallWatchdogTimer = globalThis.setInterval(() => {
      if (status.value !== 'running' || !activeSession.value) {
        stopStallWatchdog();
        return;
      }
      if (Date.now() - lastStreamActivityMs >= STALL_WATCHDOG_MS) {
        lastStreamActivityMs = Date.now();
        void onSyncSettled(activeSession.value.id);
      }
    }, 5000);
  }

  async function acceptDiff(diffId: string): Promise<void> {
    await directorApi.acceptDiff(diffId);
    pendingDiffs.value = pendingDiffs.value.filter((d) => d.id !== diffId);
  }

  async function rejectDiff(diffId: string): Promise<void> {
    await directorApi.rejectDiff(diffId);
    pendingDiffs.value = pendingDiffs.value.filter((d) => d.id !== diffId);
  }

  async function addMemory(projectId: string, category: DirectorMemoryCategory, content: string): Promise<void> {
    const item = await directorApi.addMemory(projectId, category, content);
    memories.value = [item, ...memories.value.filter((m) => m.id !== item.id)];
  }

  async function editMemory(
    memoryId: string,
    patch: { category?: DirectorMemoryCategory; content?: string; enabled?: boolean },
  ): Promise<void> {
    const updated = await directorApi.updateMemory(memoryId, patch);
    memories.value = memories.value.map((m) => (m.id === memoryId ? updated : m));
  }

  async function toggleMemory(memoryId: string, enabled: boolean): Promise<void> {
    await editMemory(memoryId, { enabled });
  }

  async function deleteMemory(memoryId: string): Promise<void> {
    await directorApi.deleteMemory(memoryId);
    memories.value = memories.value.filter((m) => m.id !== memoryId);
  }

  async function saveChecklist(projectId: string, items: ProductionChecklist['items']): Promise<void> {
    checklist.value = await directorApi.saveChecklist({
      projectId,
      episodeId: telemetry.activeEpisodeId,
      directorSessionId: activeSession.value?.id ?? null,
      items,
    });
  }

  return {
    markStreamActivity,
    stopStallWatchdog,
    armStallWatchdog,
    acceptDiff,
    rejectDiff,
    addMemory,
    editMemory,
    toggleMemory,
    deleteMemory,
    saveChecklist,
  };
}
