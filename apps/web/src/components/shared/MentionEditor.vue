<script setup lang="ts">
import type { Asset } from '@cutdesk/shared';
import { computed, ref } from 'vue';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';

const props = defineProps<{
  modelValue: string;
  assets: Asset[];
  placeholder?: string;
  rows?: number;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void;
  (e: 'dirty'): void;
}>();

const graph = useProjectGraphStore();
const textareaRef = ref<HTMLTextAreaElement | null>(null);
const triggerChar = ref<'@' | '#' | null>(null);
const triggerStart = ref(0);
const queryText = ref('');
const activeIndex = ref(0);

const candidates = computed(() => {
  if (!triggerChar.value) return [];
  const expectedTypes = triggerChar.value === '@' ? ['character'] : ['scene', 'prop'];
  const q = queryText.value.toLowerCase();
  return props.assets
    .filter(
      (a) =>
        expectedTypes.includes(a.assetType) &&
        (!q || a.name.toLowerCase().includes(q) || a.semanticTag.toLowerCase().includes(q)),
    )
    .slice(0, 8);
});

const hasForbiddenDialectToken = computed(() =>
  /(@图片\d+|@image_\d+)/i.test(props.modelValue),
);

function detectTrigger(text: string, caret: number): void {
  const before = text.slice(0, caret);
  const match = before.match(/([@#])([\u4e00-\u9fa5A-Za-z0-9_-]{0,24})$/);
  if (match?.[1]) {
    triggerChar.value = match[1] as '@' | '#';
    triggerStart.value = caret - match[0].length;
    queryText.value = match[2] ?? '';
    activeIndex.value = 0;
  } else {
    triggerChar.value = null;
  }
}

function handleInput(event: Event): void {
  const el = event.target as HTMLTextAreaElement;
  emit('update:modelValue', el.value);
  emit('dirty');
  detectTrigger(el.value, el.selectionStart ?? el.value.length);
}

function insertCandidate(asset: Asset): void {
  const el = textareaRef.value;
  if (!el || !triggerChar.value) return;
  const caret = el.selectionStart ?? props.modelValue.length;
  const prefix = props.modelValue.slice(0, triggerStart.value);
  const suffix = props.modelValue.slice(caret);
  const token = `${triggerChar.value}${asset.semanticTag} `;
  const nextVal = `${prefix}${token}${suffix}`;
  emit('update:modelValue', nextVal);
  emit('dirty');
  triggerChar.value = null;

  requestAnimationFrame(() => {
    const nextPos = prefix.length + token.length;
    el.focus();
    el.setSelectionRange(nextPos, nextPos);
  });
}

function handleKeydown(event: KeyboardEvent): void {
  if (event.isComposing || event.keyCode === 229) return;
  if (!triggerChar.value || candidates.value.length === 0) return;

  if (event.key === 'ArrowDown') {
    event.preventDefault();
    activeIndex.value = (activeIndex.value + 1) % candidates.value.length;
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    activeIndex.value = (activeIndex.value - 1 + candidates.value.length) % candidates.value.length;
  } else if (event.key === 'Enter' || event.key === 'Tab') {
    event.preventDefault();
    const chosen = candidates.value[activeIndex.value];
    if (chosen) insertCandidate(chosen);
  } else if (event.key === 'Escape') {
    triggerChar.value = null;
  }
}
</script>

<template>
  <div class="relative space-y-1">
    <textarea
      ref="textareaRef"
      :value="modelValue"
      :rows="rows ?? 4"
      :placeholder="placeholder ?? '输入 @ 关联角色主定妆，输入 # 关联场景空镜（严禁手写 @图片1）...'"
      class="w-full resize-none rounded border border-[var(--cd-border-strong)] bg-[var(--cd-bg-base)] p-2.5 text-xs leading-relaxed text-[var(--cd-text-primary)]"
      @input="handleInput"
      @keydown="handleKeydown"
    />

    <p
      v-if="hasForbiddenDialectToken"
      class="rounded border border-[#EF4444]/40 bg-[#EF4444]/10 px-2 py-1 text-[11px] text-[#FCA5A5]"
    >
      检测到模型专属索引（如 @图片1），数据库仅允许存储纯净语义标签 @角色名 / #场景名，保存时将被拦截。
    </p>

    <!-- @/# 带主定妆缩略图自动补全浮层 -->
    <div
      v-if="triggerChar && candidates.length > 0"
      class="absolute left-0 right-0 z-30 mt-1 max-h-52 overflow-y-auto rounded-lg border border-[var(--cd-border-strong)] bg-[var(--cd-bg-elevated)] p-1 shadow-xl"
    >
      <button
        v-for="(asset, idx) in candidates"
        :key="asset.id"
        type="button"
        class="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs transition"
        :class="
          idx === activeIndex
            ? 'bg-[#3B82F6]/20 text-[var(--cd-text-primary)]'
            : 'text-[var(--cd-text-secondary)] hover:bg-[var(--cd-bg-hover)]'
        "
        @mousedown.prevent="insertCandidate(asset)"
      >
        <div class="flex h-7 w-7 shrink-0 items-center justify-center overflow-hidden rounded bg-black/40">
          <img
            v-if="graph.getMediaUrl(asset.identityPortraitMediaId, 'thumb')"
            :src="graph.getMediaUrl(asset.identityPortraitMediaId, 'thumb')!"
            :alt="asset.name"
            class="h-full w-full object-cover"
          />
          <span v-else class="font-mono text-[10px]">{{ triggerChar }}</span>
        </div>
        <div class="min-w-0 flex-1">
          <div class="truncate font-medium">{{ triggerChar }}{{ asset.semanticTag }}</div>
          <div class="truncate text-[10px] text-[var(--cd-text-muted)]">{{ asset.continuityBrief }}</div>
        </div>
      </button>
    </div>
  </div>
</template>
