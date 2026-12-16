import fs from 'node:fs';
import path from 'node:path';
import {
  createDefaultProviderRegistry,
  ProviderError,
  type ProviderPluginRegistry,
  type SafeHttpClientPort,
} from '@cutdesk/providers';
import { SkillOverlayLoader } from '@cutdesk/skills';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { Logger } from 'pino';
import { SubscriptionPiBridge } from './agent/pi-adapter/index.js';
import { ApprovalTokenStore } from './agent/safety-gate.js';
import { ChoreographyAckBus } from './agent/choreography-ack-bus.js';
import { DirectorSessionRegistry } from './agent/session-actor.js';
import { migrateLegacyDirectorTranscripts } from './agent/session-store.js';
import { SkillRuntime } from './agent/skill-runtime.js';
import { SessionUiStateCache } from './agent/state-diff-pulse.js';
import { PiTaskRunner } from './agent/task-runner.js';
import { VisionQaService } from './agent/vision-qa.js';
import { WorkspaceSnapshotCache } from './agent/workspace-snapshot-cache.js';
import {
  resolveServerConfig,
  type CutDeskServerConfig,
  type CutDeskServerOverrides,
} from './config/env.js';
import { openDatabase, type CutDeskDb, type DatabaseHandle } from './db/client.js';
import { runAutoMigrations } from './db/migrate.js';
import { assets, assetWardrobes, takes } from './db/schema/production.js';
import { JobBatchBarrier } from './engine/batch-barrier.js';
import { registerAssetJobHandlers } from './engine/asset-job-handlers.js';
import { registerM0BuiltinHandlers } from './engine/builtin-handlers.js';
import { registerAssetCommands } from './engine/commands/asset-commands.js';
import { registerCanvasCommands } from './engine/commands/canvas-commands.js';
import { registerScriptCommands } from './engine/commands/script-commands.js';
import { registerShotCommands } from './engine/commands/shot-commands.js';
import { CommandDispatcher, CommandExecutionError } from './engine/command-dispatcher.js';
import { registerExportJobHandler } from './engine/export-job-handler.js';
import { registerImageEditJobHandler } from './engine/image-edit-handler.js';
import { DurableJobEngine, type DurableJobEngineOptions } from './engine/job-engine.js';
import { registerShotJobHandlers } from './engine/shot-job-handlers.js';
import { SseHub, type SseHubOptions } from './engine/sse-hub.js';
import { UnifiedToolExporter } from './engine/tool-exporter.js';
import { MediaGcGuard } from './media/gc.js';
import { MediaIngestService } from './media/ingest.js';
import { SubscriptionService } from './providers/subscription-service.js';
import { SubscriptionVault } from './providers/subscription-vault.js';
import { mountAllApiRoutes } from './routes/mount-routes.js';
import { createAuthMiddleware } from './security/auth-middleware.js';
import { loadOrCreateSecretKey } from './security/crypto.js';
import { createLogger, closeLogger } from './security/logger.js';
import { PathTraversalError, resolveSafePath } from './security/path-guard.js';
import { applyPrivateSeedIfNeeded } from './security/private-seed.js';
import { createS3StagingUploadPort } from './security/s3-signer.js';
import { createSafeHttpClientPort } from './security/ssrf.js';

export interface CreateCutDeskServerOptions extends CutDeskServerOverrides {
  env?: Record<string, string | undefined>;
  sseOptions?: SseHubOptions;
  jobEngineOptions?: DurableJobEngineOptions;
  httpClient?: SafeHttpClientPort;
  providerRegistry?: ProviderPluginRegistry;
  migrationsFolder?: string;
  privateSeedPath?: string;
  bundledSeedDir?: string;
}

export interface CutDeskServerInstance {
  app: Hono;
  config: CutDeskServerConfig;
  db: CutDeskDb;
  sqlite: DatabaseHandle['sqlite'];
  logger: Logger;
  sseHub: SseHub;
  batchBarrier: JobBatchBarrier;
  jobEngine: DurableJobEngine;
  commandDispatcher: CommandDispatcher;
  toolExporter: UnifiedToolExporter;
  providerRegistry: ProviderPluginRegistry;
  skillLoader: SkillOverlayLoader;
  mediaIngest: MediaIngestService;
  mediaGc: MediaGcGuard;
  approvalStore: ApprovalTokenStore;
  taskRunner: PiTaskRunner;
  directorRegistry: DirectorSessionRegistry;
  uiStateCache: SessionUiStateCache;
  workspaceSnapshotCache: WorkspaceSnapshotCache;
  subscriptionService: SubscriptionService;
  /** 写出运行时端口与本机握手锁文件（0o600，供对外 mcp-stdio.ts 薄代理桥读取） */
  writeRuntimeLockFile: (actualPort: number) => string;
  removeRuntimeLockFile: () => void;
  close: () => void;
}

const STATIC_MIME: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};
const staticMimeType = (filePath: string) => STATIC_MIME[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';

/** 导出无副作用的 CutDesk 服务内核工厂（同时服务独立 Node/Docker 与 Electron UtilityProcess） */
export function createCutDeskServer(
  options: CreateCutDeskServerOptions = {},
): CutDeskServerInstance {
  const config = resolveServerConfig(options, options.env);
  const logger = createLogger(
    config.logLevel,
    config.logLevel !== 'silent'
      ? { logFilePath: path.join(config.dataDir, 'logs', 'cutdesk.log') }
      : undefined,
  );
  const masterKey = loadOrCreateSecretKey(config.dataDir, config.secretKey);
  const dbHandle = openDatabase(config.dbPath);

  const migrationResult = runAutoMigrations(dbHandle, {
    dataDir: config.dataDir,
    dbPath: config.dbPath,
    migrationsFolder: options.migrationsFolder,
  });
  if (migrationResult.appliedPending) {
    logger.info({ backupFilePath: migrationResult.backupFilePath }, 'SQLite 自动迁移执行完成');
  }
  const migratedSessions = migrateLegacyDirectorTranscripts(dbHandle.db, config.dataDir);
  if (migratedSessions > 0) {
    logger.info({ migratedSessions }, '老库总导演历史会话已幂等迁移至 Pi JSONL');
  }

  applyPrivateSeedIfNeeded({
    db: dbHandle.db,
    masterKey,
    dataDir: config.dataDir,
    explicitPath: options.privateSeedPath,
    bundledSeedDir: options.bundledSeedDir,
    logger,
  });

  const sseHub = new SseHub(options.sseOptions);
  const batchBarrier = new JobBatchBarrier(dbHandle.db, sseHub, logger);
  const jobEngine = new DurableJobEngine(
    dbHandle.db,
    sseHub,
    batchBarrier,
    logger,
    options.jobEngineOptions,
  );
  const approvalStore = new ApprovalTokenStore();
  const commandDispatcher = new CommandDispatcher(dbHandle.db, sseHub, approvalStore, dbHandle.sqlite);
  const toolExporter = new UnifiedToolExporter(commandDispatcher);
  const providerRegistry = options.providerRegistry ?? createDefaultProviderRegistry();
  const skillLoader = new SkillOverlayLoader({ dataDir: config.dataDir });
  const mediaIngest = new MediaIngestService(dbHandle.db, config.dataDir);
  const mediaGc = new MediaGcGuard(dbHandle.db, config.dataDir);
  const httpClient = options.httpClient ?? createSafeHttpClientPort();
  const mediaProcessor = mediaIngest.createMediaProcessorPort();
  const s3Staging = createS3StagingUploadPort(dbHandle.db, masterKey, httpClient);
  const taskRunner = new PiTaskRunner(skillLoader);
  const subscriptionVault = new SubscriptionVault(dbHandle.db, masterKey);
  const subscriptionBridge = new SubscriptionPiBridge(subscriptionVault);
  const subscriptionService = new SubscriptionService({
    db: dbHandle.db,
    dataDir: config.dataDir,
    httpClient,
    vault: subscriptionVault,
    bridge: subscriptionBridge,
  });
  const uiStateCache = new SessionUiStateCache();
  const workspaceSnapshotCache = new WorkspaceSnapshotCache();
  const choreographyAckBus = new ChoreographyAckBus();
  const skillRuntime = new SkillRuntime(config.dataDir, dbHandle.db);
  const visionQa = new VisionQaService(dbHandle.db, mediaIngest, {
    masterKey,
    httpClient,
    taskRunner,
    subscriptionBridge,
  });
  const directorRegistry = new DirectorSessionRegistry({
    dataDir: config.dataDir,
    db: dbHandle.db,
    masterKey,
    httpClient,
    subscriptionBridge,
    mediaIngest,
    providerRegistry,
    mediaProcessor,
    s3Staging,
    logger,
    sseHub,
    batchBarrier,
    jobEngine,
    commandDispatcher,
    toolExporter,
    approvalStore,
    skillRuntime,
    visionQa,
    taskRunner,
    uiCache: uiStateCache,
    workspaceSnapshotCache,
    choreographyAckBus,
  });

  // 为零引用计数媒体 GC 注册生产图谱引用检查（assets / wardrobes / takes）
  mediaGc.registerReferenceCounter((mediaId) =>
    dbHandle.db.select({ id: assets.id }).from(assets).where(eq(assets.identityPortraitMediaId, mediaId)).all().length
    + dbHandle.db.select({ id: assetWardrobes.id }).from(assetWardrobes).where(eq(assetWardrobes.wardrobeMediaId, mediaId)).all().length
    + dbHandle.db.select({ id: takes.id }).from(takes).where(eq(takes.mediaFileId, mediaId)).all().length,
  );

  const mediaJobDeps = {
    db: dbHandle.db, masterKey, httpClient, mediaProcessor, s3Staging, providerRegistry, mediaIngest, sseHub, jobEngine,
  };
  registerM0BuiltinHandlers({ ...mediaJobDeps, commandDispatcher });
  registerScriptCommands(dbHandle.sqlite, dbHandle.db, commandDispatcher);
  registerAssetCommands(dbHandle.sqlite, dbHandle.db, commandDispatcher);
  registerShotCommands(dbHandle.sqlite, dbHandle.db, commandDispatcher);
  registerCanvasCommands(dbHandle.sqlite, dbHandle.db, commandDispatcher);
  registerAssetJobHandlers(mediaJobDeps);
  registerImageEditJobHandler({ ...mediaJobDeps, dataDir: config.dataDir });
  registerShotJobHandlers({ ...mediaJobDeps, dataDir: config.dataDir });
  registerExportJobHandler({ db: dbHandle.db, dataDir: config.dataDir, mediaIngest, sseHub, jobEngine });

  const app = new Hono();
  app.use(
    '/api/*',
    cors({
      origin: (origin) => {
        if (!origin) return '*';
        if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) return origin;
        return null;
      },
      allowHeaders: ['Content-Type', 'Authorization', 'Last-Event-ID'],
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    }),
  );
  app.use(
    '/api/*',
    createAuthMiddleware({
      accessToken: config.accessToken,
      localHandshakeToken: config.localHandshakeToken,
    }),
  );

  const deps = {
    config,
    sqlite: dbHandle.sqlite,
    db: dbHandle.db,
    logger,
    masterKey,
    httpClient,
    mediaProcessor,
    s3Staging,
    providerRegistry,
    skillLoader,
    taskRunner,
    directorRegistry,
    uiStateCache,
    workspaceSnapshotCache,
    choreographyAckBus,
    mediaIngest,
    mediaGc,
    sseHub,
    jobEngine,
    commandDispatcher,
    toolExporter,
    subscriptionBridge,
    subscriptionService,
  };

  mountAllApiRoutes(app, deps);

  if (config.staticWebDir && fs.existsSync(config.staticWebDir)) {
    const webDir = config.staticWebDir;
    app.get('*', (c) => {
      if (c.req.path.startsWith('/api/')) {
        return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '接口路由不存在。' } }, 404);
      }
      const rel = c.req.path === '/' ? 'index.html' : c.req.path.replace(/^\/+/, '');
      let target: string;
      try {
        target = resolveSafePath(webDir, rel);
      } catch (_err) {
        return c.json(
          { ok: false, error: { code: 'PATH_TRAVERSAL_BLOCKED', message: '静态资源路径非法。' } },
          403,
        );
      }
      if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
        target = resolveSafePath(webDir, 'index.html');
      }
      const bytes = fs.readFileSync(target);
      return new Response(bytes, {
        status: 200,
        headers: { 'Content-Type': staticMimeType(target) },
      });
    });
  }

  app.onError((err, c) => {
    if (err instanceof SyntaxError) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: '请求体 JSON 格式不合法。' } },
        400,
      );
    }
    if (err instanceof PathTraversalError) {
      return c.json({ ok: false, error: { code: err.code, message: err.message } }, 403);
    }
    if (err instanceof ProviderError) {
      const status = err.code === 'NOT_FOUND' ? 404 : err.code === 'CONFLICT' ? 409 : 400;
      return c.json({ ok: false, error: { code: err.code, message: err.message } }, status);
    }
    if (err instanceof CommandExecutionError) {
      const status = err.code === 'NOT_FOUND' ? 404 : err.code === 'CONFLICT' ? 409 : 400;
      return c.json({ ok: false, error: { code: err.code, message: err.message } }, status);
    }
    logger.error({ err }, '服务端未捕获异常');
    return c.json(
      { ok: false, error: { code: 'INTERNAL_ERROR', message: '服务器内部处理异常，请查看脱敏日志。' } },
      500,
    );
  });

  const runtimeLockPath = path.join(config.dataDir, 'server.runtime.json');
  const writeRuntimeLockFile = (actualPort: number): string => {
    fs.mkdirSync(config.dataDir, { recursive: true });
    const payload = {
      pid: process.pid,
      host: config.host,
      port: actualPort,
      localHandshakeToken: config.localHandshakeToken ?? config.accessToken ?? null,
      startedAt: new Date().toISOString(),
    };
    fs.writeFileSync(runtimeLockPath, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    return runtimeLockPath;
  };

  const removeRuntimeLockFile = (): void => {
    if (fs.existsSync(runtimeLockPath)) fs.unlinkSync(runtimeLockPath);
  };

  const close = (): void => {
    subscriptionBridge.close();
    choreographyAckBus.close();
    directorRegistry.close();
    jobEngine.close();
    sseHub.close();
    removeRuntimeLockFile();
    if (dbHandle.sqlite.open) {
      dbHandle.close();
    }
    closeLogger(logger);
  };

  return {
    app,
    config,
    db: dbHandle.db,
    sqlite: dbHandle.sqlite,
    logger,
    sseHub,
    batchBarrier,
    jobEngine,
    commandDispatcher,
    toolExporter,
    providerRegistry,
    skillLoader,
    mediaIngest,
    mediaGc,
    approvalStore,
    taskRunner,
    directorRegistry,
    uiStateCache,
    workspaceSnapshotCache,
    subscriptionService,
    writeRuntimeLockFile,
    removeRuntimeLockFile,
    close,
  };
}
