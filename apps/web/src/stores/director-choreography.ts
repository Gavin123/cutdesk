import type { DirectorChoreographyEvent, DirectorSessionDetail } from '@cutdesk/shared';
import { ref, type Ref } from 'vue';
import { directorApi } from '../features/director/director-api.js';
import { useTelemetryStore } from './telemetry.store.js';

/** 按当前会话协调页面操作与用户编辑锁。 */
export function useDirectorChoreography(activeSession: Ref<DirectorSessionDetail | null>) {
  const telemetry = useTelemetryStore();
  const deferredChoreography = ref<DirectorChoreographyEvent | null>(null);

  let choreographyHandler: ((evt: DirectorChoreographyEvent, originSessionId?: string) => void) | null = null;
  let handlerOwnsLockQueue = false;

  function registerChoreographyHandler(
    fn: ((evt: DirectorChoreographyEvent, originSessionId?: string) => void) | null,
    opts?: { ownsLockQueue?: boolean },
  ): void {
    choreographyHandler = fn;
    handlerOwnsLockQueue = Boolean(fn && opts?.ownsLockQueue);
  }

  function buildCurrentActualState() {
    return { surface: telemetry.surface, pipelineStage: telemetry.pipelineStage, activeTab: telemetry.activeTab, activeModal: telemetry.activeModal };
  }

  function handleIncomingChoreography(evt: DirectorChoreographyEvent, originSessionId?: string): void {
    const sid = originSessionId ?? activeSession.value?.id;
    // 已挂载全局 Bridge 时由 Bridge 作为唯一排队、执行与 ACK 所有者，杜绝双队列与双 ACK
    if (choreographyHandler && handlerOwnsLockQueue) {
      choreographyHandler(evt, sid);
      return;
    }
    if (evt.respectUserActivityLock && (telemetry.isUserActivityLocked || !telemetry.followDirectorEnabled)) {
      deferredChoreography.value = evt;
      if (evt.actionId) {
        void directorApi.sendChoreographyAck({
          actionId: evt.actionId, ...(sid ? { sessionId: sid } : {}), status: 'queued_by_user_lock',
          message: '用户正在活跃编辑或已关闭自动跟随，指令已暂存顶部待确认条', actualState: buildCurrentActualState(), occurredAt: new Date().toISOString(),
        }).catch((err) => console.debug('[director-ack]', err));
      }
      return;
    }
    deferredChoreography.value = null;
    choreographyHandler?.(evt, sid);
  }
  function applyDeferredChoreography(): void {
    if (!deferredChoreography.value) return;
    const target = deferredChoreography.value;
    deferredChoreography.value = null;
    choreographyHandler?.({ ...target, respectUserActivityLock: false }, activeSession.value?.id);
  }

  return { deferredChoreography, registerChoreographyHandler, handleIncomingChoreography, applyDeferredChoreography };
}
