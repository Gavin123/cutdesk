<script setup lang="ts">
import {
  Check, ChevronDown, ChevronUp, Copy, ExternalLink, FileJson2,
  KeyRound, RefreshCw, Sparkles, Trash2, Upload, X,
} from 'lucide-vue-next';
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useGrokStore } from '../../stores/grok.store.js';
import { useProvidersStore } from '../../stores/providers.store.js';
import { useSystemStore } from '../../stores/system.store.js';

const grok = useGrokStore();
const providers = useProvidersStore();
const system = useSystemStore();

const busyAction = ref<string | null>(null);
const showPasteBox = ref(false);
const rawAuthJson = ref('');
const copiedCode = ref(false);

let devicePollTimer: number | null = null;
let copyResetTimer: number | null = null;
let pollInFlight = false;

const SOURCE_LABELS: Readonly<Record<string, string>> = {
  vault: '本机保险箱',
  grok_cli: '~/.grok/auth.json',
  custom_file: '自定义文件',
  inline_json: '粘贴导入',
};

const isAuthorized = computed(
  () => grok.status?.state === 'valid' || grok.status?.state === 'needs_refresh',
);

const statusBadge = computed(() => {
  const st = grok.status?.state;
  if (st === 'valid') return { cls: 'cd-pill cd-pill-ok', label: '已授权 · 运行就绪' };
  if (st === 'needs_refresh') return { cls: 'cd-pill cd-pill-warn', label: '待续期 · 自动刷新可用' };
  if (st === 'expired') return { cls: 'cd-pill cd-pill-danger', label: '凭证已过期' };
  return { cls: 'cd-pill', label: '未配置订阅' };
});

const sourceLabel = computed(() => {
  const src = grok.status?.source;
  return src ? (SOURCE_LABELS[src] ?? src) : '';
});

const remainingSummary = computed(() => {
  const st = grok.status;
  if (!st || !isAuthorized.value) return '';
  let duration = '有效期同步中';
  if (st.remainingSec !== null) {
    if (st.remainingSec >= 86400) {
      duration = `剩余 ${Math.floor(st.remainingSec / 86400)} 天 ${Math.floor((st.remainingSec % 86400) / 3600)} 小时`;
    } else if (st.remainingSec >= 3600) {
      duration = `剩余 ${Math.floor(st.remainingSec / 3600)} 小时`;
    } else if (st.remainingSec > 0) {
      duration = `剩余 ${Math.max(1, Math.floor(st.remainingSec / 60))} 分钟`;
    } else {
      duration = '即将到期';
    }
  }
  return st.canAutoRefresh ? `${duration} · 自动续期已开启` : duration;
});

function stopDevicePolling(): void {
  if (devicePollTimer !== null) {
    window.clearInterval(devicePollTimer);
    devicePollTimer = null;
  }
  pollInFlight = false;
}

/** 统一执行订阅动作并处理加载态与错误提示 */
async function runAction(key: string, fn: () => Promise<void>, fallbackErr: string): Promise<void> {
  busyAction.value = key;
  try {
    await fn();
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : fallbackErr, 'error', 3600);
  } finally {
    busyAction.value = null;
  }
}

const handleImportLocal = () => runAction('import-local', async () => {
  const res = await grok.importLocal();
  await providers.loadAll();
  system.pushToast(res.summary || '已导入本机 Grok 凭证并同步 3 模态渠道', 'success', 3400);
}, '导入本机 ~/.grok/auth.json 失败');

const handleStartDeviceAuth = () => runAction('device-start', async () => {
  stopDevicePolling();
  const session = await grok.startDeviceAuth();
  system.pushToast('已生成设备授权码，请在浏览器完成 SuperGrok 登录', 'info', 3400);
  devicePollTimer = window.setInterval(() => {
    if (pollInFlight) return;
    pollInFlight = true;
    void grok.pollDeviceAuth(session.sessionId)
      .then(async (res) => {
        if (res.status === 'authorized') {
          stopDevicePolling();
          await providers.loadAll();
          system.pushToast(res.summary ?? 'SuperGrok 授权成功并已同步 3 渠道', 'success', 3800);
        } else if (res.status !== 'pending') {
          stopDevicePolling();
          system.pushToast(res.message || `设备码授权已结束（${res.status}）`, 'warn', 3600);
        }
      })
      .catch((err: unknown) => {
        stopDevicePolling();
        system.pushToast(err instanceof Error ? err.message : '设备码授权轮询失败', 'error', 3600);
      })
      .finally(() => { pollInFlight = false; });
  }, Math.max(2, session.intervalSec) * 1000);
}, '发起设备码授权失败');

async function handleCancelDeviceAuth(): Promise<void> {
  const sid = grok.deviceSession?.sessionId;
  stopDevicePolling();
  if (!sid) return;
  await runAction('device-cancel', async () => {
    await grok.cancelDeviceAuth(sid);
    system.pushToast('已取消本次 SuperGrok 设备码授权', 'info');
  }, '取消授权失败');
}

async function handleCopyUserCode(): Promise<void> {
  const code = grok.deviceSession?.userCode;
  if (!code) return;
  try {
    await navigator.clipboard.writeText(code);
    copiedCode.value = true;
    system.pushToast(`已复制设备码 ${code}`, 'success', 2000);
    if (copyResetTimer !== null) window.clearTimeout(copyResetTimer);
    copyResetTimer = window.setTimeout(() => { copiedCode.value = false; copyResetTimer = null; }, 1800);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '复制失败，请手动选中复制', 'warn', 2800);
  }
}

async function handleImportJson(): Promise<void> {
  const trimmed = rawAuthJson.value.trim();
  if (!trimmed) {
    system.pushToast('请先粘贴合法的 auth.json 内容', 'warn');
    return;
  }
  await runAction('import-json', async () => {
    const res = await grok.importJson(trimmed);
    await providers.loadAll();
    rawAuthJson.value = '';
    showPasteBox.value = false;
    system.pushToast(res.summary || '已导入 auth.json 并同步 3 模态渠道', 'success', 3400);
  }, '导入 auth.json 失败');
}

const handleRefreshAndProbe = () => runAction('refresh', async () => {
  const res = await grok.refreshAndProbe();
  await providers.loadAll();
  system.pushToast(res.summary || `续期完成，已探测 ${res.modelCount} 个模型`, 'success', 3400);
}, '刷新续期失败');

const handleClearVault = () => runAction('clear', async () => {
  await grok.clearVault();
  await providers.loadAll();
  system.pushToast('已清空本机 SuperGrok 保险箱凭据', 'info', 3000);
}, '清空保险箱失败');

onMounted(() => {
  void grok.loadStatus().catch((err: unknown) => {
    system.pushToast(err instanceof Error ? err.message : '加载 SuperGrok 授权状态失败', 'warn', 3200);
  });
});

onUnmounted(() => {
  stopDevicePolling();
  if (copyResetTimer !== null) {
    window.clearTimeout(copyResetTimer);
    copyResetTimer = null;
  }
});
</script>

<template>
  <section
    class="cd-card relative flex flex-col justify-between gap-3.5 overflow-hidden border-violet-400/35 p-4.5"
    style="background-image: radial-gradient(ellipse 85% 65% at 100% 0%, rgba(139, 92, 246, 0.16), transparent 68%);"
  >
    <div class="space-y-2">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2.5">
          <div class="flex h-8 w-8 items-center justify-center rounded-xl border border-violet-400/40 bg-violet-500/18">
            <Sparkles class="h-4 w-4 text-violet-300" />
          </div>
          <h3 class="text-[16px] font-semibold text-[var(--cd-text-primary)]">SuperGrok 订阅直连中枢</h3>
        </div>
        <span :class="statusBadge.cls">{{ statusBadge.label }}</span>
      </div>

      <div v-if="isAuthorized && grok.status" class="space-y-1 rounded-xl border border-violet-400/25 bg-[var(--cd-bg-elevated)]/85 px-3.5 py-2.5 text-[13px]">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="font-mono font-medium text-[var(--cd-text-primary)]">
            {{ grok.status.email ?? grok.status.displayName ?? 'SuperGrok 订阅账号' }}
          </span>
          <span v-if="sourceLabel" class="cd-pill border-violet-400/35 bg-violet-500/15 text-violet-200">{{ sourceLabel }}</span>
        </div>
        <div class="text-[13px] text-[var(--cd-ok)]">{{ remainingSummary }}</div>
      </div>

      <p v-else class="text-[13px] leading-relaxed text-[var(--cd-text-secondary)]">
        {{ grok.status?.summary ?? '免 API Key 接入 xAI SuperGrok 订阅，一键同步 Grok 文本、Imagine 图像与视频 3 模态渠道。' }}
      </p>
      <p v-if="grok.status?.lastError" class="text-[12.5px] text-[var(--cd-warn)]">最近提示：{{ grok.status.lastError }}</p>
    </div>

    <!-- 设备码授权实时面板 -->
    <div v-if="grok.deviceSession" class="space-y-2.5 rounded-xl border border-violet-400/45 bg-[var(--cd-bg-elevated)] p-3.5">
      <div class="flex items-center justify-between gap-2 text-[13px]">
        <span class="font-semibold text-[var(--cd-text-primary)]">浏览器设备码授权进行中（自动轮询中…）</span>
        <button type="button" class="cd-btn cd-btn-sm cd-btn-ghost" :disabled="busyAction !== null" @click="handleCancelDeviceAuth">
          <X class="h-3.5 w-3.5" />
          <span>取消授权</span>
        </button>
      </div>
      <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--cd-border)] bg-[var(--cd-bg-input)] px-3.5 py-2.5">
        <code class="font-mono text-[20px] font-bold tracking-[0.22em] text-violet-300">{{ grok.deviceSession.userCode }}</code>
        <div class="flex items-center gap-1.5">
          <button type="button" class="cd-btn cd-btn-sm" @click="handleCopyUserCode">
            <Check v-if="copiedCode" class="h-3.5 w-3.5 text-[var(--cd-ok)]" />
            <Copy v-else class="h-3.5 w-3.5" />
            <span>{{ copiedCode ? '已复制' : '复制设备码' }}</span>
          </button>
          <a :href="grok.deviceSession.verificationUriComplete" target="_blank" rel="noreferrer" class="cd-btn cd-btn-sm cd-btn-primary">
            <span>前往浏览器授权</span>
            <ExternalLink class="h-3.5 w-3.5" />
          </a>
        </div>
      </div>
    </div>

    <!-- 核心操作按钮组 -->
    <div class="space-y-2">
      <button v-if="grok.status?.localCliExists" type="button" class="cd-btn cd-btn-primary w-full justify-center text-[13.5px]" :disabled="busyAction !== null" @click="handleImportLocal">
        <Upload class="h-4 w-4" />
        <span>{{ busyAction === 'import-local' ? '导入并同步 3 渠道中...' : '一键导入本机 ~/.grok/auth.json 并建 3 渠道' }}</span>
      </button>

      <div class="flex flex-wrap items-center gap-2">
        <button
          type="button"
          class="cd-btn flex-1 justify-center text-[13px]"
          :class="!grok.status?.localCliExists && !isAuthorized ? 'cd-btn-primary' : ''"
          :disabled="busyAction !== null || Boolean(grok.deviceSession)"
          @click="handleStartDeviceAuth"
        >
          <KeyRound class="h-3.5 w-3.5" />
          <span>{{ busyAction === 'device-start' ? '创建会话中...' : '一键浏览器授权（设备码）' }}</span>
        </button>
        <button v-if="isAuthorized" type="button" class="cd-btn text-[13px]" :disabled="busyAction !== null" @click="handleRefreshAndProbe">
          <RefreshCw class="h-3.5 w-3.5" :class="busyAction === 'refresh' ? 'animate-spin' : ''" />
          <span>刷新续期并同步 3 渠道</span>
        </button>
        <button v-if="isAuthorized || grok.status?.vaultExists" type="button" class="cd-btn cd-btn-danger text-[13px]" :disabled="busyAction !== null" @click="handleClearVault">
          <Trash2 class="h-3.5 w-3.5" />
          <span>清空保险箱</span>
        </button>
      </div>

      <!-- 折叠区：粘贴 auth.json 导入 -->
      <div class="rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)]/65">
        <button type="button" class="flex w-full items-center justify-between px-3 py-2 text-[13px] font-medium text-[var(--cd-text-secondary)] hover:text-[var(--cd-text-primary)]" @click="showPasteBox = !showPasteBox">
          <span class="flex items-center gap-1.5">
            <FileJson2 class="h-3.5 w-3.5 text-violet-300" />
            <span>粘贴 auth.json 导入</span>
          </span>
          <ChevronUp v-if="showPasteBox" class="h-4 w-4" />
          <ChevronDown v-else class="h-4 w-4" />
        </button>
        <div v-if="showPasteBox" class="space-y-2 border-t border-[var(--cd-border)] p-3">
          <textarea v-model="rawAuthJson" rows="3" placeholder="粘贴完整的 ~/.grok/auth.json JSON 内容..." class="cd-textarea font-mono text-[12.5px]" />
          <div class="flex justify-end">
            <button type="button" class="cd-btn cd-btn-sm cd-btn-primary" :disabled="busyAction !== null" @click="handleImportJson">
              {{ busyAction === 'import-json' ? '导入中...' : '导入并同步 3 渠道' }}
            </button>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
