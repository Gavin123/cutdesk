<script setup lang="ts">
import type { DialogueLine, TtsDurationMode } from '@cutdesk/shared';
import { Clock3, MessageSquarePlus, X } from 'lucide-vue-next';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { applyShotDurationToDialogue, clampShotDurationForDialogue } from './voice-tts-api.js';

const props = defineProps<{
  lines: DialogueLine[];
  shotDurationSec: number;
}>();

const emit = defineEmits<{
  (e: 'add'): void;
  (e: 'remove', index: number): void;
  (e: 'speaker-change', line: DialogueLine, assetId: string): void;
  (e: 'dirty'): void;
}>();

const graph = useProjectGraphStore();

function hasTargetDuration(line: DialogueLine): boolean {
  return typeof line.targetDurationSec === 'number' && Number.isFinite(line.targetDurationSec) && line.targetDurationSec > 0;
}

function handleDurationInput(line: DialogueLine, event: Event): void {
  const raw = (event.target as HTMLInputElement).value.trim();
  if (!raw) {
    line.targetDurationSec = null;
    line.durationMode = undefined;
  } else {
    const parsed = Number(raw);
    line.targetDurationSec = Number.isFinite(parsed) ? parsed : null;
    if (line.targetDurationSec !== null && (!line.durationMode || line.durationMode === 'natural')) {
      line.durationMode = 'fit';
    }
  }
  emit('dirty');
}

function handleAlignShotDuration(line: DialogueLine): void {
  applyShotDurationToDialogue(line, props.shotDurationSec);
  emit('dirty');
}

function setLineDurationMode(line: DialogueLine, mode: Extract<TtsDurationMode, 'fit' | 'stretch'>): void {
  line.durationMode = mode;
  emit('dirty');
}
</script>

<template>
  <div class="space-y-2.5 rounded-2xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] p-3.5 shadow-[var(--cd-shadow-card)]">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div>
        <span class="text-[14px] font-semibold text-[var(--cd-text-primary)]">
          本镜台词与配音角色 ({{ props.lines.length }})
        </span>
        <span class="ml-2 text-[11px] text-[var(--cd-text-muted)]">声音时长留空为自然语速，填秒数后可保音高对齐镜长</span>
      </div>
      <button type="button" class="cd-btn cd-btn-sm" @click="emit('add')">
        <MessageSquarePlus class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" />
        <span>添加台词</span>
      </button>
    </div>

    <div
      v-if="props.lines.length === 0"
      class="rounded-xl border border-dashed border-[var(--cd-border)] py-3.5 text-center text-[12.5px] text-[var(--cd-text-muted)]"
    >
      无台词（纯画面镜头），点击右上角可添加角色对白或旁白。
    </div>

    <div
      v-for="(line, idx) in props.lines"
      :key="line.lineId"
      class="space-y-2 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-card)] p-2.5"
    >
      <div class="flex flex-wrap items-center gap-2">
        <select
          :value="line.characterAssetId ?? ''"
          class="cd-select !h-8 !w-auto min-w-[132px] !text-[12.5px]"
          @change="emit('speaker-change', line, ($event.target as HTMLSelectElement).value)"
        >
          <option value="">旁白 / 自定义</option>
          <option v-for="ch in graph.characterAssets" :key="ch.id" :value="ch.id">
            @{{ ch.name }}{{ ch.voiceBinding ? ` (${ch.voiceBinding.voiceName || '已绑音色'})` : '' }}
          </option>
        </select>
        <input
          v-if="!line.characterAssetId"
          v-model="line.speakerName"
          type="text"
          placeholder="说话人"
          class="cd-input !h-8 !w-28 !text-[12.5px]"
          @input="emit('dirty')"
        />
        <input
          v-model="line.emotion"
          type="text"
          placeholder="情绪（可选）"
          class="cd-input !h-8 !w-28 !text-[12.5px]"
          @input="emit('dirty')"
        />
        <button
          type="button"
          class="ml-auto rounded-lg p-1.5 text-[var(--cd-text-muted)] hover:bg-[var(--cd-danger-bg)] hover:text-[var(--cd-danger)]"
          @click="emit('remove', idx)"
        >
          <X class="h-3.5 w-3.5" />
        </button>
      </div>

      <input
        v-model="line.text"
        type="text"
        placeholder="输入本句对白文本..."
        class="cd-input !h-9 !text-[13.5px]"
        @input="emit('dirty')"
      />

      <div class="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--cd-border-subtle)] bg-[var(--cd-bg-elevated)]/65 px-2.5 py-1.5">
        <span class="flex items-center gap-1 text-[11.5px] text-[var(--cd-text-secondary)]">
          <Clock3 class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" />
          <span>声音时长(秒)</span>
        </span>
        <input
          :value="line.targetDurationSec ?? ''"
          type="number"
          min="0.5"
          max="60"
          step="0.5"
          placeholder="自然语速"
          class="cd-input !h-7 !w-24 font-mono !text-[12px]"
          @input="handleDurationInput(line, $event)"
        />
        <button
          type="button"
          class="cd-btn cd-btn-ghost cd-btn-sm !h-7 !px-2 !text-[11px]"
          :title="`设为当前镜头时长 ${clampShotDurationForDialogue(props.shotDurationSec)}s`"
          @click="handleAlignShotDuration(line)"
        >
          对齐镜长 ({{ clampShotDurationForDialogue(props.shotDurationSec) }}s)
        </button>
        <div v-if="hasTargetDuration(line)" class="cd-seg ml-auto !p-0.5">
          <button
            type="button"
            class="cd-seg-btn !h-6 !px-2 !text-[11px]"
            :class="{ 'cd-seg-btn-active': line.durationMode !== 'stretch' }"
            @click="setLineDurationMode(line, 'fit')"
          >
            保音高 fit
          </button>
          <button
            type="button"
            class="cd-seg-btn !h-6 !px-2 !text-[11px]"
            :class="{ 'cd-seg-btn-active': line.durationMode === 'stretch' }"
            @click="setLineDurationMode(line, 'stretch')"
          >
            拉伸 stretch
          </button>
        </div>
        <span v-else class="ml-auto text-[11px] text-[var(--cd-text-muted)]">留空则按角色默认语速自然朗读</span>
      </div>
    </div>
  </div>
</template>
