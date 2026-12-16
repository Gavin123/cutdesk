import { onUnmounted, ref } from 'vue';

/**
 * 全局单例悬停 <video> 解码池（60fps 性能硬不变量）：
 * 百镜虚拟滚动列表严禁批量挂载 <video>，任何时刻全表最多只有 1 个卡片挂载播放，
 * 移出卡片即主动清空 src 并卸载解码器缓冲，彻底防止浏览器显存暴涨与滚动卡顿。
 */
const activeHoverKey = ref<string | null>(null);
const activeVideoUrl = ref<string | null>(null);

export function useHoverVideoPool() {
  let hoverDelayTimer: number | null = null;

  function activateHover(key: string, videoUrl: string | null): void {
    if (hoverDelayTimer !== null) {
      window.clearTimeout(hoverDelayTimer);
      hoverDelayTimer = null;
    }
    if (!videoUrl) {
      if (activeHoverKey.value === key) {
        activeHoverKey.value = null;
        activeVideoUrl.value = null;
      }
      return;
    }
    // 140ms 轻度防抖：快速滚过百镜列表时不反复启停视频解码器
    hoverDelayTimer = window.setTimeout(() => {
      activeHoverKey.value = key;
      activeVideoUrl.value = videoUrl;
      hoverDelayTimer = null;
    }, 140);
  }

  function releaseHover(key: string): void {
    if (hoverDelayTimer !== null) {
      window.clearTimeout(hoverDelayTimer);
      hoverDelayTimer = null;
    }
    if (activeHoverKey.value === key) {
      activeHoverKey.value = null;
      activeVideoUrl.value = null;
    }
  }

  function releaseAll(): void {
    if (hoverDelayTimer !== null) {
      window.clearTimeout(hoverDelayTimer);
      hoverDelayTimer = null;
    }
    activeHoverKey.value = null;
    activeVideoUrl.value = null;
  }

  onUnmounted(() => {
    releaseAll();
  });

  return {
    activeHoverKey,
    activeVideoUrl,
    activateHover,
    releaseHover,
    releaseAll,
  };
}
