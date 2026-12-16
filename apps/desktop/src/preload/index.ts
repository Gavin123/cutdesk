import { contextBridge, ipcRenderer } from 'electron';

export interface PreloadFfmpegStatus {
  available: boolean;
  source: 'env' | 'data-dir-bin' | 'system-path' | 'missing';
  ffmpegPath: string | null;
  ffprobePath: string | null;
  version: string | null;
  lgplEncoders: string[];
  complianceNotice: string;
  installGuide: string;
}

export interface PreloadRuntimeInfo {
  isDesktop: true;
  apiBaseUrl: string;
  accessToken: string;
  dataDir: string;
  version: string;
  platform: string;
  arch: string;
  electronVersion: string;
  activeJobCount: number;
  ffmpeg: PreloadFfmpegStatus;
}

export interface PreloadMigrateStorageResult {
  ok: boolean;
  oldDataDir: string;
  newDataDir: string;
  migratedFiles: number;
  verifiedBytes: number;
  restartedPort?: number;
  error?: string;
}

export interface PreloadExportDiagnosticsResult {
  ok: boolean;
  canceled?: boolean;
  filePath?: string;
  sizeBytes?: number;
  error?: string;
}

export interface PreloadUpdateCheckResult {
  ok: boolean;
  currentVersion: string;
  latestVersion: string | null;
  hasUpdate: boolean;
  releaseUrl: string;
  publishedAt: string | null;
  message: string;
}

/** 渲染进程可访问的最小白名单桌面宿主能力契约（严格运行于 Electron sandbox: true） */
export interface CutDeskDesktopBridgeApi {
  readonly isDesktop: true;
  getRuntimeInfo: () => Promise<PreloadRuntimeInfo>;
  selectDirectory: () => Promise<string | null>;
  migrateStorage: (targetDir: string) => Promise<PreloadMigrateStorageResult>;
  exportDiagnostics: () => Promise<PreloadExportDiagnosticsResult>;
  checkForUpdates: () => Promise<PreloadUpdateCheckResult>;
  openExternalUrl: (url: string) => Promise<boolean>;
  openBinDir: () => Promise<string | null>;
}

const desktopBridgeApi: CutDeskDesktopBridgeApi = {
  isDesktop: true,
  getRuntimeInfo: () => ipcRenderer.invoke('cutdesk:get-runtime-info'),
  selectDirectory: () => ipcRenderer.invoke('cutdesk:select-directory'),
  migrateStorage: (targetDir: string) => ipcRenderer.invoke('cutdesk:migrate-storage', targetDir),
  exportDiagnostics: () => ipcRenderer.invoke('cutdesk:export-diagnostics'),
  checkForUpdates: () => ipcRenderer.invoke('cutdesk:check-updates'),
  openExternalUrl: (url: string) => ipcRenderer.invoke('cutdesk:open-external', url),
  openBinDir: () => ipcRenderer.invoke('cutdesk:open-bin-dir'),
};

contextBridge.exposeInMainWorld('cutdeskDesktop', desktopBridgeApi);
