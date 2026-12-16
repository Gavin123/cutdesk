<script setup lang="ts">
import { AlertTriangle, Clock, Cpu, Flame, PowerOff, ShieldCheck, Square, Terminal } from 'lucide-vue-next';
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useColabStore } from '../../stores/colab.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import ColabKeepAlive from './ColabKeepAlive.vue';

const emit = defineEmits<{ (e: 'open-logs'): void }>();

const colab = useColabStore();
const system = useSystemStore();

const BOOT_STEPS = ['校验凭据', '申请 GPU', '推送脚本', '同步模型', '启动 ComfyUI'] as const;
const busy = ref(false);
const nowMs = ref(Date.now());
let tickTimer: number | null = null;

const status = computed(() => colab.status);
const boot = computed(() => status.value?.bootProgress ?? null);
const acquire = computed(() => status.value?.autoAcquire ?? null);
const activeRuntime = computed(() => status.value?.activeRuntime ?? null);
const keepAlive = computed(() => status.value?.keepAlive ?? null);

const countdownSec = computed(() => {
  const next = acquire.value?.nextRetryAt;
  if (!acquire.value?.active || acquire.value.phase !== 'waiting' || !next) return null;
  const target = Date.parse(next);
  if (!Number.isFinite(target)) return null;
  return Math.max(0, Math.ceil((target - nowMs.value) / 1000));
});

async function handleCancelBoot(): Promise<void> {
  busy.value = true;
  try {
    await colab.cancelGpu();
    system.pushToast('已请求取消预热，实例不会自动关机', 'info');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '取消开机失败', 'error', 3200);
  } finally {
    busy.value = false;
  }
}

async function handleStopGpu(): Promise<void> {
  busy.value = true;
  try {
    await colab.stopGpu();
    system.pushToast('已提交当前实例的释放请求，请刷新确认', 'info');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '关机释放失败', 'error', 3500);
  } finally {
    busy.value = false;
  }
}

async function handleStopAutoAcquire(): Promise<void> {
  busy.value = true;
  try {
    await colab.stopAutoAcquire();
    system.pushToast('已停止 GPU 安全自动申请', 'info');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '停止排队失败', 'error', 3200);
  } finally {
    busy.value = false;
  }
}

onMounted(() => {
  tickTimer = window.setInterval(() => {
    nowMs.value = Date.now();
  }, 1000);
});
onUnmounted(() => {
  if (tickTimer !== null) window.clearInterval(tickTimer);
});
</script>

<template>
  <section class="cd-card space-y-3 p-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex flex-wrap items-center gap-2">
        <Cpu class="h-4 w-4 text-[var(--cd-accent-text)]" />
        <h3 class="text-sm font-semibold text-[var(--cd-text-primary)]">运行状态</h3>
        <span
          v-if="activeRuntime"
          class="cd-pill !whitespace-normal break-all font-mono"
          :class="status?.comfyReady ? 'cd-pill-ok' : 'cd-pill-warn'"
        >
          {{ activeRuntime.accelerator }} · {{ activeRuntime.endpoint }}
          <template v-if="status?.runtimeState === 'running_warming'"> · ComfyUI 待预热</template>
        </span>
        <span v-if="keepAlive && keepAlive.state !== 'inactive'" class="cd-pill text-[11px]">
          {{ keepAlive.label }}<template v-if="keepAlive.pingCount > 0"> · 心跳 {{ keepAlive.pingCount }}</template>
        </span>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <ColabKeepAlive />
        <button
          v-if="(status?.logs.length ?? 0) > 0"
          type="button"
          class="cd-btn cd-btn-sm cd-btn-ghost"
          @click="emit('open-logs')"
        >
          <Terminal class="h-3 w-3" /><span>日志 ({{ status?.logs.length }})</span>
        </button>
        <button v-if="boot?.active" type="button" class="cd-btn cd-btn-sm cd-btn-danger" :disabled="busy" @click="handleCancelBoot">
          <Square class="h-3 w-3" /><span>取消开机</span>
        </button>
        <button v-if="activeRuntime" type="button" class="cd-btn cd-btn-sm cd-btn-danger" :disabled="busy" @click="handleStopGpu">
          <PowerOff class="h-3 w-3" /><span>释放当前实例</span>
        </button>
      </div>
    </div>

    <p v-if="status?.runtimeSummary" class="text-[12px] text-[var(--cd-text-secondary)]">
      {{ status.runtimeSummary }}
    </p>

    <div v-if="boot?.active" class="grid grid-cols-5 gap-1.5">
      <div
        v-for="(label, idx) in BOOT_STEPS"
        :key="label"
        class="rounded-lg border px-2 py-1.5 text-center text-[11px] transition"
        :class="(boot?.stageIndex ?? 0) > idx ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] font-medium text-[var(--cd-accent-text)]' : 'border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] text-[var(--cd-text-muted)]'"
      >
        {{ idx + 1 }}. {{ label }}
      </div>
    </div>

    <div v-if="boot && (boot.active || boot.error)" class="rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-3 py-2 text-[11.5px]">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="font-medium text-[var(--cd-text-primary)]">{{ boot.stageLabel }}：{{ boot.detail }}</span>
        <span v-if="boot.elapsedSec > 0" class="tabular-nums font-mono text-[var(--cd-text-muted)]">耗时 {{ boot.elapsedSec }}s</span>
      </div>
      <div v-if="boot.modelProgress && boot.modelProgress.total > 0" class="mt-1 flex items-center gap-2 text-[11px] text-[var(--cd-accent-text)]">
        <span class="font-mono">模型 {{ boot.modelProgress.current }}/{{ boot.modelProgress.total }}</span>
        <span v-if="boot.modelProgress.currentFile" class="truncate font-mono">{{ boot.modelProgress.currentFile }}</span>
      </div>
      <p v-if="boot.error && activeRuntime" class="mt-1 text-[var(--cd-danger)]">实例仍在线，可能继续消耗 CU。可重新预热，暂时不用请关机。</p>
      <p v-if="boot.suggestion" class="mt-0.5 text-[var(--cd-warn)]">建议：{{ boot.suggestion }}</p>
    </div>

    <div
      v-if="acquire && acquire.phase !== 'idle'"
      class="flex flex-wrap items-start justify-between gap-2.5 rounded-xl border p-3 text-[11.5px]"
      :class="acquire.phase === 'stopped_safety' ? 'border-[var(--cd-danger)]/40 bg-[var(--cd-danger-bg)]' : 'border-[var(--cd-accent-border)] bg-[var(--cd-bg-elevated)]'"
    >
      <div class="space-y-1.5">
        <div class="flex flex-wrap items-center gap-1.5 font-semibold text-[var(--cd-text-primary)]">
          <AlertTriangle v-if="acquire.phase === 'stopped_safety'" class="h-3.5 w-3.5 text-[var(--cd-danger)]" />
          <ShieldCheck v-else-if="acquire.phase === 'succeeded'" class="h-3.5 w-3.5 text-[var(--cd-ok)]" />
          <Flame v-else-if="acquire.phase === 'warming' || acquire.phase === 'acquired'" class="h-3.5 w-3.5 text-[var(--cd-warn)]" />
          <Clock v-else class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" />
          <span>安全自动申请：{{ acquire.phaseLabel }}</span>
          <span class="cd-pill tabular-nums font-mono">第 {{ acquire.attempt }}/{{ acquire.maxAttempts }} 轮 · {{ acquire.currentGpu }}</span>
          <span v-if="countdownSec !== null" class="cd-pill cd-pill-warn tabular-nums font-mono">
            {{ countdownSec }}s 后安全重试
          </span>
        </div>
        <p class="text-[var(--cd-text-secondary)]">{{ acquire.detail }}</p>
        <div class="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--cd-text-muted)]">
          <span class="rounded border border-[var(--cd-border)] bg-[var(--cd-bg-card)] px-1.5 py-0.5 font-mono">顺序 {{ acquire.gpuCandidates.join(' → ') }}</span>
          <span class="rounded border border-[var(--cd-border)] bg-[var(--cd-bg-card)] px-1.5 py-0.5 font-mono">基础间隔 {{ acquire.intervalSec }}s</span>
          <span v-if="acquire.autoWarmup !== undefined" class="rounded border border-[var(--cd-border)] bg-[var(--cd-bg-card)] px-1.5 py-0.5">
            拿卡自动预热：{{ acquire.autoWarmup ? '开' : '关' }}
          </span>
        </div>
        <p v-if="acquire.stopReason" class="text-[var(--cd-danger)]">停止原因：{{ acquire.stopReason }}</p>
        <p v-if="acquire.safetyAdvice" class="text-[var(--cd-warn)]">安全建议：{{ acquire.safetyAdvice }}</p>
      </div>
      <button v-if="acquire.active && !boot?.active" type="button" class="cd-btn cd-btn-sm cd-btn-danger" :disabled="busy" @click="handleStopAutoAcquire">停止排队</button>
    </div>
  </section>
</template>
