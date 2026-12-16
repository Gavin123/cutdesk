<script setup lang="ts">
import type { DirectorMemory, DirectorMemoryCategory } from '@cutdesk/shared';
import { BookMarked, Check, Pencil, Plus, Trash2, X } from 'lucide-vue-next';
import { ref } from 'vue';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useDirectorStore } from '../../stores/director.store.js';
import { useSystemStore } from '../../stores/system.store.js';

const props = defineProps<{
  projectId: string;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
}>();

const director = useDirectorStore();
const system = useSystemStore();

const CATEGORY_META: Record<DirectorMemoryCategory, { label: string; badgeClass: string }> = {
  style_decree: {
    label: '画风铁律',
    badgeClass: 'cd-pill-accent',
  },
  world_rule: {
    label: '世界观',
    badgeClass: 'cd-pill-ok',
  },
  character_arc: {
    label: '人设弧光',
    badgeClass: 'cd-pill-warn',
  },
  user_preference: {
    label: '导演偏好',
    badgeClass: 'cd-pill',
  },
};

const newCategory = ref<DirectorMemoryCategory>('style_decree');
const newContent = ref('');
const editingId = ref<string | null>(null);
const editCategory = ref<DirectorMemoryCategory>('style_decree');
const editContent = ref('');
const savingEdit = ref(false);

async function handleAddMemory(): Promise<void> {
  const text = newContent.value.trim();
  if (!text) return;
  try {
    await director.addMemory(props.projectId, newCategory.value, text);
    newContent.value = '';
    system.pushToast('已写入长期制片指令', 'success', 1800);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '新增长期记忆失败', 'error', 2800);
  }
}

function startEditMemory(item: DirectorMemory): void {
  editingId.value = item.id;
  editCategory.value = item.category;
  editContent.value = item.content;
}

function cancelEditMemory(): void {
  editingId.value = null;
  editContent.value = '';
}

async function handleSaveEdit(id: string): Promise<void> {
  const text = editContent.value.trim();
  if (!text || savingEdit.value) return;
  savingEdit.value = true;
  try {
    await director.editMemory(id, { category: editCategory.value, content: text });
    editingId.value = null;
    editContent.value = '';
    system.pushToast('已更新长期记忆', 'success', 1800);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '更新长期记忆失败', 'error', 2800);
  } finally {
    savingEdit.value = false;
  }
}

async function handleToggleMemory(id: string, enabled: boolean): Promise<void> {
  try {
    await director.toggleMemory(id, enabled);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '更新记忆开关失败', 'error', 2800);
  }
}

async function handleDeleteMemory(id: string): Promise<void> {
  try {
    await director.deleteMemory(id);
    if (editingId.value === id) cancelEditMemory();
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '删除记忆失败', 'error', 2800);
  }
}

const { onKeydown: onMemoryKeydown } = useImeSafeEnter({
  onSubmit: () => {
    void handleAddMemory();
  },
});

const { onKeydown: onEditKeydown } = useImeSafeEnter({
  onSubmit: () => {
    if (editingId.value) void handleSaveEdit(editingId.value);
  },
});
</script>

<template>
  <div
    class="space-y-3 border-b border-[var(--cd-border)] bg-[var(--cd-bg-elevated)]/70 p-3.5 text-[13px]"
  >
    <div class="flex items-center justify-between gap-2">
      <div class="flex items-center gap-2 text-[14px] font-semibold text-[var(--cd-text-primary)]">
        <BookMarked class="h-4 w-4 text-[var(--cd-accent-text)]" />
        <span>长期记忆与制片铁律</span>
        <span class="cd-pill">{{ director.memories.length }}</span>
      </div>
      <button
        type="button"
        class="rounded-lg p-1 text-[var(--cd-text-muted)] transition hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]"
        title="收起记忆抽屉"
        @click="emit('close')"
      >
        <X class="h-4 w-4" />
      </button>
    </div>

    <div class="flex items-center gap-2">
      <select
        v-model="newCategory"
        class="cd-select !h-9 !w-28 shrink-0 !px-2.5 !text-[12.5px]"
      >
        <option value="style_decree">画风铁律</option>
        <option value="world_rule">世界观</option>
        <option value="character_arc">人设弧光</option>
        <option value="user_preference">导演偏好</option>
      </select>
      <input
        v-model="newContent"
        type="text"
        placeholder="输入全剧持久生效的创作铁律（Enter 添加）..."
        class="cd-input !h-9 min-w-0 flex-1 !text-[13px]"
        @keydown="onMemoryKeydown"
      />
      <button
        type="button"
        class="cd-btn cd-btn-sm cd-btn-primary !h-9 shrink-0 !px-3"
        :disabled="!newContent.trim()"
        @click="handleAddMemory"
      >
        <Plus class="h-4 w-4" />
      </button>
    </div>

    <div
      v-if="director.memories.length === 0"
      class="rounded-xl border border-dashed border-[var(--cd-border-strong)] py-3.5 text-center text-[12.5px] text-[var(--cd-text-muted)]"
    >
      暂无长期记忆，写入后总导演将在所有会话持续遵守。
    </div>

    <div v-else class="max-h-40 space-y-1.5 overflow-y-auto pr-0.5">
      <div
        v-for="m in director.memories"
        :key="m.id"
        class="flex items-center justify-between gap-2 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-card)] px-3 py-2"
      >
        <template v-if="editingId === m.id">
          <div class="flex min-w-0 flex-1 items-center gap-1.5">
            <select
              v-model="editCategory"
              class="cd-select !h-7 !w-24 shrink-0 !px-2 !text-[12px]"
            >
              <option value="style_decree">画风铁律</option>
              <option value="world_rule">世界观</option>
              <option value="character_arc">人设弧光</option>
              <option value="user_preference">导演偏好</option>
            </select>
            <input
              v-model="editContent"
              type="text"
              class="cd-input !h-7 min-w-0 flex-1 !px-2 !text-[12.5px]"
              @keydown="onEditKeydown"
              @keydown.esc="cancelEditMemory"
            />
          </div>
          <div class="flex shrink-0 items-center gap-1">
            <button
              type="button"
              class="rounded-lg bg-[var(--cd-accent)] p-1 text-white transition hover:opacity-90 disabled:opacity-40"
              title="保存修改"
              :disabled="savingEdit || !editContent.trim()"
              @click="handleSaveEdit(m.id)"
            >
              <Check class="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              class="rounded-lg p-1 text-[var(--cd-text-muted)] transition hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]"
              title="取消编辑"
              @click="cancelEditMemory"
            >
              <X class="h-3.5 w-3.5" />
            </button>
          </div>
        </template>
        <template v-else>
          <label class="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              :checked="m.enabled"
              class="h-4 w-4 shrink-0 accent-[var(--cd-ok)]"
              @change="handleToggleMemory(m.id, !m.enabled)"
            />
            <span
              class="cd-pill shrink-0"
              :class="CATEGORY_META[m.category].badgeClass"
            >
              {{ CATEGORY_META[m.category].label }}
            </span>
            <span
              class="truncate text-[13px]"
              :class="m.enabled ? 'text-[var(--cd-text-primary)]' : 'text-[var(--cd-text-muted)] line-through'"
              :title="m.content"
            >
              {{ m.content }}
            </span>
          </label>
          <div class="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              class="rounded-lg p-1 text-[var(--cd-text-muted)] transition hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]"
              title="编辑这条记忆"
              @click="startEditMemory(m)"
            >
              <Pencil class="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              class="rounded-lg p-1 text-[var(--cd-text-muted)] transition hover:bg-[var(--cd-danger-bg)] hover:text-[var(--cd-danger)]"
              title="删除这条记忆"
              @click="handleDeleteMemory(m.id)"
            >
              <Trash2 class="h-3.5 w-3.5" />
            </button>
          </div>
        </template>
      </div>
    </div>
  </div>
</template>
