<script setup lang="ts">
import type { ViralFormulaReport } from '@cutdesk/shared';
import { Clapperboard, Loader2, Sparkles, X } from 'lucide-vue-next';
import { onMounted, onUnmounted, ref, watch } from 'vue';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';

const props = defineProps<{
  open: boolean;
  busy: boolean;
  report: ViralFormulaReport;
  initialTitle: string;
  initialTheme: string;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'draft', value: { title: string; theme: string }): void;
  (e: 'confirm', payload: { episodeTitle: string; newThemePrompt: string }): void;
}>();

const THEME_PRESETS = [
  '赛博古风悬疑短剧，青橙高对比电影光影',
  '都市豪门逆袭爽剧，冷暖强反差电影质感',
  '末世废土求生动作片，手持纪实冷色调',
  '新中式奇幻仙侠，水墨烟雨金色剑气',
] as const;

const episodeTitle = ref(props.initialTitle);
const newThemePrompt = ref(props.initialTheme);

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      episodeTitle.value = props.initialTitle;
      newThemePrompt.value = props.initialTheme;
    }
  },
);

watch([() => props.open, episodeTitle, newThemePrompt], ([open, title, theme]) => {
  if (open) emit('draft', { title, theme });
});

function handleConfirm(): void {
  const title = episodeTitle.value.trim();
  if (!title || props.busy) return;
  emit('confirm', { episodeTitle: title, newThemePrompt: newThemePrompt.value.trim() });
}

const { onKeydown } = useImeSafeEnter({ onSubmit: handleConfirm });

function onEsc(e: KeyboardEvent): void {
  if (e.key === 'Escape' && props.open && !props.busy) emit('close');
}

onMounted(() => window.addEventListener('keydown', onEsc));
onUnmounted(() => window.removeEventListener('keydown', onEsc));
</script>

<template>
  <Teleport to="body">
    <div
      v-if="props.open"
      class="fixed inset-0 z-50 flex items-center justify-center bg-[var(--cd-scrim)] p-4 backdrop-blur-md"
      @click.self="!props.busy && emit('close')"
    >
      <div
        class="w-full max-w-lg overflow-hidden rounded-2xl border border-[var(--cd-border-strong)] bg-[var(--cd-bg-surface)] shadow-[var(--cd-shadow-panel)]"
      >
        <div class="flex items-center justify-between border-b border-[var(--cd-border)] px-5 py-4">
          <div class="flex items-center gap-3">
            <div
              class="flex h-9 w-9 items-center justify-center rounded-xl text-white"
              style="background: var(--cd-accent-gradient); box-shadow: var(--cd-accent-glow)"
            >
              <Sparkles class="h-4 w-4" />
            </div>
            <div>
              <div class="text-[15px] font-semibold tracking-tight text-[var(--cd-text-primary)]">
                一键套用配方 → 生成新剧集
              </div>
              <div class="text-[12px] text-[var(--cd-text-muted)]">
                将按《{{ props.report.sourceLabel }}》{{ props.report.segments.length }} 镜节奏自动建集并拆镜
              </div>
            </div>
          </div>
          <button
            type="button"
            class="rounded-lg p-1 text-[var(--cd-text-muted)] hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]"
            :disabled="props.busy"
            @click="emit('close')"
          >
            <X class="h-4 w-4" />
          </button>
        </div>

        <div class="space-y-4 p-5">
          <div class="rounded-xl border border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] p-3.5 text-[13px]">
            <div class="font-semibold text-[var(--cd-accent-text)]">复刻节奏骨架</div>
            <div class="mt-1 leading-relaxed text-[var(--cd-text-secondary)]">
              总长 {{ props.report.totalDurationSec }}s · {{ props.report.segments.length }} 镜 · 均镜
              {{ props.report.avgShotDurationSec }}s · {{ props.report.rhythmPattern }}
            </div>
          </div>

          <div class="space-y-1.5">
            <label class="block text-[13px] font-medium text-[var(--cd-text-secondary)]">新剧集标题</label>
            <input
              v-model="episodeTitle"
              type="text"
              placeholder="例如：爆款反转复刻 · 第 1 集"
              class="cd-input"
              @keydown="onKeydown"
            />
          </div>

          <div class="space-y-1.5">
            <label class="block text-[13px] font-medium text-[var(--cd-text-secondary)]">
              换壳新题材与影调风格
            </label>
            <textarea
              v-model="newThemePrompt"
              rows="3"
              placeholder="描述替换后的新题材、时代背景与画面影调..."
              class="cd-textarea"
            />
            <div class="flex flex-wrap gap-1.5 pt-1">
              <button
                v-for="preset in THEME_PRESETS"
                :key="preset"
                type="button"
                class="cd-pill cursor-pointer hover:border-[var(--cd-accent-border)]"
                @click="newThemePrompt = preset"
              >
                {{ preset.slice(0, 14) }}...
              </button>
            </div>
          </div>

          <div class="flex items-center justify-end gap-2.5 border-t border-[var(--cd-border)] pt-3.5">
            <button type="button" class="cd-btn" :disabled="props.busy" @click="emit('close')">
              取消
            </button>
            <button
              type="button"
              class="cd-btn cd-btn-primary"
              :disabled="props.busy || !episodeTitle.trim()"
              @click="handleConfirm"
            >
              <Loader2 v-if="props.busy" class="h-4 w-4 animate-spin" />
              <Clapperboard v-else class="h-4 w-4" />
              <span>生成新剧集并进入制片台</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>
