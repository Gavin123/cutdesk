import { Menu, Notification, Tray, nativeImage, type BrowserWindow } from 'electron';

/** 原创 24x24 极简导演场记板 PNG 图标（内联 Base64，零外部文件依赖） */
const TRAY_ICON_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAYAAADgdz34AAAAV0lEQVR4nGNgGAWDCnz48uM/CGMTI0UcrwWUGo7XAmoYTpQFNDMcWSEleOAtkJBReUYOpsgCYiym2AJCllDFAmLUUMUCbGqHhg+Gbiqiaj4YukXFKMAGACsm/Bduk071AAAAAElFTkSuQmCC';

export interface DesktopTrayController {
  tray: Tray;
  updateActiveJobCount: (count: number) => void;
  destroy: () => void;
}

export interface CreateDesktopTrayOptions {
  onShowWindow: () => void;
  onQuit: () => void;
}

export interface AttachCloseToTrayGuardOptions {
  window: BrowserWindow;
  isQuitting: () => boolean;
  queryActiveJobs: () => Promise<number>;
  onHideToTray: (activeJobs: number) => void;
  onRequestQuit: () => void;
}

/** 创建系统托盘与后台保活上下文菜单 */
export function createDesktopTray(options: CreateDesktopTrayOptions): DesktopTrayController {
  let icon = nativeImage.createFromDataURL(TRAY_ICON_PNG_DATA_URL);
  if (process.platform === 'darwin') {
    icon = icon.resize({ width: 18, height: 18 });
    icon.setTemplateImage(true);
  }

  const tray = new Tray(icon);
  tray.setToolTip('CutDesk（导演台）');

  const rebuildMenu = (activeJobs: number): void => {
    const statusLabel =
      activeJobs > 0 ? `后台任务状态：运行中 ${activeJobs} 项` : '后台任务状态：空闲';
    const menu = Menu.buildFromTemplate([
      {
        label: '显示 CutDesk 导演台',
        click: () => options.onShowWindow(),
      },
      {
        label: statusLabel,
        enabled: false,
      },
      { type: 'separator' },
      {
        label: '彻底退出 CutDesk',
        click: () => options.onQuit(),
      },
    ]);
    tray.setContextMenu(menu);
  };

  rebuildMenu(0);

  tray.on('double-click', () => {
    options.onShowWindow();
  });

  if (process.platform !== 'darwin') {
    tray.on('click', () => {
      options.onShowWindow();
    });
  }

  return {
    tray,
    updateActiveJobCount: (count: number) => {
      rebuildMenu(Math.max(0, count));
    },
    destroy: () => {
      if (!tray.isDestroyed()) {
        tray.destroy();
      }
    },
  };
}

/** 挂载主窗口关闭拦截：存在运行中视频生成或渲染任务时隐藏到托盘保活，绝不误杀长任务 */
export function attachCloseToTrayGuard(options: AttachCloseToTrayGuardOptions): void {
  let handlingClose = false;

  options.window.on('close', (event) => {
    if (options.isQuitting()) return;

    event.preventDefault();
    if (handlingClose) return;
    handlingClose = true;

    void options
      .queryActiveJobs()
      .then((activeCount) => {
        if (activeCount > 0) {
          options.onHideToTray(activeCount);
          if (!options.window.isDestroyed()) {
            options.window.hide();
          }
          if (Notification.isSupported()) {
            new Notification({
              title: 'CutDesk 后台任务保活中',
              body: `当前有 ${activeCount} 个生成或渲染任务正在执行，窗口已最小化至系统托盘。`,
            }).show();
          }
        } else {
          options.onRequestQuit();
        }
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[tray] 查询活跃任务数失败，按安全退出处理: ${msg}\n`);
        options.onRequestQuit();
      })
      .finally(() => {
        handlingClose = false;
      });
  });
}
