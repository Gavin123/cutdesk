<script setup lang="ts">
import {
  ArrowUpCircle, CheckCircle2, Cpu, Download, ExternalLink, FolderInput,
  HardDrive, Monitor, Moon, Palette, RefreshCw, ShieldCheck, Sun,
} from 'lucide-vue-next';
import { computed, onMounted, ref, watch } from 'vue';
import type {
  DesktopRuntimeInfo, DesktopUpdateCheckResult, DiagnosticsExportResult, StorageMigrationResult,
} from '../../api/desktop-bridge.js';
import { getCachedDesktopRuntime, getDesktopBridge, initDesktopBridgeIfAvailable } from '../../api/desktop-bridge.js';
import { apiRequest } from '../../api/http.js';
import { useJobsStore } from '../../stores/jobs.store.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { useProvidersStore } from '../../stores/providers.store.js';
import { useSystemStore, type ThemePreference } from '../../stores/system.store.js';

type FfmpegSource = 'env' | 'data_dir' | 'path' | 'missing';

interface RuntimeStatusPayload {
  version: string; platform: string; arch: string; nodeVersion: string;
  dataDir: string; binDir?: string; dbPath: string; sqliteJournalMode: string; activeJobCount: number;
  ffmpeg: {
    available: boolean; ffmpegPath: string; ffprobePath: string; version: string | null;
    selectedVideoEncoder: string; availableLgplEncoders: string[]; source: FfmpegSource;
  };
  optionalTools?: {
    ytDlp: { available: boolean; version: string | null };
  };
}

const FFMPEG_SOURCE_LABEL: Record<FfmpegSource, string> = {
  env: '环境变量（CUTDESK_FFMPEG_PATH）', data_dir: '数据目录内置', path: '系统 PATH', missing: '未检测到可用 FFmpeg',
};
const THEME_OPTIONS: ReadonlyArray<{ value: ThemePreference; label: string; hint: string }> = [
  { value: 'dark', label: '暗色影院', hint: 'Obsidian Cinema 深色 NLE 调色环境' },
  { value: 'light', label: '亮色编辑', hint: 'Editorial Light 高对比日间剧本与配置视图' },
  { value: 'system', label: '跟随系统', hint: '随操作系统明暗模式自动切换' },
];
const DOCKER_SNIPPET = `CUTDESK_DATA_DIR=/mnt/media-disk/cutdesk-data pnpm --filter @cutdesk/server start\ndocker run -v /mnt/media-disk/cutdesk:/data -e CUTDESK_DATA_DIR=/data cutdesk`;

const system = useSystemStore();
const providers = useProvidersStore();
const jobs = useJobsStore();
const projectGraph = useProjectGraphStore();
const desktopBridge = getDesktopBridge();
const desktopRuntime = ref<DesktopRuntimeInfo | null>(getCachedDesktopRuntime());
const runtimeStatus = ref<RuntimeStatusPayload | null>(null);
watch(
  () => system.runtimeEnv,
  (next) => {
    if (next) runtimeStatus.value = next;
  },
  { immediate: true },
);
const loadingStatus = ref(false);
const pendingTargetDir = ref<string | null>(null);
const migrating = ref(false);
const migrationResult = ref<StorageMigrationResult | null>(null);
const exportingDiagnostics = ref(false);
const lastExportResult = ref<DiagnosticsExportResult | null>(null);
const checkingUpdate = ref(false);
const updateResult = ref<DesktopUpdateCheckResult | null>(null);

const isDesktopMode = computed(() => desktopBridge !== null);
const currentDataDir = computed(() => runtimeStatus.value?.dataDir ?? desktopRuntime.value?.dataDir ?? '-');
const currentVersion = computed(() => desktopRuntime.value?.version ?? runtimeStatus.value?.version ?? '-');

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function handleSwitchTheme(mode: ThemePreference): void {
  system.setThemeMode(mode);
  system.pushToast(`已切换外观主题：${THEME_OPTIONS.find((item) => item.value === mode)?.label ?? mode}`, 'info', 1800);
}

async function loadRuntimeStatus(showToast = false): Promise<void> {
  loadingStatus.value = true;
  try {
    const res = await system.fetchRuntimeEnv(showToast);
    if (!res) throw new Error('读取运行环境状态失败');
    runtimeStatus.value = res;
    if (showToast) system.pushToast('已重新探测运行环境与 LGPL FFmpeg 状态', 'success', 2000);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '读取运行环境状态失败', 'error', 3200);
  } finally {
    loadingStatus.value = false;
  }
}

async function handleSelectMigrationDir(): Promise<void> {
  if (!desktopBridge) return;
  try {
    const selected = await desktopBridge.selectDirectory();
    if (selected) pendingTargetDir.value = selected;
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '打开目录选择器失败', 'error', 3000);
  }
}

async function handleConfirmMigration(): Promise<void> {
  if (!desktopBridge || !pendingTargetDir.value) return;
  migrating.value = true;
  try {
    const res = await desktopBridge.migrateStorage(pendingTargetDir.value);
    migrationResult.value = res;
    if (!res.ok) { system.pushToast(res.error ?? '存储目录迁移失败', 'error', 4000); return; }
    pendingTargetDir.value = null;
    desktopRuntime.value = await initDesktopBridgeIfAvailable();
    await Promise.all([
      loadRuntimeStatus(false), system.fetchHealth(), providers.loadAll(), jobs.fetchJobs(),
      projectGraph.project ? projectGraph.refreshCurrent() : Promise.resolve(),
    ]);
    system.pushToast(`已无损迁移 ${res.migratedFiles} 个文件（${formatBytes(res.verifiedBytes)}）`, 'success', 3500);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '跨磁盘迁移失败', 'error', 3500);
  } finally {
    migrating.value = false;
  }
}

async function handleExportDiagnostics(): Promise<void> {
  exportingDiagnostics.value = true;
  try {
    if (desktopBridge) {
      const res = await desktopBridge.exportDiagnostics();
      lastExportResult.value = res;
      if (res.canceled) system.pushToast('已取消诊断包导出', 'info', 1800);
      else if (!res.ok) system.pushToast(res.error ?? '导出诊断包失败', 'error', 3500);
      else system.pushToast(`诊断包已导出至 ${res.filePath ?? '本地磁盘'}`, 'success', 3200);
      return;
    }
    const bundle = await apiRequest<Record<string, unknown>>('/api/v1/system/diagnostics-bundle');
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json;charset=utf-8' });
    const filename = `cutdesk-diagnostics-${new Date().toISOString().slice(0, 10)}.json`;
    const objectUrl = URL.createObjectURL(blob);
    try {
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    } finally {
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    }
    lastExportResult.value = { ok: true, filePath: filename, sizeBytes: blob.size };
    system.pushToast(`已下载脱敏诊断包 ${filename}`, 'success', 2600);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '导出脱敏诊断包失败', 'error', 3500);
  } finally {
    exportingDiagnostics.value = false;
  }
}

async function handleCheckUpdates(): Promise<void> {
  if (!desktopBridge) return;
  checkingUpdate.value = true;
  try {
    const res = await desktopBridge.checkForUpdates();
    updateResult.value = res;
    if (!res.ok) system.pushToast(res.message || '检查更新失败', 'error', 3200);
    else if (res.hasUpdate) system.pushToast(`发现新版本 ${res.latestVersion ?? ''}`, 'success', 3000);
    else system.pushToast(res.message || '当前已是最新版本', 'info', 2400);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '检查更新请求失败', 'error', 3200);
  } finally {
    checkingUpdate.value = false;
  }
}

async function handleOpenExternalUrl(url: string): Promise<void> {
  if (!desktopBridge) return;
  try {
    if (!(await desktopBridge.openExternalUrl(url))) system.pushToast('未能调起默认浏览器打开链接', 'warn', 2600);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '打开外部链接失败', 'error', 3000);
  }
}

onMounted(() => void loadRuntimeStatus(false));
</script>

<template>
  <div class="space-y-4 text-xs">
    <section class="cd-card flex flex-wrap items-center justify-between gap-3 p-4">
      <div class="space-y-0.5">
        <div class="flex items-center gap-2">
          <Palette class="h-4 w-4 text-[var(--cd-accent-text)]" />
          <h3 class="text-sm font-semibold text-[var(--cd-text-primary)]">外观主题</h3>
        </div>
        <p class="text-[11.5px] text-[var(--cd-text-secondary)]">{{ THEME_OPTIONS.find((item) => item.value === system.themeMode)?.hint }}</p>
      </div>
      <div class="cd-seg">
        <button v-for="opt in THEME_OPTIONS" :key="opt.value" type="button" class="cd-seg-btn" :class="system.themeMode === opt.value ? 'cd-seg-btn-active' : ''" @click="handleSwitchTheme(opt.value)">
          <Moon v-if="opt.value === 'dark'" class="h-3.5 w-3.5" />
          <Sun v-else-if="opt.value === 'light'" class="h-3.5 w-3.5" />
          <Monitor v-else class="h-3.5 w-3.5" />
          <span>{{ opt.label }}</span>
        </button>
      </div>
    </section>

    <section class="cd-card p-4">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-2">
          <Cpu class="h-4 w-4 text-[var(--cd-accent-text)]" />
          <h3 class="text-sm font-semibold text-[var(--cd-text-primary)]">运行环境与 LGPL FFmpeg 状态</h3>
          <span :class="isDesktopMode ? 'cd-pill cd-pill-accent' : 'cd-pill'">{{ isDesktopMode ? 'Electron 桌面端' : 'Web 服务模式' }}</span>
        </div>
        <button type="button" class="cd-btn cd-btn-sm" :disabled="loadingStatus" @click="loadRuntimeStatus(true)">
          <RefreshCw class="h-3.5 w-3.5" :class="loadingStatus ? 'animate-spin' : ''" />
          <span>{{ loadingStatus ? '探测中...' : '重新探测' }}</span>
        </button>
      </div>

      <div v-if="!runtimeStatus && loadingStatus" class="py-5 text-center text-[var(--cd-text-muted)]">正在读取运行环境与编码器信息...</div>
      <div v-else-if="runtimeStatus" class="mt-3 grid gap-3 md:grid-cols-2">
        <div class="space-y-2 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] p-3">
          <div class="flex items-center justify-between gap-2">
            <span class="text-[var(--cd-text-muted)]">平台与运行时</span>
            <span class="font-mono text-[11px]">v{{ runtimeStatus.version }} · {{ runtimeStatus.platform }}/{{ runtimeStatus.arch }} · {{ runtimeStatus.nodeVersion }}</span>
          </div>
          <div class="flex items-center justify-between gap-2">
            <span class="text-[var(--cd-text-muted)]">SQLite 日志模式</span>
            <span :class="runtimeStatus.sqliteJournalMode.toLowerCase() === 'wal' ? 'cd-pill cd-pill-ok font-mono uppercase' : 'cd-pill cd-pill-warn font-mono uppercase'">{{ runtimeStatus.sqliteJournalMode }}</span>
          </div>
          <div class="flex items-center justify-between gap-2">
            <span class="text-[var(--cd-text-muted)]">活跃后台任务</span>
            <span class="tabular-nums font-medium">{{ runtimeStatus.activeJobCount }} 个</span>
          </div>
          <div class="truncate text-[11px] text-[var(--cd-text-secondary)]" :title="runtimeStatus.dataDir">
            <span class="text-[var(--cd-text-muted)]">数据目录：</span>
            <code class="font-mono text-[var(--cd-accent-text)]">{{ runtimeStatus.dataDir }}</code>
          </div>
        </div>

        <div class="space-y-2 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] p-3">
          <div class="flex items-center justify-between gap-2">
            <span class="text-[var(--cd-text-muted)]">FFmpeg 检测来源</span>
            <span :class="runtimeStatus.ffmpeg.available ? 'font-medium text-[var(--cd-ok)]' : 'font-medium text-[var(--cd-warn)]'">{{ FFMPEG_SOURCE_LABEL[runtimeStatus.ffmpeg.source] }}</span>
          </div>
          <div class="flex items-center justify-between gap-2">
            <span class="text-[var(--cd-text-muted)]">选定 LGPL 编码器</span>
            <code class="cd-pill cd-pill-accent font-mono">{{ runtimeStatus.ffmpeg.selectedVideoEncoder }}</code>
          </div>
          <div class="flex flex-wrap items-center gap-1">
            <span class="text-[var(--cd-text-muted)]">可用编码器：</span>
            <span v-for="enc in runtimeStatus.ffmpeg.availableLgplEncoders" :key="enc" class="cd-pill font-mono text-[10px]">{{ enc }}</span>
            <span v-if="runtimeStatus.ffmpeg.availableLgplEncoders.length === 0" class="text-[var(--cd-text-muted)]">无</span>
          </div>
          <div v-if="runtimeStatus.ffmpeg.version" class="truncate font-mono text-[10.5px] text-[var(--cd-text-muted)]">{{ runtimeStatus.ffmpeg.version }} · {{ runtimeStatus.ffmpeg.ffmpegPath }}</div>
          <div v-if="runtimeStatus.optionalTools" class="flex items-center justify-between gap-2 border-t border-[var(--cd-border)]/60 pt-1.5">
            <span class="text-[var(--cd-text-muted)]">可选 yt-dlp（网页视频链接拉片）</span>
            <span :class="runtimeStatus.optionalTools.ytDlp.available ? 'font-medium text-[var(--cd-ok)]' : 'text-[var(--cd-text-muted)]'">
              {{ runtimeStatus.optionalTools.ytDlp.available ? `已就绪${runtimeStatus.optionalTools.ytDlp.version ? ` (${runtimeStatus.optionalTools.ytDlp.version})` : ''}` : '未安装（可选）' }}
            </span>
          </div>
          <div v-if="!runtimeStatus.ffmpeg.available" class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--cd-warn)]/40 bg-[var(--cd-warn-bg)] px-2.5 py-2 text-[11.5px]">
            <span class="text-[var(--cd-warn)]">缺少 FFmpeg 将导致导出、抽帧与配音控时不可用</span>
            <button type="button" class="cd-btn cd-btn-sm cd-btn-primary !h-6 !px-2 !text-[11px]" @click="system.openDepsGuideModal()">查看安装指引</button>
          </div>
        </div>
      </div>
    </section>

    <section class="cd-card p-4">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <HardDrive class="h-4 w-4 text-[var(--cd-warn)]" />
          <h3 class="text-sm font-semibold text-[var(--cd-text-primary)]">跨磁盘无损存储迁移</h3>
        </div>
        <button v-if="isDesktopMode" type="button" class="cd-btn cd-btn-sm" :disabled="migrating" @click="handleSelectMigrationDir">
          <FolderInput class="h-3.5 w-3.5" />
          <span>选择目标目录</span>
        </button>
      </div>
      <template v-if="isDesktopMode">
        <p class="mt-1.5 text-[11.5px] text-[var(--cd-text-secondary)]">当前数据目录：<code class="font-mono text-[var(--cd-accent-text)]">{{ currentDataDir }}</code>。迁移自动停写并逐文件 SHA256 校验。</p>
        <div v-if="pendingTargetDir" class="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--cd-warn)]/40 bg-[var(--cd-warn-bg)] p-3">
          <div class="min-w-0 flex-1 text-[11.5px]"><span class="font-medium text-[var(--cd-warn)]">确认迁移目标：</span><code class="break-all font-mono">{{ pendingTargetDir }}</code></div>
          <div class="flex items-center gap-1.5">
            <button type="button" class="cd-btn cd-btn-sm cd-btn-ghost" :disabled="migrating" @click="pendingTargetDir = null">取消</button>
            <button type="button" class="cd-btn cd-btn-sm cd-btn-primary" :disabled="migrating" @click="handleConfirmMigration">{{ migrating ? '校验迁移中...' : '确认迁移并重启' }}</button>
          </div>
        </div>
        <div v-if="migrationResult?.ok" class="mt-3 flex items-center gap-2 rounded-xl border border-[var(--cd-ok)]/35 bg-[var(--cd-ok-bg)] px-3 py-2 text-[11.5px] text-[var(--cd-ok)]">
          <CheckCircle2 class="h-3.5 w-3.5 shrink-0" />
          <span>迁移完成：{{ migrationResult.migratedFiles }} 个文件（{{ formatBytes(migrationResult.verifiedBytes) }}）</span>
        </div>
      </template>
      <template v-else>
        <p class="mt-1.5 text-[11.5px] text-[var(--cd-text-secondary)]">Web / Docker 模式可通过 <code class="font-mono text-[var(--cd-accent-text)]">CUTDESK_DATA_DIR</code> 指定数据盘卷：</p>
        <pre class="mt-2 overflow-x-auto rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-input)] p-3 font-mono text-[11px]">{{ DOCKER_SNIPPET }}</pre>
      </template>
    </section>

    <div class="grid gap-4 md:grid-cols-2">
      <section class="cd-card p-4">
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-2"><ShieldCheck class="h-4 w-4 text-[var(--cd-ok)]" /><h3 class="text-sm font-semibold">一键导出脱敏诊断包</h3></div>
          <button type="button" class="cd-btn cd-btn-sm cd-btn-primary" :disabled="exportingDiagnostics" @click="handleExportDiagnostics">
            <Download class="h-3.5 w-3.5" />
            <span>{{ exportingDiagnostics ? '生成中...' : '导出诊断 JSON' }}</span>
          </button>
        </div>
        <p class="mt-2 text-[11.5px] text-[var(--cd-text-secondary)]">零 API Key、零剧本、零素材，仅含脱敏日志、环境与协议摘要。</p>
        <div v-if="lastExportResult?.ok && !lastExportResult.canceled" class="mt-2.5 truncate rounded-lg border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-2.5 py-1.5 font-mono text-[10.5px] text-[var(--cd-text-secondary)]">
          最近导出：{{ lastExportResult.filePath }}<span v-if="lastExportResult.sizeBytes !== undefined">（{{ formatBytes(lastExportResult.sizeBytes) }}）</span>
        </div>
      </section>

      <section class="cd-card p-4">
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-2"><ArrowUpCircle class="h-4 w-4 text-[var(--cd-accent-text)]" /><h3 class="text-sm font-semibold">版本检查与开源社区</h3></div>
          <button v-if="isDesktopMode" type="button" class="cd-btn cd-btn-sm" :disabled="checkingUpdate" @click="handleCheckUpdates">
            <RefreshCw class="h-3.5 w-3.5" :class="checkingUpdate ? 'animate-spin' : ''" />
            <span>{{ checkingUpdate ? '检查中...' : '检查最新版本' }}</span>
          </button>
        </div>
        <p class="mt-2 text-[11.5px] text-[var(--cd-text-secondary)]">当前版本 <code class="font-mono text-[var(--cd-accent-text)]">v{{ currentVersion }}</code> · Apache-2.0 开源协议 · 桌面端与自托管双模运行。</p>
        <div v-if="updateResult" class="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-2.5 py-1.5 text-[11.5px]">
          <span :class="updateResult.hasUpdate ? 'font-medium text-[var(--cd-ok)]' : 'text-[var(--cd-text-secondary)]'">{{ updateResult.message }}</span>
          <button v-if="updateResult.hasUpdate && updateResult.releaseUrl" type="button" class="cd-btn cd-btn-sm cd-btn-primary" @click="handleOpenExternalUrl(updateResult.releaseUrl)">
            <span>前往 Release 页</span>
            <ExternalLink class="h-3 w-3" />
          </button>
        </div>
      </section>
    </div>
  </div>
</template>
