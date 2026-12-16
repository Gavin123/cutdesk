<script setup lang="ts">
import type { SubscriptionLoginSession } from '@cutdesk/shared';
import { Check, Copy, ExternalLink, KeyRound, Loader2, Send, X } from 'lucide-vue-next';
import { computed, onUnmounted, ref, watch } from 'vue';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useProvidersStore } from '../../stores/providers.store.js';
import { useSubscriptionStore } from '../../stores/subscription.store.js';
import { useSystemStore } from '../../stores/system.store.js';

const props = defineProps<{
  session: SubscriptionLoginSession | null;
  providerLabel: string;
}>();

const emit = defineEmits<{ (e: 'close'): void }>();

const subs = useSubscriptionStore();
const providers = useProvidersStore();
const system = useSystemStore();

const manualInput = ref('');
const submitting = ref(false);
const copiedKey = ref<string | null>(null);
let pollTimer: number | null = null;
let copyTimer: number | null = null;
let pollBusy = false;

const isTerminal = computed(() => {
  const s = props.session?.status;
  return s === 'authorized' || s === 'failed' || s === 'cancelled';
});

function stopPolling(): void {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
  pollBusy = false;
}

function startPolling(sessionId: string): void {
  stopPolling();
  pollTimer = window.setInterval(() => {
    if (pollBusy || !props.session || props.session.sessionId !== sessionId) return;
    pollBusy = true;
    void subs
      .pollSession(sessionId)
      .then(async (next) => {
        if (next.status === 'authorized') {
          stopPolling();
          await Promise.all([subs.loadAll(), providers.loadAll()]);
          system.pushToast(next.provisionSummary ?? `${props.providerLabel} 授权成功并已自动同步渠道`, 'success', 3800);
        } else if (next.status === 'failed' || next.status === 'cancelled') {
          stopPolling();
        }
      })
      .catch(() => {
        stopPolling();
      })
      .finally(() => {
        pollBusy = false;
      });
  }, 1500);
}

watch(
  () => props.session?.sessionId,
  (sid) => {
    manualInput.value = '';
    if (sid && !isTerminal.value) {
      startPolling(sid);
    } else {
      stopPolling();
    }
  },
  { immediate: true },
);

async function copyText(key: string, text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    copiedKey.value = key;
    if (copyTimer !== null) window.clearTimeout(copyTimer);
    copyTimer = window.setTimeout(() => {
      copiedKey.value = null;
    }, 1800);
    system.pushToast('已复制到剪贴板', 'info', 1600);
  } catch {
    system.pushToast('复制失败，请手动选中复制', 'warn', 2200);
  }
}

async function handleSubmitPrompt(explicitValue?: string): Promise<void> {
  const sid = props.session?.sessionId;
  const val = (explicitValue ?? manualInput.value).trim();
  if (!sid || !val) return;
  submitting.value = true;
  try {
    await subs.submitPrompt(sid, val);
    manualInput.value = '';
    system.pushToast('已提交授权凭证，正在换取令牌...', 'info', 2200);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '提交授权码失败', 'error', 3400);
  } finally {
    submitting.value = false;
  }
}

async function handleClose(): Promise<void> {
  stopPolling();
  const s = props.session;
  if (s && !isTerminal.value) {
    await subs.cancelSession(s.sessionId).catch(() => undefined);
  } else {
    subs.activeSession = null;
  }
  emit('close');
}

const { onKeydown: onManualEnter } = useImeSafeEnter({ onSubmit: () => void handleSubmitPrompt() });

onUnmounted(() => {
  stopPolling();
  if (copyTimer !== null) window.clearTimeout(copyTimer);
});
</script>

<template>
  <div v-if="session" class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
    <div class="cd-card w-full max-w-lg space-y-4 p-5 shadow-2xl">
      <div class="flex items-start justify-between gap-3">
        <div class="flex items-center gap-2.5">
          <span class="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]">
            <KeyRound class="h-4.5 w-4.5" />
          </span>
          <div>
            <h3 class="text-[15.5px] font-semibold text-[var(--cd-text-primary)]">{{ providerLabel }} · 订阅授权</h3>
            <p class="text-[12px] text-[var(--cd-text-muted)]">由 pi-ai 原厂 OAuth 协议驱动，凭据经 AES-256-GCM 加密存本机库</p>
          </div>
        </div>
        <button type="button" class="cd-btn cd-btn-ghost cd-btn-sm !px-2" @click="handleClose"><X class="h-4 w-4" /></button>
      </div>

      <!-- 状态进度条 -->
      <div
        class="flex items-center gap-2.5 rounded-xl border px-3.5 py-2.5 text-[13px]"
        :class="
          session.status === 'authorized'
            ? 'border-emerald-500/40 bg-[var(--cd-ok-bg)] text-[var(--cd-ok)]'
            : session.status === 'failed'
              ? 'border-rose-500/40 bg-[var(--cd-danger-bg)] text-[var(--cd-danger)]'
              : 'border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] text-[var(--cd-text-secondary)]'
        "
      >
        <Loader2 v-if="!isTerminal" class="h-4 w-4 shrink-0 animate-spin text-[var(--cd-accent-text)]" />
        <Check v-else-if="session.status === 'authorized'" class="h-4 w-4 shrink-0" />
        <span class="leading-relaxed">{{ session.error || session.provisionSummary || session.progressMessage }}</span>
      </div>

      <!-- 设备码视图 -->
      <div v-if="session.userCode && session.status === 'awaiting_device_code'" class="space-y-3 rounded-xl border border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)]/35 p-4">
        <div class="flex items-center justify-between gap-2">
          <span class="text-[12px] font-medium text-[var(--cd-text-secondary)]">一次性设备授权码</span>
          <button type="button" class="cd-btn cd-btn-ghost cd-btn-sm !h-7" @click="copyText('code', session.userCode!)">
            <Check v-if="copiedKey === 'code'" class="h-3.5 w-3.5 text-[var(--cd-ok)]" /><Copy v-else class="h-3.5 w-3.5" />
            <span>{{ copiedKey === 'code' ? '已复制' : '复制设备码' }}</span>
          </button>
        </div>
        <div class="rounded-lg bg-[var(--cd-bg-card)] px-4 py-3 text-center font-mono text-[22px] font-bold tracking-[0.22em] text-[var(--cd-text-primary)]">
          {{ session.userCode }}
        </div>
        <a
          v-if="session.authUrl || session.verificationUri"
          :href="session.authUrl || session.verificationUri!"
          target="_blank"
          rel="noopener noreferrer"
          class="cd-btn cd-btn-primary w-full justify-center"
        >
          <ExternalLink class="h-4 w-4" />
          <span>前往浏览器输入设备码完成登录</span>
        </a>
      </div>

      <!-- 浏览器 OAuth 跳转视图 -->
      <div v-else-if="session.authUrl && !isTerminal" class="space-y-2.5 rounded-xl border border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)]/35 p-4">
        <p class="text-[12.5px] leading-relaxed text-[var(--cd-text-secondary)]">
          {{ session.instructions || '点击下方按钮在浏览器完成官方账号登录，授权完成后会自动回调返回 CutDesk。' }}
        </p>
        <div class="flex flex-wrap items-center gap-2">
          <a :href="session.authUrl" target="_blank" rel="noopener noreferrer" class="cd-btn cd-btn-primary flex-1 justify-center">
            <ExternalLink class="h-4 w-4" />
            <span>打开浏览器完成 OAuth 授权</span>
          </a>
          <button type="button" class="cd-btn cd-btn-sm !h-9" @click="copyText('url', session.authUrl!)">
            <Check v-if="copiedKey === 'url'" class="h-3.5 w-3.5 text-[var(--cd-ok)]" /><Copy v-else class="h-3.5 w-3.5" />
            <span>{{ copiedKey === 'url' ? '已复制' : '复制链接' }}</span>
          </button>
        </div>
      </div>

      <!-- 交互选择或手动粘贴回调链接/授权码兜底 -->
      <div v-if="session.prompt && !isTerminal" class="space-y-2.5 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-card)] p-3.5">
        <p class="text-[12.5px] font-medium text-[var(--cd-text-primary)]">{{ session.prompt.message }}</p>
        <div v-if="session.prompt.type === 'select' && session.prompt.options" class="grid grid-cols-1 gap-2">
          <button
            v-for="opt in session.prompt.options"
            :key="opt.id"
            type="button"
            class="cd-btn justify-start text-left"
            :disabled="submitting"
            @click="handleSubmitPrompt(opt.id)"
          >
            <span class="font-medium">{{ opt.label }}</span>
            <span v-if="opt.description" class="ml-1 text-[11.5px] text-[var(--cd-text-muted)]">{{ opt.description }}</span>
          </button>
        </div>
        <div v-else class="flex items-center gap-2">
          <input
            v-model="manualInput"
            :type="session.prompt.type === 'secret' ? 'password' : 'text'"
            :placeholder="session.prompt.placeholder || '若浏览器未能自动回调，请粘贴完整回调 URL 或授权码...'"
            class="cd-input !h-9 flex-1 font-mono !text-[12.5px]"
            @keydown="onManualEnter"
          />
          <button type="button" class="cd-btn cd-btn-primary cd-btn-sm !h-9" :disabled="submitting || !manualInput.trim()" @click="handleSubmitPrompt()">
            <Send class="h-3.5 w-3.5" />
            <span>提交</span>
          </button>
        </div>
      </div>

      <div class="flex justify-end gap-2 pt-1">
        <button type="button" class="cd-btn cd-btn-sm" @click="handleClose">
          {{ isTerminal ? '完成并关闭' : '取消授权' }}
        </button>
      </div>
    </div>
  </div>
</template>
