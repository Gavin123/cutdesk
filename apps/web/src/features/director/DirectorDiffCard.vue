<script setup lang="ts">
import type { ProposedDiffCard } from '@cutdesk/shared';
import { Check, FileDiff, X } from 'lucide-vue-next';
import { computed } from 'vue';

const props = defineProps<{
  diff: ProposedDiffCard;
  busy?: boolean;
}>();

const emit = defineEmits<{
  (e: 'accept', diffId: string): void;
  (e: 'reject', diffId: string): void;
}>();

const ENTITY_LABELS: Record<ProposedDiffCard['entityType'], string> = {
  project: '剧目设定',
  episode: '剧集剧本',
  scene: '场次容器',
  shot: '分镜卡片',
  asset: '资产设定',
  wardrobe: '角色造型',
};

const changedFields = computed(() => {
  const keys = new Set([
    ...Object.keys(props.diff.beforePayload),
    ...Object.keys(props.diff.proposedPayload),
  ]);
  const rows: Array<{ key: string; before: string; after: string }> = [];
  for (const key of keys) {
    const b = JSON.stringify(props.diff.beforePayload[key] ?? '');
    const a = JSON.stringify(props.diff.proposedPayload[key] ?? '');
    if (b !== a) {
      rows.push({
        key,
        before: String(props.diff.beforePayload[key] ?? '').slice(0, 140),
        after: String(props.diff.proposedPayload[key] ?? '').slice(0, 140),
      });
    }
  }
  return rows;
});
</script>

<template>
  <div
    class="overflow-hidden rounded-2xl border border-[var(--cd-accent-border)] bg-[var(--cd-bg-card)] text-[13px] shadow-[var(--cd-shadow-card)]"
  >
    <div
      class="flex items-center justify-between gap-2 border-b border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] px-3.5 py-2.5"
    >
      <div class="flex min-w-0 items-center gap-2 text-[14px] font-semibold text-[var(--cd-accent-text)]">
        <FileDiff class="h-4 w-4 shrink-0" />
        <span class="truncate">手稿防冲建议 · {{ ENTITY_LABELS[props.diff.entityType] }}</span>
      </div>
      <span class="shrink-0 rounded-full bg-[var(--cd-bg-surface)] px-2.5 py-0.5 font-mono text-[12px] text-[var(--cd-text-muted)]">
        v{{ props.diff.baseRevision }}
      </span>
    </div>

    <div class="space-y-3 p-3.5">
      <p class="leading-relaxed text-[var(--cd-text-secondary)]">{{ props.diff.rationale }}</p>

      <div class="space-y-2.5 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-base)] p-3">
        <div
          v-for="row in changedFields"
          :key="row.key"
          class="space-y-1.5 font-mono text-[12px]"
        >
          <div class="text-[12px] font-medium text-[var(--cd-text-muted)]">{{ row.key }}</div>
          <div class="rounded-lg border border-[var(--cd-danger)]/25 bg-[var(--cd-danger-bg)] px-2.5 py-1.5 text-[var(--cd-danger)] line-through">
            - {{ row.before || '(空)' }}
          </div>
          <div class="rounded-lg border border-[var(--cd-ok)]/25 bg-[var(--cd-ok-bg)] px-2.5 py-1.5 text-[var(--cd-ok)]">
            + {{ row.after || '(空)' }}
          </div>
        </div>
      </div>

      <div class="flex items-center justify-end gap-2">
        <button
          type="button"
          class="cd-btn cd-btn-sm"
          :disabled="props.busy"
          @click="emit('reject', props.diff.id)"
        >
          <X class="h-3.5 w-3.5" />
          <span>保留我的手稿</span>
        </button>
        <button
          type="button"
          class="cd-btn cd-btn-sm cd-btn-primary"
          :disabled="props.busy"
          @click="emit('accept', props.diff.id)"
        >
          <Check class="h-3.5 w-3.5" />
          <span>采纳导演修改</span>
        </button>
      </div>
    </div>
  </div>
</template>
