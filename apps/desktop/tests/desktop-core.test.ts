import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertDiagnosticsSanitized,
  buildDesktopDiagnosticsBundle,
} from '../src/main/diagnostics.js';
import {
  LGPL_FFMPEG_COMPLIANCE_NOTICE,
  buildAugmentedDesktopPath,
  buildFfmpegInstallGuide,
  resolveFfmpegCandidatePaths,
} from '../src/main/ffmpeg-bootstrap.js';
import {
  computeFileSha256,
  migrateDataDirectory,
  readStoragePointer,
  resolveActiveDataDir,
  resolvePointerFilePath,
  writeStoragePointerAtomic,
} from '../src/main/storage-migration.js';
import { checkLatestGitHubRelease, compareSemver } from '../src/main/updater.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('resolveActiveDataDir 优先级', () => {
  it('严格遵循 环境变量 CUTDESK_DATA_DIR > storage-pointer.json > 默认 userData/data', () => {
    const userDataDir = createTempDir('cutdesk-userdata-');
    const pointerPath = resolvePointerFilePath(userDataDir);
    const pointerTarget = path.join(userDataDir, 'external-disk-data');
    const envTarget = path.join(userDataDir, 'env-override-data');

    // 1. 既无环境变量也无指针文件 -> 默认 userData/data
    expect(resolveActiveDataDir({ userDataDir, env: {} })).toBe(
      path.resolve(path.join(userDataDir, 'data')),
    );

    // 2. 写入指针文件后 -> 命中指针目录
    writeStoragePointerAtomic(pointerPath, pointerTarget);
    expect(resolveActiveDataDir({ userDataDir, env: {} })).toBe(path.resolve(pointerTarget));

    // 3. 设置环境变量 CUTDESK_DATA_DIR 后 -> 环境变量最高优先
    expect(
      resolveActiveDataDir({
        userDataDir,
        env: { CUTDESK_DATA_DIR: envTarget },
      }),
    ).toBe(path.resolve(envTarget));
  });
});

describe('migrateDataDirectory 跨磁盘无损存储迁移引擎', () => {
  it('完整迁移 SQLite 与多级媒体目录，逐文件校验 SHA256，排除运行期锁并原子写入指针', async () => {
    const root = createTempDir('cutdesk-migrate-ok-');
    const sourceDir = path.join(root, 'old-data');
    const targetDir = path.join(root, 'new-disk-data');
    const pointerFilePath = path.join(root, 'userData', 'storage-pointer.json');

    fs.mkdirSync(path.join(sourceDir, 'media', 'ab', 'cd'), { recursive: true });
    fs.mkdirSync(path.join(sourceDir, 'backups'), { recursive: true });

    const dbPayload = Buffer.from('SQLite format 3\0cutdesk-test-database-content-v1');
    const thumbPayload = Buffer.from('RIFF\x12\x34\x56\x78WEBP-fake-image-bytes');
    const backupPayload = Buffer.from('backup-snapshot-data');

    fs.writeFileSync(path.join(sourceDir, 'cutdesk.db'), dbPayload);
    fs.writeFileSync(path.join(sourceDir, 'media', 'ab', 'cd', 'thumb.webp'), thumbPayload);
    fs.writeFileSync(path.join(sourceDir, 'backups', 'cutdesk.bak'), backupPayload);
    // 运行期锁与 WAL 临时文件应在迁移时排除
    fs.writeFileSync(path.join(sourceDir, 'server.runtime.json'), '{"port":3456}');
    fs.writeFileSync(path.join(sourceDir, 'cutdesk.db-wal'), 'transient-wal-bytes');
    fs.writeFileSync(path.join(sourceDir, 'cutdesk.db-shm'), 'transient-shm-bytes');

    const lifecycleOrder: string[] = [];
    const result = await migrateDataDirectory({
      sourceDir,
      targetDir,
      pointerFilePath,
      beforeCopy: async () => {
        lifecycleOrder.push('beforeCopy');
      },
      afterSwitch: async (newDir) => {
        lifecycleOrder.push(`afterSwitch:${newDir}`);
      },
    });

    expect(lifecycleOrder).toEqual(['beforeCopy', `afterSwitch:${path.resolve(targetDir)}`]);
    expect(result.copiedFiles).toBe(3);
    expect(result.copiedBytes).toBe(dbPayload.length + thumbPayload.length + backupPayload.length);
    expect(result.skippedFiles.sort()).toEqual([
      'cutdesk.db-shm',
      'cutdesk.db-wal',
      'server.runtime.json',
    ]);

    // 校验排除文件确实未拷贝到目标目录
    expect(fs.existsSync(path.join(targetDir, 'server.runtime.json'))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, 'cutdesk.db-wal'))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, 'cutdesk.db-shm'))).toBe(false);

    // 校验全部正式文件 SHA256 与源文件完全一致
    for (const rel of ['cutdesk.db', path.join('media', 'ab', 'cd', 'thumb.webp'), path.join('backups', 'cutdesk.bak')]) {
      const srcHash = await computeFileSha256(path.join(sourceDir, rel));
      const dstHash = await computeFileSha256(path.join(targetDir, rel));
      expect(dstHash).toBe(srcHash);
    }

    // 校验指针文件原子落盘且无遗留 .tmp 临时文件
    const pointer = readStoragePointer(pointerFilePath);
    expect(pointer?.dataDir).toBe(path.resolve(targetDir));
    const pointerDirFiles = fs.readdirSync(path.dirname(pointerFilePath));
    expect(pointerDirFiles).toEqual(['storage-pointer.json']);
  });

  it('拦截相同目录、目标位于源目录内部以及源目录位于目标目录内部', async () => {
    const root = createTempDir('cutdesk-migrate-loop-');
    const sourceDir = path.join(root, 'workspace', 'data');
    const pointerFilePath = path.join(root, 'storage-pointer.json');
    fs.mkdirSync(sourceDir, { recursive: true });

    const beforeCopySpy = vi.fn(async () => undefined);

    await expect(
      migrateDataDirectory({
        sourceDir,
        targetDir: sourceDir,
        pointerFilePath,
        beforeCopy: beforeCopySpy,
      }),
    ).rejects.toThrow(/相同/);

    await expect(
      migrateDataDirectory({
        sourceDir,
        targetDir: path.join(sourceDir, 'nested-child'),
        pointerFilePath,
        beforeCopy: beforeCopySpy,
      }),
    ).rejects.toThrow(/子目录/);

    await expect(
      migrateDataDirectory({
        sourceDir,
        targetDir: path.join(root, 'workspace'),
        pointerFilePath,
        beforeCopy: beforeCopySpy,
      }),
    ).rejects.toThrow(/父目录/);

    // 路径校验失败前绝不触发停服回调
    expect(beforeCopySpy).not.toHaveBeenCalled();
  });

  it('目标目录已存在 cutdesk.db 或非空冲突文件时直接 Fail-Fast 拒绝覆盖', async () => {
    const root = createTempDir('cutdesk-migrate-conflict-');
    const sourceDir = path.join(root, 'source');
    const targetDir = path.join(root, 'target');
    const pointerFilePath = path.join(root, 'storage-pointer.json');

    fs.mkdirSync(sourceDir, { recursive: true });
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'cutdesk.db'), 'new-db');
    fs.writeFileSync(path.join(targetDir, 'cutdesk.db'), 'precious-existing-db');

    await expect(
      migrateDataDirectory({ sourceDir, targetDir, pointerFilePath }),
    ).rejects.toThrow(/cutdesk\.db.*拒绝覆盖/);

    // 确认原有文件未被覆盖破坏
    expect(fs.readFileSync(path.join(targetDir, 'cutdesk.db'), 'utf8')).toBe('precious-existing-db');
  });

  it('afterSwitch 重启回调失败时自动将 storage-pointer.json 回滚至旧目录', async () => {
    const root = createTempDir('cutdesk-migrate-rollback-');
    const sourceDir = path.join(root, 'old-data');
    const targetDir = path.join(root, 'new-data');
    const pointerFilePath = path.join(root, 'storage-pointer.json');

    fs.mkdirSync(sourceDir, { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'cutdesk.db'), 'db-bytes');
    writeStoragePointerAtomic(pointerFilePath, sourceDir);

    await expect(
      migrateDataDirectory({
        sourceDir,
        targetDir,
        pointerFilePath,
        afterSwitch: async () => {
          throw new Error('模拟新目录拉起 UtilityProcess 失败');
        },
      }),
    ).rejects.toThrow(/模拟新目录拉起 UtilityProcess 失败/);

    const rolledBack = readStoragePointer(pointerFilePath);
    expect(rolledBack?.dataDir).toBe(path.resolve(sourceDir));
  });

  it('目标目录仅含系统元数据文件（.DS_Store / Thumbs.db）时放行迁移', async () => {
    const root = createTempDir('cutdesk-mig-meta-');
    const sourceDir = path.join(root, 'src');
    const targetDir = path.join(root, 'dst');
    const pointerFilePath = path.join(root, 'storage-pointer.json');

    fs.mkdirSync(sourceDir, { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'cutdesk.db'), 'sqlite-content');
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, '.DS_Store'), 'meta');
    fs.writeFileSync(path.join(targetDir, 'Thumbs.db'), 'meta');

    const res = await migrateDataDirectory({ sourceDir, targetDir, pointerFilePath });
    expect(res.copiedFiles).toBe(1);
    expect(fs.readFileSync(path.join(targetDir, 'cutdesk.db'), 'utf8')).toBe('sqlite-content');
  });
});

describe('compareSemver 与 checkLatestGitHubRelease 更新检查', () => {
  it('准确比较 SemVer 2.0.0 版本与预发布标签', () => {
    expect(compareSemver('1.0.0', '1.0.0')).toBe(0);
    expect(compareSemver('v1.2.0', '1.1.9')).toBe(1);
    expect(compareSemver('0.9.5', '1.0.0')).toBe(-1);
    expect(compareSemver('1.0.0', '1.0.0-beta.2')).toBe(1);
    expect(compareSemver('1.0.0-beta.10', '1.0.0-beta.2')).toBe(1);
    expect(compareSemver('1.0.0-alpha.1', '1.0.0-beta.1')).toBe(-1);
  });

  it('检测 GitHub Releases 新版本并在异常时优雅降级不抛错', async () => {
    const mockFetchHasUpdate = vi.fn(async () =>
      new Response(
        JSON.stringify({
          tag_name: 'v1.2.0',
          html_url: 'https://github.com/cutdesk/cutdesk/releases/tag/v1.2.0',
          published_at: '2026-12-01T00:00:00Z',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    ) as unknown as typeof fetch;

    const updateFound = await checkLatestGitHubRelease('1.0.0', 'cutdesk/cutdesk', mockFetchHasUpdate);
    expect(updateFound.ok).toBe(true);
    expect(updateFound.hasUpdate).toBe(true);
    expect(updateFound.latestVersion).toBe('1.2.0');
    expect(updateFound.releaseUrl).toBe('https://github.com/cutdesk/cutdesk/releases/tag/v1.2.0');

    const mockFetchUpToDate = vi.fn(async () =>
      new Response(JSON.stringify({ tag_name: 'v1.2.0' }), { status: 200 }),
    ) as unknown as typeof fetch;
    const upToDate = await checkLatestGitHubRelease('1.2.0', 'cutdesk/cutdesk', mockFetchUpToDate);
    expect(upToDate.ok).toBe(true);
    expect(upToDate.hasUpdate).toBe(false);

    const mockFetchNetworkErr = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    const degraded = await checkLatestGitHubRelease('1.0.0', 'cutdesk/cutdesk', mockFetchNetworkErr);
    expect(degraded.ok).toBe(false);
    expect(degraded.hasUpdate).toBe(false);
    expect(degraded.message).toContain('ECONNREFUSED');
  });
});

describe('buildDesktopDiagnosticsBundle 脱敏诊断包与自检', () => {
  it('合并桌面壳元数据并彻底剥离所有明文密钥与握手令牌', async () => {
    const handshakeToken = 'handshake_secret_9a8b7c6d5e4f3a2b1c0d';
    const rawApiKey = 'sk-proj-RealSecretKey1234567890ABCDEF';

    const mockFetch = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      expect(String(input)).toBe('http://127.0.0.1:43210/api/v1/system/diagnostics-bundle');
      const headers = init?.headers as Record<string, string>;
      expect(headers['Authorization']).toBe(`Bearer ${handshakeToken}`);

      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            version: '0.1.0',
            sqliteJournalMode: 'wal',
            // 故意混入敏感键和令牌，验证桌面端二次脱敏护栏生效
            apiKey: rawApiKey,
            nested: {
              leakedHeader: `Bearer ${handshakeToken}`,
              debugNote: `token=${handshakeToken} key=${rawApiKey}`,
              googleLeak: 'AIzaSyFakeKey1234567890abcdefghijkLMN',
              cipherLeak: 'enc:v1:abc123:def456:ghi789',
              urlLeak: 'http://127.0.0.1:3456/api/v1/events?token=hs_secret_query_7788&foo=1',
            },
            providers: [{ id: 'p1', kind: 'openai-compat', maskedApiKey: 'sk-***CDEF' }],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const bundle = await buildDesktopDiagnosticsBundle({
      serverBaseUrl: 'http://127.0.0.1:43210',
      localHandshakeToken: handshakeToken,
      dataDir: '/tmp/cutdesk-data',
      appVersion: '0.1.0',
      runtimeVersions: { electron: '39.8.10', chrome: '142.0.0', node: '22.22.0' },
      platform: 'darwin',
      arch: 'arm64',
      fetchImpl: mockFetch,
    });

    expect(bundle.sanitized).toBe(true);
    expect(bundle.desktop.electronVersion).toBe('39.8.10');
    expect(bundle.desktop.chromeVersion).toBe('142.0.0');
    expect(bundle.desktop.platform).toBe('darwin');
    expect(bundle.desktop.arch).toBe('arm64');
    expect(bundle.desktop.dataDir).toBe('/tmp/cutdesk-data');
    expect(bundle.serverFetchError).toBeNull();

    const serialized = JSON.stringify(bundle);
    expect(serialized).not.toContain(handshakeToken);
    expect(serialized).not.toContain(rawApiKey);
    expect(serialized).not.toContain('AIzaSyFakeKey');
    expect(serialized).not.toContain('enc:v1:');
    expect(serialized).not.toContain('hs_secret_query_7788');
    expect(serialized).toContain('sk-***CDEF');
    expect(assertDiagnosticsSanitized(bundle, [handshakeToken]).safe).toBe(true);
  });

  it('assertDiagnosticsSanitized 精准拦截未脱敏明文密钥', () => {
    const check = assertDiagnosticsSanitized(
      {
        secretKey: 'plain-master-key',
        logLine: 'Authorization: Bearer supersecretvalue12345678',
      },
      ['supersecretvalue12345678'],
    );
    expect(check.safe).toBe(false);
    expect(check.violations.length).toBeGreaterThanOrEqual(2);
  });
});

describe('ffmpeg-bootstrap LGPL 探测优先级与合规声明', () => {
  it('按 CUTDESK_FFMPEG_PATH -> dataDir/bin -> PATH 排序并输出 LGPL 合规指引', () => {
    const darwinList = resolveFfmpegCandidatePaths({
      dataDir: '/Users/demo/CutDeskData',
      env: { CUTDESK_FFMPEG_PATH: '/opt/lgpl/bin/ffmpeg' },
      platform: 'darwin',
    });
    expect(darwinList.map((item) => item.source)).toEqual(['env', 'data-dir-bin', 'system-path']);
    expect(darwinList[0]?.ffmpegPath).toBe('/opt/lgpl/bin/ffmpeg');
    expect(darwinList[0]?.ffprobePath).toBe('/opt/lgpl/bin/ffprobe');
    expect(darwinList[1]?.ffmpegPath).toBe(path.join(path.resolve('/Users/demo/CutDeskData'), 'bin', 'ffmpeg'));

    const winList = resolveFfmpegCandidatePaths({
      dataDir: '/tmp/cutdesk-win',
      env: {},
      platform: 'win32',
    });
    expect(winList.map((item) => item.source)).toEqual(['data-dir-bin', 'system-path']);
    expect(winList[0]?.ffmpegPath.endsWith('ffmpeg.exe')).toBe(true);
    expect(winList[1]?.ffmpegPath).toBe('ffmpeg.exe');

    expect(LGPL_FFMPEG_COMPLIANCE_NOTICE).toContain('libopenh264');
    expect(LGPL_FFMPEG_COMPLIANCE_NOTICE).toContain('libx264');
    expect(buildFfmpegInstallGuide('/tmp/cutdesk-data', 'darwin')).toContain('LGPL');

    // macOS Finder 启动 PATH 补全验证
    const macPath = buildAugmentedDesktopPath('/usr/bin:/bin', 'darwin');
    expect(macPath).toContain('/opt/homebrew/bin');
    expect(macPath).toContain('/usr/local/bin');
  });
});
