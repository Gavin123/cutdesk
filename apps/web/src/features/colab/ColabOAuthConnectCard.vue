<script setup lang="ts">
import { ChevronDown, ChevronUp, ExternalLink, KeyRound, Upload, X } from 'lucide-vue-next';
import { onUnmounted, ref } from 'vue';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useColabStore } from '../../stores/colab.store.js';
import { useSystemStore } from '../../stores/system.store.js';

const colab = useColabStore();
const system = useSystemStore();

const oauthAlias = ref('');
const oauthTier = ref('Colab Pro');
const oauthClientId = ref('');
const oauthClientSecret = ref('');
const oauthCredentialsRaw = ref('');
const startingOAuth = ref(false);
const showOAuthGuide = ref(false);
const credFileInputRef = ref<HTMLInputElement | null>(null);

let oauthPollTimer: number | null = null;

function stopOAuthPolling(): void {
  if (oauthPollTimer !== null) {
    window.clearInterval(oauthPollTimer);
    oauthPollTimer = null;
  }
}

function handleCredentialsFileChange(event: Event): void {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const raw = typeof reader.result === 'string' ? reader.result.trim() : '';
    input.value = '';
    if (!raw) return;
    oauthCredentialsRaw.value = raw;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const block = (parsed['installed'] ?? parsed['web'] ?? parsed) as Record<string, unknown>;
      if (typeof block['client_id'] === 'string') oauthClientId.value = block['client_id'].trim();
      if (typeof block['client_secret'] === 'string') oauthClientSecret.value = block['client_secret'].trim();
      system.pushToast('已读取 credentials.json 并自动填充 Client 凭据', 'success');
    } catch (err) {
      system.pushToast(err instanceof Error ? `JSON 解析失败：${err.message}` : '文件不是合法 JSON', 'error', 3200);
    }
  };
  reader.readAsText(file);
}

async function handleStartOAuth(): Promise<void> {
  startingOAuth.value = true;
  stopOAuthPolling();
  try {
    const session = await colab.startOAuth({
      ...(oauthAlias.value.trim() ? { alias: oauthAlias.value.trim() } : {}),
      tier: oauthTier.value.trim() || 'Colab Pro',
      ...(oauthCredentialsRaw.value ? { credentialsJson: oauthCredentialsRaw.value } : {}),
      ...(oauthClientId.value.trim() ? { clientId: oauthClientId.value.trim() } : {}),
      ...(oauthClientSecret.value.trim() ? { clientSecret: oauthClientSecret.value.trim() } : {}),
    });
    window.open(session.authUrl, '_blank', 'noopener');
    system.pushToast('已打开 Google 授权页，请在浏览器完成确认', 'info', 3000);
    oauthPollTimer = window.setInterval(() => {
      void colab
        .pollOAuthStatus(session.sessionId)
        .then((next) => {
          if (next.status === 'authorized') {
            stopOAuthPolling();
            system.pushToast(`已成功登录 Colab 账号：${next.email || next.alias}`, 'success', 3200);
          } else if (next.status !== 'pending') {
            stopOAuthPolling();
            system.pushToast(next.error ?? `OAuth 登录已结束（${next.status}）`, 'warn', 3600);
          }
        })
        .catch(() => {
          stopOAuthPolling();
        });
    }, 2000);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '发起 OAuth 登录失败', 'error', 3600);
  } finally {
    startingOAuth.value = false;
  }
}

async function handleCancelOAuth(): Promise<void> {
  const sid = colab.oauthSession?.sessionId;
  stopOAuthPolling();
  if (!sid) return;
  try {
    await colab.cancelOAuth(sid);
    system.pushToast('已取消本次 Google 授权会话', 'info');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '取消授权失败', 'error', 3000);
  }
}

const { onKeydown: onOAuthEnter } = useImeSafeEnter({ onSubmit: () => void handleStartOAuth() });

onUnmounted(() => {
  stopOAuthPolling();
});
</script>

<template>
  <section class="cd-card space-y-3 p-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex items-center gap-2">
        <KeyRound class="h-4 w-4 text-[var(--cd-accent-text)]" />
        <h3 class="text-sm font-semibold text-[var(--cd-text-primary)]">通过浏览器授权 Google 账号</h3>
      </div>
      <button type="button" class="cd-btn cd-btn-sm cd-btn-ghost" @click="showOAuthGuide = !showOAuthGuide">
        <span>4 步新手指引</span>
        <ChevronUp v-if="showOAuthGuide" class="h-3.5 w-3.5" />
        <ChevronDown v-else class="h-3.5 w-3.5" />
      </button>
    </div>

    <div v-if="colab.hasEnvOAuthClient" class="cd-pill cd-pill-ok">
      检测到环境变量已预设 OAuth Client，可直接留空点击浏览器登录。
    </div>

    <ol v-if="showOAuthGuide" class="list-decimal space-y-1 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] py-2.5 pl-7 pr-3 text-[11.5px] text-[var(--cd-text-secondary)]">
      <li>打开 Google Cloud Console 创建或选择一个个人项目。</li>
      <li>在「API 和服务 → OAuth 同意屏幕」选择外部并将自己的 Google 邮箱添加为测试用户。</li>
      <li>在「凭据 → 创建凭据 → OAuth 客户端 ID」选择「桌面应用」，下载 <code class="font-mono">credentials.json</code>。</li>
      <li>点击下方「导入 credentials.json」，再点「打开浏览器登录」即可回环完成授权。</li>
    </ol>

    <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
      <label class="flex flex-col gap-1">
        <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">账号备注名（选填，留空按邮箱自动生成）</span>
        <input v-model="oauthAlias" type="text" placeholder="如 colab_pro_main" class="cd-input font-mono" @keydown="onOAuthEnter" />
      </label>
      <label class="flex flex-col gap-1">
        <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">账号套餐标签</span>
        <input v-model="oauthTier" type="text" placeholder="Colab Pro / Pro+" class="cd-input" @keydown="onOAuthEnter" />
      </label>
      <label class="flex flex-col gap-1">
        <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">Google OAuth Client ID</span>
        <input v-model="oauthClientId" type="text" placeholder="xxx.apps.googleusercontent.com" class="cd-input font-mono" @keydown="onOAuthEnter" />
      </label>
      <label class="flex flex-col gap-1">
        <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">Google OAuth Client Secret</span>
        <input v-model="oauthClientSecret" type="password" placeholder="GOCSPX-..." class="cd-input font-mono" @keydown="onOAuthEnter" />
      </label>
    </div>

    <div class="flex flex-wrap items-center justify-between gap-2">
      <button type="button" class="cd-btn" @click="credFileInputRef?.click()">
        <Upload class="h-3.5 w-3.5" />
        <span>导入 credentials.json</span>
      </button>
      <input ref="credFileInputRef" type="file" accept=".json,application/json" class="hidden" @change="handleCredentialsFileChange" />

      <button type="button" class="cd-btn cd-btn-primary" :disabled="startingOAuth" @click="handleStartOAuth">
        <ExternalLink class="h-3.5 w-3.5" />
        <span>{{ startingOAuth ? '创建会话中...' : '打开浏览器登录' }}</span>
      </button>
    </div>

    <div
      v-if="colab.oauthSession && colab.oauthSession.status === 'pending'"
      class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] px-3 py-2 text-[11.5px]"
    >
      <span class="text-[var(--cd-text-primary)]">
        等待浏览器授权回调（每 2 秒自动同步）…
        <a :href="colab.oauthSession.authUrl" target="_blank" rel="noreferrer" class="ml-1 font-medium text-[var(--cd-accent-text)] underline">
          重新打开授权链接 ↗
        </a>
      </span>
      <button type="button" class="cd-btn cd-btn-sm cd-btn-ghost" @click="handleCancelOAuth">
        <X class="h-3 w-3" />
        <span>取消</span>
      </button>
    </div>
  </section>
</template>
