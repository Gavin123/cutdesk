<script setup lang="ts">
import { ChevronDown, CheckCircle2, HardDrive, RefreshCw, Save, Trash2, Upload, UserCheck } from 'lucide-vue-next';
import { ref, watch } from 'vue';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useColabStore, type ColabApiMode } from '../../stores/colab.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import ColabOAuthConnectCard from './ColabOAuthConnectCard.vue';

const colab = useColabStore();
const system = useSystemStore();

const manualAlias = ref('');
const manualTier = ref('Colab Pro');
const tokenFileInputRef = ref<HTMLInputElement | null>(null);

const apiMode = ref<ColabApiMode>('auto');
const quotaProject = ref('');
const idleShutdownMinutes = ref(20);
const rcloneRemoteDir = ref('gdrive:CutDesk/ComfyUI');
const driveOwnerEmail = ref('');
const methods = { oauth: 'Google 登录', local: '本机凭据', token: '上传令牌' };
const method = ref<keyof typeof methods>('oauth');
const savingAdvanced = ref(false);
const rcloneFileInputRef = ref<HTMLInputElement | null>(null);

watch(
  [
    () => colab.config?.apiMode, () => colab.config?.quotaProject, () => colab.config?.idleShutdownMinutes,
    () => colab.config?.rcloneRemoteDir, () => colab.config?.driveOwnerEmail,
  ],
  () => {
    const cfg = colab.config;
    if (!cfg) return;
    apiMode.value = cfg.apiMode;
    quotaProject.value = cfg.quotaProject;
    idleShutdownMinutes.value = cfg.idleShutdownMinutes;
    rcloneRemoteDir.value = cfg.rcloneRemoteDir;
    driveOwnerEmail.value = cfg.driveOwnerEmail;
  },
  { immediate: true },
);

async function handleImportLocal(candidateId: string): Promise<void> {
  try {
    await colab.importLocalCredential({ candidateId });
    system.pushToast('已导入本机凭据并加入账号池', 'success');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '导入本机凭据失败', 'error', 3500);
  }
}

function handleTokenFileChange(event: Event): void {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  const alias = manualAlias.value.trim();
  if (!alias) {
    input.value = '';
    system.pushToast('请先填写账号别名（字母/数字/下划线）', 'warn');
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    const raw = typeof reader.result === 'string' ? reader.result.trim() : '';
    input.value = '';
    if (!raw) return;
    void colab
      .upsertAccount({ alias, tier: manualTier.value.trim() || 'Colab Pro', tokenJson: raw })
      .then(() => {
        manualAlias.value = '';
        system.pushToast(`已手动导入账号「${alias}」`, 'success');
      })
      .catch((err: unknown) => {
        system.pushToast(err instanceof Error ? err.message : '导入 token.json 失败', 'error', 3500);
      });
  };
  reader.readAsText(file);
}

async function handleSwitchAccount(alias: string): Promise<void> {
  try {
    await colab.switchAccount(alias);
    await colab.loadStatus(false);
    system.pushToast(`已切换当前激活账号为「${alias}」`, 'success');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '切换账号失败', 'error', 3200);
  }
}

async function handleDeleteAccount(alias: string): Promise<void> {
  if (!window.confirm(`确定移除账号「${alias}」？`)) return;
  try {
    await colab.deleteAccount(alias);
    await colab.loadStatus(false);
    system.pushToast(`已移除账号「${alias}」`, 'info');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '删除账号失败', 'error', 3200);
  }
}

function handleRcloneFileChange(event: Event): void {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const content = typeof reader.result === 'string' ? reader.result : '';
    input.value = '';
    if (!content.trim()) return;
    void colab
      .saveRclone(content)
      .then(() => system.pushToast('rclone.conf 已保存至受控保险箱', 'success'))
      .catch((err: unknown) => system.pushToast(err instanceof Error ? err.message : '保存 rclone.conf 失败', 'error', 3500));
  };
  reader.readAsText(file);
}

async function handleSaveAdvanced(): Promise<void> {
  savingAdvanced.value = true;
  try {
    await colab.saveConfig({
      apiMode: apiMode.value,
      quotaProject: quotaProject.value.trim(),
      idleShutdownMinutes: idleShutdownMinutes.value,
      rcloneRemoteDir: rcloneRemoteDir.value.trim(),
      driveOwnerEmail: driveOwnerEmail.value.trim(),
    });
    system.pushToast('高级连接与网盘加速配置已保存', 'success');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '保存配置失败', 'error', 3500);
  } finally {
    savingAdvanced.value = false;
  }
}

const { onKeydown: onAdvEnter } = useImeSafeEnter({ onSubmit: () => void handleSaveAdvanced() });
</script>

<template>
  <div class="space-y-3 p-3 sm:p-5 text-[13.5px]">
    <!-- 1. 已连接的账号 -->
    <section v-if="colab.config && colab.config.accounts.length" class="cd-card space-y-3 p-4">
      <div class="flex items-center justify-between">
        <div class="flex items-center gap-2">
          <UserCheck class="h-4.5 w-4.5 text-[var(--cd-accent-text)]" />
          <h3 class="text-[15.5px] font-semibold text-[var(--cd-text-primary)]">已连接的账号</h3>
        </div>
        <span class="cd-pill tabular-nums">共 {{ colab.config?.accounts.length ?? 0 }} 个账号</span>
      </div>

      <div class="space-y-2">
        <div
          v-for="acc in colab.config.accounts"
          :key="acc.alias"
          class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-3 py-2.5"
        >
          <div class="flex flex-wrap items-center gap-2">
            <span class="font-semibold text-[var(--cd-text-primary)]">{{ acc.alias }}</span>
            <span v-if="acc.email" class="font-mono text-[11px] text-[var(--cd-text-secondary)]">{{ acc.email }}</span>
            <span class="cd-pill">{{ acc.tier }}</span>
            <span :class="acc.hasToken ? 'cd-pill cd-pill-ok' : 'cd-pill cd-pill-warn'">{{ acc.hasToken ? '凭据就绪' : '缺少令牌' }}</span>
            <span v-if="colab.config.activeAccountAlias === acc.alias" class="cd-pill cd-pill-accent">当前激活</span>
          </div>
          <div class="flex items-center gap-1.5">
            <button v-if="colab.config.activeAccountAlias !== acc.alias" type="button" class="cd-btn cd-btn-sm" @click="handleSwitchAccount(acc.alias)">
              <CheckCircle2 class="h-3 w-3 text-[var(--cd-ok)]" />
              <span>切为当前</span>
            </button>
            <button type="button" class="cd-btn cd-btn-sm cd-btn-danger" @click="handleDeleteAccount(acc.alias)">
              <Trash2 class="h-3 w-3" />
              <span>删除</span>
            </button>
          </div>
        </div>
      </div>
    </section>

    <div class="flex flex-wrap items-center gap-3">
      <h3 class="font-medium">添加账号</h3>
      <div class="cd-seg">
        <button
          v-for="(label, id) in methods" :key="id" class="cd-seg-btn"
          :class="{ 'cd-seg-btn-active': method === id }" @click="method = id"
        >
          {{ label }}
        </button>
      </div>
    </div>
    <ColabOAuthConnectCard v-show="method === 'oauth'" />
    <div v-show="method !== 'oauth'">
      <section v-show="method === 'local'" class="cd-card space-y-3 p-4">
        <div class="flex items-center justify-between">
          <h3 class="text-[15px] font-semibold text-[var(--cd-text-primary)]">导入本机 CLI 凭据</h3>
          <button type="button" class="cd-btn cd-btn-sm" @click="colab.loadLocalCandidates()">
            <RefreshCw class="h-3.5 w-3.5" />
            <span>重新探测</span>
          </button>
        </div>
        <div class="space-y-2">
          <div v-for="cand in colab.localCandidates" :key="cand.id" class="flex items-center justify-between gap-2 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] p-3">
            <div class="min-w-0">
              <div class="truncate font-medium text-[var(--cd-text-primary)]">{{ cand.label }}</div>
              <div class="truncate font-mono text-[12px] text-[var(--cd-text-secondary)]">
                {{ cand.exists ? (cand.accountEmail || '已检测到凭据文件') : '未检测到本地文件' }}
              </div>
            </div>
            <button type="button" class="cd-btn cd-btn-sm shrink-0" :disabled="!cand.exists || !cand.hasRefreshToken" @click="handleImportLocal(cand.id)">
              一键导入
            </button>
          </div>
        </div>
      </section>

      <section v-show="method === 'token'" class="cd-card space-y-3 p-4">
        <h3 class="text-[15px] font-semibold text-[var(--cd-text-primary)]">上传 token.json</h3>
        <div class="grid grid-cols-2 gap-2.5">
          <label class="flex flex-col gap-1.5">
            <span class="text-[13px] font-medium text-[var(--cd-text-secondary)]">账号别名</span>
            <input v-model="manualAlias" type="text" placeholder="colab_backup" class="cd-input font-mono" />
          </label>
          <label class="flex flex-col gap-1.5">
            <span class="text-[13px] font-medium text-[var(--cd-text-secondary)]">套餐标签</span>
            <input v-model="manualTier" type="text" placeholder="Colab Pro" class="cd-input" />
          </label>
        </div>
        <button type="button" class="cd-btn w-full" @click="tokenFileInputRef?.click()">
          <Upload class="h-4 w-4" />
          <span>选择本地 token.json 并新增账号</span>
        </button>
        <input ref="tokenFileInputRef" type="file" accept=".json,application/json" class="hidden" @change="handleTokenFileChange" />
      </section>
    </div>

    <!-- 4. 网盘与高级连接设置 -->
    <details class="cd-card space-y-3.5 p-4">
      <summary class="flex cursor-pointer flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <HardDrive class="h-4.5 w-4.5 text-[var(--cd-accent-text)]" />
          <h3 class="text-[15.5px] font-semibold text-[var(--cd-text-primary)]">网盘与高级连接设置</h3>
        </div>
        <span :class="colab.config?.rcloneConfExists ? 'cd-pill cd-pill-ok' : 'cd-pill'">
          {{ colab.config?.rcloneConfExists ? '已配置 rclone.conf' : '未上传 rclone.conf' }}
        </span>
        <ChevronDown :size="16" />
      </summary>

      <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <label class="flex flex-col gap-1.5">
          <span class="text-[13px] font-medium text-[var(--cd-text-secondary)]">Colab API 模式</span>
          <select v-model="apiMode" class="cd-select">
            <option value="auto">自动优选 (auto)</option>
            <option value="official_api">官方高速 API (official_api)</option>
            <option value="legacy_tunnel">兼容隧道模式 (legacy_tunnel)</option>
          </select>
        </label>
        <label class="flex flex-col gap-1.5">
          <span class="text-[13px] font-medium text-[var(--cd-text-secondary)]">Quota Project ID（选填）</span>
          <input v-model="quotaProject" type="text" placeholder="my-gcp-quota-project" class="cd-input font-mono" @keydown="onAdvEnter" />
        </label>
        <label class="flex flex-col gap-1.5">
          <span class="text-[13px] font-medium text-[var(--cd-text-secondary)]">闲置自动释放 (分钟，0 禁用)</span>
          <input v-model.number="idleShutdownMinutes" type="number" min="0" max="720" class="cd-input font-mono" @keydown="onAdvEnter" />
        </label>
        <label class="flex flex-col gap-1.5 sm:col-span-2">
          <span class="text-[13px] font-medium text-[var(--cd-text-secondary)]">rclone 网盘远端目录</span>
          <input v-model="rcloneRemoteDir" type="text" placeholder="gdrive:CutDesk/ComfyUI" class="cd-input font-mono" @keydown="onAdvEnter" />
        </label>
        <label class="flex flex-col gap-1.5">
          <span class="text-[13px] font-medium text-[var(--cd-text-secondary)]">Drive 所有者邮箱（选填）</span>
          <input v-model="driveOwnerEmail" type="email" placeholder="owner@gmail.com" class="cd-input font-mono" @keydown="onAdvEnter" />
        </label>
      </div>

      <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
        <div class="flex flex-wrap items-center gap-3">
          <span class="text-xs text-[var(--cd-text-secondary)]">申请只使用当前账号，遇配额限制时停止。</span>
          <button type="button" class="cd-btn cd-btn-sm" @click="rcloneFileInputRef?.click()">
            <Upload class="h-3 w-3" />
            <span>上传 rclone.conf</span>
          </button>
          <input ref="rcloneFileInputRef" type="file" accept=".conf,.txt,*" class="hidden" @change="handleRcloneFileChange" />
        </div>
        <button type="button" class="cd-btn cd-btn-primary" :disabled="savingAdvanced" @click="handleSaveAdvanced">
          <Save class="h-3.5 w-3.5" />
          <span>{{ savingAdvanced ? '保存中...' : '保存配置' }}</span>
        </button>
      </div>
    </details>
  </div>
</template>
