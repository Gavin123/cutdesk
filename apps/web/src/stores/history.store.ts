import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { apiRequest } from '../api/http.js';

export interface HistoryCommandItem {
  id: string;
  projectId: string;
  actor: 'user' | 'director' | 'mcp';
  commandType: string;
  undoScope: string;
  label: string;
  isUndone: boolean;
  createdAt: string;
}

/** 全局操作级 Undo / Redo 历史栈 Store（支撑 ⌘Z / ⇧⌘Z 与 2 秒动作摘要 Toast） */
export const useHistoryStore = defineStore('history', () => {
  const activeProjectId = ref<string | null>(null);
  const items = ref<HistoryCommandItem[]>([]);
  const busy = ref(false);

  /** 最新一条可撤销命令（items 按 createdAt 降序排列） */
  const nextUndoable = computed(() => items.value.find((item) => !item.isUndone) ?? null);

  /**
   * 最近一条被撤销且仍处于历史栈顶部连续撤销区间内的可重做命令：
   * 一旦撤销后又提交了新命令，栈顶为生效态，旧分支不可再重做以防覆写新修改。
   */
  const nextRedoable = computed(() => {
    let candidate: HistoryCommandItem | null = null;
    for (const item of items.value) {
      if (!item.isUndone) break;
      candidate = item;
    }
    return candidate;
  });

  const canUndo = computed(() => nextUndoable.value !== null && !busy.value);
  const canRedo = computed(() => nextRedoable.value !== null && !busy.value);

  async function loadHistory(projectId: string): Promise<void> {
    activeProjectId.value = projectId;
    items.value = await apiRequest<HistoryCommandItem[]>(
      `/api/v1/commands/history?projectId=${encodeURIComponent(projectId)}`,
    );
  }

  async function undoLatest(): Promise<{ commandId: string; label: string } | null> {
    const target = nextUndoable.value;
    if (!target || busy.value) return null;
    busy.value = true;
    try {
      const res = await apiRequest<{ commandId: string; label: string }>(
        `/api/v1/commands/${target.id}/undo`,
        { method: 'POST' },
      );
      target.isUndone = true;
      return res;
    } finally {
      busy.value = false;
    }
  }

  async function redoLatest(): Promise<{ commandId: string; label: string } | null> {
    const target = nextRedoable.value;
    if (!target || busy.value) return null;
    busy.value = true;
    try {
      const res = await apiRequest<{ commandId: string; label: string }>(
        `/api/v1/commands/${target.id}/redo`,
        { method: 'POST' },
      );
      target.isUndone = false;
      return res;
    } finally {
      busy.value = false;
    }
  }

  return {
    activeProjectId,
    items,
    busy,
    nextUndoable,
    nextRedoable,
    canUndo,
    canRedo,
    loadHistory,
    undoLatest,
    redoLatest,
  };
});
