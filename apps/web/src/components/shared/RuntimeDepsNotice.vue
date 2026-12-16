<script setup lang="ts">
import { AlertTriangle, RefreshCw, Terminal, X } from 'lucide-vue-next';
import { computed, defineAsyncComponent, onMounted } from 'vue';
import { useSystemStore } from '../../stores/system.store.js';

const RuntimeDepsGuideModal = defineAsyncComponent(() => import('./RuntimeDepsGuideModal.vue'));

const system = useSystemStore();

const showMissingFfmpegBanner = computed(
  () => Boolean(system.runtimeEnv && !system.runtimeEnv.ffmpeg.available && !system.ffmpegBannerDismissed),
);

async function handleQuickReprobe(): Promise<void> {
  const next = await system.fetchRuntimeEnv(true);
  if (next?.ffmpeg.available) {
    system.pushToast(`已检测到 FFmpeg（${next.ffmpeg.selectedVideoEncoder}），音视频功能已全部就绪`, 'success', 3200);
  } else {
    system.pushToast('仍未检测到 FFmpeg，可点击「查看安装指引」按指引快速安装', 'warn', 3200);
  }
}

onMounted(() => {
  if (!system.runtimeEnv) {
    void system.fetchRuntimeEnv(false);
  }
});
</script>

<template>
  <div
    v-if="showMissingFfmpegBanner"
    role="status"
    class="z-30 flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--cd-warn)]/35 bg-[var(--cd-warn-bg)] px-4 py-2 text-[12.5px] text-[var(--cd-text-primary)]"
  >
    <div class="flex min-w-0 items-center gap-2">
      <AlertTriangle class="h-4 w-4 shrink-0 text-[var(--cd-warn)]" />
      <span class="truncate">
        <strong class="font-semibold text-[var(--cd-warn)]">未检测到 FFmpeg</strong>：MP4 导出、尾帧抽帧、角色配音控时与爆款拉片暂不可用（剧本、画布与生图可正常使用）。
      </span>
    </div>
    <div class="flex shrink-0 items-center gap-1.5">
      <button type="button" class="cd-btn cd-btn-sm cd-btn-primary !h-7 !px-2.5 !text-[12px]" @click="system.openDepsGuideModal()">
        <Terminal class="h-3.5 w-3.5" />
        <span>查看安装指引</span>
      </button>
      <button
        type="button"
        class="cd-btn cd-btn-sm !h-7 !px-2.5 !text-[12px]"
        :disabled="system.probingRuntimeEnv"
        @click="handleQuickReprobe"
      >
        <RefreshCw class="h-3.5 w-3.5" :class="system.probingRuntimeEnv ? 'animate-spin' : ''" />
        <span>{{ system.probingRuntimeEnv ? '检测中...' : '已安装，重检' }}</span>
      </button>
      <button
        type="button"
        class="rounded-md p-1 text-[var(--cd-text-muted)] transition hover:bg-black/15 hover:text-[var(--cd-text-primary)]"
        title="本次会话暂不提醒"
        @click="system.dismissFfmpegBanner()"
      >
        <X class="h-3.5 w-3.5" />
      </button>
    </div>
  </div>

  <Transition name="cd-modal">
    <RuntimeDepsGuideModal v-if="system.depsGuideModalOpen" />
  </Transition>
</template>
