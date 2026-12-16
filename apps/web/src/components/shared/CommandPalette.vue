<script setup lang="ts">
import {
  DialogContent,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
} from 'reka-ui';
import { Search } from 'lucide-vue-next';
import { computed, ref, watch } from 'vue';
import { isImeComposingEvent, useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useHistoryStore } from '../../stores/history.store.js';
import { useJobsStore } from '../../stores/jobs.store.js';
import { useProvidersStore } from '../../stores/providers.store.js';
import { useSystemStore } from '../../stores/system.store.js';

const emit = defineEmits<{
  (e: 'undo'): void;
  (e: 'redo'): void;
}>();

const system = useSystemStore();
const providers = useProvidersStore();
const jobs = useJobsStore();
const history = useHistoryStore();

const query = ref('');
const selectedIndex = ref(0);

interface PaletteAction {
  id: string;
  label: string;
  shortcut?: string;
  run: () => void;
}

const allActions = computed<PaletteAction[]>(() => [
  {
    id: 'toggle-director',
    label: system.directorOpen ? '隐藏 AI 总导演分屏' : '打开 AI 总导演分屏',
    shortcut: '⇧⌘D',
    run: () => system.toggleDirector(),
  },
  {
    id: 'toggle-director-mode',
    label: system.directorMode === 'docked' ? '总导演切换为悬浮模式' : '总导演停靠回右侧边栏',
    run: () => system.toggleDirectorMode(),
  },
  {
    id: 'toggle-jobs',
    label: '打开 / 收起后台异步任务抽屉',
    run: () => {
      system.jobDrawerOpen = !system.jobDrawerOpen;
    },
  },
  {
    id: 'undo',
    label: history.nextUndoable ? `撤销：${history.nextUndoable.label}` : '撤销上一步操作（暂无可撤销项）',
    shortcut: '⌘Z',
    run: () => emit('undo'),
  },
  {
    id: 'redo',
    label: history.nextRedoable ? `重做：${history.nextRedoable.label}` : '重做操作（暂无可重做项）',
    shortcut: '⇧⌘Z',
    run: () => emit('redo'),
  },
  {
    id: 'refresh-all',
    label: '重新同步健康状态、渠道与任务列表',
    run: () => {
      void Promise.all([system.fetchHealth(), providers.loadAll(), jobs.fetchJobs()]);
      system.pushToast('已刷新工作台状态', 'success');
    },
  },
]);

const filteredActions = computed(() => {
  const q = query.value.trim().toLowerCase();
  if (!q) return allActions.value;
  return allActions.value.filter((item) => item.label.toLowerCase().includes(q));
});

watch(filteredActions, () => {
  selectedIndex.value = 0;
});

function runAction(action: PaletteAction): void {
  system.commandPaletteOpen = false;
  query.value = '';
  selectedIndex.value = 0;
  action.run();
}

const { onKeydown: onEnterKeydown } = useImeSafeEnter({
  onSubmit: () => {
    const target = filteredActions.value[selectedIndex.value] ?? filteredActions.value[0];
    if (target) runAction(target);
  },
});

function onSearchKeydown(event: KeyboardEvent): void {
  if (isImeComposingEvent(event)) return;
  const total = filteredActions.value.length;
  if (event.key === 'ArrowDown' && total > 0) {
    event.preventDefault();
    selectedIndex.value = (selectedIndex.value + 1) % total;
    return;
  }
  if (event.key === 'ArrowUp' && total > 0) {
    event.preventDefault();
    selectedIndex.value = (selectedIndex.value - 1 + total) % total;
    return;
  }
  onEnterKeydown(event);
}
</script>

<template>
  <DialogRoot v-model:open="system.commandPaletteOpen">
    <DialogPortal>
      <DialogOverlay class="fixed inset-0 z-50 bg-black/60 backdrop-blur-[1px]" />
      <DialogContent
        class="fixed left-1/2 top-[18%] z-50 w-full max-w-lg -translate-x-1/2 overflow-hidden rounded-lg border border-[var(--cd-border-strong)] bg-[var(--cd-bg-surface)] shadow-2xl focus:outline-none"
      >
        <DialogTitle class="sr-only">CutDesk 命令面板</DialogTitle>
        <div class="flex items-center gap-2 border-b border-[var(--cd-border)] px-3 py-2.5">
          <Search class="h-4 w-4 text-[var(--cd-text-muted)]" />
          <input
            v-model="query"
            type="text"
            autofocus
            placeholder="输入命令或动作名称（回车执行）..."
            class="w-full bg-transparent text-xs text-[var(--cd-text-primary)] placeholder:text-[var(--cd-text-muted)] focus:outline-none"
            @keydown="onSearchKeydown"
          />
        </div>
        <div class="max-h-72 overflow-y-auto p-1.5">
          <div
            v-if="filteredActions.length === 0"
            class="py-6 text-center text-xs text-[var(--cd-text-muted)]"
          >
            没有匹配的命令
          </div>
          <button
            v-for="(action, idx) in filteredActions"
            :key="action.id"
            type="button"
            class="flex w-full items-center justify-between rounded px-2.5 py-2 text-left text-xs text-[var(--cd-text-primary)] transition hover:bg-[var(--cd-bg-hover)]"
            :class="idx === selectedIndex ? 'bg-[var(--cd-bg-hover)]' : ''"
            @mouseenter="selectedIndex = idx"
            @click="runAction(action)"
          >
            <span>{{ action.label }}</span>
            <span
              v-if="action.shortcut"
              class="rounded border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--cd-text-secondary)]"
            >
              {{ action.shortcut }}
            </span>
          </button>
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
