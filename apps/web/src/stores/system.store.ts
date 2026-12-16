import { defineStore } from 'pinia';
import { ref } from 'vue';
import { apiRequest } from '../api/http.js';
import type { SseConnectionState } from '../api/sse.js';

export type ThemePreference = 'dark' | 'light' | 'system';

export interface ServerHealthSnapshot {
  status: string;
  version: string;
  serverTime: string;
  sqliteJournalMode: string;
  sseSubscribers: number;
  registeredProviders: string[];
  builtinSkillsCount: number;
  skillDiagnosticsCount?: number;
}

export type FfmpegSourceKind = 'env' | 'data_dir' | 'path' | 'missing';

export interface RuntimeEnvSnapshot {
  version: string;
  platform: string;
  arch: string;
  nodeVersion: string;
  dataDir: string;
  binDir?: string;
  dbPath: string;
  sqliteJournalMode: string;
  activeJobCount: number;
  ffmpeg: {
    available: boolean;
    ffmpegPath: string;
    ffprobePath: string;
    version: string | null;
    selectedVideoEncoder: string;
    availableLgplEncoders: string[];
    source: FfmpegSourceKind;
  };
  optionalTools?: {
    ytDlp: {
      available: boolean;
      version: string | null;
    };
  };
}

export interface ToastNotice {
  id: number;
  kind: 'info' | 'success' | 'warn' | 'error';
  message: string;
}

const THEME_STORAGE_KEY = 'cutdesk_theme_mode';

function resolveEffectiveTheme(pref: ThemePreference): 'dark' | 'light' {
  if (pref === 'dark' || pref === 'light') return pref;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  return 'dark';
}

function applyThemeToDom(pref: ThemePreference): 'dark' | 'light' {
  const effective = resolveEffectiveTheme(pref);
  if (typeof document !== 'undefined') {
    document.documentElement.dataset['theme'] = effective;
  }
  return effective;
}

function loadInitialThemePreference(): ThemePreference {
  if (typeof window === 'undefined') return 'dark';
  const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
  if (stored === 'light' || stored === 'dark' || stored === 'system') return stored;
  return 'dark';
}

/** 全局系统状态 Store：健康探活、SSE 在线态、双主题切换、总导演分屏、Colab 弹窗与 Toast */
export const useSystemStore = defineStore('system', () => {
  const health = ref<ServerHealthSnapshot | null>(null);
  const sseState = ref<SseConnectionState>('connecting');
  const lastHeartbeatAt = ref<string | null>(null);
  const sseEventCount = ref(0);

  const themeMode = ref<ThemePreference>(loadInitialThemePreference());
  const effectiveTheme = ref<'dark' | 'light'>(applyThemeToDom(themeMode.value));

  const commandPaletteOpen = ref(false);
  const jobDrawerOpen = ref(false);
  const colabModalOpen = ref(false);
  const depsGuideModalOpen = ref(false);
  const ffmpegBannerDismissed = ref(false);
  const runtimeEnv = ref<RuntimeEnvSnapshot | null>(null);
  const probingRuntimeEnv = ref(false);
  const directorOpen = ref(false);
  const directorMode = ref<'docked' | 'floating'>('docked');
  const directorWidth = ref(400);

  const toasts = ref<ToastNotice[]>([]);
  let toastSeq = 0;
  const toastTimers = new Map<number, number>();

  function setThemeMode(next: ThemePreference): void {
    themeMode.value = next;
    effectiveTheme.value = applyThemeToDom(next);
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(THEME_STORAGE_KEY, next);
    }
  }

  function cycleThemeMode(): void {
    const order: ThemePreference[] = ['dark', 'light', 'system'];
    const idx = order.indexOf(themeMode.value);
    setThemeMode(order[(idx + 1) % order.length]!);
  }

  async function fetchHealth(): Promise<void> {
    health.value = await apiRequest<ServerHealthSnapshot>('/api/v1/health');
  }

  function setSseState(next: SseConnectionState): void {
    sseState.value = next;
  }

  function recordSseActivity(isHeartbeat: boolean, serverTime?: string): void {
    sseEventCount.value += 1;
    if (isHeartbeat && serverTime) {
      lastHeartbeatAt.value = serverTime;
    }
  }

  function toggleDirector(): void {
    directorOpen.value = !directorOpen.value;
  }

  function toggleDirectorMode(): void {
    directorMode.value = directorMode.value === 'docked' ? 'floating' : 'docked';
  }

  function setDirectorWidth(px: number): void {
    directorWidth.value = Math.max(320, Math.min(680, Math.round(px)));
  }

  function openColabModal(): void {
    colabModalOpen.value = true;
  }

  function closeColabModal(): void {
    colabModalOpen.value = false;
  }

  /** 拉取宿主机运行时与 FFmpeg / 可选工具可用状态（支持强制刷新重检） */
  async function fetchRuntimeEnv(forceRefresh = false): Promise<RuntimeEnvSnapshot | null> {
    probingRuntimeEnv.value = true;
    try {
      const url = forceRefresh ? '/api/v1/system/runtime-status?refresh=1' : '/api/v1/system/runtime-status';
      const data = await apiRequest<RuntimeEnvSnapshot>(url);
      runtimeEnv.value = data;
      if (data.ffmpeg.available) {
        ffmpegBannerDismissed.value = false;
      }
      return data;
    } catch {
      return null;
    } finally {
      probingRuntimeEnv.value = false;
    }
  }

  function openDepsGuideModal(): void {
    depsGuideModalOpen.value = true;
  }

  function closeDepsGuideModal(): void {
    depsGuideModalOpen.value = false;
  }

  function dismissFfmpegBanner(): void {
    ffmpegBannerDismissed.value = true;
  }

  function dismissToast(id: number): void {
    const timer = toastTimers.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      toastTimers.delete(id);
    }
    toasts.value = toasts.value.filter((t) => t.id !== id);
  }

  function pushToast(message: string, kind: ToastNotice['kind'] = 'info', durationMs = 2600): void {
    const id = ++toastSeq;
    toasts.value.push({ id, kind, message });
    const timer = window.setTimeout(() => {
      dismissToast(id);
    }, durationMs);
    toastTimers.set(id, timer);
  }

  function clearAllToasts(): void {
    for (const timer of toastTimers.values()) {
      window.clearTimeout(timer);
    }
    toastTimers.clear();
    toasts.value = [];
  }

  return {
    health,
    sseState,
    lastHeartbeatAt,
    sseEventCount,
    themeMode,
    effectiveTheme,
    commandPaletteOpen,
    jobDrawerOpen,
    colabModalOpen,
    depsGuideModalOpen,
    ffmpegBannerDismissed,
    runtimeEnv,
    probingRuntimeEnv,
    directorOpen,
    directorMode,
    directorWidth,
    toasts,
    setThemeMode,
    cycleThemeMode,
    fetchHealth,
    fetchRuntimeEnv,
    setSseState,
    recordSseActivity,
    toggleDirector,
    toggleDirectorMode,
    setDirectorWidth,
    openColabModal,
    closeColabModal,
    openDepsGuideModal,
    closeDepsGuideModal,
    dismissFfmpegBanner,
    pushToast,
    dismissToast,
    clearAllToasts,
  };
});
