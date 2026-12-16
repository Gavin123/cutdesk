<script setup lang="ts">
import { ArrowDown, ArrowUp, Check, Plus, X } from 'lucide-vue-next';
import { computed } from 'vue';
import type { ColabCatalogSnapshot, ColabGpuTier } from '../../stores/colab-types.js';
import ColabKeepAlive from './ColabKeepAlive.vue';
import { applyStrategy, setPriority, type ColabPlan } from './colab-plan.js';

const props = defineProps<{ catalog: ColabCatalogSnapshot; compact: boolean }>();
const plan = defineModel<ColabPlan>({ required: true });
const priority = computed(() => plan.value.gpuPriority);
const selected = computed(() => props.catalog.models.filter((item) => plan.value.selectedModes.includes(item.id)));
const incompatible = computed(() => priority.value.filter((tier) =>
  selected.value.some((model) => !model.supportedGpus.includes(tier)),
));

function move(index: number, direction: 1 | -1) {
  const tiers = [...priority.value];
  const moved = tiers.splice(index, 1);
  tiers.splice(index + direction, 0, ...moved);
  setPriority(plan.value, tiers);
}

function toggle(tier: ColabGpuTier) {
  const list = priority.value;
  setPriority(plan.value, list.includes(tier) ? list.filter((item) => item !== tier) : [...list, tier]);
}
</script>

<template>
  <div class="space-y-4">
    <div class="grid grid-cols-2 gap-2 md:grid-cols-4">
      <button
        v-for="item in catalog.gpuStrategies" :key="item.id"
        class="choice" :aria-pressed="plan.autoAcquire.strategyPreset === item.id"
        :title="item.description" @click="applyStrategy(plan, item)"
      >
        <span class="flex items-center justify-between gap-1">{{ item.name }}
          <Check v-if="plan.autoAcquire.strategyPreset === item.id" :size="15" />
        </span>
        <small>{{ (item.id === 'custom' ? priority : item.gpuPriority).join(' → ') }}</small>
      </button>
    </div>
    <div>
      <p class="mb-2 text-xs text-[var(--cd-text-secondary)]">只申请一种卡型</p>
      <div class="flex flex-wrap gap-2">
        <button
          v-for="gpu in catalog.gpus" :key="gpu.tier"
          class="cd-btn cd-btn-sm" :class="{ 'cd-btn-primary': priority.length === 1 && priority[0] === gpu.tier }"
          :title="gpu.summary" @click="setPriority(plan, [gpu.tier])"
        >
          {{ gpu.tier }} · {{ gpu.vramLabel }}
        </button>
      </div>
    </div>
    <p v-if="incompatible.length" class="text-xs text-[var(--cd-warn)]">
      {{ incompatible.join('、') }} 不在部分所选模型的支持列表中，请核对显存需求。
    </p>
    <template v-if="!compact">
      <div>
        <h4 class="mb-2 font-medium">申请顺序</h4>
        <div class="cd-card divide-y divide-[var(--cd-border)]">
          <div v-for="(tier, index) in priority" :key="tier" class="flex items-center gap-2 px-3 py-2">
            <span class="text-[var(--cd-text-muted)]">{{ index + 1 }}</span>
            <b class="w-12">{{ tier }}</b>
            <span class="flex-1 text-xs text-[var(--cd-text-secondary)]">
              约 {{ catalog.gpus.find((gpu) => gpu.tier === tier)?.estimatedCuPerHour }} CU/h
            </span>
            <button class="cd-btn cd-btn-sm cd-btn-ghost" :aria-label="'上移 ' + tier" :disabled="!index" @click="move(index, -1)"><ArrowUp :size="14" /></button>
            <button class="cd-btn cd-btn-sm cd-btn-ghost" :aria-label="'下移 ' + tier" :disabled="index === priority.length - 1" @click="move(index, 1)"><ArrowDown :size="14" /></button>
            <button class="cd-btn cd-btn-sm cd-btn-ghost" :aria-label="'移除 ' + tier" :disabled="priority.length === 1" @click="toggle(tier)"><X :size="14" /></button>
          </div>
        </div>
        <div class="mt-2 flex flex-wrap gap-2">
          <button
            v-for="gpu in catalog.gpus.filter(g => !priority.includes(g.tier))" :key="gpu.tier"
            class="cd-btn cd-btn-sm" @click="toggle(gpu.tier)"
          >
            <Plus :size="14" />添加 {{ gpu.tier }}
          </button>
        </div>
      </div>
      <div class="grid gap-3 sm:grid-cols-3" @input="plan.autoAcquire.strategyPreset = 'custom'">
        <label>间隔（秒）<input v-model.number="plan.autoAcquire.intervalSec" class="cd-input mt-1" type="number" min="20" max="300" /></label>
        <label>最多尝试（次）<input v-model.number="plan.autoAcquire.maxAttempts" class="cd-input mt-1" type="number" min="1" max="60" /></label>
        <label>最长排队（分钟）<input v-model.number="plan.autoAcquire.maxDurationMin" class="cd-input mt-1" type="number" min="2" max="120" /></label>
      </div>
    </template>
    <ColabKeepAlive />
  </div>
</template>
