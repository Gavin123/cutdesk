<script setup lang="ts">
import type { Scene, Shot } from '@cutdesk/shared';
import { ArrowRight, Clock, Film, Layers, MessageSquare, Sparkles } from 'lucide-vue-next';
import { computed } from 'vue';

const props = defineProps<{
  scenes: Scene[];
  shots: Shot[];
  breakingDown: boolean;
}>();

const emit = defineEmits<{
  (e: 'next-stage'): void;
  (e: 'run-breakdown'): void;
}>();

const TIME_LABELS: Record<Scene['timeOfDay'], string> = {
  dawn: '黎明',
  day: '日间',
  dusk: '黄昏',
  night: '夜景',
  rain_night: '雨夜',
  indoor: '室内',
};

const totalDurationSec = computed(() => props.shots.reduce((sum, s) => sum + s.durationSec, 0));
const totalDialogues = computed(() => props.shots.reduce((sum, s) => sum + s.dialogueLines.length, 0));

const groupedScenes = computed(() => {
  const idSet = new Set(props.scenes.map((s) => s.id));
  const groups = props.scenes.map((scene) => ({
    scene,
    shots: props.shots.filter((shot) => shot.sceneId === scene.id),
  }));
  const ungrouped = props.shots.filter((shot) => !shot.sceneId || !idSet.has(shot.sceneId));
  return { groups, ungrouped };
});

function formatDuration(sec: number): string {
  const r = Math.round(sec);
  if (r < 60) return `${r}s`;
  const m = Math.floor(r / 60);
  const s = r % 60;
  return `${m}分${s > 0 ? `${s}秒` : ''}`;
}
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col overflow-hidden">
    <div class="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--cd-border)] px-4 py-3">
      <span class="cd-pill"><Layers class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" /><span class="tabular-nums">{{ scenes.length }} 场</span></span>
      <span class="cd-pill"><Film class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" /><span class="tabular-nums">{{ shots.length }} 镜</span></span>
      <span class="cd-pill"><Clock class="h-3.5 w-3.5 text-[var(--cd-warn)]" /><span class="tabular-nums">{{ formatDuration(totalDurationSec) }}</span></span>
      <span v-if="totalDialogues > 0" class="cd-pill">
        <MessageSquare class="h-3.5 w-3.5 text-[var(--cd-ok)]" />
        <span class="tabular-nums">{{ totalDialogues }} 句对白</span>
      </span>
    </div>

    <div v-if="shots.length === 0" class="flex flex-1 flex-col items-center justify-center gap-3.5 p-8 text-center">
      <div class="flex h-12 w-12 items-center justify-center rounded-2xl border border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)] shadow-[var(--cd-shadow-card)]">
        <Sparkles class="h-5 w-5" />
      </div>
      <div class="max-w-sm space-y-1.5">
        <div class="text-[15px] font-semibold text-[var(--cd-text-primary)]">尚未生成分镜预览</div>
        <p class="text-[13.5px] leading-relaxed text-[var(--cd-text-secondary)]">
          在左侧编写或导入故事剧本后，点击「AI 智能拆镜」即可自动划分场次、景别运镜与角色台词。
        </p>
      </div>
      <button type="button" class="cd-btn cd-btn-primary mt-1" :disabled="breakingDown" @click="emit('run-breakdown')">
        <Sparkles class="h-4 w-4" />
        <span>{{ breakingDown ? '智能拆镜中...' : '立即执行 AI 拆镜' }}</span>
      </button>
    </div>

    <div v-else class="min-h-0 flex-1 space-y-3.5 overflow-y-auto p-4">
      <div
        v-for="{ scene, shots: sceneShots } in groupedScenes.groups"
        :key="scene.id"
        class="overflow-hidden rounded-2xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] shadow-[var(--cd-shadow-card)]"
      >
        <div class="flex items-center justify-between gap-2 border-b border-[var(--cd-border-subtle)] bg-[var(--cd-bg-card)] px-3.5 py-2.5">
          <div class="flex min-w-0 items-center gap-2">
            <span class="shrink-0 rounded-md bg-[var(--cd-accent-muted)] px-2 py-0.5 font-mono text-[12px] font-semibold text-[var(--cd-accent-text)]">
              第 {{ scene.sceneNo }} 场
            </span>
            <span class="truncate text-[14px] font-semibold text-[var(--cd-text-primary)]">{{ scene.title }}</span>
          </div>
          <span class="cd-pill shrink-0 text-[12px]">{{ TIME_LABELS[scene.timeOfDay] }}</span>
        </div>

        <p v-if="scene.lightingMood" class="border-b border-[var(--cd-border-subtle)] px-3.5 py-2 text-[12.5px] text-[var(--cd-text-secondary)]">
          光影氛围：{{ scene.lightingMood }}
        </p>

        <div class="space-y-2.5 p-3">
          <div
            v-for="sht in sceneShots"
            :key="sht.id"
            class="rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-card)] p-3.5 transition-colors hover:border-[var(--cd-border-strong)]"
          >
            <div class="flex items-center justify-between gap-2">
              <div class="flex flex-wrap items-center gap-2">
                <span class="rounded-md bg-[var(--cd-bg-elevated)] px-2 py-0.5 font-mono text-[12.5px] font-semibold tabular-nums text-[var(--cd-accent-text)]">
                  #{{ String(sht.shotNo).padStart(2, '0') }}
                </span>
                <span class="text-[12.5px] font-medium text-[var(--cd-text-secondary)]">{{ sht.shotSize }}</span>
                <span class="text-[12px] text-[var(--cd-text-muted)]">·</span>
                <span class="text-[12.5px] text-[var(--cd-text-secondary)]">{{ sht.cameraMove }}</span>
              </div>
              <span class="font-mono text-[12px] tabular-nums text-[var(--cd-text-muted)]">{{ sht.durationSec }}s</span>
            </div>
            <p class="mt-2 line-clamp-3 text-[13.5px] leading-relaxed text-[var(--cd-text-primary)]">{{ sht.visualPrompt }}</p>
            <div
              v-if="sht.dialogueLines.length > 0"
              class="mt-2 flex items-center gap-2 rounded-lg bg-[var(--cd-bg-elevated)] px-2.5 py-1.5 text-[12.5px] text-[var(--cd-text-secondary)]"
            >
              <MessageSquare class="h-3.5 w-3.5 shrink-0 text-[var(--cd-warn)]" />
              <span class="truncate">
                {{ sht.dialogueLines[0]!.speakerName }}：{{ sht.dialogueLines[0]!.text }}
                <template v-if="sht.dialogueLines.length > 1">（共 {{ sht.dialogueLines.length }} 句）</template>
              </span>
            </div>
          </div>
        </div>
      </div>

      <div v-if="groupedScenes.ungrouped.length > 0" class="space-y-2 rounded-2xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] p-3">
        <div class="px-1 text-[13px] font-semibold text-[var(--cd-text-secondary)]">独立镜头 ({{ groupedScenes.ungrouped.length }})</div>
        <div v-for="sht in groupedScenes.ungrouped" :key="sht.id" class="rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-card)] p-3">
          <div class="flex items-center justify-between font-mono text-[12px] text-[var(--cd-text-secondary)]">
            <span>#{{ String(sht.shotNo).padStart(2, '0') }} · {{ sht.shotSize }} · {{ sht.cameraMove }}</span>
            <span>{{ sht.durationSec }}s</span>
          </div>
          <p class="mt-1.5 line-clamp-2 text-[13.5px] leading-relaxed text-[var(--cd-text-primary)]">{{ sht.visualPrompt }}</p>
        </div>
      </div>
    </div>

    <div v-if="shots.length > 0" class="shrink-0 border-t border-[var(--cd-border)] bg-[var(--cd-bg-surface)] px-4 py-3.5">
      <button type="button" class="cd-btn cd-btn-primary cd-btn-lg w-full" @click="emit('next-stage')">
        <span>应用拆镜并进入资产制作</span>
        <ArrowRight class="h-4 w-4" />
      </button>
    </div>
  </div>
</template>
