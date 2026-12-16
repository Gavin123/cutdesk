<script setup lang="ts">
import { Check, Cloud, HardDrive, ImagePlus, Lightbulb, Sparkles } from 'lucide-vue-next';
import { computed } from 'vue';
import type {
  ColabDriveWorkflowReadiness,
  ColabWorkflowModelItem,
} from '../../stores/colab.store.js';

const CIRCLED_NUMS = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'] as const;
const REDUNDANT_TAGS = new Set([
  '18+', '18+ 成人向', '成人向', '支持成人向', '通用创作',
  'drive 同步', '本地自定义', '自定义', '内置', '网盘秒启', 'hf 自动拉取',
]);

const props = defineProps<{
  item: ColabWorkflowModelItem;
  selected: boolean;
  selectOrder: number;
  warmed: boolean;
  readiness?: ColabDriveWorkflowReadiness;
}>();

const emit = defineEmits<{
  (e: 'toggle', id: string): void;
}>();

const orderBadgeLabel = computed(() => {
  if (props.selectOrder <= 0) return '';
  const num = CIRCLED_NUMS[props.selectOrder - 1] ?? `#${props.selectOrder}`;
  return props.selectOrder === 1 ? `${num} 主` : `${num} 同热`;
});

const adultMeta = computed(() => {
  if (props.item.adultLevel === 'nsfw') return { label: '18+ 成人向', cls: 'adult-pill adult-pill-nsfw' };
  if (props.item.adultLevel === 'capable') return { label: '支持成人向', cls: 'adult-pill adult-pill-capable' };
  return { label: '通用创作', cls: 'cd-pill' };
});

const sourceMeta = computed(() => {
  if (props.item.overridesBuiltin) return { label: '已覆写内置', cls: 'cd-pill cd-pill-warn' };
  if (props.item.source === 'custom_drive') return { label: 'Drive 同步', cls: 'cd-pill cd-pill-accent' };
  if (props.item.source === 'custom_local') return { label: '本地自定义', cls: 'cd-pill cd-pill-accent' };
  return { label: '内置', cls: 'cd-pill' };
});

const dedupTags = computed(() => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of props.item.tags) {
    const clean = raw.trim();
    const low = clean.toLowerCase();
    if (!clean || seen.has(low) || REDUNDANT_TAGS.has(low)) continue;
    seen.add(low);
    out.push(clean);
  }
  return out;
});

const readinessInfo = computed(() => {
  const r = props.readiness;
  if (!r) return null;
  if (r.missing.length === 0) {
    return {
      ok: true,
      label: `权重 ${r.ready}/${r.total} 就绪`,
      title: '全部依赖权重已在 Google Drive 中找到',
    };
  }
  return {
    ok: false,
    label: `缺 ${r.missing.length} 权重`,
    title: `缺失权重：\n${r.missing.join('\n')}`,
  };
});
</script>

<template>
  <article
    class="min-w-0 overflow-hidden rounded-xl border"
    :class="
      warmed
        ? 'border-emerald-400/50 bg-[var(--cd-ok-bg)]'
        : selected
          ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)]'
          : 'border-[var(--cd-border)] bg-[var(--cd-bg-card)] hover:border-[var(--cd-border-strong)]'
    "
  >
    <button class="w-full rounded-xl p-3 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--cd-accent)]" :aria-pressed="selected" @click="emit('toggle', item.id)">
      <div class="flex items-start justify-between gap-2">
        <span class="text-sm font-semibold">{{ item.name }}</span>
        <span v-if="selected" class="cd-pill cd-pill-accent shrink-0">
          <Check :size="13" />{{ orderBadgeLabel }}
        </span>
        <span v-else class="mt-0.5 h-4 w-4 shrink-0 rounded border border-[var(--cd-border-strong)]"></span>
      </div>
      <p class="my-2 text-xs leading-relaxed text-[var(--cd-text-secondary)]">{{ item.summary }}</p>
      <div class="flex flex-wrap items-center gap-2 text-xs text-[var(--cd-text-secondary)]">
        <span>{{ item.mediaType === 'video' ? '视频' : '图像' }} · {{ item.steps }} 步 · {{ item.minVramGb }} GB 起</span>
        <span v-if="warmed" class="cd-pill cd-pill-ok">已预热</span>
        <span v-if="item.adultLevel !== 'general'" :class="adultMeta.cls">{{ adultMeta.label }}</span>
        <span v-if="readinessInfo" :title="readinessInfo.title" :class="readinessInfo.ok ? 'cd-pill cd-pill-ok' : 'cd-pill cd-pill-warn'">{{ readinessInfo.label }}</span>
      </div>
    </button>
    <details class="space-y-2 px-3 pb-3">
      <summary class="cursor-pointer text-xs text-[var(--cd-text-secondary)]">来源与调参建议</summary>
      <div class="flex flex-wrap items-center gap-1.5">
        <span class="cd-pill">{{ item.family }}</span>
        <span :class="sourceMeta.cls">{{ sourceMeta.label }}</span>
        <span class="cd-pill">
          <HardDrive v-if="item.modelSource === 'drive_ready'" :size="12" />
          <Cloud v-else :size="12" />
          {{ item.modelSource === 'drive_ready' ? '网盘预置' : 'HF 自动拉取' }}
        </span>
        <span v-if="item.supportsReferenceImages" class="cd-pill"><ImagePlus :size="12" />多图参考</span>
        <span class="cd-pill">{{ item.vramLabel }}</span>
        <span class="cd-pill">{{ item.defaultSize[0] }}×{{ item.defaultSize[1] }}</span>
      </div>
      <div v-if="item.strengths" class="flex items-start gap-1.5 text-[12px] leading-snug text-[var(--cd-text-primary)]">
        <Sparkles class="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--cd-accent-text)]" />
        <span><strong class="font-medium text-[var(--cd-text-secondary)]">擅长：</strong>{{ item.strengths }}</span>
      </div>

      <div v-if="item.tips" class="flex items-start gap-1.5 text-[12px] leading-snug text-[var(--cd-text-muted)]">
        <Lightbulb class="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--cd-warn)]" />
        <span><strong class="font-medium">调参：</strong>{{ item.tips }}</span>
      </div>
      <div class="flex flex-wrap gap-1">
        <span v-for="tag in dedupTags.slice(0, 4)" :key="tag" class="cd-pill">{{ tag }}</span>
      </div>
    </details>
  </article>
</template>

<style scoped>
.adult-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  border: 1px solid transparent;
}
.adult-pill-nsfw { border-color: rgba(244, 63, 94, 0.48); background: rgba(244, 63, 94, 0.16); color: #fda4af; }
.adult-pill-capable { border-color: rgba(168, 85, 247, 0.46); background: rgba(168, 85, 247, 0.16); color: #d8b4fe; }
:global([data-theme='light']) .adult-pill-nsfw { color: #be123c; background: rgba(225, 29, 72, 0.11); }
:global([data-theme='light']) .adult-pill-capable { color: #7e22ce; background: rgba(147, 51, 234, 0.11); }
</style>
