<script setup lang="ts">
import type { DirectorQuestionCard, DirectorQuestionField, DirectorQuestionOption } from '@cutdesk/shared';
import { Check, CheckCircle2, HelpCircle, Send } from 'lucide-vue-next';
import { computed, ref, watch } from 'vue';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';

const props = defineProps<{ card: DirectorQuestionCard; answered?: boolean; disabled?: boolean }>();
const emit = defineEmits<{ (e: 'send-prompt', text: string): void }>();

const selectedOptionId = ref<string | null>(null);
const fieldValues = ref<Record<string, string | boolean>>({});
const customText = ref('');
const localSubmitted = ref(false);

const isReadonly = computed(() => Boolean(props.answered) || localSubmitted.value);
const hasOptions = computed(() => Boolean(props.card.options && props.card.options.length > 0));
const hasFields = computed(() => Boolean(props.card.fields && props.card.fields.length > 0));
const showCustomInput = computed(() => props.card.allowCustomInput !== false);
const canSubmit = computed(() =>
  !props.disabled && !isReadonly.value && (hasFields.value || Boolean(selectedOptionId.value || customText.value.trim())),
);

function initFieldValues(fields?: DirectorQuestionField[]): void {
  const next: Record<string, string | boolean> = {};
  for (const field of fields ?? []) {
    if (field.defaultValue !== undefined) next[field.key] = field.defaultValue;
    else if (field.kind === 'switch') next[field.key] = false;
    else if ((field.kind === 'radio' || field.kind === 'select') && field.options?.[0]) next[field.key] = field.options[0].value;
    else next[field.key] = '';
  }
  fieldValues.value = next;
}

watch(
  () => props.card.questionId,
  () => {
    selectedOptionId.value = null;
    customText.value = '';
    localSubmitted.value = false;
    initFieldValues(props.card.fields);
  },
  { immediate: true },
);

function setFieldValue(key: string, value: string | boolean): void {
  fieldValues.value = { ...fieldValues.value, [key]: value };
}
function toggleSwitchField(key: string): void { setFieldValue(key, !fieldValues.value[key]); }
function handleSelectChange(key: string, event: Event): void { setFieldValue(key, (event.target as HTMLSelectElement).value); }
function handleInputChange(key: string, event: Event): void { setFieldValue(key, (event.target as HTMLInputElement).value); }

function formatFieldSummary(field: DirectorQuestionField): string | null {
  const raw = fieldValues.value[field.key];
  if (field.kind === 'switch') return `${field.label}：${raw ? '开启' : '关闭'}`;
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const matched = field.options?.find((o) => o.value === text);
  return `${field.label}：${matched ? matched.label : text}`;
}

function commitReply(replyText: string): void {
  const trimmed = replyText.trim();
  if (!trimmed || props.disabled || isReadonly.value) return;
  localSubmitted.value = true;
  emit('send-prompt', trimmed);
}

function handleOptionClick(opt: DirectorQuestionOption): void {
  if (props.disabled || isReadonly.value) return;
  selectedOptionId.value = opt.id;
  if (!hasFields.value && !customText.value.trim()) {
    commitReply(`我选择「${opt.label}」（${opt.value}），请按这个方向继续。`);
  }
}

function submitForm(): void {
  if (!canSubmit.value) return;
  const segments: string[] = [];
  if (selectedOptionId.value) {
    const opt = props.card.options?.find((o) => o.id === selectedOptionId.value);
    if (opt) segments.push(`方向选择：${opt.label}（${opt.value}）`);
  }
  for (const field of props.card.fields ?? []) {
    const line = formatFieldSummary(field);
    if (line) segments.push(line);
  }
  const extra = customText.value.trim();
  if (extra) segments.push(`补充说明：${extra}`);
  if (segments.length > 0) commitReply(`关于「${props.card.title}」，我的确认如下：${segments.join('；')}。请继续推进。`);
}

const { onKeydown: onCustomEnter } = useImeSafeEnter({ onSubmit: submitForm });
</script>

<template>
  <!-- 非最新轮或已提交态：紧凑只读确认条避免误触重发 -->
  <div v-if="isReadonly" class="flex items-center justify-between gap-2.5 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)]/70 px-3 py-2 text-[12px]">
    <div class="flex min-w-0 items-center gap-2">
      <CheckCircle2 class="h-3.5 w-3.5 shrink-0 text-[var(--cd-ok)]" />
      <span class="truncate font-medium text-[var(--cd-text-primary)]">{{ props.card.title }}</span>
      <span class="hidden truncate text-[var(--cd-text-muted)] sm:inline">· {{ props.card.question }}</span>
    </div>
    <span class="cd-pill cd-pill-ok shrink-0 !py-0.5 text-[11px]">已确认</span>
  </div>

  <!-- 活跃待决策态：暗黑导演决策卡 -->
  <div v-else class="cd-stagger-in space-y-3 rounded-2xl border border-[var(--cd-accent-border)] bg-gradient-to-b from-[var(--cd-accent-muted)]/45 to-[var(--cd-bg-card)] p-3.5 shadow-[var(--cd-shadow-card)]">
    <div class="flex items-start justify-between gap-2">
      <div class="flex min-w-0 items-center gap-2">
        <span class="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]"><HelpCircle class="h-3.5 w-3.5" /></span>
        <span class="truncate text-[13.5px] font-semibold text-[var(--cd-text-primary)]">{{ props.card.title }}</span>
      </div>
      <span class="cd-pill cd-pill-accent shrink-0 !py-0.5 text-[11px]">待您拍板</span>
    </div>

    <p class="text-[12.5px] leading-relaxed text-[var(--cd-text-secondary)]">{{ props.card.question }}</p>

    <div v-if="hasOptions" class="space-y-1.5">
      <button
        v-for="opt in props.card.options"
        :key="opt.id"
        type="button"
        :disabled="props.disabled"
        class="group flex w-full items-start justify-between gap-2 rounded-xl border px-3 py-2 text-left transition disabled:opacity-50"
        :class="selectedOptionId === opt.id ? 'border-[var(--cd-accent)] bg-[var(--cd-accent-muted)] text-[var(--cd-text-primary)]' : 'border-[var(--cd-border)] bg-[var(--cd-bg-elevated)]/80 text-[var(--cd-text-primary)] hover:border-[var(--cd-accent-border)] hover:bg-[var(--cd-bg-hover)]'"
        @click="handleOptionClick(opt)"
      >
        <div class="min-w-0">
          <div class="text-[12.5px] font-medium">{{ opt.label }}</div>
          <p v-if="opt.description" class="mt-0.5 text-[11.5px] leading-snug text-[var(--cd-text-muted)]">{{ opt.description }}</p>
        </div>
        <span class="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition" :class="selectedOptionId === opt.id ? 'border-[var(--cd-accent)] bg-[var(--cd-accent)] text-white' : 'border-[var(--cd-border-strong)]'">
          <Check v-if="selectedOptionId === opt.id" class="h-2.5 w-2.5" />
        </span>
      </button>
    </div>

    <div v-if="hasFields" class="space-y-2.5 rounded-xl border border-[var(--cd-border-subtle)] bg-[var(--cd-bg-elevated)]/65 p-2.5">
      <div v-for="field in props.card.fields" :key="field.key" class="space-y-1">
        <div class="flex items-center justify-between gap-2">
          <label class="text-[12px] font-medium text-[var(--cd-text-secondary)]">{{ field.label }}</label>
          <button v-if="field.kind === 'switch'" type="button" :disabled="props.disabled" class="relative inline-flex h-5 w-9 items-center rounded-full transition" :class="fieldValues[field.key] ? 'bg-[var(--cd-accent)]' : 'bg-[var(--cd-border-strong)]'" @click="toggleSwitchField(field.key)">
            <span class="inline-block h-3.5 w-3.5 rounded-full bg-white transition" :class="fieldValues[field.key] ? 'translate-x-4.5' : 'translate-x-0.5'" />
          </button>
        </div>
        <div v-if="field.kind === 'radio' && field.options" class="flex flex-wrap gap-1.5">
          <button v-for="opt in field.options" :key="opt.id" type="button" :disabled="props.disabled" class="rounded-lg border px-2.5 py-1 text-[11.5px] transition" :class="fieldValues[field.key] === opt.value ? 'border-[var(--cd-accent)] bg-[var(--cd-accent-muted)] font-medium text-[var(--cd-accent-text)]' : 'border-[var(--cd-border)] bg-[var(--cd-bg-card)] text-[var(--cd-text-secondary)] hover:border-[var(--cd-accent-border)]'" @click="setFieldValue(field.key, opt.value)">{{ opt.label }}</button>
        </div>
        <select v-else-if="field.kind === 'select' && field.options" :value="String(fieldValues[field.key] ?? '')" :disabled="props.disabled" class="cd-select !h-8 w-full !text-[12px]" @change="handleSelectChange(field.key, $event)">
          <option v-for="opt in field.options" :key="opt.id" :value="opt.value">{{ opt.label }}</option>
        </select>
        <input v-else-if="field.kind === 'input'" type="text" :value="String(fieldValues[field.key] ?? '')" :placeholder="field.placeholder || `请输入${field.label}`" :disabled="props.disabled" class="cd-input !h-8 w-full !text-[12px]" @input="handleInputChange(field.key, $event)" @keydown="onCustomEnter" />
      </div>
    </div>

    <div v-if="showCustomInput || hasFields" class="flex items-center gap-2 pt-0.5">
      <input v-if="showCustomInput" v-model="customText" type="text" :disabled="props.disabled" placeholder="或输入补充要求（回车确认）..." class="cd-input !h-8 min-w-0 flex-1 !text-[12px]" @keydown="onCustomEnter" />
      <button type="button" :disabled="!canSubmit" class="cd-btn cd-btn-primary cd-btn-sm !h-8 shrink-0 !px-3 !text-[12px] disabled:opacity-45" @click="submitForm">
        <Send class="h-3.5 w-3.5" /><span>确认并继续</span>
      </button>
    </div>
  </div>
</template>
