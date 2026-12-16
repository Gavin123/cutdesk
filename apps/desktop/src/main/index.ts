import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, dialog, ipcMain, shell, type BrowserWindow } from 'electron';
import {
  exportDiagnosticsWithDialog,
  type ExportDiagnosticsDialogResult,
} from './diagnostics.js';
import { detectFfmpegBootstrap, type FfmpegBootstrapStatus } from './ffmpeg-bootstrap.js';
import { DesktopRuntimeBridge } from './runtime-bridge.js';
import {
  migrateDataDirectory,
  resolveActiveDataDir,
  resolvePointerFilePath,
} from './storage-migration.js';
import {
  attachCloseToTrayGuard,
  createDesktopTray,
  type DesktopTrayController,
} from './tray.js';
import {
  DEFAULT_GITHUB_REPO_SLUG,
  checkLatestGitHubRelease,
  type UpdateCheckResult,
} from './updater.js';
import { createMainWindow, isAllowedExternalUrl } from './window.js';

/** 与 apps/web/src/api/desktop-bridge.ts 严格对齐的桌面运行时元信息 */
export interface DesktopRuntimeInfo {
  isDesktop: true;
  apiBaseUrl: string;
  accessToken: string;
  dataDir: string;
  version: string;
  platform: NodeJS.Platform;
  arch: string;
  electronVersion: string;
  activeJobCount: number;
  ffmpeg: FfmpegBootstrapStatus;
}

/** 与 apps/web/src/api/desktop-bridge.ts 严格对齐的存储迁移结果 */
export interface DesktopMigrateStorageResult {
  ok: boolean;
  oldDataDir: string;
  newDataDir: string;
  migratedFiles: number;
  verifiedBytes: number;
  restartedPort?: number;
  error?: string;
}

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));

let mainWindow: BrowserWindow | null = null;
let trayController: DesktopTrayController | null = null;
let runtimeBridge: DesktopRuntimeBridge | null = null;
let pointerFilePath = '';
let activeDataDir = '';
let ffmpegStatus: FfmpegBootstrapStatus | null = null;
let isQuitting = false;
let shutdownCompleted = false;
let shutdownPromise: Promise<void> | null = null;
let isMigratingStorage = false;

/** 解析桌面端静态 Web 产物目录（兼容开发态 monorepo 与打包态 app.asar/web-dist） */
function resolveStaticWebDir(): string | undefined {
  const envDir = process.env['CUTDESK_STATIC_WEB_DIR']?.trim();
  if (envDir && fs.existsSync(envDir)) return path.resolve(envDir);

  if (app.isPackaged) {
    const appPath = app.getAppPath();
    const unpackedWeb = path.join(appPath.replace(/app\.asar$/i, 'app.asar.unpacked'), 'web-dist');
    if (fs.existsSync(path.join(unpackedWeb, 'index.html'))) return unpackedWeb;
    const packagedWeb = path.join(appPath, 'web-dist');
    return fs.existsSync(packagedWeb) ? packagedWeb : undefined;
  }

  const candidates = [
    path.resolve(CURRENT_DIR, '../../../web/dist'),
    path.resolve(CURRENT_DIR, '../../web-dist'),
  ];
  return candidates.find((dir) => fs.existsSync(path.join(dir, 'index.html')));
}

/** 计算当前允许窗口页内导航的本机来源白名单 */
function getAllowedOrigins(): string[] {
  const origins: string[] = [];
  if (runtimeBridge?.isRunning()) {
    origins.push(new URL(runtimeBridge.getSnapshot().serverUrl).origin);
  }
  const devUrl = process.env['CUTDESK_DEV_URL']?.trim();
  if (devUrl) {
    origins.push(new URL(devUrl).origin);
  }
  return origins;
}

/** 恢复并前置显示主窗口 */
function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
}

/** 发起完整应用退出（穿透关闭拦截并优雅停服） */
function requestAppQuit(): void {
  isQuitting = true;
  app.quit();
}

function failedMigrationResult(
  oldDataDir: string,
  newDataDir: string,
  error: string,
): DesktopMigrateStorageResult {
  return { ok: false, oldDataDir, newDataDir, migratedFiles: 0, verifiedBytes: 0, error };
}

/** 执行跨磁盘存储迁移并尝试同端口无感重启内嵌服务 */
async function handleMigrateStorage(rawTargetDir: unknown): Promise<DesktopMigrateStorageResult> {
  const targetDir = typeof rawTargetDir === 'string' ? rawTargetDir.trim() : '';
  if (!targetDir) return failedMigrationResult(activeDataDir, '', '迁移目标目录路径不能为空。');
  if (!runtimeBridge) return failedMigrationResult(activeDataDir, targetDir, '桌面端服务桥未就绪，无法执行存储迁移。');
  if (isMigratingStorage) return failedMigrationResult(activeDataDir, targetDir, '当前已有存储迁移任务正在执行，请勿重复触发。');
  if (process.env['CUTDESK_DATA_DIR']?.trim()) {
    return failedMigrationResult(
      activeDataDir,
      targetDir,
      '当前数据目录由环境变量 CUTDESK_DATA_DIR 锁定，请先移除该环境变量并重启后再执行界面迁移。',
    );
  }
  if ((await runtimeBridge.queryActiveJobs()) > 0) {
    return failedMigrationResult(
      activeDataDir,
      targetDir,
      '当前仍有运行中的生成或导出任务，请等待任务完成或取消后再迁移数据目录。',
    );
  }

  isMigratingStorage = true;
  const previousDir = activeDataDir;
  const bridge = runtimeBridge;
  const previousSnap = bridge.isRunning() ? bridge.getSnapshot() : null;
  const previousPort = previousSnap?.port;
  const previousToken = previousSnap?.localHandshakeToken;

  try {
    const result = await migrateDataDirectory({
      sourceDir: previousDir,
      targetDir,
      pointerFilePath,
      beforeCopy: async () => {
        await bridge.stop();
      },
      afterSwitch: async (newDir) => {
        ffmpegStatus = await detectFfmpegBootstrap(newDir);
        await bridge.start(newDir, { preferredPort: previousPort, preferredToken: previousToken });
        activeDataDir = newDir;
      },
    });

    const nextSnap = bridge.getSnapshot();
    // 仅当重启后端口发生变化时，延后将窗口切至新端口地址
    if (previousPort !== undefined && nextSnap.port !== previousPort) {
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          const devUrl = process.env['CUTDESK_DEV_URL']?.trim();
          void mainWindow.loadURL(devUrl || nextSnap.serverUrl);
        }
      }, 200);
    }

    return {
      ok: true,
      oldDataDir: result.sourceDir,
      newDataDir: result.targetDir,
      migratedFiles: result.copiedFiles,
      verifiedBytes: result.copiedBytes,
      restartedPort: nextSnap.port,
    };
  } catch (err) {
    // 若停服后复制或新目录拉起失败，自动恢复旧目录服务保障工作台可用
    if (!bridge.isRunning()) {
      try {
        ffmpegStatus = await detectFfmpegBootstrap(previousDir);
        await bridge.start(previousDir, { preferredPort: previousPort, preferredToken: previousToken });
        activeDataDir = previousDir;
      } catch (recoveryErr) {
        const detail = recoveryErr instanceof Error ? recoveryErr.message : String(recoveryErr);
        process.stderr.write(`[main] 迁移失败后恢复旧目录服务失败: ${detail}\n`);
      }
    }
    return {
      ok: false,
      oldDataDir: previousDir,
      newDataDir: targetDir,
      migratedFiles: 0,
      verifiedBytes: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    isMigratingStorage = false;
  }
}

/** 注册与 Preload 100% 对齐的最小白名单 IPC 通道 */
function registerDesktopIpcHandlers(): void {
  ipcMain.handle('cutdesk:get-runtime-info', async (): Promise<DesktopRuntimeInfo> => {
    if (!runtimeBridge || !ffmpegStatus) {
      throw new Error('桌面端运行时桥尚未初始化完成。');
    }
    const snap = runtimeBridge.getSnapshot();
    const activeJobCount = await runtimeBridge.queryActiveJobs();
    trayController?.updateActiveJobCount(activeJobCount);

    return {
      isDesktop: true,
      apiBaseUrl: snap.serverUrl,
      accessToken: snap.localHandshakeToken,
      dataDir: snap.dataDir,
      version: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      electronVersion: process.versions.electron ?? 'unknown',
      activeJobCount,
      ffmpeg: ffmpegStatus,
    };
  });

  ipcMain.handle('cutdesk:select-directory', async (): Promise<string | null> => {
    const dialogOpts: Electron.OpenDialogOptions = {
      title: '选择 CutDesk 数据存储目标目录',
      properties: ['openDirectory', 'createDirectory'],
    };
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, dialogOpts)
      : await dialog.showOpenDialog(dialogOpts);
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0] ?? null;
  });

  ipcMain.handle(
    'cutdesk:migrate-storage',
    async (_event, targetDir: unknown): Promise<DesktopMigrateStorageResult> =>
      handleMigrateStorage(targetDir),
  );

  ipcMain.handle(
    'cutdesk:export-diagnostics',
    async (): Promise<ExportDiagnosticsDialogResult> => {
      if (!runtimeBridge) {
        return { ok: false, error: '服务端尚未就绪，无法导出诊断包。' };
      }
      const snap = runtimeBridge.getSnapshot();
      return exportDiagnosticsWithDialog(mainWindow, {
        serverBaseUrl: snap.serverUrl,
        localHandshakeToken: snap.localHandshakeToken,
        dataDir: snap.dataDir,
        appVersion: app.getVersion(),
        ffmpegStatus,
      });
    },
  );

  ipcMain.handle('cutdesk:check-updates', async (): Promise<UpdateCheckResult> => {
    const repoSlug = process.env['CUTDESK_GITHUB_REPO']?.trim() || DEFAULT_GITHUB_REPO_SLUG;
    return checkLatestGitHubRelease(app.getVersion(), repoSlug);
  });

  ipcMain.handle('cutdesk:open-external', async (_event, rawUrl: unknown): Promise<boolean> => {
    if (typeof rawUrl !== 'string' || !isAllowedExternalUrl(rawUrl)) {
      return false;
    }
    await shell.openExternal(rawUrl);
    return true;
  });

  ipcMain.handle('cutdesk:open-bin-dir', async (): Promise<string | null> => {
    const baseDir = runtimeBridge?.getSnapshot().dataDir ?? activeDataDir;
    if (!baseDir) return null;
    const binDir = path.join(baseDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const errMsg = await shell.openPath(binDir);
    return errMsg ? null : binDir;
  });
}

/** 初始化内嵌服务宿主、主窗口与系统托盘 */
async function bootstrapDesktopApp(): Promise<void> {
  const userDataDir = app.getPath('userData');
  pointerFilePath = resolvePointerFilePath(userDataDir);
  activeDataDir = resolveActiveDataDir({ userDataDir, pointerFilePath });
  ffmpegStatus = await detectFfmpegBootstrap(activeDataDir);

  const serverHostScriptPath = path.resolve(CURRENT_DIR, '../utility/server-host.js');
  const preloadPath = path.resolve(CURRENT_DIR, '../preload/index.cjs');

  runtimeBridge = new DesktopRuntimeBridge({
    serverHostScriptPath,
    staticWebDir: resolveStaticWebDir(),
    getFfmpegStatus: () => ffmpegStatus,
  });

  const snapshot = await runtimeBridge.start(activeDataDir);
  registerDesktopIpcHandlers();

  mainWindow = createMainWindow({
    preloadPath,
    getAllowedOrigins,
  });

  trayController = createDesktopTray({
    onShowWindow: showMainWindow,
    onQuit: requestAppQuit,
  });

  attachCloseToTrayGuard({
    window: mainWindow,
    isQuitting: () => isQuitting,
    queryActiveJobs: () => runtimeBridge?.queryActiveJobs() ?? Promise.resolve(0),
    onHideToTray: (count) => {
      trayController?.updateActiveJobCount(count);
    },
    onRequestQuit: requestAppQuit,
  });

  const devUrl = process.env['CUTDESK_DEV_URL']?.trim();
  await mainWindow.loadURL(devUrl || snapshot.serverUrl);
}

const singleLock = app.requestSingleInstanceLock();
if (!singleLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });

  app.on('activate', () => {
    showMainWindow();
  });

  app.on('before-quit', (event) => {
    isQuitting = true;
    if (shutdownCompleted) return;

    event.preventDefault();
    if (shutdownPromise) return;
    const bridge = runtimeBridge;
    trayController?.destroy();

    shutdownPromise = (bridge ? bridge.stop() : Promise.resolve())
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[main] 退出前关闭内嵌服务失败: ${msg}\n`);
      })
      .finally(() => {
        shutdownCompleted = true;
        shutdownPromise = null;
        app.quit();
      });
  });

  app.on('window-all-closed', () => {
    if (isQuitting) {
      app.quit();
    }
  });

  void app.whenReady().then(async () => {
    try {
      await bootstrapDesktopApp();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      dialog.showErrorBox('CutDesk 启动失败', `无法初始化内嵌工作台服务：\n${msg}`);
      isQuitting = true;
      shutdownCompleted = true;
      app.quit();
    }
  });
}
