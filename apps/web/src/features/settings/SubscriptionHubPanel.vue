<script setup lang="ts">
import type { SubscriptionLoginMethod, SubscriptionProviderId, SubscriptionStatus } from '@cutdesk/shared';
import {
  AlertTriangle,
  ExternalLink,
  FileJson2,
  KeyRound,
  RefreshCw,
  Server,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-vue-next';
import { computed, ref } from 'vue';
import { apiRequest } from '../../api/http.js';
import { useProvidersStore } from '../../stores/providers.store.js';
import { useSubscriptionStore } from '../../stores/subscription.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import SubscriptionLoginModal from './SubscriptionLoginModal.vue';

const subs = useSubscriptionStore();
const providers = useProvidersStore();
const system = useSystemStore();

const busyKey = ref<string | null>(null);
const jsonPasteTarget = ref<SubscriptionProviderId | null>(null);
const rawJsonText = ref('');
const showCliProxyForm = ref(false);
const cliProxyUrl = ref('http://127.0.0.1:8317/v1');
const cliProxyModel = ref('gpt-5');
const cliProxyKey = ref('');

const METHOD_LABELS: Readonly<Record<SubscriptionLoginMethod, string>> = {
  browser: '浏览器登录',
  device_code: '设备码登录',
  copy_code: '复制码登录',
};

const VENDOR_BADGE: Readonly<Record<string, { label: string; cls: string }>> = {
  openai: { label: 'OpenAI', cls: 'border-emerald-400/40 bg-emerald-500/15 text-emerald-300' },
  xai: { label: 'xAI · 三模态', cls: 'border-violet-400/45 bg-violet-500/18 text-violet-300' },
  anthropic: { label: 'Anthropic', cls: 'border-amber-400/45 bg-amber-500/16 text-amber-300' },
};

const MODALITY_NAMES: Readonly<Record<string, string>> = {
  text: '文本',
  image: '生图',
  video: '视频',
  tts: '配音',
};

const activeModalLabel = computed(() => {
  const sid = subs.activeSession?.providerId;
  return sid ? (subs.items.find((i) => i.providerId === sid)?.label ?? sid) : '';
});

function stateBadge(item: SubscriptionStatus): { cls: string; label: string } {
  if (item.state === 'valid') return { cls: 'cd-pill cd-pill-ok', label: '已就绪' };
  if (item.state === 'needs_refresh') return { cls: 'cd-pill cd-pill-warn', label: '待续期' };
  if (item.state === 'expired') return { cls: 'cd-pill cd-pill-danger', label: '已过期' };
  return { cls: 'cd-pill', label: '未接入' };
}

function formatRemaining(item: SubscriptionStatus): string {
  if (item.remainingSec === null) return '';
  if (item.remainingSec >= 86400) return `余 ${Math.floor(item.remainingSec / 86400)} 天`;
  if (item.remainingSec >= 3600) return `余 ${Math.floor(item.remainingSec / 3600)} 小时`;
  if (item.remainingSec > 0) return `余 ${Math.max(1, Math.floor(item.remainingSec / 60))} 分钟`;
  return '即将到期';
}

async function runAction(key: string, fn: () => Promise<void>, fallbackErr: string): Promise<void> {
  busyKey.value = key;
  try {
    await fn();
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : fallbackErr, 'error', 3600);
  } finally {
    busyKey.value = null;
  }
}

const handleStartLogin = (providerId: SubscriptionProviderId, method: SubscriptionLoginMethod) =>
  runAction(`login:${providerId}:${method}`, async () => { await subs.startLogin(providerId, method); }, '启动订阅登录会话失败');

const handleImportLocal = (providerId: SubscriptionProviderId) =>
  runAction(`import:${providerId}`, async () => {
    const res = await subs.importLocalCli(providerId);
    await providers.loadAll();
    system.pushToast(res.summary, 'success', 3400);
  }, '导入本机 CLI 凭据失败');

const handleImportJson = (providerId: SubscriptionProviderId) =>
  runAction(`json:${providerId}`, async () => {
    if (!rawJsonText.value.trim()) {
      system.pushToast('请先粘贴合法的 auth.json 内容', 'warn', 2400);
      return;
    }
    const res = await subs.importRawJson(providerId, rawJsonText.value.trim());
    rawJsonText.value = '';
    jsonPasteTarget.value = null;
    await providers.loadAll();
    system.pushToast(res.summary, 'success', 3400);
  }, '粘贴导入凭据失败');

const handleRefreshProbe = (providerId: SubscriptionProviderId) =>
  runAction(`refresh:${providerId}`, async () => {
    const res = await subs.refreshAndProbe(providerId);
    await providers.loadAll();
    system.pushToast(res.summary, 'success', 3200);
  }, '刷新订阅令牌并同步渠道失败');

const handleClear = (providerId: SubscriptionProviderId) =>
  runAction(`clear:${providerId}`, async () => {
    await subs.clearCredential(providerId);
    system.pushToast('已清空本机受控订阅凭据', 'info', 2600);
  }, '清空订阅凭据失败');

const handleCreateCliProxy = () =>
  runAction('cliproxy', async () => {
    const baseUrl = cliProxyUrl.value.trim();
    const defaultModel = cliProxyModel.value.trim();
    if (!baseUrl || !defaultModel) {
      system.pushToast('请填写 CLIProxyAPI 地址与默认模型名', 'warn', 2400);
      return;
    }
    await apiRequest('/api/v1/providers', {
      method: 'POST',
      body: {
        providerId: 'openai-compat',
        name: 'CLIProxyAPI 本地订阅网关',
        modality: 'text',
        baseUrl,
        apiKey: cliProxyKey.value.trim() || undefined,
        isLocalService: true,
        defaultModel,
        enabled: true,
        concurrencyLimit: 4,
      },
    });
    showCliProxyForm.value = false;
    await providers.loadAll();
    system.pushToast('已一键创建「CLIProxyAPI 本地订阅网关」渠道', 'success', 3400);
  }, '创建 CLIProxyAPI 本地网关渠道失败');

const props = defineProps<{ providerId: SubscriptionProviderId }>();
const selectedItems = computed(() => subs.items.filter(item => item.providerId === props.providerId));
</script>

<template>
  <div class="space-y-3.5">
    <!-- 顶部精简工具行 -->
    <div class="flex flex-wrap items-center justify-between gap-2">
      <span class="text-[12.5px] text-[var(--cd-text-muted)]">
        订阅接入
      </span>
      <div class="flex items-center gap-1.5">
        <button type="button" class="cd-btn cd-btn-sm" @click="showCliProxyForm = !showCliProxyForm">
          <Server class="h-3.5 w-3.5 text-[var(--cd-ok)]" />
          <span>{{ showCliProxyForm ? '收起本地代理' : 'CLIProxyAPI 快捷接入' }}</span>
        </button>
        <button type="button" class="cd-btn cd-btn-ghost cd-btn-sm !px-2" :disabled="subs.loading" title="刷新订阅状态" @click="subs.loadAll()">
          <RefreshCw class="h-3.5 w-3.5" :class="{ 'animate-spin': subs.loading }" />
        </button>
      </div>
    </div>

    <!-- CLIProxyAPI 快捷表单 -->
    <div v-if="showCliProxyForm" class="space-y-3 rounded-xl border border-emerald-500/35 bg-[var(--cd-bg-elevated)]/80 p-3.5">
      <div class="grid grid-cols-1 gap-2.5">
        <input v-model="cliProxyUrl" type="text" placeholder="网关地址 http://127.0.0.1:8317/v1" class="cd-input !h-9 font-mono !text-[12.5px]" />
        <input v-model="cliProxyModel" type="text" placeholder="默认模型（如 gpt-5 / claude-sonnet-4-6）" class="cd-input !h-9 font-mono !text-[12.5px]" />
        <div class="flex items-center gap-2">
          <input v-model="cliProxyKey" type="password" placeholder="密钥（免密留空）" class="cd-input !h-9 flex-1 !text-[12.5px]" />
          <button type="button" class="cd-btn cd-btn-primary cd-btn-sm !h-9 shrink-0" :disabled="busyKey === 'cliproxy'" @click="handleCreateCliProxy">
            <Sparkles class="h-3.5 w-3.5" /><span>创建</span>
          </button>
        </div>
      </div>
    </div>


    <div class="min-w-0">
      <article
        v-for="item in selectedItems"
        :key="item.providerId"
        class="flex flex-col justify-between gap-3 rounded-2xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)]/65 p-4 transition hover:border-[var(--cd-border-strong)]"
      >
        <div class="space-y-2">
          <div class="flex items-center justify-between gap-2">
            <span class="rounded-md border px-2 py-0.5 text-[11px] font-semibold" :class="VENDOR_BADGE[item.vendor]?.cls">
              {{ VENDOR_BADGE[item.vendor]?.label }}
            </span>
            <span class="!py-0.5 text-[11px]" :class="stateBadge(item).cls">{{ stateBadge(item).label }}</span>
          </div>

          <div>
            <h3 class="text-[14px] font-semibold text-[var(--cd-text-primary)]">{{ item.label }}</h3>
            <p class="mt-0.5 text-[11.5px] leading-relaxed text-[var(--cd-text-muted)]">{{ item.subtitle }}</p>
          </div>

          <div class="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span v-for="m in item.modalities" :key="m" class="rounded-full border border-[var(--cd-border)] bg-[var(--cd-bg-card)] px-2 py-0.5 text-[var(--cd-text-secondary)]">
              {{ MODALITY_NAMES[m] ?? m }}
            </span>
            <span v-if="item.email" class="truncate font-mono text-[var(--cd-text-primary)]">{{ item.email }}</span>
            <span v-if="item.configured && formatRemaining(item)" class="text-[var(--cd-text-muted)]">· {{ formatRemaining(item) }}</span>
          </div>

          <div
            v-if="item.experimentalWarning"
            class="flex items-start gap-1.5 rounded-lg border border-amber-400/30 bg-[var(--cd-warn-bg)] px-2.5 py-1.5 text-[11px] leading-snug text-[var(--cd-warn)]"
            :title="item.experimentalWarning"
          >
            <AlertTriangle class="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>实验性：受 Anthropic 政策限制，建议优先 API Key 或 CLIProxyAPI。</span>
          </div>

          <p v-if="item.lastError" class="rounded-lg bg-[var(--cd-danger-bg)] px-2.5 py-1.5 text-[11px] text-[var(--cd-danger)]">
            {{ item.lastError }}
          </p>
        </div>

        <div class="space-y-2 border-t border-[var(--cd-border-subtle)] pt-2.5">
          <div class="flex flex-wrap items-center gap-1.5">
            <button
              v-for="method in item.supportedMethods"
              :key="method"
              type="button"
              class="cd-btn cd-btn-sm !h-7.5 !px-2.5 !text-[12px]"
              :class="method === item.supportedMethods[0] && !item.configured ? 'cd-btn-primary' : ''"
              :disabled="busyKey !== null"
              @click="handleStartLogin(item.providerId, method)"
            >
              <ExternalLink v-if="method === 'browser'" class="h-3 w-3" />
              <KeyRound v-else class="h-3 w-3" />
              <span>{{ METHOD_LABELS[method] }}</span>
            </button>

            <button
              v-if="item.localCliExists"
              type="button"
              class="cd-btn cd-btn-sm !h-7.5 !px-2.5 !text-[12px]"
              :disabled="busyKey !== null"
              :title="`导入 ${item.localCliPath}`"
              @click="handleImportLocal(item.providerId)"
            >
              <Upload class="h-3 w-3 text-[var(--cd-ok)]" />
              <span>导入 CLI</span>
            </button>

            <button
              v-if="item.supportsJsonImport"
              type="button"
              class="cd-btn cd-btn-ghost cd-btn-sm !h-7.5 !px-2 !text-[12px]"
              @click="jsonPasteTarget = jsonPasteTarget === item.providerId ? null : item.providerId"
            >
              <FileJson2 class="h-3 w-3" />
              <span>JSON</span>
            </button>

            <template v-if="item.configured">
              <button type="button" class="cd-btn cd-btn-ghost cd-btn-sm !h-7.5 !px-2" :disabled="busyKey !== null" title="续期并同步渠道" @click="handleRefreshProbe(item.providerId)">
                <RefreshCw class="h-3 w-3" />
              </button>
              <button type="button" class="cd-btn cd-btn-ghost cd-btn-sm !h-7.5 !px-2 hover:!text-[var(--cd-danger)]" :disabled="busyKey !== null" title="清空受控凭据" @click="handleClear(item.providerId)">
                <Trash2 class="h-3 w-3" />
              </button>
            </template>
          </div>

          <div v-if="jsonPasteTarget === item.providerId" class="space-y-2 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-card)] p-2.5">
            <textarea v-model="rawJsonText" rows="2" placeholder="粘贴 auth.json 原文..." class="cd-textarea font-mono text-[11.5px]" />
            <div class="flex justify-end gap-1.5">
              <button type="button" class="cd-btn cd-btn-ghost cd-btn-sm !h-7" @click="jsonPasteTarget = null">取消</button>
              <button type="button" class="cd-btn cd-btn-primary cd-btn-sm !h-7" :disabled="busyKey !== null" @click="handleImportJson(item.providerId)">确认导入</button>
            </div>
          </div>
        </div>
      </article>
    </div>

    <SubscriptionLoginModal :session="subs.activeSession" :provider-label="activeModalLabel" @close="subs.loadAll()" />
  </div>
</template>
