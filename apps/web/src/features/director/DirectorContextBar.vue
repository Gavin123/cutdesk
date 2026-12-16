<script setup lang="ts">
import type { DirectorScope } from '@cutdesk/shared';
import { ChevronDown, ChevronUp, Eye, FolderPlus, Globe, Film, Sparkles, Wifi, WifiOff } from 'lucide-vue-next';
import { computed, ref } from 'vue';
import { useDirectorBridgeStore } from '../../stores/director-bridge.store.js';
import { useDirectorStore } from '../../stores/director.store.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { useTelemetryStore } from '../../stores/telemetry.store.js';
import { getWorkshopDisplayName } from './director-feed-utils.js';

const props = defineProps<{
  scope: DirectorScope;
  focusSummary: string;
  statusMeta: { dot: string; label: string };
}>();

const emit = defineEmits<{
  (e: 'apply-queued'): void;
  (e: 'promote'): void;
}>();

const telemetry = useTelemetryStore();
const director = useDirectorStore();
const bridge = useDirectorBridgeStore();
const graph = useProjectGraphStore();

const inspectorOpen = ref(false);

const currentWorkshopLabel = computed(() => getWorkshopDisplayName(telemetry.surface, telemetry.pipelineStage));
const isGlobal = computed(() => props.scope.scope === 'global');

const scopeBadgeLabel = computed(() => {
  if (isGlobal.value) return '全局总导演';
  const pid = props.scope.projectId;
  if (graph.project?.id === pid) return `剧目：${graph.project.title}`;
  if (director.activeSession?.scope === 'project' && director.activeSession.projectTitle) {
    return `剧目：${director.activeSession.projectTitle}`;
  }
  return '项目总导演';
});

const canPromoteGlobalDraft = computed(
  () => isGlobal.value && (telemetry.surface === 'writer' || telemetry.surface === 'viral'),
);

const syncTimeLabel = computed(() => {
  if (!telemetry.lastBeaconSentAtMs) return '等待首次同步';
  const sec = Math.max(0, Math.round((Date.now() - telemetry.lastBeaconSentAtMs) / 1000));
  if (sec < 5) return '刚刚同步';
  if (sec < 60) return `${sec} 秒前同步`;
  return `${Math.floor(sec / 60)} 分钟前同步`;
});

const visibilityLevelLabel = computed(() => {
  if (isGlobal.value) return '仅当前页面与表单摘要（不读取任何项目数据，未落库正文不自动入库）';
  return '当前剧目资产/剧集/记忆 + 实时页面与选区摘要（与其他项目严格隔离）';
});
</script>

<template>
  <div class="shrink-0 border-b border-[var(--cd-border)] bg-[var(--cd-bg-elevated)]/70">
    <!-- 主状态条：作用域徽标 + 实时工作区 + 状态/导演视野开关 -->
    <div class="flex items-center justify-between gap-2 px-3.5 py-2 text-[12px]">
      <div class="flex min-w-0 items-center gap-1.5">
        <span
          class="cd-pill shrink-0 !py-0.5 !text-[11px] font-medium"
          :class="isGlobal ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]' : 'cd-pill-ok'"
          :title="isGlobal ? '全局作用域：不绑定具体剧目，隔离所有项目记忆' : '项目作用域：仅访问当前剧目上下文'"
        >
          <Globe v-if="isGlobal" class="h-3 w-3 shrink-0" />
          <Film v-else class="h-3 w-3 shrink-0" />
          <span class="max-w-[116px] truncate">{{ scopeBadgeLabel }}</span>
        </span>
        <span class="shrink-0 font-medium text-[var(--cd-text-primary)]">{{ currentWorkshopLabel }}</span>
        <span class="text-[var(--cd-text-muted)]">·</span>
        <span class="truncate text-[var(--cd-text-secondary)]" :title="props.focusSummary">{{ props.focusSummary }}</span>
      </div>

      <div class="flex shrink-0 items-center gap-1.5">
        <span
          v-if="director.backgroundRunningCount > 0"
          class="cd-pill cd-pill-accent !py-0.5 !text-[11px]"
          title="其他项目或会话仍在后台运行，不会干扰当前窗口"
        >
          后台 {{ director.backgroundRunningCount }} 运行中
        </span>
        <button
          v-if="director.deferredChoreography || bridge.queuedEvent"
          type="button"
          class="cd-pill cd-pill-accent cursor-pointer !py-0.5"
          @click="emit('apply-queued')"
        >
          <Sparkles class="h-3 w-3" />查看导演定位
        </button>
        <span v-else-if="telemetry.dirtyEntityIds.length > 0" class="cd-pill cd-pill-warn !py-0.5">编辑保护中</span>
        <span v-else class="hidden items-center gap-1 text-[11.5px] text-[var(--cd-text-muted)] sm:inline-flex">
          <span class="h-1.5 w-1.5 rounded-full" :class="props.statusMeta.dot" />
          {{ props.statusMeta.label }}
        </span>

        <button
          type="button"
          class="inline-flex items-center gap-1 rounded-md border border-[var(--cd-border)] bg-[var(--cd-bg-surface)] px-1.5 py-0.5 text-[11px] text-[var(--cd-text-secondary)] transition hover:border-[var(--cd-border-strong)] hover:text-[var(--cd-text-primary)]"
          title="展开查看总导演当前实时能感知到的页面与权限边界"
          @click="inspectorOpen = !inspectorOpen"
        >
          <Eye class="h-3 w-3" />
          <span>视野</span>
          <ChevronUp v-if="inspectorOpen" class="h-3 w-3" />
          <ChevronDown v-else class="h-3 w-3" />
        </button>
      </div>
    </div>

    <!-- 无效项目路由显式提示 -->
    <div
      v-if="telemetry.invalidProjectError"
      class="border-t border-[var(--cd-warn)]/30 bg-[var(--cd-warn-bg)] px-3.5 py-1.5 text-[11.5px] text-[var(--cd-warn)]"
    >
      {{ telemetry.invalidProjectError }}
    </div>

    <!-- 可展开「导演现在能看到什么」透明化面板 -->
    <div
      v-if="inspectorOpen"
      class="space-y-2 border-t border-[var(--cd-border)] bg-[var(--cd-bg-surface)]/95 px-3.5 py-2.5 text-[11.5px] text-[var(--cd-text-secondary)]"
    >
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-1.5 font-medium text-[var(--cd-text-primary)]">
          <span>导演当前感知快照</span>
          <span class="cd-pill font-mono !py-0 !text-[10.5px]">v{{ telemetry.workspaceSeq }}</span>
        </div>
        <div class="flex items-center gap-1.5 text-[11px]">
          <WifiOff v-if="telemetry.beaconSyncState === 'offline'" class="h-3 w-3 text-[var(--cd-danger)]" />
          <Wifi v-else class="h-3 w-3 text-[var(--cd-ok)]" />
          <span>{{ telemetry.beaconSyncState === 'offline' ? '信标离线' : syncTimeLabel }}</span>
        </div>
      </div>

      <div class="space-y-1 rounded-lg border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)]/65 p-2 leading-relaxed">
        <div><span class="text-[var(--cd-text-muted)]">可见权限：</span>{{ visibilityLevelLabel }}</div>
        <div>
          <span class="text-[var(--cd-text-muted)]">当前页面：</span>{{ currentWorkshopLabel }}
          <span v-if="telemetry.activeTab"> · {{ telemetry.activeTab }}</span>
        </div>
        <div v-if="telemetry.pageContextSummary" class="break-words">
          <span class="text-[var(--cd-text-muted)]">页面摘要：</span>{{ telemetry.pageContextSummary }}
        </div>
        <div v-if="telemetry.formSummary" class="break-words">
          <span class="text-[var(--cd-text-muted)]">表单摘要：</span>{{ telemetry.formSummary }}
        </div>
      </div>

      <div v-if="canPromoteGlobalDraft" class="flex items-center justify-between gap-2 pt-0.5">
        <span class="text-[11px] text-[var(--cd-text-muted)]">当前处于全局自由工坊，可随时将灵感草稿沉淀到剧目</span>
        <button type="button" class="cd-btn cd-btn-sm cd-btn-primary !h-7 !px-2.5 !text-[11.5px]" @click="emit('promote')">
          <FolderPlus class="h-3.5 w-3.5" /><span>沉淀到项目</span>
        </button>
      </div>
    </div>
  </div>
</template>
