<script setup lang="ts">
import type { Asset, CanvasNode, Shot } from '@cutdesk/shared';
import { CornerDownLeft, Search } from 'lucide-vue-next';
import { computed, nextTick, ref, watch } from 'vue';
import { isImeComposingEvent } from '../../composables/useImeSafeEnter.js';
import {
  resolveCanvasNodeSnippet,
  resolveCanvasNodeTitle,
  resolveCanvasRole,
  roleZhLabel,
  type ResolvedCanvasRole,
} from './canvas-graph-builder.js';

const props = defineProps<{
  open: boolean;
  nodes: CanvasNode[];
  shotsById: Record<string, Shot>;
  assetsById: Record<string, Asset>;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'focus-node', nodeId: string): void;
}>();

const query = ref('');
const activeIndex = ref(0);
const inputRef = ref<HTMLInputElement | null>(null);

function roleBadgeClass(role: ResolvedCanvasRole): string {
  if (role === 'text') return 'bg-amber-500/15 text-amber-400 border-amber-500/35';
  if (role === 'asset') return 'bg-emerald-500/15 text-emerald-400 border-emerald-500/35';
  if (role === 'shot') return 'bg-indigo-500/15 text-indigo-400 border-indigo-500/35';
  if (role === 'image') return 'bg-sky-500/15 text-sky-400 border-sky-500/35';
  if (role === 'video') return 'bg-violet-500/15 text-violet-400 border-violet-500/35';
  return 'bg-slate-500/20 text-slate-300 border-slate-500/35';
}

const filteredItems = computed(() => {
  const kw = query.value.trim().toLowerCase();
  return props.nodes
    .map((cn) => {
      const role = resolveCanvasRole(cn);
      const title = resolveCanvasNodeTitle(cn, props.shotsById, props.assetsById);
      const snippet = resolveCanvasNodeSnippet(cn, props.shotsById, props.assetsById).slice(0, 72);
      const label = roleZhLabel(role);
      return {
        id: cn.id,
        role,
        label,
        title,
        snippet,
        haystack: `${title} ${snippet} ${label} ${cn.id}`.toLowerCase(),
      };
    })
    .filter((item) => !kw || item.haystack.includes(kw));
});

watch(
  () => props.open,
  async (val) => {
    if (!val) return;
    query.value = '';
    activeIndex.value = 0;
    await nextTick();
    inputRef.value?.focus();
  },
);

watch(query, () => {
  activeIndex.value = 0;
});

function pick(nodeId: string): void {
  emit('focus-node', nodeId);
  emit('close');
}

function handleKeydown(event: KeyboardEvent): void {
  if (isImeComposingEvent(event)) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    emit('close');
    return;
  }
  const len = filteredItems.value.length;
  if (event.key === 'ArrowDown' && len > 0) {
    event.preventDefault();
    activeIndex.value = (activeIndex.value + 1) % len;
  } else if (event.key === 'ArrowUp' && len > 0) {
    event.preventDefault();
    activeIndex.value = (activeIndex.value - 1 + len) % len;
  } else if (event.key === 'Enter') {
    event.preventDefault();
    const target = filteredItems.value[activeIndex.value];
    if (target) pick(target.id);
  }
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="props.open"
      class="fixed inset-0 z-[220] flex items-start justify-center bg-[var(--cd-scrim)] pt-[12vh] backdrop-blur-xs"
      @click="emit('close')"
    >
      <div
        class="cd-glass-popover w-[min(520px,calc(100vw-32px))] overflow-hidden rounded-2xl border border-[var(--cd-border-strong)] bg-[var(--cd-overlay-bg)] shadow-[var(--cd-shadow-panel)]"
        @click.stop
      >
        <div class="flex items-center gap-2.5 border-b border-[var(--cd-border)] px-4 py-3">
          <Search class="h-4 w-4 shrink-0 text-[var(--cd-text-muted)]" />
          <input
            ref="inputRef"
            v-model="query"
            type="text"
            placeholder="搜索画布节点标题、提示词或类型（↑↓ 切换，Enter 平滑聚焦）…"
            class="min-w-0 flex-1 bg-transparent text-[14px] text-[var(--cd-text-primary)] placeholder:text-[var(--cd-text-muted)] focus:outline-none"
            @keydown="handleKeydown"
          />
          <kbd class="rounded-md border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-1.5 py-0.5 font-mono text-[11.5px] text-[var(--cd-text-muted)]">
            ESC
          </kbd>
        </div>

        <div class="max-h-[340px] space-y-0.5 overflow-y-auto p-1.5">
          <button
            v-for="(item, idx) in filteredItems"
            :key="item.id"
            type="button"
            class="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition"
            :class="idx === activeIndex ? 'bg-[var(--cd-accent-muted)]' : 'hover:bg-[var(--cd-bg-hover)]'"
            @mouseenter="activeIndex = idx"
            @click="pick(item.id)"
          >
            <span class="shrink-0 rounded-md border px-2 py-0.5 text-[11.5px] font-semibold" :class="roleBadgeClass(item.role)">
              {{ item.label }}
            </span>
            <div class="min-w-0 flex-1">
              <div class="truncate text-[13.5px] font-semibold text-[var(--cd-text-primary)]">{{ item.title }}</div>
              <div v-if="item.snippet" class="mt-0.5 truncate text-[12px] text-[var(--cd-text-muted)]">{{ item.snippet }}</div>
            </div>
            <CornerDownLeft v-if="idx === activeIndex" class="h-3.5 w-3.5 shrink-0 text-[var(--cd-accent-text)]" />
          </button>

          <div v-if="filteredItems.length === 0" class="py-8 text-center text-[13px] text-[var(--cd-text-muted)]">
            未找到匹配的画布节点
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>
