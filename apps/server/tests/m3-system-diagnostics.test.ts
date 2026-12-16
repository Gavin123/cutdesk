import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { mcpServers } from '../src/db/schema/agent.js';
import { jobs, projects, providerConfigs } from '../src/db/schema/foundation.js';
import { assets, episodes } from '../src/db/schema/production.js';
import {
  startEmbeddedCutDeskServer,
  type EmbeddedCutDeskServerHandle,
} from '../src/embedded-server.js';
import { encryptMcpConfigForStorage } from '../src/mcp/mcp-config-crypto.js';
import { probeFfmpegCapabilities } from '../src/media/ffmpeg-runner.js';
import { encryptSecret } from '../src/security/crypto.js';
import { createLogger, readRecentRedactedLogs } from '../src/security/logger.js';

const tempDirs: string[] = [];
const activeHandles: EmbeddedCutDeskServerHandle[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeHandles.length > 0) {
    await activeHandles.pop()!.checkpointAndClose();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('M3 内嵌服务内核、运行态观测与脱敏诊断包', () => {
  it('startEmbeddedCutDeskServer 支持随机端口启动、鉴权状态查询、活跃任务统计与幂等 WAL 关停', async () => {
    const dataDir = createTempDir('cutdesk-m3-embed-');
    const handle = await startEmbeddedCutDeskServer({
      dataDir,
      port: 0,
      localHandshakeToken: 'hs_embed_test',
      logLevel: 'info',
    });
    activeHandles.push(handle);

    expect(handle.port).toBeGreaterThan(0);
    expect(handle.baseUrl).toBe(`http://127.0.0.1:${handle.port}`);
    expect(fs.existsSync(handle.runtimeLockPath)).toBe(true);

    const lockContent = JSON.parse(fs.readFileSync(handle.runtimeLockPath, 'utf8')) as {
      port: number;
      localHandshakeToken: string;
    };
    expect(lockContent.port).toBe(handle.port);
    expect(lockContent.localHandshakeToken).toBe('hs_embed_test');

    // 日志文件应自动创建并记录启动日志
    const logFilePath = path.join(dataDir, 'logs', 'cutdesk.log');
    expect(fs.existsSync(logFilePath)).toBe(true);

    // /api/v1/health 免鉴权可通
    const healthRes = await fetch(`${handle.baseUrl}/api/v1/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { ok: boolean; data: { status: string } };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.data.status).toBe('ok');

    // /api/v1/system/runtime-status 受鉴权保护
    const unauthRes = await fetch(`${handle.baseUrl}/api/v1/system/runtime-status`);
    expect(unauthRes.status).toBe(401);

    // 插入多种状态的任务，验证仅 queued / running / polling 计入活跃任务
    const now = new Date().toISOString();
    const jobStatuses = ['queued', 'running', 'polling', 'succeeded', 'failed', 'cancelled'] as const;
    for (const [idx, status] of jobStatuses.entries()) {
      handle.instance.db
        .insert(jobs)
        .values({
          id: `job_embed_${idx}`,
          projectId: 'prj_embed_1',
          jobType: 'image.generate',
          status,
          initiator: 'user',
          createdAt: now,
          updatedAt: now,
        })
        .run();
    }

    expect(handle.getActiveJobCount()).toBe(3);

    const statusRes = await fetch(`${handle.baseUrl}/api/v1/system/runtime-status`, {
      headers: { Authorization: 'Bearer hs_embed_test' },
    });
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      ok: boolean;
      data: {
        version: string;
        platform: string;
        arch: string;
        nodeVersion: string;
        dataDir: string;
        binDir: string;
        dbPath: string;
        sqliteJournalMode: string;
        activeJobCount: number;
        ffmpeg: { available: boolean; source: string };
        optionalTools: { ytDlp: { available: boolean; version: string | null } };
      };
    };
    expect(statusJson.ok).toBe(true);
    expect(statusJson.data.version).toBe('0.1.0');
    expect(statusJson.data.platform).toBe(process.platform);
    expect(statusJson.data.arch).toBe(process.arch);
    expect(statusJson.data.nodeVersion).toBe(process.version);
    expect(statusJson.data.dataDir).toBe(path.resolve(dataDir));
    expect(statusJson.data.binDir).toBe(path.join(path.resolve(dataDir), 'bin'));
    expect(statusJson.data.dbPath).toBe(path.join(path.resolve(dataDir), 'cutdesk.db'));
    expect(statusJson.data.sqliteJournalMode.toLowerCase()).toBe('wal');
    expect(statusJson.data.activeJobCount).toBe(3);
    expect(['env', 'data_dir', 'path', 'missing']).toContain(statusJson.data.ffmpeg.source);
    expect(typeof statusJson.data.optionalTools.ytDlp.available).toBe('boolean');

    // 执行 WAL checkpoint(TRUNCATE) 并幂等关停
    await handle.checkpointAndClose();
    await handle.checkpointAndClose();

    expect(fs.existsSync(handle.runtimeLockPath)).toBe(false);
    expect(handle.getActiveJobCount()).toBe(0);

    const walPath = `${handle.instance.config.dbPath}-wal`;
    if (fs.existsSync(walPath)) {
      expect(fs.statSync(walPath).size).toBe(0);
    }

    // 确认数据已完整合并进主库文件
    const verifyDb = new Database(handle.instance.config.dbPath, { readonly: true });
    try {
      const row = verifyDb.prepare('SELECT COUNT(*) AS count FROM jobs').get() as { count: number };
      expect(row.count).toBe(6);
    } finally {
      verifyDb.close();
    }
  });

  it('GET /api/v1/system/diagnostics-bundle 严格脱敏且绝不泄露剧本正文、明文/密文 API Key、MCP Token 与日志凭据', async () => {
    const dataDir = createTempDir('cutdesk-m3-diag-');
    const handle = await startEmbeddedCutDeskServer({
      dataDir,
      port: 0,
      localHandshakeToken: 'hs_diag_token_999',
      logLevel: 'info',
    });
    activeHandles.push(handle);

    const now = new Date().toISOString();
    const secretScriptTitle = '绝密未上映剧目_SECRET_TITLE_7788';
    const secretScriptBody = '第一幕：绝密未公开大结局剧本正文_PRIVATE_SCRIPT_BODY_9527';
    const secretAssetPrompt = '绝密角色外观设定_PRIVATE_ASSET_PROMPT_6611';
    const plaintextProviderKey = 'sk-live-super-secret-provider-key-9876543210';
    const mcpAuthSecret = 'mcp_top_secret_bearer_token_888999';
    const mcpEnvGoogleKey = 'AIzaSyD1234567890abcdefghijkLMNOP';

    // 1. 写入真实剧目、含隐私剧本与资产
    handle.instance.db
      .insert(projects)
      .values({
        id: 'prj_diag_secret',
        title: secretScriptTitle,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    handle.instance.db
      .insert(episodes)
      .values({
        id: 'ep_diag_secret',
        projectId: 'prj_diag_secret',
        episodeNo: 1,
        title: '第一集_绝密标题',
        rawScript: secretScriptBody,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    handle.instance.db
      .insert(assets)
      .values({
        id: 'ast_diag_secret',
        projectId: 'prj_diag_secret',
        assetType: 'character',
        name: '绝密主角',
        semanticTag: '@绝密主角',
        portraitGenPrompt: secretAssetPrompt,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    // 2. 写入带真实明文 API Key（AES-256-GCM 加密）的渠道
    const masterKey = Buffer.from(
      fs.readFileSync(path.join(dataDir, 'secret.key'), 'utf8').trim(),
      'utf8',
    );
    expect(masterKey.length).toBeGreaterThanOrEqual(32);

    const createProviderRes = await fetch(`${handle.baseUrl}/api/v1/providers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer hs_diag_token_999',
      },
      body: JSON.stringify({
        providerId: 'openai-compat',
        name: '测试脱敏文本渠道',
        modality: 'text',
        baseUrl: 'https://admin:topsecret_pass@api.example.com/v1?api_key=leak_url_999',
        apiKey: plaintextProviderKey,
        defaultModel: 'gpt-4o-mini',
        enabled: true,
      }),
    });
    expect(createProviderRes.status).toBe(201);

    // 3. 写入含明文 Authorization Header 与环境变量密钥的外部 MCP
    const createMcpRes = await fetch(`${handle.baseUrl}/api/v1/mcp-clients`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer hs_diag_token_999',
      },
      body: JSON.stringify({
        name: '外部秘密 MCP',
        transport: 'streamable_http',
        config: {
          url: 'https://mcp.example.com/rpc',
          headers: { Authorization: `Bearer ${mcpAuthSecret}` },
          env: { GOOGLE_API_KEY: mcpEnvGoogleKey },
        },
        enabled: true,
      }),
    });
    expect(createMcpRes.status).toBe(201);

    // 额外通过直写表再插一条 stdio MCP，验证即便底层库有密文也绝不透出
    const dummyKey = Buffer.alloc(32, 7);
    handle.instance.db
      .insert(mcpServers)
      .values({
        id: 'mcp_raw_direct',
        name: '直写测试 MCP',
        transport: 'stdio',
        configJson: encryptMcpConfigForStorage(
          {
            command: 'node',
            args: ['bridge.js'],
            env: { RAW_TOKEN: 'sk-direct_mcp_secret_4455' },
            headers: {},
            allowLocalService: false,
            timeoutMs: 15_000,
            maxOutputBytes: 65_536,
          },
          dummyKey,
        ),
        enabled: false,
        lastProbeAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    // 再插一条用错误密钥加密的渠道，验证损坏密文不会阻断诊断包导出且不泄露密文
    handle.instance.db
      .insert(providerConfigs)
      .values({
        id: 'prv_corrupt_key',
        providerId: 'openai-compat',
        name: '异常密钥渠道',
        modality: 'image',
        baseUrl: 'https://img.example.com',
        encryptedApiKey: encryptSecret('sk-corrupt-secret-00001111', dummyKey),
        defaultModel: 'dall-e-3',
        enabled: true,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    // 4. 向日志文件写入模拟潜在泄露凭据行
    const logFilePath = path.join(dataDir, 'logs', 'cutdesk.log');
    fs.appendFileSync(
      logFilePath,
      [
        '{"level":50,"msg":"upstream failed with Authorization: Bearer secret_123"}',
        '{"level":40,"msg":"leak check sk-rawlog_secret_abcdef12 and AIzaSyRawLogSecretKey123456789012"}',
        '{"level":30,"msg":"sse query ?token=hs_query_secret_5566"}',
      ].join('\n') + '\n',
      'utf8',
    );

    const diagRes = await fetch(`${handle.baseUrl}/api/v1/system/diagnostics-bundle`, {
      headers: { Authorization: 'Bearer hs_diag_token_999' },
    });
    expect(diagRes.status).toBe(200);

    const diagBody = (await diagRes.json()) as {
      ok: boolean;
      data: {
        generatedAt: string;
        appVersion: string;
        runtime: {
          platform: string;
          arch: string;
          release: string;
          nodeVersion: string;
          uptimeSec: number;
          totalMemMb: number;
          freeMemMb: number;
        };
        paths: { dataDir: string; dbSizeBytes: number };
        sqlite: { journalMode: string; activeJobCount: number };
        ffmpeg: { available: boolean; source: string };
        providers: Array<Record<string, unknown>>;
        mcpServers: Array<Record<string, unknown>>;
        recentLogs: string[];
      };
    };

    expect(diagBody.ok).toBe(true);
    expect(diagBody.data.appVersion).toBe('0.1.0');
    expect(diagBody.data.paths.dataDir).toBe(path.resolve(dataDir));
    expect(diagBody.data.paths.dbSizeBytes).toBeGreaterThan(0);
    expect(diagBody.data.sqlite.journalMode.toLowerCase()).toBe('wal');
    expect(diagBody.data.runtime.totalMemMb).toBeGreaterThan(0);

    // 校验 providers 仅含严格白名单字段、密钥脱敏且 baseUrl 已剥离认证与查询串
    const normalProvider = diagBody.data.providers.find((p) => p['name'] === '测试脱敏文本渠道');
    expect(normalProvider).toBeDefined();
    expect(normalProvider!['baseUrl']).toBe('https://api.example.com/v1');
    const serializedDiag = JSON.stringify(diagBody.data);
    expect(serializedDiag).not.toContain('topsecret_pass');
    expect(serializedDiag).not.toContain('leak_url_999');
    expect(Object.keys(normalProvider!).sort()).toEqual([
      'baseUrl',
      'defaultModel',
      'enabled',
      'hasRelayProfile',
      'id',
      'maskedApiKey',
      'modality',
      'name',
      'providerId',
    ]);
    expect(normalProvider!['maskedApiKey']).toBe('sk-l****3210');

    // 校验 mcpServers 仅含 5 个白名单字段，无 config / configJson
    expect(diagBody.data.mcpServers.length).toBe(2);
    for (const item of diagBody.data.mcpServers) {
      expect(Object.keys(item).sort()).toEqual([
        'enabled',
        'id',
        'lastProbeAt',
        'name',
        'transport',
      ]);
    }

    // 校验日志二次脱敏生效
    const joinedLogs = diagBody.data.recentLogs.join('\n');
    expect(joinedLogs).toContain('Bearer [REDACTED]');
    expect(joinedLogs).toContain('[REDACTED]');

    // 全文序列化零泄露断言
    const serialized = JSON.stringify(diagBody);
    expect(serialized).not.toContain(plaintextProviderKey);
    expect(serialized).not.toContain('enc:v1:');
    expect(serialized).not.toContain(mcpAuthSecret);
    expect(serialized).not.toContain(mcpEnvGoogleKey);
    expect(serialized).not.toContain('sk-direct_mcp_secret_4455');
    expect(serialized).not.toContain('sk-corrupt-secret-00001111');
    expect(serialized).not.toContain('secret_123');
    expect(serialized).not.toContain('sk-rawlog_secret_abcdef12');
    expect(serialized).not.toContain('AIzaSyRawLogSecretKey123456789012');
    expect(serialized).not.toContain('hs_query_secret_5566');
    expect(serialized).not.toContain(secretScriptTitle);
    expect(serialized).not.toContain(secretScriptBody);
    expect(serialized).not.toContain(secretAssetPrompt);
  });

  it('probeFfmpegCapabilities 按 env -> dataDir/bin -> path 优先级探测并正确标记 source', async () => {
    const prevFfmpegEnv = process.env['CUTDESK_FFMPEG_PATH'];
    const prevFfprobeEnv = process.env['CUTDESK_FFPROBE_PATH'];
    const prevDataDirEnv = process.env['CUTDESK_DATA_DIR'];

    try {
      delete process.env['CUTDESK_FFMPEG_PATH'];
      delete process.env['CUTDESK_FFPROBE_PATH'];
      delete process.env['CUTDESK_DATA_DIR'];

      // 1. 临时 dataDir/bin 下放置可执行 mock 脚本，验证优先识别为 data_dir
      const dataDir = createTempDir('cutdesk-m3-ffmpeg-');
      const binDir = path.join(dataDir, 'bin');
      fs.mkdirSync(binDir, { recursive: true });

      const exeSuffix = process.platform === 'win32' ? '.exe' : '';
      const mockFfmpeg = path.join(binDir, `ffmpeg${exeSuffix}`);
      const mockFfprobe = path.join(binDir, `ffprobe${exeSuffix}`);

      if (process.platform !== 'win32') {
        fs.writeFileSync(
          mockFfmpeg,
          [
            '#!/bin/sh',
            'if [ "$1" = "-version" ]; then',
            '  echo "ffmpeg version 7.1-cutdesk-mock"',
            '  exit 0',
            'fi',
            'if [ "$2" = "-encoders" ]; then',
            '  echo " V..... libopenh264          OpenH264 H.264"',
            '  exit 0',
            'fi',
            'exit 0',
          ].join('\n') + '\n',
          { mode: 0o755 },
        );
        fs.writeFileSync(mockFfprobe, '#!/bin/sh\necho "1.0"\n', { mode: 0o755 });

        const caps = await probeFfmpegCapabilities(true, dataDir);
        expect(caps.available).toBe(true);
        expect(caps.source).toBe('data_dir');
        expect(caps.ffmpegPath).toBe(mockFfmpeg);
        expect(caps.ffprobePath).toBe(mockFfprobe);
        expect(caps.version).toBe('ffmpeg version 7.1-cutdesk-mock');
        expect(caps.selectedVideoEncoder).toBe('libopenh264');
        expect(caps.availableLgplEncoders).toEqual(['libopenh264']);
      }

      // 2. 临时 dataDir/bin 下放置不可执行假文件，验证路径仍优先指向 data_dir 且不可用时标记 missing
      const brokenDataDir = createTempDir('cutdesk-m3-ffmpeg-broken-');
      const brokenBinDir = path.join(brokenDataDir, 'bin');
      fs.mkdirSync(brokenBinDir, { recursive: true });
      const fakeBinary = path.join(brokenBinDir, `ffmpeg${exeSuffix}`);
      fs.writeFileSync(fakeBinary, 'not-a-real-binary', { mode: 0o644 });

      const brokenCaps = await probeFfmpegCapabilities(true, brokenDataDir);
      expect(brokenCaps.available).toBe(false);
      expect(brokenCaps.source).toBe('missing');
      expect(brokenCaps.ffmpegPath).toBe(fakeBinary);
    } finally {
      if (prevFfmpegEnv === undefined) delete process.env['CUTDESK_FFMPEG_PATH'];
      else process.env['CUTDESK_FFMPEG_PATH'] = prevFfmpegEnv;
      if (prevFfprobeEnv === undefined) delete process.env['CUTDESK_FFPROBE_PATH'];
      else process.env['CUTDESK_FFPROBE_PATH'] = prevFfprobeEnv;
      if (prevDataDirEnv === undefined) delete process.env['CUTDESK_DATA_DIR'];
      else process.env['CUTDESK_DATA_DIR'] = prevDataDirEnv;
      await probeFfmpegCapabilities(true);
    }
  });

  it('createLogger 启动前自动轮转超过 5MB 的日志文件且 readRecentRedactedLogs 截断尾部行数', () => {
    const dir = createTempDir('cutdesk-m3-logrotate-');
    const logPath = path.join(dir, 'logs', 'cutdesk.log');
    fs.mkdirSync(path.dirname(logPath), { recursive: true });

    // 制造超过 5MB 的历史日志
    fs.writeFileSync(logPath, Buffer.alloc(5 * 1024 * 1024 + 64, 'a'));

    const logger = createLogger('info', { logFilePath: logPath });
    logger.info({ apiKey: 'sk-should-be-redacted-by-pino' }, 'rotation-check-line');

    expect(fs.existsSync(`${logPath}.1`)).toBe(true);
    expect(fs.statSync(logPath).size).toBeLessThan(1024 * 1024);

    const lines = readRecentRedactedLogs(logPath, 5);
    expect(lines.length).toBeGreaterThanOrEqual(1);
    expect(lines.join('\n')).toContain('rotation-check-line');
    expect(lines.join('\n')).not.toContain('sk-should-be-redacted-by-pino');
  });
});
