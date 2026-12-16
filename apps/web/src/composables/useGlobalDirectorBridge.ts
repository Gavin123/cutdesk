import { isSettingsSection } from '@cutdesk/shared';
import { onUnmounted, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useDirectorBridgeStore } from '../stores/director-bridge.store.js';
import { useDirectorStore } from '../stores/director.store.js';
import { useSystemStore } from '../stores/system.store.js';
import { useTelemetryStore } from '../stores/telemetry.store.js';
import { useDirectorWorkspace } from './useDirectorWorkspace.js';

/** 挂载在 AppShell 的全应用总导演总线：持续跟随路由工作区、同步全态信标并承接窗口级编排 */
export function useGlobalDirectorBridge(): void {
  const route = useRoute();
  const router = useRouter();
  const telemetry = useTelemetryStore();
  const director = useDirectorStore();
  const bridge = useDirectorBridgeStore();
  const system = useSystemStore();

  const execCtx = { router };
  bridge.registerExecContext(execCtx);
  director.registerChoreographyHandler(
    (evt, originSessionId) => {
      bridge.executeChoreography(evt, execCtx, originSessionId);
    },
    { ownsLockQueue: true },
  );

  // 唯一权威工作区协调器（负责全局/项目作用域跟随、立即信标同步、20s 续期与切域清理）
  useDirectorWorkspace();

  // 设置中心、画布与集市子标签同步到全态信标 activeTab（设置分区严格校验枚举）
  watch(
    () => [route.path, route.query['section'], route.query['tab']] as const,
    ([path, section, tab]) => {
      if (path.startsWith('/settings')) {
        telemetry.setActiveTab(isSettingsSection(section) ? section : 'ai_models');
      } else if (path.startsWith('/canvas')) {
        const resolvedCanvasTab = tab === 'split_dual' || tab === 'graph' ? tab : 'canvas';
        telemetry.surface = resolvedCanvasTab === 'split_dual' ? 'split_dual' : 'canvas';
        telemetry.setActiveTab(resolvedCanvasTab);
      } else if (path.startsWith('/marketplace')) {
        telemetry.setActiveTab('marketplace');
      } else if (path === '/') {
        telemetry.setActiveTab(null);
      }
    },
    { immediate: true },
  );

  // 实时同步全局弹窗/抽屉真实开闭状态到全态信标 activeModal
  watch(
    () => [system.colabModalOpen, system.jobDrawerOpen, system.commandPaletteOpen] as const,
    ([colabOpen, jobOpen, paletteOpen]) => {
      if (paletteOpen) telemetry.setActiveModal('command_palette');
      else if (colabOpen) telemetry.setActiveModal('colab_compute');
      else if (jobOpen) telemetry.setActiveModal('job_drawer');
      else telemetry.setActiveModal(null);
    },
    { immediate: true },
  );

  // 全站信标增量变更防抖上报（工作区切换本身已由 useDirectorWorkspace 立即上报，此处覆盖页内编辑/选区增量）
  watch(
    () => [
      telemetry.activeEpisodeId,
      telemetry.pipelineStage,
      telemetry.activeTab,
      telemetry.activeModal,
      telemetry.formSummary,
      telemetry.pageContextSummary,
      telemetry.selectedShotIds.join(','),
      telemetry.selectedAssetIds.join(','),
      telemetry.selectedCanvasNodeIds.join(','),
      telemetry.activeTakeId,
      telemetry.dirtyEntityIds.join(','),
      telemetry.recentClientError?.occurredAt ?? '',
    ],
    () => {
      director.scheduleBeaconSync();
    },
  );

  onUnmounted(() => {
    director.registerChoreographyHandler(null);
    bridge.registerExecContext(null);
    bridge.clearHudTimer();
  });
}
