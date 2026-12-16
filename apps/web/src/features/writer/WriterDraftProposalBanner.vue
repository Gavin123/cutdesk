<script setup lang="ts">
import { Check, RotateCcw, Sparkles, X } from 'lucide-vue-next';
import type { WriterScriptPatchProposal } from './writer-patch-helpers.js';

defineProps<{
  proposal: WriterScriptPatchProposal | null;
  canUndoLastApply: boolean;
}>();

const emit = defineEmits<{
  (e: 'accept'): void;
  (e: 'dismiss'): void;
  (e: 'undo'): void;
}>();
</script>

<template>
  <div
    v-if="proposal"
    class="mx-5 mt-3 space-y-2.5 rounded-2xl border border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)]/60 p-3.5 text-[12.5px] shadow-[var(--cd-shadow-card)]"
  >
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex items-center gap-2 font-semibold text-[var(--cd-text-primary)]">
        <Sparkles class="h-4 w-4 text-[var(--cd-accent-text)]" />
        <span>AI 剧本局部修订建议</span>
        <span class="cd-pill font-mono !text-[11px]">
          {{ proposal.mode === 'append' ? '末尾追加' : proposal.mode === 'replace_all' ? '全篇替换' : `区间 ${proposal.startOffset}–${proposal.endOffset}` }}
        </span>
      </div>
      <div class="flex items-center gap-1.5">
        <button type="button" class="cd-btn cd-btn-sm cd-btn-ghost !h-7 !text-[12px]" @click="emit('dismiss')">
          <X class="h-3.5 w-3.5" /><span>保留原稿</span>
        </button>
        <button type="button" class="cd-btn cd-btn-sm cd-btn-primary !h-7 !text-[12px]" @click="emit('accept')">
          <Check class="h-3.5 w-3.5" /><span>采纳修订</span>
        </button>
      </div>
    </div>

    <p class="text-[var(--cd-text-secondary)]">{{ proposal.rationale }}</p>

    <div class="grid gap-2 md:grid-cols-2">
      <div class="rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-surface)] p-2.5">
        <div class="mb-1 text-[11px] font-medium text-[var(--cd-text-muted)]">当前原稿片段</div>
        <pre class="max-h-24 overflow-y-auto whitespace-pre-wrap font-sans text-[12px] text-[var(--cd-text-secondary)]">{{ proposal.beforeSnippet || '（空白位置）' }}</pre>
      </div>
      <div class="rounded-xl border border-[var(--cd-ok)]/35 bg-[var(--cd-ok-bg)]/45 p-2.5">
        <div class="mb-1 text-[11px] font-medium text-[var(--cd-ok)]">建议修订为</div>
        <pre class="max-h-24 overflow-y-auto whitespace-pre-wrap font-sans text-[12px] text-[var(--cd-text-primary)]">{{ proposal.replacementText.slice(0, 320) }}{{ proposal.replacementText.length > 320 ? '…' : '' }}</pre>
      </div>
    </div>
  </div>

  <div
    v-else-if="canUndoLastApply"
    class="mx-5 mt-3 flex items-center justify-between gap-2 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-3.5 py-2 text-[12px] text-[var(--cd-text-secondary)]"
  >
    <span>已采纳 AI 剧本修订建议，如需恢复刚修改前的草稿可单步撤销</span>
    <button type="button" class="cd-btn cd-btn-sm !h-7 !text-[11.5px]" @click="emit('undo')">
      <RotateCcw class="h-3.5 w-3.5" /><span>撤销上次修订</span>
    </button>
  </div>
</template>
