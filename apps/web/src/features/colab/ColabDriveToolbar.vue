<script setup lang="ts">
import { CloudDownload, ExternalLink, Flame, FolderPlus, HardDrive, Layers, RefreshCw } from 'lucide-vue-next';
import { computed, ref } from 'vue';
import { useColabStore, type ColabQuickCombo } from '../../stores/colab.store.js';
import { useProvidersStore } from '../../stores/providers.store.js';
import { useSystemStore } from '../../stores/system.store.js';

const props = defineProps<{
  selectedModes: string[];
  compact: boolean;
}>();

const emit = defineEmits<{
  (e: 'apply-combo', combo: ColabQuickCombo): void;
}>();

const colab = useColabStore();
const providers = useProvidersStore();
const system = useSystemStore();
const savingAutoCache = ref(false);

const modelMap = computed(() => new Map((colab.catalog?.models ?? []).map((m) => [m.id, m])));

/** 仅展示全部所需模型均已存在于当前目录的快捷多模型同热组合 */
const availableCombos = computed(() =>
  (colab.catalog?.quickCombos ?? []).filter(
    (combo) => combo.modes.length > 0 && combo.modes.every((id) => modelMap.value.has(id)),
  ),
);

function isComboActive(combo: ColabQuickCombo): boolean {
  return (
    props.selectedModes.length === combo.modes.length &&
    combo.modes.every((id, idx) => props.selectedModes[idx] === id)
  );
}

function comboTooltip(combo: ColabQuickCombo): string {
  const names = combo.modes.map((id) => modelMap.value.get(id)?.name ?? id).join(' + ');
  return `${combo.description}\n包含模型：${names}`;
}

async function handleInitDriveLayout(): Promise<void> {
  try {
    const res = await colab.initDriveLayout();
    const createdN = res.createdPaths.length;
    const reusedN = res.reusedPaths.length;
    system.pushToast(
      createdN > 0
        ? `Google Drive 标准目录初始化完成：新建 ${createdN} 项，复用 ${reusedN} 项`
        : `Google Drive 标准目录已就绪（全部 ${reusedN} 项均已存在，零重复创建）`,
      'success',
      4200,
    );
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '初始化 Google Drive 目录失败', 'error', 4200);
  }
}

async function handleToggleAutoCacheHf(evt: Event): Promise<void> {
  const checked = (evt.target as HTMLInputElement).checked;
  savingAutoCache.value = true;
  try {
    await colab.saveConfig({ autoCacheHfToDrive: checked });
    system.pushToast(
      checked ? '已开启：从 HuggingFace 拉取的模型将自动回存至 Google Drive' : '已关闭：HuggingFace 模型仅保存在本次云端临时盘',
      'info',
      3000,
    );
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '保存回存策略失败', 'error', 3600);
  } finally {
    savingAutoCache.value = false;
  }
}

async function handleSyncDrive(): Promise<void> {
  try {
    const res = await colab.syncDriveWorkflows();
    await providers.loadAll();
    const removedPart = res.removedFiles.length > 0 ? `，清理 ${res.removedFiles.length} 个旧文件` : '';
    system.pushToast(
      `Drive 同步完成：拉取 ${res.syncedFiles.length} 个 JSON（识别 ${res.customDriveCount} 套 Drive 模型${removedPart}）`,
      'success',
      3800,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : '同步 Drive 自定义模型失败';
    const hint = msg.includes('未找到') ? `${msg}（可点击「初始化目录」一键建齐）` : msg;
    system.pushToast(hint, 'error', 4600);
  }
}

async function handleScanDrive(): Promise<void> {
  try {
    const scan = await colab.scanDriveModels();
    system.pushToast(`Drive 权重扫描完成：共发现 ${scan.totalFiles} 个权重文件`, 'success', 3400);
  } catch (err) {
    const msg = err instanceof Error ? err.message : '扫描 Drive 模型权重失败';
    const hint = msg.includes('未找到') ? `${msg}（可点击「初始化目录」一键建齐）` : msg;
    system.pushToast(hint, 'error', 4600);
  }
}
</script>

<template>
  <div class="space-y-2.5">
    <!-- Drive 直连初始化、同步与权重扫描操作栏 -->
    <div v-if="!compact" class="space-y-2 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-3.5 py-2.5">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-2 text-[12.5px] text-[var(--cd-text-secondary)]">
          <HardDrive class="h-4 w-4 shrink-0 text-[var(--cd-accent-text)]" />
          <span class="font-medium text-[var(--cd-text-primary)]">Google Drive</span>
          <span v-if="colab.config?.rcloneRemoteDir" class="cd-pill font-mono text-[11.5px]">
            {{ colab.config.rcloneRemoteDir }}
          </span>
          <span v-if="colab.lastDriveSync" class="cd-pill cd-pill-ok text-[11.5px]">
            已同步 {{ colab.lastDriveSync.customDriveCount }} 套 Drive 模型
          </span>
          <span v-if="colab.driveModelScan" class="cd-pill cd-pill-accent tabular-nums text-[11.5px]">
            已扫描 {{ colab.driveModelScan.totalFiles }} 个权重
          </span>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <button
            type="button"
            class="cd-btn cd-btn-sm"
            :disabled="colab.initializingDrive"
            title="一键幂等建齐 CutDesk/ComfyUI 全套标准目录（models 8 类 + workflows/custom + cache + 说明文档）"
            @click="handleInitDriveLayout"
          >
            <RefreshCw v-if="colab.initializingDrive" class="h-3.5 w-3.5 animate-spin text-[var(--cd-warn)]" />
            <FolderPlus v-else class="h-3.5 w-3.5 text-[var(--cd-warn)]" />
            <span>{{ colab.initializingDrive ? '初始化中...' : '初始化目录' }}</span>
          </button>
          <button
            type="button"
            class="cd-btn cd-btn-sm"
            :disabled="colab.syncingDrive"
            title="直连 Google Drive API 同步远端 workflows/custom 自定义模型"
            @click="handleSyncDrive"
          >
            <CloudDownload v-if="!colab.syncingDrive" class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" />
            <RefreshCw v-else class="h-3.5 w-3.5 animate-spin text-[var(--cd-accent-text)]" />
            <span>{{ colab.syncingDrive ? '同步 Drive 中...' : '同步工作流' }}</span>
          </button>
          <button
            type="button"
            class="cd-btn cd-btn-sm"
            :disabled="colab.scanningDriveModels"
            title="扫描 Google Drive models 权重目录并校验各模型依赖就绪度"
            @click="handleScanDrive"
          >
            <RefreshCw v-if="colab.scanningDriveModels" class="h-3.5 w-3.5 animate-spin text-[var(--cd-ok)]" />
            <HardDrive v-else class="h-3.5 w-3.5 text-[var(--cd-ok)]" />
            <span>{{ colab.scanningDriveModels ? '扫描权重中...' : '扫描权重' }}</span>
          </button>
        </div>
      </div>

      <!-- 新用户一键回存加速开关与直达 Drive 文件夹外链 -->
      <div class="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--cd-border)]/70 pt-2 text-[12px]">
        <label class="inline-flex cursor-pointer items-center gap-2 text-[var(--cd-text-secondary)]">
          <input
            type="checkbox"
            class="h-3.5 w-3.5 rounded accent-[var(--cd-accent)]"
            :checked="Boolean(colab.config?.autoCacheHfToDrive)"
            :disabled="savingAutoCache"
            @change="handleToggleAutoCacheHf"
          />
          <span>HF 公开模型拉取后自动回存至 Google Drive（下次开机极速同步）</span>
        </label>

        <div v-if="colab.driveLayoutInit" class="flex flex-wrap items-center gap-2">
          <a
            :href="colab.driveLayoutInit.modelsFolderUrl"
            target="_blank"
            rel="noopener noreferrer"
            class="inline-flex items-center gap-1 rounded-lg border border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--cd-accent-text)] transition hover:brightness-110"
          >
            <span>打开模型目录</span><ExternalLink class="h-3 w-3" />
          </a>
          <a
            :href="colab.driveLayoutInit.workflowsFolderUrl"
            target="_blank"
            rel="noopener noreferrer"
            class="inline-flex items-center gap-1 rounded-lg border border-[var(--cd-border)] bg-[var(--cd-bg-card)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--cd-text-secondary)] transition hover:text-[var(--cd-text-primary)]"
          >
            <span>打开工作流目录</span><ExternalLink class="h-3 w-3" />
          </a>
        </div>
      </div>
    </div>

    <!-- 快捷多模型同热组合一键条 -->
    <div
      v-if="availableCombos.length > 0"
      class="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-card)] px-3.5 py-2.5"
    >
      <span class="flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--cd-text-secondary)]">
        <Layers class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" />
        <span>快捷组合</span>
      </span>
      <button
        v-for="combo in availableCombos"
        :key="combo.id"
        type="button"
        class="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[12.5px] transition"
        :class="
          isComboActive(combo)
            ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] font-semibold text-[var(--cd-text-primary)]'
            : 'border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] text-[var(--cd-text-secondary)] hover:border-[var(--cd-border-strong)] hover:text-[var(--cd-text-primary)]'
        "
        :title="comboTooltip(combo)"
        @click="emit('apply-combo', combo)"
      >
        <Flame v-if="combo.adultLevel === 'nsfw'" class="h-3.5 w-3.5 shrink-0 text-rose-400" />
        <span>{{ combo.name }}</span>
        <span
          v-if="combo.badge"
          class="combo-badge"
          :class="
            combo.adultLevel === 'nsfw'
              ? 'combo-badge-nsfw'
              : combo.adultLevel === 'capable'
                ? 'combo-badge-capable'
                : 'combo-badge-general'
          "
        >
          {{ combo.badge }}
        </span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.combo-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.35;
  border: 1px solid transparent;
}
.combo-badge-nsfw { border-color: rgba(244, 63, 94, 0.45); background: rgba(244, 63, 94, 0.16); color: #fda4af; }
.combo-badge-capable { border-color: rgba(168, 85, 247, 0.45); background: rgba(168, 85, 247, 0.16); color: #d8b4fe; }
.combo-badge-general { border-color: var(--cd-border); background: var(--cd-bg-surface); color: var(--cd-text-muted); }
:global([data-theme='light']) .combo-badge-nsfw { color: #be123c; background: rgba(225, 29, 72, 0.11); }
:global([data-theme='light']) .combo-badge-capable { color: #7e22ce; background: rgba(147, 51, 234, 0.11); }
</style>
