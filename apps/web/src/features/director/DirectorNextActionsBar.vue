<script setup lang="ts">
import type { DirectorNextAction } from '@cutdesk/shared';
import { ArrowUpRight, Compass, ImagePlus, ShieldCheck, Sparkles, Wand2 } from 'lucide-vue-next';

const props = defineProps<{
  actions: DirectorNextAction[];
  disabled?: boolean;
}>();

const emit = defineEmits<{
  (e: 'send-prompt', text: string): void;
}>();

function handleActionClick(action: DirectorNextAction): void {
  if (props.disabled) return;
  emit('send-prompt', action.prompt);
}
</script>

<template>
  <div v-if="props.actions.length > 0" class="cd-stagger-in space-y-1.5 pt-0.5">
    <div class="flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--cd-text-muted)]">
      <Sparkles class="h-3 w-3 text-[var(--cd-accent-text)]" />
      <span>推荐下一步</span>
    </div>
    <div class="flex flex-wrap gap-1.5">
      <button
        v-for="action in props.actions"
        :key="action.id"
        type="button"
        :disabled="props.disabled"
        class="group inline-flex max-w-full items-center gap-1.5 rounded-full border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)]/85 px-3 py-1.5 text-[12px] font-medium text-[var(--cd-text-primary)] shadow-[var(--cd-shadow-card)] transition hover:border-[var(--cd-accent-border)] hover:bg-[var(--cd-accent-muted)] hover:text-[var(--cd-accent-text)] disabled:opacity-45"
        :title="action.prompt"
        @click="handleActionClick(action)"
      >
        <ImagePlus v-if="action.kind === 'media'" class="h-3.5 w-3.5 shrink-0 text-[var(--cd-accent-text)]" />
        <ShieldCheck v-else-if="action.kind === 'audit'" class="h-3.5 w-3.5 shrink-0 text-[var(--cd-ok)]" />
        <Compass v-else-if="action.kind === 'navigate'" class="h-3.5 w-3.5 shrink-0 text-[var(--cd-warn)]" />
        <Wand2 v-else class="h-3.5 w-3.5 shrink-0 text-[var(--cd-accent-text)]" />
        <span class="truncate">{{ action.label }}</span>
        <ArrowUpRight class="h-3 w-3 shrink-0 opacity-50 transition group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:opacity-100" />
      </button>
    </div>
  </div>
</template>
