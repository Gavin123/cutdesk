<script setup lang="ts">
import {
  AlertTriangle, Check, CheckCircle2, Copy, ExternalLink, FolderOpen, RefreshCw, Terminal, X,
} from 'lucide-vue-next';
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { getDesktopBridge } from '../../api/desktop-bridge.js';
import { useSystemStore } from '../../stores/system.store.js';

type TargetOs = 'darwin' | 'win32' | 'linux';

interface OsGuideSpec {
  id: TargetOs;
  label: string;
  ffmpegCmd: string;
  ffmpegAltCmd?: string;
  ffmpegDownloadLabel: string;
  ffmpegDownloadUrl: string;
  ffmpegBinNote: string;
  ytDlpCmd: string;
}

const OS_GUIDES: Record<TargetOs, OsGuideSpec> = {
  darwin: {
    id: 'darwin',
    label: 'macOS',
    ffmpegCmd: 'brew install ffmpeg',
    ffmpegDownloadLabel: 'evermeet.cx 官方静态版（macOS）',
    ffmpegDownloadUrl: 'https://evermeet.cx/ffmpeg/',
    ffmpegBinNote: '下载 ffmpeg 与 ffprobe 解压后直接放进下方 bin 目录即可，无需配置 PATH。',
    ytDlpCmd: 'brew install yt-dlp',
  },
  win32: {
    id: 'win32',
    label: 'Windows',
    ffmpegCmd: 'winget install Gyan.FFmpeg',
    ffmpegAltCmd: 'choco install ffmpeg',
    ffmpegDownloadLabel: 'gyan.dev 官方构建版（Windows）',
    ffmpegDownloadUrl: 'https://www.gyan.dev/ffmpeg/builds/',
    ffmpegBinNote: '下载 essentials zip，把 bin/ 里的 ffmpeg.exe 与 ffprobe.exe 放进下方 bin 目录即可。',
    ytDlpCmd: 'winget install yt-dlp.yt-dlp',
  },
  linux: {
    id: 'linux',
    label: 'Linux',
    ffmpegCmd: 'sudo apt update && sudo apt install -y ffmpeg',
    ffmpegDownloadLabel: 'FFmpeg 官方下载页',
    ffmpegDownloadUrl: 'https://ffmpeg.org/download.html',
    ffmpegBinNote: '或将静态构建版 ffmpeg 与 ffprobe 放进下方 bin 目录并赋予可执行权限（chmod +x）。',
    ytDlpCmd: 'pipx install yt-dlp',
  },
};

const AFFECTED_FEATURES = [
  'MP4 硬件加速成片合成导出',
  '分镜「尾帧抽帧接首帧」接戏',
  '角色配音保音高精准控时',
  '爆款拉片自动切点与关键帧抽帧',
  '本地零密钥演练视频片段生成',
] as const;

const system = useSystemStore();
const desktopBridge = getDesktopBridge();

function detectDefaultOs(): TargetOs {
  const p = system.runtimeEnv?.platform;
  if (p === 'darwin' || p === 'win32' || p === 'linux') return p;
  if (typeof navigator !== 'undefined' && /mac/i.test(navigator.platform)) return 'darwin';
  if (typeof navigator !== 'undefined' && /win/i.test(navigator.platform)) return 'win32';
  return 'linux';
}

const activeOs = ref<TargetOs>(detectDefaultOs());
const copiedKey = ref<string | null>(null);
let copiedTimer: number | null = null;

const guide = computed(() => OS_GUIDES[activeOs.value]);
const ffmpegReady = computed(() => Boolean(system.runtimeEnv?.ffmpeg.available));
const ytDlpReady = computed(() => Boolean(system.runtimeEnv?.optionalTools?.ytDlp.available));
const resolvedBinDir = computed(() => {
  if (system.runtimeEnv?.binDir) return system.runtimeEnv.binDir;
  if (!system.runtimeEnv?.dataDir) return '<数据目录>/bin';
  const sep = activeOs.value === 'win32' ? '\\' : '/';
  return `${system.runtimeEnv.dataDir.replace(/[\\/]+$/, '')}${sep}bin`;
});

async function copyText(key: string, text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    copiedKey.value = key;
    if (copiedTimer !== null) window.clearTimeout(copiedTimer);
    copiedTimer = window.setTimeout(() => {
      copiedKey.value = null;
    }, 1800);
    system.pushToast('已复制到剪贴板', 'success', 1600);
  } catch {
    system.pushToast('复制失败，请手动选中命令复制', 'warn', 2200);
  }
}

async function openExternal(url: string): Promise<void> {
  if (desktopBridge) {
    await desktopBridge.openExternalUrl(url);
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

async function handleOpenBinDir(): Promise<void> {
  if (!desktopBridge?.openBinDir) return;
  const opened = await desktopBridge.openBinDir();
  if (!opened) {
    system.pushToast('未能打开 bin 目录，请手动复制路径前往', 'warn', 2600);
  }
}

async function handleReprobe(): Promise<void> {
  const next = await system.fetchRuntimeEnv(true);
  if (!next) {
    system.pushToast('重新检测环境失败，请检查本地服务是否在线', 'error', 2800);
    return;
  }
  if (next.ffmpeg.available) {
    system.pushToast(
      `检测通过！已启用 FFmpeg（编码器：${next.ffmpeg.selectedVideoEncoder}）`,
      'success',
      3200,
    );
  } else {
    system.pushToast('仍未检测到 FFmpeg：若刚通过命令行安装，请确认终端可运行 ffmpeg -version 后再试，或直接放入 bin 目录', 'warn', 4200);
  }
}

function handleKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape') system.closeDepsGuideModal();
}

onMounted(() => {
  if (!system.runtimeEnv) void system.fetchRuntimeEnv(false);
  window.addEventListener('keydown', handleKeydown);
});
onUnmounted(() => {
  window.removeEventListener('keydown', handleKeydown);
  if (copiedTimer !== null) window.clearTimeout(copiedTimer);
});
</script>

<template>
  <div
    class="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-sm"
    @click.self="system.closeDepsGuideModal()"
  >
    <div class="cd-card flex max-h-[88vh] w-full max-w-[680px] flex-col overflow-hidden border border-[var(--cd-border-strong)] shadow-[var(--cd-shadow-panel)]">
      <!-- 顶部标题栏 -->
      <div class="flex items-center justify-between gap-3 border-b border-[var(--cd-border)] px-5 py-3.5">
        <div class="flex items-center gap-2.5">
          <div class="flex h-8 w-8 items-center justify-center rounded-xl border border-[var(--cd-warn)]/35 bg-[var(--cd-warn-bg)] text-[var(--cd-warn)]">
            <Terminal class="h-4 w-4" />
          </div>
          <div>
            <h3 class="text-[15px] font-semibold text-[var(--cd-text-primary)]">外部多媒体依赖检查与安装指引</h3>
            <p class="text-[11.5px] text-[var(--cd-text-secondary)]">CutDesk 已内置数据库与图片引擎；仅需安装 FFmpeg 即可解锁完整音视频能力</p>
          </div>
        </div>
        <button type="button" class="rounded-lg p-1.5 text-[var(--cd-text-muted)] transition hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]" @click="system.closeDepsGuideModal()">
          <X class="h-4 w-4" />
        </button>
      </div>

      <!-- 主体滚动区 -->
      <div class="flex-1 space-y-4 overflow-y-auto px-5 py-4 text-[12.5px]">
        <!-- 系统平台切换 -->
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="text-[12px] text-[var(--cd-text-secondary)]">选择你的操作系统（已自动识别）：</span>
          <div class="cd-seg">
            <button
              v-for="tab in (['darwin', 'win32', 'linux'] as const)"
              :key="tab"
              type="button"
              class="cd-seg-btn !px-3 !py-1 !text-[12px]"
              :class="activeOs === tab ? 'cd-seg-btn-active' : ''"
              @click="activeOs = tab"
            >
              {{ OS_GUIDES[tab].label }}
            </button>
          </div>
        </div>

        <!-- 1. 核心依赖：FFmpeg -->
        <section class="space-y-3 rounded-2xl border p-4" :class="ffmpegReady ? 'border-[var(--cd-ok)]/35 bg-[var(--cd-ok-bg)]/35' : 'border-[var(--cd-warn)]/40 bg-[var(--cd-bg-elevated)]'">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <CheckCircle2 v-if="ffmpegReady" class="h-4 w-4 text-[var(--cd-ok)]" />
              <AlertTriangle v-else class="h-4 w-4 text-[var(--cd-warn)]" />
              <span class="text-[13.5px] font-semibold text-[var(--cd-text-primary)]">1. FFmpeg（含 ffprobe）</span>
              <span class="cd-pill !text-[10.5px]" :class="ffmpegReady ? 'cd-pill-ok' : 'cd-pill-warn'">
                {{ ffmpegReady ? `已就绪 · ${system.runtimeEnv?.ffmpeg.selectedVideoEncoder}` : '必装 · 未检测到' }}
              </span>
            </div>
          </div>

          <div v-if="!ffmpegReady" class="flex flex-wrap gap-1.5">
            <span v-for="feat in AFFECTED_FEATURES" :key="feat" class="rounded-md border border-[var(--cd-border)] bg-[var(--cd-bg-card)] px-2 py-0.5 text-[11px] text-[var(--cd-text-secondary)]">
              {{ feat }}
            </span>
          </div>

          <!-- 方式一：终端一键安装 -->
          <div class="space-y-1.5">
            <div class="text-[11.5px] font-medium text-[var(--cd-text-secondary)]">方式一（推荐）：打开终端执行安装命令</div>
            <div class="flex items-center justify-between gap-2 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-canvas)] px-3 py-2 font-mono text-[12px] text-[var(--cd-text-primary)]">
              <code class="select-all overflow-x-auto">{{ guide.ffmpegCmd }}</code>
              <button type="button" class="cd-btn cd-btn-sm shrink-0" @click="copyText('ffmpeg-cmd', guide.ffmpegCmd)">
                <Check v-if="copiedKey === 'ffmpeg-cmd'" class="h-3.5 w-3.5 text-[var(--cd-ok)]" />
                <Copy v-else class="h-3.5 w-3.5" />
                <span>{{ copiedKey === 'ffmpeg-cmd' ? '已复制' : '复制' }}</span>
              </button>
            </div>
            <div v-if="guide.ffmpegAltCmd" class="flex items-center justify-between gap-2 rounded-xl border border-[var(--cd-border)]/70 bg-[var(--cd-bg-canvas)]/70 px-3 py-1.5 font-mono text-[11.5px] text-[var(--cd-text-secondary)]">
              <span>备用：<code class="select-all text-[var(--cd-text-primary)]">{{ guide.ffmpegAltCmd }}</code></span>
              <button type="button" class="cd-btn cd-btn-sm cd-btn-ghost !h-6 !px-2 text-[11px]" @click="copyText('ffmpeg-alt', guide.ffmpegAltCmd)">
                {{ copiedKey === 'ffmpeg-alt' ? '已复制' : '复制' }}
              </button>
            </div>
          </div>

          <!-- 方式二：免命令行放置到数据目录 bin/ -->
          <div class="space-y-1.5 border-t border-[var(--cd-border)]/70 pt-3">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="text-[11.5px] font-medium text-[var(--cd-text-secondary)]">方式二（免命令行）：直接放入 CutDesk 内置 bin 目录</span>
              <button type="button" class="inline-flex items-center gap-1 text-[11.5px] font-medium text-[var(--cd-accent-text)] hover:underline" @click="openExternal(guide.ffmpegDownloadUrl)">
                <span>{{ guide.ffmpegDownloadLabel }}</span>
                <ExternalLink class="h-3 w-3" />
              </button>
            </div>
            <p class="text-[11.5px] text-[var(--cd-text-muted)]">{{ guide.ffmpegBinNote }}</p>
            <div class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-canvas)] px-3 py-2 font-mono text-[11.5px] text-[var(--cd-accent-text)]">
              <code class="min-w-0 flex-1 break-all select-all">{{ resolvedBinDir }}</code>
              <div class="flex shrink-0 items-center gap-1.5">
                <button type="button" class="cd-btn cd-btn-sm" @click="copyText('bin-dir', resolvedBinDir)">
                  <Check v-if="copiedKey === 'bin-dir'" class="h-3.5 w-3.5 text-[var(--cd-ok)]" />
                  <Copy v-else class="h-3.5 w-3.5" />
                  <span>{{ copiedKey === 'bin-dir' ? '已复制' : '复制路径' }}</span>
                </button>
                <button v-if="desktopBridge?.openBinDir" type="button" class="cd-btn cd-btn-sm cd-btn-primary" @click="handleOpenBinDir">
                  <FolderOpen class="h-3.5 w-3.5" />
                  <span>打开目录</span>
                </button>
              </div>
            </div>
          </div>
        </section>

        <!-- 2. 按需可选依赖：yt-dlp 与 MCP 运行时 -->
        <section class="space-y-2.5 rounded-2xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] p-4">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <span class="text-[13px] font-semibold text-[var(--cd-text-primary)]">2. 可选扩展依赖：yt-dlp</span>
              <span class="cd-pill !text-[10.5px]" :class="ytDlpReady ? 'cd-pill-ok' : ''">
                {{ ytDlpReady ? `已就绪${system.runtimeEnv?.optionalTools?.ytDlp.version ? ` (${system.runtimeEnv.optionalTools.ytDlp.version})` : ''}` : '可选 · 未安装' }}
              </span>
            </div>
          </div>
          <p class="text-[11.5px] leading-relaxed text-[var(--cd-text-secondary)]">
            仅在「爆款拉片工坊」粘贴 B站 / YouTube / 抖音等网页链接导入参考视频时需要；本地拖拽 MP4 或直链视频<strong>无需安装</strong>。
          </p>
          <div class="flex items-center justify-between gap-2 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-canvas)] px-3 py-1.5 font-mono text-[12px] text-[var(--cd-text-primary)]">
            <code class="select-all">{{ guide.ytDlpCmd }}</code>
            <button type="button" class="cd-btn cd-btn-sm shrink-0" @click="copyText('ytdlp-cmd', guide.ytDlpCmd)">
              <Check v-if="copiedKey === 'ytdlp-cmd'" class="h-3.5 w-3.5 text-[var(--cd-ok)]" />
              <Copy v-else class="h-3.5 w-3.5" />
              <span>{{ copiedKey === 'ytdlp-cmd' ? '已复制' : '复制' }}</span>
            </button>
          </div>
          <p class="text-[11px] text-[var(--cd-text-muted)]">
            提示：CutDesk 内置零子进程 MCP 工具开箱即用；仅当你手动添加外部 Stdio MCP 服务时才需宿主机安装 <code>npx</code> 或 <code>uvx</code>。
          </p>
        </section>
      </div>

      <!-- 底部动作栏 -->
      <div class="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--cd-border)] px-5 py-3">
        <span class="text-[11.5px] text-[var(--cd-text-muted)]">
          安装完成后无需重启应用，点击右侧按钮立即生效（LGPL 合规优先硬件编码）。
        </span>
        <div class="flex items-center gap-2">
          <button type="button" class="cd-btn cd-btn-sm cd-btn-ghost" @click="system.closeDepsGuideModal()">稍后安装</button>
          <button type="button" class="cd-btn cd-btn-sm cd-btn-primary" :disabled="system.probingRuntimeEnv" @click="handleReprobe">
            <RefreshCw class="h-3.5 w-3.5" :class="system.probingRuntimeEnv ? 'animate-spin' : ''" />
            <span>{{ system.probingRuntimeEnv ? '检测中...' : '我已安装，重新检测' }}</span>
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
