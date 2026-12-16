import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CutDeskDesktopBridge, DesktopRuntimeInfo } from '../src/api/desktop-bridge.js';
import {
  getCachedDesktopRuntime,
  getDesktopBridge,
  initDesktopBridgeIfAvailable,
} from '../src/api/desktop-bridge.js';
import { getApiAccessToken, setApiAccessToken, withMediaAuthToken } from '../src/api/http.js';
import { useSystemStore } from '../src/stores/system.store.js';

describe('desktop-bridge 前端桌面宿主桥接与鉴权注入', () => {
  beforeEach(() => {
    setApiAccessToken('');
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    setApiAccessToken('');
    vi.unstubAllGlobals();
  });

  it('Web 模式（无 window.cutdeskDesktop）调用 initDesktopBridgeIfAvailable 返回 null 且不抛错', async () => {
    vi.stubGlobal('window', {});

    expect(getDesktopBridge()).toBeNull();
    const result = await initDesktopBridgeIfAvailable();
    expect(result).toBeNull();
    expect(getCachedDesktopRuntime()).toBeNull();
    expect(getApiAccessToken()).toBe('');
    expect(withMediaAuthToken('/api/v1/media/med_1/thumb')).toBe('/api/v1/media/med_1/thumb');
  });

  it('桌面模式挂载 window.cutdeskDesktop 后自动注入握手令牌并透传至媒体 URL', async () => {
    const runtimeInfo: DesktopRuntimeInfo = {
      isDesktop: true,
      apiBaseUrl: 'http://127.0.0.1:43110',
      accessToken: 'desktop_handshake_tok_01',
      dataDir: '/Users/demo/Library/Application Support/CutDesk',
      version: '0.1.0',
      platform: 'darwin',
      arch: 'arm64',
    };

    const mockBridge: CutDeskDesktopBridge = {
      isDesktop: true,
      getRuntimeInfo: vi.fn(async () => runtimeInfo),
      selectDirectory: vi.fn(async () => null),
      migrateStorage: vi.fn(async (targetDir: string) => ({
        ok: true,
        oldDataDir: runtimeInfo.dataDir,
        newDataDir: targetDir,
        migratedFiles: 0,
        verifiedBytes: 0,
      })),
      exportDiagnostics: vi.fn(async () => ({ ok: true, canceled: true })),
      checkForUpdates: vi.fn(async () => ({
        ok: true,
        currentVersion: '0.1.0',
        latestVersion: '0.1.0',
        hasUpdate: false,
        releaseUrl: 'https://github.com/example/cutdesk/releases',
        message: '已是最新版本',
      })),
      openExternalUrl: vi.fn(async () => true),
    };

    vi.stubGlobal('window', { cutdeskDesktop: mockBridge });

    expect(getDesktopBridge()).toBe(mockBridge);
    const loaded = await initDesktopBridgeIfAvailable();
    expect(loaded).toEqual(runtimeInfo);
    expect(getCachedDesktopRuntime()).toEqual(runtimeInfo);
    expect(mockBridge.getRuntimeInfo).toHaveBeenCalledTimes(1);

    expect(getApiAccessToken()).toBe('desktop_handshake_tok_01');
    expect(withMediaAuthToken('/api/v1/media/med_1/thumb')).toBe(
      '/api/v1/media/med_1/thumb?token=desktop_handshake_tok_01',
    );
    expect(withMediaAuthToken('/api/v1/media/med_1/preview?w=960')).toBe(
      '/api/v1/media/med_1/preview?w=960&token=desktop_handshake_tok_01',
    );
  });

  it('system.store 探测缺失 FFmpeg 后支持打开安装指引、暂闭横幅并在重检恢复后自动复位', async () => {
    setActivePinia(createPinia());
    let callCount = 0;
    const fetchMock = vi.fn(async (url: string) => {
      callCount += 1;
      const available = url.includes('refresh=1');
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            version: '0.1.0',
            platform: 'darwin',
            arch: 'arm64',
            nodeVersion: 'v22.22.0',
            dataDir: '/tmp/cutdesk-data',
            binDir: '/tmp/cutdesk-data/bin',
            dbPath: '/tmp/cutdesk-data/cutdesk.db',
            sqliteJournalMode: 'wal',
            activeJobCount: 0,
            ffmpeg: {
              available,
              ffmpegPath: available ? '/opt/homebrew/bin/ffmpeg' : 'ffmpeg',
              ffprobePath: available ? '/opt/homebrew/bin/ffprobe' : 'ffprobe',
              version: available ? 'ffmpeg version 7.1' : null,
              selectedVideoEncoder: available ? 'h264_videotoolbox' : 'mpeg4',
              availableLgplEncoders: available ? ['h264_videotoolbox', 'mpeg4'] : [],
              source: available ? 'path' : 'missing',
            },
            optionalTools: { ytDlp: { available: false, version: null } },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const system = useSystemStore();
    const initial = await system.fetchRuntimeEnv(false);
    expect(initial?.ffmpeg.available).toBe(false);
    expect(initial?.binDir).toBe('/tmp/cutdesk-data/bin');

    system.openDepsGuideModal();
    expect(system.depsGuideModalOpen).toBe(true);
    system.dismissFfmpegBanner();
    expect(system.ffmpegBannerDismissed).toBe(true);

    const refreshed = await system.fetchRuntimeEnv(true);
    expect(callCount).toBe(2);
    expect(refreshed?.ffmpeg.available).toBe(true);
    expect(refreshed?.ffmpeg.selectedVideoEncoder).toBe('h264_videotoolbox');
    expect(system.ffmpegBannerDismissed).toBe(false);
    system.closeDepsGuideModal();
    expect(system.depsGuideModalOpen).toBe(false);
  });
});
