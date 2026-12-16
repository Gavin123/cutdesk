<script setup lang="ts">
import { Brain } from 'lucide-vue-next';
import { computed } from 'vue';
import {
  getReasoningEffortMeta,
  REASONING_EFFORT_OPTIONS,
  type ReasoningEffortLevel,
} from '../../utils/reasoning-effort.js';

const props = defineProps<{
  modelValue: ReasoningEffortLevel;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', value: ReasoningEffortLevel): void;
}>();

const currentHint = computed(() => getReasoningEffortMeta(props.modelValue).hint);
</script>

<template>
  <div class="space-y-2 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-4 py-3">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex items-center gap-1.5">
        <Brain class="h-4 w-4 text-[var(--cd-accent-text)]" />
        <span class="text-[13px] font-medium text-[var(--cd-text-primary)]">默认推理等级（思考强度）</span>
      </div>
      <div class="cd-seg">
        <button
          v-for="opt in REASONING_EFFORT_OPTIONS"
          :key="opt.value"
          type="button"
          class="cd-seg-btn !h-7 !px-3 !text-[12.5px]"
          :class="props.modelValue === opt.value ? 'cd-seg-btn-active' : ''"
          :title="opt.hint"
          @click="emit('update:modelValue', opt.value)"
        >
          {{ opt.label }}
        </button>
      </div>
    </div>
    <p class="text-[12px] text-[var(--cd-text-muted)]">
      {{ currentHint }} · 适配 GLM / Grok / OpenAI / DeepSeek / Gemini，不支持扩展字段的网关将自动安全降级。
    </p>
  </div>
</template>
