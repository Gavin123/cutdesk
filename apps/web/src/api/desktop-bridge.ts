import { setApiAccessToken } from './http.js';

export interface DesktopRuntimeInfo {
  isDesktop: true;
  apiBaseUrl: string;
  accessToken: string;
  dataDir: string;
  version: string;
  platform: string;
  arch: string;
}

export interface StorageMigrationResult {
  ok: boolean;
  oldDataDir: string;
  newDataDir: string;
  migratedFiles: number;
  verifiedBytes: number;
  restartedPort?: number;
  error?: string;
}

export interface DiagnosticsExportResult {
  ok: boolean;
  canceled?: boolean;
  filePath?: string;
  sizeBytes?: number;
  error?: string;
}

export interface DesktopUpdateCheckResult {
  ok: boolean;
  currentVersion: string;
  latestVersion: string | null;
  hasUpdate: boolean;
  releaseUrl: string;
  message: string;
}

export interface CutDeskDesktopBridge {
  readonly isDesktop: true;
  getRuntimeInfo: () => Promise<DesktopRuntimeInfo>;
  selectDirectory: () => Promise<string | null>;
  migrateStorage: (targetDir: string) => Promise<StorageMigrationResult>;
  exportDiagnostics: () => Promise<DiagnosticsExportResult>;
  checkForUpdates: () => Promise<DesktopUpdateCheckResult>;
  openExternalUrl: (url: string) => Promise<boolean>;
  openBinDir?: () => Promise<string | null>;
}

declare global {
  interface Window {
    cutdeskDesktop?: CutDeskDesktopBridge;
  }
}

let cachedDesktopRuntime: DesktopRuntimeInfo | null = null;

/** 获取 Electron Preload 暴露的桌面宿主桥接对象，Web 模式下返回 null */
export function getDesktopBridge(): CutDeskDesktopBridge | null {
  if (typeof window === 'undefined') return null;
  return window.cutdeskDesktop ?? null;
}

/** 读取最近一次初始化缓存的桌面运行时元信息 */
export function getCachedDesktopRuntime(): DesktopRuntimeInfo | null {
  return cachedDesktopRuntime;
}

/** 若运行在桌面端则拉取握手信息并自动注入 API/SSE/媒体访问令牌，Web 环境静默返回 null */
export async function initDesktopBridgeIfAvailable(): Promise<DesktopRuntimeInfo | null> {
  const bridge = getDesktopBridge();
  if (!bridge) {
    cachedDesktopRuntime = null;
    return null;
  }

  const info = await bridge.getRuntimeInfo();
  cachedDesktopRuntime = info;
  setApiAccessToken(info.accessToken);
  return info;
}
