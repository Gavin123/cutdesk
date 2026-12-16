import { BrowserWindow, shell } from 'electron';

export interface CreateMainWindowOptions {
  preloadPath: string;
  /** 动态返回当前允许页内导航的本机来源（支持迁移切盘换端口后自动更新） */
  getAllowedOrigins: () => readonly string[];
}

/** 校验外部链接仅允许安全 HTTP/HTTPS 协议，阻断 file://、javascript: 等危险协议 */
export function isAllowedExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** 校验目标地址是否属于本机服务端白名单来源 */
export function isAllowedNavigationUrl(rawUrl: string, allowedOrigins: readonly string[]): boolean {
  try {
    const parsed = new URL(rawUrl);
    return allowedOrigins.includes(parsed.origin);
  } catch {
    return false;
  }
}

/** 创建 Cinema Dark 暗色主窗口（强隔离 sandbox + 外链拦截保护） */
export function createMainWindow(options: CreateMainWindowOptions): BrowserWindow {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 720,
    backgroundColor: '#0B0C10',
    title: 'CutDesk（导演台）',
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: options.preloadPath,
    },
  });

  win.once('ready-to-show', () => {
    win.show();
  });

  // 拦截 window.open / target="_blank"，统一转交系统默认浏览器
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  // 拦截非本机服务来源的页内跳转，防止工作台被第三方站点劫持
  win.webContents.on('will-navigate', (event, url) => {
    if (isAllowedNavigationUrl(url, options.getAllowedOrigins())) {
      return;
    }
    event.preventDefault();
    if (isAllowedExternalUrl(url)) {
      void shell.openExternal(url);
    }
  });

  return win;
}
