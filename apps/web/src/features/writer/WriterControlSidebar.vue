<script setup lang="ts">
import type { AspectRatio } from '@cutdesk/shared';
import {
  ArrowRight,
  BookOpen,
  Cpu,
  FileText,
  Film,
  Layers,
  Loader2,
  Sparkles,
} from 'lucide-vue-next';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';

const props = defineProps<{
  genre: string;
  idea: string;
  episodeCount: number;
  aspectRatio: AspectRatio;
  busy: boolean;
  hasSpark: boolean;
  hasBible: boolean;
  hasOutline: boolean;
  textModelLabel: string;
}>();

const emit = defineEmits<{
  (e: 'update:genre', val: string): void;
  (e: 'update:idea', val: string): void;
  (e: 'update:episodeCount', val: number): void;
  (e: 'update:aspectRatio', val: AspectRatio): void;
  (e: 'generate-sparks'): void;
  (e: 'build-bible'): void;
  (e: 'build-outlines'): void;
  (e: 'build-script'): void;
}>();

const GENRE_PRESETS = ['古风奇幻短剧', '都市逆袭爽剧', '高能悬疑反转', '赛博末世科幻'] as const;
const EPISODE_OPTIONS = [1, 3, 5, 10] as const;
const RATIO_OPTIONS: ReadonlyArray<{ value: AspectRatio; label: string; hint: string }> = [
  { value: '16:9', label: '16:9', hint: '横屏电影' },
  { value: '9:16', label: '9:16', hint: '竖屏短剧' },
  { value: '1:1', label: '1:1', hint: '方形信息流' },
];

const { onKeydown: onIdeaKeydown } = useImeSafeEnter({
  requireModifier: true,
  onSubmit: () => {
    if (!props.busy) emit('generate-sparks');
  },
});
</script>

<template>
  <aside
    class="flex h-full min-h-0 flex-col overflow-y-auto border-r border-[var(--cd-border)] bg-[var(--cd-bg-surface)] p-5"
  >
    <div class="space-y-4">
      <!-- 标题与模型标识 -->
      <div class="flex items-center justify-between gap-2">
        <div>
          <h2 class="text-[15px] font-semibold tracking-tight text-[var(--cd-text-primary)]">创意策划与生成控制</h2>
          <p class="mt-0.5 text-[12.5px] text-[var(--cd-text-muted)]">金字塔四步推进，每步结果均可实时精修</p>
        </div>
      </div>

      <!-- 题材风格 -->
      <div class="space-y-2">
        <label class="block text-[13px] font-medium text-[var(--cd-text-secondary)]">题材风格</label>
        <input
          :value="props.genre"
          type="text"
          placeholder="如：古风奇幻短剧 / 都市复仇..."
          class="cd-input"
          @input="emit('update:genre', ($event.target as HTMLInputElement).value)"
        />
        <div class="flex flex-wrap gap-1.5 pt-0.5">
          <button
            v-for="preset in GENRE_PRESETS"
            :key="preset"
            type="button"
            class="cd-pill cursor-pointer transition"
            :class="props.genre === preset ? 'cd-pill-accent' : 'hover:border-[var(--cd-accent-border)]'"
            @click="emit('update:genre', preset)"
          >
            {{ preset }}
          </button>
        </div>
      </div>

      <!-- 核心创意 / 爽点设想 -->
      <div class="space-y-2">
        <div class="flex items-center justify-between">
          <label class="text-[13px] font-medium text-[var(--cd-text-secondary)]">核心创意与爽点指令</label>
          <span class="text-[12px] text-[var(--cd-text-muted)]">⌘Enter 立即出灵感</span>
        </div>
        <textarea
          :value="props.idea"
          rows="4"
          placeholder="输入一句话核心冲突、人物反差或高燃钩子设想..."
          class="cd-textarea !text-[13.5px] !leading-relaxed"
          @input="emit('update:idea', ($event.target as HTMLTextAreaElement).value)"
          @keydown="onIdeaKeydown"
        />
      </div>

      <!-- 规划集数选择器（1 / 3 / 5 / 10 集药丸） -->
      <div class="space-y-2">
        <div class="flex items-center justify-between">
          <label class="text-[13px] font-medium text-[var(--cd-text-secondary)]">规划集数</label>
          <span class="font-mono text-[12.5px] font-semibold text-[var(--cd-accent-text)]">共 {{ props.episodeCount }} 集</span>
        </div>
        <div class="grid grid-cols-4 gap-2">
          <button
            v-for="cnt in EPISODE_OPTIONS"
            :key="cnt"
            type="button"
            class="rounded-xl border py-2 text-center text-[13px] font-medium transition"
            :class="
              props.episodeCount === cnt
                ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)] shadow-sm'
                : 'border-[var(--cd-border)] bg-[var(--cd-bg-base)] text-[var(--cd-text-secondary)] hover:border-[var(--cd-border-strong)] hover:text-[var(--cd-text-primary)]'
            "
            @click="emit('update:episodeCount', cnt)"
          >
            {{ cnt }} 集
          </button>
        </div>
      </div>

      <!-- 目标画幅选择 -->
      <div class="space-y-2">
        <label class="block text-[13px] font-medium text-[var(--cd-text-secondary)]">目标画幅规格</label>
        <div class="grid grid-cols-3 gap-2">
          <button
            v-for="r in RATIO_OPTIONS"
            :key="r.value"
            type="button"
            class="flex flex-col items-center rounded-xl border px-2.5 py-2 transition"
            :class="
              props.aspectRatio === r.value
                ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]'
                : 'border-[var(--cd-border)] bg-[var(--cd-bg-base)] text-[var(--cd-text-secondary)] hover:border-[var(--cd-border-strong)]'
            "
            @click="emit('update:aspectRatio', r.value)"
          >
            <span class="font-mono text-[13.5px] font-semibold">{{ r.label }}</span>
            <span class="text-[12px] opacity-80">{{ r.hint }}</span>
          </button>
        </div>
      </div>

      <!-- 四阶段一键生成 CTA 栈 -->
      <div class="space-y-2.5 border-t border-[var(--cd-border)] pt-4">
        <div class="text-[13px] font-semibold text-[var(--cd-text-secondary)]">阶段生成引擎</div>

        <button
          type="button"
          class="cd-btn cd-btn-primary w-full justify-between !h-10"
          :disabled="props.busy || !props.idea.trim()"
          @click="emit('generate-sparks')"
        >
          <span class="flex items-center gap-2">
            <Loader2 v-if="props.busy" class="h-4 w-4 animate-spin" />
            <Sparkles v-else class="h-4 w-4" />
            <span>01 · 生成 3 套灵感方案</span>
          </span>
          <ArrowRight class="h-4 w-4 opacity-80" />
        </button>

        <button
          type="button"
          class="cd-btn w-full justify-between !h-10"
          :disabled="props.busy || !props.hasSpark"
          @click="emit('build-bible')"
        >
          <span class="flex items-center gap-2">
            <BookOpen class="h-4 w-4 text-[var(--cd-accent-text)]" />
            <span>02 · 构建 {{ props.episodeCount }} 集故事圣经</span>
          </span>
          <ArrowRight class="h-4 w-4 text-[var(--cd-text-muted)]" />
        </button>

        <button
          type="button"
          class="cd-btn w-full justify-between !h-10"
          :disabled="props.busy || !props.hasBible"
          @click="emit('build-outlines')"
        >
          <span class="flex items-center gap-2">
            <Layers class="h-4 w-4 text-emerald-500" />
            <span>03 · 生成全剧分集大纲</span>
          </span>
          <ArrowRight class="h-4 w-4 text-[var(--cd-text-muted)]" />
        </button>

        <button
          type="button"
          class="cd-btn w-full justify-between !h-10"
          :disabled="props.busy || !props.hasOutline"
          @click="emit('build-script')"
        >
          <span class="flex items-center gap-2">
            <FileText class="h-4 w-4 text-amber-500" />
            <span>04 · 生成所选集直拍剧本</span>
          </span>
          <ArrowRight class="h-4 w-4 text-[var(--cd-text-muted)]" />
        </button>
      </div>
    </div>

    <!-- 底部通道元信息 -->
    <div class="mt-auto flex items-center justify-between gap-2 border-t border-[var(--cd-border)] pt-3.5 text-[12px] text-[var(--cd-text-muted)]">
      <span class="inline-flex min-w-0 items-center gap-1.5 truncate">
        <Cpu class="h-3.5 w-3.5 shrink-0 text-[var(--cd-accent-text)]" />
        <span class="truncate">{{ props.textModelLabel }}</span>
      </span>
      <span class="inline-flex shrink-0 items-center gap-1.5">
        <Film class="h-3.5 w-3.5" />
        <span>{{ props.aspectRatio }}</span>
      </span>
    </div>
  </aside>
</template>
