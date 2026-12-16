<script setup lang="ts">
import type { PipelineStage } from '@cutdesk/shared';
import {
  CheckCircle2,
  Clapperboard,
  FileText,
  Film,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Users,
} from 'lucide-vue-next';
import { computed } from 'vue';

interface StepItem {
  id: PipelineStage;
  stepNo: string;
  title: string;
  subtitle: string;
}

const props = defineProps<{
  activeStage: PipelineStage;
  collapsed: boolean;
  widthPx: number;
  readyMap: Record<PipelineStage, boolean>;
  stepBadgeMap: Record<PipelineStage, string>;
  refreshing: boolean;
}>();

const emit = defineEmits<{
  (e: 'select-stage', stage: PipelineStage): void;
  (e: 'refresh'): void;
  (e: 'toggle-collapse'): void;
}>();

const STEP_GROUPS: ReadonlyArray<{ key: string; label: string; items: ReadonlyArray<StepItem> }> = [
  { key: 'script', label: '剧本', items: [{ id: 'script', stepNo: '01', title: '剧本', subtitle: '内容改写与拆镜' }] },
  {
    key: 'make',
    label: '制作',
    items: [
      { id: 'assets', stepNo: '02', title: '资产制作', subtitle: '角色/场景/道具' },
      { id: 'storyboard', stepNo: '03', title: '视频制作', subtitle: '分镜拆分与出片' },
    ],
  },
  { key: 'export', label: '导出', items: [{ id: 'export', stepNo: '04', title: '拼接导出', subtitle: '合成与多格式交付' }] },
];

const completedCount = computed(() => Object.values(props.readyMap).filter(Boolean).length);
const progressPercent = computed(() => Math.round((completedCount.value / 4) * 100));
</script>

<template>
  <aside
    data-tour="studio-step-rail"
    class="flex h-full shrink-0 flex-col border-r border-[var(--cd-border)] bg-[var(--cd-bg-surface)] select-none"
    :style="{ width: collapsed ? '58px' : `${widthPx}px` }"
  >
    <!-- 顶栏：工作台 x/4 与渐变完成度条 -->
    <div class="shrink-0 border-b border-[var(--cd-border)] px-3.5 py-3.5">
      <div v-if="!collapsed" class="flex items-center justify-between">
        <span class="text-[14px] font-semibold tracking-tight text-[var(--cd-text-primary)]">制片流程</span>
        <span class="rounded-full bg-[var(--cd-accent-muted)] px-2 py-0.5 font-mono text-[12px] font-semibold tabular-nums text-[var(--cd-accent-text)]">
          {{ completedCount }}/4
        </span>
      </div>
      <div v-else class="text-center font-mono text-[12px] font-semibold tabular-nums text-[var(--cd-accent-text)]">
        {{ completedCount }}/4
      </div>
      <div class="mt-2.5 h-1 w-full overflow-hidden rounded-full bg-[var(--cd-seg-track)]">
        <div
          class="h-full rounded-full bg-gradient-to-r from-[#6366f1] via-[#818cf8] to-[#a855f7] transition-all duration-300"
          :style="{ width: `${progressPercent}%` }"
        />
      </div>
    </div>

    <!-- 3 组 4 步垂直导航 -->
    <nav class="flex-1 space-y-4 overflow-y-auto px-2.5 py-3.5">
      <div v-for="group in STEP_GROUPS" :key="group.key" class="space-y-1.5">
        <div v-if="!collapsed" class="px-2 pb-0.5 text-[12px] font-semibold tracking-wider text-[var(--cd-text-muted)]">
          {{ group.label }}
        </div>
        <div v-else class="mx-auto my-1.5 h-px w-5 bg-[var(--cd-border)]" />

        <button
          v-for="item in group.items"
          :key="item.id"
          type="button"
          class="group relative flex w-full items-center rounded-xl border text-left transition-all duration-150"
          :class="[
            collapsed ? 'justify-center px-0 py-2.5' : 'gap-2.5 px-3 py-3',
            activeStage === item.id
              ? 'border-[var(--cd-accent-border)] bg-[var(--cd-bg-card)] shadow-[var(--cd-shadow-card)]'
              : 'border-transparent hover:border-[var(--cd-border)] hover:bg-[var(--cd-bg-hover)]',
          ]"
          :title="collapsed ? `${item.stepNo} ${item.title} · ${item.subtitle}` : undefined"
          @click="emit('select-stage', item.id)"
        >
          <span
            v-if="activeStage === item.id"
            class="absolute bottom-2.5 left-0 top-2.5 w-[3px] rounded-r-full bg-[var(--cd-accent)]"
          />

          <div
            class="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border transition-colors"
            :class="
              activeStage === item.id
                ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]'
                : 'border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] text-[var(--cd-text-secondary)] group-hover:text-[var(--cd-text-primary)]'
            "
          >
            <FileText v-if="item.id === 'script'" class="h-4 w-4" />
            <Users v-else-if="item.id === 'assets'" class="h-4 w-4" />
            <Clapperboard v-else-if="item.id === 'storyboard'" class="h-4 w-4" />
            <Film v-else class="h-4 w-4" />
            <span
              v-if="collapsed && readyMap[item.id]"
              class="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full bg-[var(--cd-ok)] ring-2 ring-[var(--cd-bg-surface)]"
            />
          </div>

          <div v-if="!collapsed" class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5">
              <span
                class="rounded px-1.5 py-px font-mono text-[12px] font-semibold tabular-nums"
                :class="activeStage === item.id ? 'bg-[var(--cd-accent)] text-white' : 'bg-[var(--cd-bg-elevated)] text-[var(--cd-text-muted)]'"
              >
                {{ item.stepNo }}
              </span>
              <span
                class="truncate text-[14px] font-semibold"
                :class="activeStage === item.id ? 'text-[var(--cd-text-primary)]' : 'text-[var(--cd-text-secondary)] group-hover:text-[var(--cd-text-primary)]'"
              >
                {{ item.title }}
              </span>
            </div>
            <div class="mt-0.5 truncate text-[12px] text-[var(--cd-text-muted)]">{{ item.subtitle }}</div>
            <div
              v-if="stepBadgeMap[item.id]"
              class="mt-1.5 inline-block rounded-md bg-[var(--cd-bg-elevated)] px-2 py-0.5 font-mono text-[12px] text-[var(--cd-text-secondary)]"
            >
              {{ stepBadgeMap[item.id] }}
            </div>
          </div>

          <CheckCircle2 v-if="!collapsed && readyMap[item.id]" class="h-4 w-4 shrink-0 text-[var(--cd-ok)]" />
        </button>
      </div>
    </nav>

    <!-- 底部操作区：刷新与收起/展开侧栏 -->
    <div class="shrink-0 space-y-1.5 border-t border-[var(--cd-border)] p-2.5">
      <button
        type="button"
        class="cd-btn cd-btn-ghost cd-btn-sm w-full"
        :class="collapsed ? 'px-0' : 'justify-start'"
        :disabled="refreshing"
        title="刷新剧目数据"
        @click="emit('refresh')"
      >
        <RefreshCw class="h-3.5 w-3.5 shrink-0" :class="{ 'animate-spin': refreshing }" />
        <span v-if="!collapsed">刷新数据</span>
      </button>
      <button
        type="button"
        class="cd-btn cd-btn-ghost cd-btn-sm w-full"
        :class="collapsed ? 'px-0' : 'justify-start'"
        :title="collapsed ? '展开侧栏' : '收起侧栏'"
        @click="emit('toggle-collapse')"
      >
        <PanelLeftOpen v-if="collapsed" class="h-3.5 w-3.5 shrink-0" />
        <PanelLeftClose v-else class="h-3.5 w-3.5 shrink-0" />
        <span v-if="!collapsed">收起侧栏</span>
      </button>
    </div>
  </aside>
</template>
