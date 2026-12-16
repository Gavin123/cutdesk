<script setup lang="ts">
import { ArrowUpRight, Cpu } from 'lucide-vue-next';
import { computed } from 'vue';
import { useColabStore } from '../../stores/colab.store.js';
import { useSystemStore } from '../../stores/system.store.js';

const colab = useColabStore();
const system = useSystemStore();

const isReady = computed(() => Boolean(colab.status?.comfyReady));
const isAcquiring = computed(() => Boolean(colab.status?.autoAcquire.active));
const isBooting = computed(() => Boolean(colab.status?.bootProgress.active));
const gpuLabel = computed(
  () => colab.status?.runningGpu ?? colab.status?.activeRuntime?.accelerator ?? 'GPU',
);
const warmedCount = computed(() => colab.status?.warmedModes.length ?? 0);
const hasAccount = computed(() => (colab.config?.accounts.length ?? 0) > 0);
</script>

<template>
  <div class="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--cd-accent-border)]/60 bg-[var(--cd-bg-elevated)]/75 px-4 py-3">
    <div class="flex min-w-0 flex-wrap items-center gap-2.5">
      <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]">
        <Cpu class="h-4 w-4" />
      </span>
      <div class="min-w-0">
        <div class="flex flex-wrap items-center gap-2">
          <span class="text-[14px] font-semibold text-[var(--cd-text-primary)]">Google Colab 直连算力</span>
          <span v-if="isReady" class="cd-pill cd-pill-ok !py-0.5 text-[11px]">
            <span class="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--cd-ok)]" />
            <span class="font-mono">{{ gpuLabel }}</span> · {{ warmedCount }} 热模
          </span>
          <span v-else-if="isAcquiring" class="cd-pill cd-pill-warn !py-0.5 text-[11px]">安全排队中</span>
          <span v-else-if="isBooting" class="cd-pill cd-pill-warn !py-0.5 text-[11px]">开机预热中</span>
          <span v-else-if="colab.status?.runtimeState === 'running_warming'" class="cd-pill cd-pill-warn !py-0.5 text-[11px]">
            <span class="font-mono">{{ gpuLabel }}</span> · 待预热
          </span>
          <span v-else class="cd-pill !py-0.5 text-[11px] text-[var(--cd-text-muted)]">待机 · 免 Python 直连</span>
          <span v-if="colab.status?.ccu" class="hidden font-mono text-[11.5px] text-[var(--cd-text-muted)] sm:inline">
            余额 {{ colab.status.ccu.currentBalance.toFixed(1) }} CU
          </span>
        </div>
      </div>
    </div>

    <button type="button" class="cd-btn cd-btn-primary cd-btn-sm shrink-0" @click="system.openColabModal()">
      <span>{{ isReady ? '管理 GPU 与热模' : hasAccount ? '打开算力中枢' : '连接 Colab 算力' }}</span>
      <ArrowUpRight class="h-3.5 w-3.5" />
    </button>
  </div>
</template>
