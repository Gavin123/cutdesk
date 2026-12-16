<script setup lang="ts">
import { Cpu, RefreshCw, Upload, X } from 'lucide-vue-next';
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useColabStore } from '../../stores/colab.store.js';
import { useProvidersStore } from '../../stores/providers.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import type { ColabPage } from './colab-plan.js';
import ColabAccountsTab from './ColabAccountsTab.vue';
import ColabCustomWorkflowTab from './ColabCustomWorkflowTab.vue';
import ColabWorkspaceTab from './ColabWorkspaceTab.vue';

const colab = useColabStore();
const system = useSystemStore();
const providers = useProvidersStore();
const planLocked = computed(() => colab.status?.bootProgress.active || colab.status?.autoAcquire.active || colab.status?.runtimeState === 'stopping');

type ColabModalTab = 'workspace' | 'accounts' | 'custom_spec';

const activeTab = ref<ColabModalTab>('workspace');
const page = ref<ColabPage | null>(null);
const ready = ref(false);
const error = ref('');
const revision = ref(0);
const busy = ref(false);
const preview = ref<Awaited<ReturnType<typeof colab.previewBundle>> | null>(null);
let bundle = '';
const refreshing = ref(false);
const importingBundle = ref(false);
const bundleInputRef = ref<HTMLInputElement | null>(null);
let polling = false;
let pollTimer: number | null = null;

function stopPolling(): void {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
}

function syncPolling(): void {
  const st = colab.status;
  const active =
    system.colabModalOpen &&
    Boolean(st && (st.bootProgress.active || st.autoAcquire.active || st.runtimeState === 'starting' || st.runtimeState === 'stopping'));
  if (active && pollTimer === null) {
    pollTimer = window.setInterval(() => {
      if (polling || refreshing.value || busy.value) return;
      polling = true;
      void colab.loadStatus(false).catch((err: unknown) => {
        system.pushToast(err instanceof Error ? err.message : '轮询 Colab 状态失败', 'warn', 2600);
      }).finally(() => { polling = false; });
    }, 2500);
  } else if (!active) {
    stopPolling();
  }
}

function handleEscKey(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || event.isComposing) return;
  if (preview.value) dismissPreview();
  else if (page.value) page.value = null;
  else system.closeColabModal();
}

const runtimeBadge = computed(() => {
  const state = colab.status?.runtimeState;
  if (colab.status?.bootProgress.active) return { cls: 'cd-pill cd-pill-warn', label: '开机预热中' };
  if (colab.status?.autoAcquire.active) return { cls: 'cd-pill cd-pill-warn', label: '排队中' };
  if (state === 'ready') return { cls: 'cd-pill cd-pill-ok', label: 'GPU 运行中' };
  if (state === 'running_warming') return { cls: 'cd-pill cd-pill-warn', label: '实例在线 · 待预热' };
  if (state === 'starting') return { cls: 'cd-pill cd-pill-warn', label: '开机预热中' };
  if (state === 'stopping') return { cls: 'cd-pill cd-pill-warn', label: '释放中' };
  if (state === 'idle') return { cls: 'cd-pill cd-pill-accent', label: '待机' };
  return { cls: 'cd-pill', label: '未连接' };
});

async function handleRefreshStatus(): Promise<void> {
  refreshing.value = true;
  try {
    await colab.loadStatus(true);
    if (!colab.status?.probeError) system.pushToast('已刷新 Colab 状态', 'success');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '刷新 Colab 状态失败', 'error', 3500);
  } finally {
    refreshing.value = false;
  }
}

async function initialize() {
  error.value = '';
  try {
    await Promise.all([colab.loadConfig(), colab.loadStatus(false)]);
    ready.value = true;
  } catch (err) {
    error.value = err instanceof Error ? err.message : '加载 Colab 配置失败';
  }
}

async function handleBundleFileChange(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  input.value = '';
  importingBundle.value = true;
  try {
    const raw = await file.text();
    preview.value = await colab.previewBundle(raw);
    bundle = raw;
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '读取配置包失败', 'error');
  } finally {
    importingBundle.value = false;
  }
}

function dismissPreview() {
  if (importingBundle.value) return;
  preview.value = null;
  bundle = '';
}

async function applyBundle() {
  importingBundle.value = true;
  try {
    await colab.applyBundle(bundle);
    revision.value++;
    activeTab.value = 'workspace';
    page.value = null;
    preview.value = null;
    bundle = '';
    system.pushToast('配置包已导入', 'success');
    await colab.loadStatus(false).catch((err: unknown) =>
      system.pushToast(err instanceof Error ? err.message : '刷新账号状态失败', 'warn'));
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '导入配置包失败', 'error');
  } finally {
    importingBundle.value = false;
  }
}

onMounted(() => {
  window.addEventListener('keydown', handleEscKey);
  void initialize();
  void colab.loadLocalCandidates().catch((err: unknown) =>
    system.pushToast(err instanceof Error ? err.message : '读取本机凭据列表失败', 'warn'));
});

watch(() => colab.status, syncPolling, { immediate: true });
watch(() => colab.status?.comfyReady, (readyNow) => {
  if (readyNow) void providers.loadAll().catch((err: Error) => system.pushToast('同步预热渠道失败：' + err.message, 'warn'));
});

onUnmounted(() => {
  window.removeEventListener('keydown', handleEscKey);
  stopPolling();
  bundle = '';
});

const tabs = [
  { id: 'workspace', title: '算力总览' },
  { id: 'custom_spec', title: '自定义工作流' },
  { id: 'accounts', title: '账号与网盘' },
] as const;
</script>

<template>
  <div class="fixed inset-0 z-50 flex items-center justify-center bg-[var(--cd-scrim)] p-2 backdrop-blur-sm sm:p-5" @click.self="system.closeColabModal()">
    <div
      role="dialog" aria-modal="true" aria-labelledby="colab-title"
      class="flex max-h-[92dvh] w-full max-w-[960px] flex-col overflow-hidden rounded-2xl border border-[var(--cd-border-strong)] bg-[var(--cd-bg-surface)] text-[13px] text-[var(--cd-text-primary)] shadow-[var(--cd-shadow-panel)]"
    >
      <header class="flex shrink-0 flex-wrap items-center gap-2 px-3 pt-3 pb-2 sm:px-5 sm:pt-5">
        <Cpu class="text-[var(--cd-accent-text)]" :size="21" />
        <h2 id="colab-title" class="mr-1 text-base font-semibold sm:text-lg">Colab 控制中心</h2>
        <span v-if="ready" :class="runtimeBadge.cls">{{ runtimeBadge.label }}</span>
        <div v-if="ready && colab.status && (colab.status.comfyReady || colab.status.activeAccountAlias || colab.status.ccu)" class="order-last flex min-w-0 flex-wrap items-center gap-2 text-xs text-[var(--cd-text-secondary)] sm:order-none">
          <span v-if="colab.status.comfyReady">{{ colab.status.runningGpu }} · 已预热 {{ colab.status.warmedModes.length }} 个模型</span>
          <button v-if="colab.status.activeAccountAlias" class="max-w-36 truncate" @click="page = null; activeTab = 'accounts'">{{ colab.status.activeAccountAlias }}</button>
          <span v-if="colab.status.ccu" class="tabular-nums">
            余额 {{ colab.status.ccu.currentBalance.toFixed(1) }} CU · {{ colab.status.ccu.consumptionRateHourly.toFixed(2) }} CU/h
          </span>
        </div>
        <button class="cd-btn cd-btn-sm cd-btn-ghost ml-auto" title="刷新状态" :disabled="!ready || refreshing || busy" @click="handleRefreshStatus()">
          <RefreshCw :size="16" :class="{ 'animate-spin': refreshing }" />
        </button>
        <button class="cd-btn cd-btn-sm cd-btn-ghost" aria-label="关闭控制中心" @click="system.closeColabModal()"><X :size="18" /></button>
      </header>
      <section v-if="!ready" class="p-10 text-center">
        {{ error || '正在加载配置…' }}
        <button v-if="error" class="cd-btn ml-3" @click="initialize">重试</button>
      </section>
      <template v-else-if="colab.config && colab.catalog && colab.status">
        <nav v-if="!page" class="flex shrink-0 items-center gap-3 border-b border-[var(--cd-border)] px-3 sm:gap-6 sm:px-5">
          <button
            v-for="tab in tabs" :key="tab.id" :aria-current="activeTab === tab.id ? 'page' : undefined"
            class="py-3" :disabled="busy || !!preview" @click="activeTab = tab.id"
          >
            {{ tab.title }}
          </button>
          <button class="cd-btn cd-btn-sm cd-btn-ghost ml-auto" title="导入配置包" :disabled="busy || planLocked || importingBundle || !!preview" @click="bundleInputRef?.click()">
            <Upload :size="14" /><span class="hidden sm:inline">导入配置包</span>
          </button>
          <input ref="bundleInputRef" type="file" accept=".json,application/json" hidden @change="handleBundleFileChange" />
        </nav>
        <section v-if="preview" class="space-y-4 overflow-auto p-6">
          <h3 class="text-base font-semibold">确认导入配置包</h3>
          <p>{{ preview.accountAliases.length }} 个账号，其中 {{ preview.accountsWithToken }} 个含凭据 · {{ preview.hasRcloneConf ? '含网盘配置' : '不含网盘配置' }}</p>
          <p>{{ preview.config.selectedModes.length }} 个预热模型 · {{ preview.config.gpuPriority.join(' → ') }}</p>
          <p class="text-[var(--cd-warn)]">导入会替换现有配置和未保存的更改，请确认文件来源可信。</p>
          <div class="flex justify-end gap-2">
            <button class="cd-btn" :disabled="importingBundle" @click="dismissPreview">取消</button>
            <button class="cd-btn cd-btn-primary" :disabled="planLocked || importingBundle" @click="applyBundle">确认导入</button>
          </div>
        </section>
        <ColabWorkspaceTab
          v-show="!preview && activeTab === 'workspace'" :key="revision" v-model:page="page" v-model:busy="busy"
          :config="colab.config" :catalog="colab.catalog" :status="colab.status" @connect="activeTab = 'accounts'"
        />
        <div v-show="!preview && activeTab === 'accounts'" :key="'accounts' + revision" class="min-h-0 overflow-auto overscroll-contain bg-[var(--cd-bg-base)]">
          <ColabAccountsTab />
        </div>
        <div v-show="!preview && activeTab === 'custom_spec'" class="min-h-0 overflow-auto overscroll-contain bg-[var(--cd-bg-base)]">
          <ColabCustomWorkflowTab />
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
nav > button:not(.cd-btn) {
  border-bottom: 2px solid transparent;
  color: var(--cd-text-secondary);
  font-weight: 500;
}
nav > button[aria-current=page] {
  color: var(--cd-accent-text);
  border-color: var(--cd-accent);
  font-weight: 600;
}
nav > button:not(.cd-btn):hover { color: var(--cd-text-primary); }
</style>
