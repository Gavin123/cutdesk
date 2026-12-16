<script setup lang="ts">
import type { DirectorScope, DirectorSessionSummary } from '@cutdesk/shared';
import {
  Check, Clock, Film, Globe, History, MessageSquare, Pencil, Plus, Search, Trash2, X,
} from 'lucide-vue-next';
import { computed, ref, watch } from 'vue';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useDirectorStore } from '../../stores/director.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import { formatRelativeTime } from './director-feed-utils.js';

const props = defineProps<{
  currentScope: DirectorScope;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'selected', session: DirectorSessionSummary): void;
  (e: 'request-cross-scope-select', session: DirectorSessionSummary): void;
  (e: 'create-new'): void;
}>();

const director = useDirectorStore();
const system = useSystemStore();

const keyword = ref('');
const filterTab = ref<'current' | 'all'>('current');
const editingId = ref<string | null>(null);
const editingTitle = ref('');
const pendingCrossScopeSession = ref<DirectorSessionSummary | null>(null);

watch(
  () => props.currentScope,
  () => {
    pendingCrossScopeSession.value = null;
  },
);

function isInCurrentScope(item: DirectorSessionSummary): boolean {
  if (props.currentScope.scope === 'global') return item.scope === 'global';
  return item.scope === 'project' && item.projectId === props.currentScope.projectId;
}

const sourceList = computed(() => {
  if (filterTab.value === 'current') {
    return director.allSessions.filter((s) => isInCurrentScope(s));
  }
  return director.allSessions;
});

const filteredSessions = computed(() => {
  const q = keyword.value.trim().toLowerCase();
  if (!q) return sourceList.value;
  return sourceList.value.filter((s) => {
    const scopeLabel = s.scope === 'global' ? '全局' : (s.projectTitle ?? '');
    return s.title.toLowerCase().includes(q) || scopeLabel.toLowerCase().includes(q);
  });
});

async function handleSelect(item: DirectorSessionSummary): Promise<void> {
  if (editingId.value === item.id) return;
  if (!isInCurrentScope(item)) {
    pendingCrossScopeSession.value = item;
    return;
  }
  try {
    await director.selectSession(item.id);
    emit('selected', item);
    emit('close');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '加载历史会话失败', 'error', 2800);
  }
}

function confirmCrossScopeSwitch(): void {
  const target = pendingCrossScopeSession.value;
  if (!target) return;
  pendingCrossScopeSession.value = null;
  emit('request-cross-scope-select', target);
  emit('close');
}

function startRename(item: DirectorSessionSummary): void {
  editingId.value = item.id;
  editingTitle.value = item.title;
}

async function confirmRename(sessionId: string): Promise<void> {
  const next = editingTitle.value.trim();
  editingId.value = null;
  if (!next) return;
  try {
    await director.renameSession(sessionId, next);
    system.pushToast('已重命名会话', 'success', 1600);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '重命名会话失败', 'error', 2600);
  }
}

async function handleDelete(item: DirectorSessionSummary): Promise<void> {
  try {
    await director.deleteSession(item.id);
    if (pendingCrossScopeSession.value?.id === item.id) pendingCrossScopeSession.value = null;
    system.pushToast('已删除历史会话', 'info', 1600);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '删除历史会话失败', 'error', 2800);
  }
}

function statusBadge(s: DirectorSessionSummary): { label: string; cls: string } | null {
  const effective = director.backgroundSessionStatuses[s.id] ?? s.status;
  if (effective === 'running') return { label: '运行中', cls: 'cd-pill-accent' };
  if (effective === 'awaiting_approval') return { label: '待审批', cls: 'cd-pill-warn' };
  if (effective === 'watching_batch') return { label: '监制中', cls: 'cd-pill-accent' };
  return null;
}

const { onKeydown: onRenameKeydown } = useImeSafeEnter({
  onSubmit: () => {
    if (editingId.value) void confirmRename(editingId.value);
  },
});
</script>

<template>
  <div class="absolute inset-0 z-30 flex justify-end bg-[var(--cd-scrim)]/45 backdrop-blur-[2px]" @click.self="emit('close')">
    <div class="flex h-full w-[90%] max-w-[360px] flex-col border-l border-[var(--cd-border-strong)] bg-[var(--cd-bg-surface)] shadow-[var(--cd-shadow-panel)]">
      <!-- 抽屉顶栏 -->
      <div class="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--cd-border)] px-3.5 py-3">
        <div class="flex items-center gap-2">
          <History class="h-4 w-4 text-[var(--cd-accent-text)]" />
          <span class="text-[14px] font-semibold text-[var(--cd-text-primary)]">历史会话记录</span>
          <span class="cd-pill cd-tabular">{{ director.allSessions.length }}</span>
        </div>
        <div class="flex items-center gap-1">
          <button
            type="button"
            class="cd-btn cd-btn-sm !h-7 !px-2 !text-[12px]"
            :title="props.currentScope.scope === 'global' ? '新建全局会话' : '新建当前剧目会话'"
            @click="emit('create-new'); emit('close')"
          >
            <Plus class="h-3.5 w-3.5" /><span>新建</span>
          </button>
          <button
            type="button"
            class="rounded-lg p-1 text-[var(--cd-text-muted)] transition hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]"
            title="关闭历史记录"
            @click="emit('close')"
          >
            <X class="h-4 w-4" />
          </button>
        </div>
      </div>

      <!-- 搜索 + 作用域筛选 -->
      <div class="shrink-0 space-y-2 border-b border-[var(--cd-border)] bg-[var(--cd-bg-elevated)]/55 p-3">
        <div class="relative">
          <Search class="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--cd-text-muted)]" />
          <input
            v-model="keyword"
            type="text"
            placeholder="搜索历史对话、全局或所属剧目..."
            class="cd-input !h-8 w-full !pl-8 !pr-7 !text-[12.5px]"
          />
          <button
            v-if="keyword"
            type="button"
            class="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--cd-text-muted)] hover:text-[var(--cd-text-primary)]"
            @click="keyword = ''"
          >
            <X class="h-3.5 w-3.5" />
          </button>
        </div>

        <div class="flex items-center gap-1.5 text-[12px]">
          <button
            type="button"
            class="rounded-lg px-2.5 py-1 font-medium transition"
            :class="filterTab === 'current' ? 'bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]' : 'text-[var(--cd-text-secondary)] hover:bg-[var(--cd-bg-hover)]'"
            @click="filterTab = 'current'"
          >
            {{ props.currentScope.scope === 'global' ? '全局会话' : '仅当前剧目' }}
          </button>
          <button
            type="button"
            class="rounded-lg px-2.5 py-1 font-medium transition"
            :class="filterTab === 'all' ? 'bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]' : 'text-[var(--cd-text-secondary)] hover:bg-[var(--cd-bg-hover)]'"
            @click="filterTab = 'all'"
          >
            全部 ({{ director.allSessions.length }})
          </button>
        </div>
      </div>

      <!-- 跨作用域切换确认条 -->
      <div
        v-if="pendingCrossScopeSession"
        class="shrink-0 space-y-2 border-b border-[var(--cd-warn)]/35 bg-[var(--cd-warn-bg)] px-3.5 py-2.5 text-[12px]"
      >
        <div class="leading-relaxed text-[var(--cd-text-primary)]">
          「{{ pendingCrossScopeSession.title }}」属于
          <strong>{{ pendingCrossScopeSession.scope === 'global' ? '全局总导演' : (pendingCrossScopeSession.projectTitle || '其他剧目') }}</strong>，
          打开将切换当前工作区。是否继续？
        </div>
        <div class="flex items-center justify-end gap-1.5">
          <button type="button" class="cd-btn cd-btn-sm cd-btn-ghost !h-7 !text-[11.5px]" @click="pendingCrossScopeSession = null">取消</button>
          <button type="button" class="cd-btn cd-btn-sm cd-btn-primary !h-7 !text-[11.5px]" @click="confirmCrossScopeSwitch">切换并打开</button>
        </div>
      </div>

      <!-- 会话卡片列表 -->
      <div class="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
        <div
          v-if="filteredSessions.length === 0"
          class="rounded-xl border border-dashed border-[var(--cd-border-strong)] px-4 py-8 text-center text-[12.5px] text-[var(--cd-text-muted)]"
        >
          {{ keyword.trim() ? '没有匹配的历史对话' : '暂无历史对话记录，发条消息即可永久留存' }}
        </div>

        <div
          v-for="item in filteredSessions"
          :key="item.id"
          role="button"
          tabindex="0"
          class="group cursor-pointer rounded-xl border p-3 transition"
          :class="
            director.activeSession?.id === item.id
              ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)]/75 shadow-[var(--cd-shadow-card)]'
              : 'border-[var(--cd-border)] bg-[var(--cd-bg-card)] hover:border-[var(--cd-border-strong)] hover:bg-[var(--cd-bg-elevated)]'
          "
          @click="handleSelect(item)"
          @keydown.enter="handleSelect(item)"
        >
          <div class="flex items-start justify-between gap-2">
            <div v-if="editingId === item.id" class="flex min-w-0 flex-1 items-center gap-1" @click.stop>
              <input v-model="editingTitle" type="text" class="cd-input !h-7 min-w-0 flex-1 !px-2 !text-[12.5px]" @keydown="onRenameKeydown" />
              <button type="button" class="rounded-md bg-[var(--cd-accent)] p-1 text-white" title="保存标题" @click="confirmRename(item.id)">
                <Check class="h-3.5 w-3.5" />
              </button>
            </div>
            <div v-else class="min-w-0 flex-1 truncate text-[13px] font-semibold text-[var(--cd-text-primary)]" :title="item.title">
              {{ item.title }}
            </div>

            <div class="flex shrink-0 items-center gap-0.5 opacity-70 transition group-hover:opacity-100" @click.stop>
              <button type="button" class="rounded-md p-1 text-[var(--cd-text-muted)] hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]" title="重命名" @click="startRename(item)">
                <Pencil class="h-3.5 w-3.5" />
              </button>
              <button type="button" class="rounded-md p-1 text-[var(--cd-text-muted)] hover:bg-[var(--cd-danger-bg)] hover:text-[var(--cd-danger)]" title="删除此会话" @click="handleDelete(item)">
                <Trash2 class="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <div class="mt-2 flex flex-wrap items-center justify-between gap-1.5 text-[11.5px] text-[var(--cd-text-muted)]">
            <div class="flex min-w-0 items-center gap-1.5">
              <span v-if="item.scope === 'global'" class="cd-pill border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] !py-0 !text-[11px] text-[var(--cd-accent-text)]">
                <Globe class="h-3 w-3 shrink-0" /><span>全局</span>
              </span>
              <span v-else class="cd-pill max-w-[140px] truncate !py-0 !text-[11px]">
                <Film class="h-3 w-3 shrink-0 text-[var(--cd-ok)]" />
                <span class="truncate">{{ item.projectTitle || '剧目会话' }}</span>
              </span>
              <span v-if="statusBadge(item)" class="cd-pill !py-0 !text-[11px]" :class="statusBadge(item)!.cls">
                {{ statusBadge(item)!.label }}
              </span>
            </div>

            <div class="flex shrink-0 items-center gap-2 cd-tabular">
              <span class="inline-flex items-center gap-0.5"><MessageSquare class="h-3 w-3" />{{ item.turnCount }}</span>
              <span class="inline-flex items-center gap-0.5"><Clock class="h-3 w-3" />{{ formatRelativeTime(item.updatedAt) }}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
