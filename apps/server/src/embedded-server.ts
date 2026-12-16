import { serve, type ServerType } from '@hono/node-server';
import {
  createCutDeskServer,
  type CreateCutDeskServerOptions,
  type CutDeskServerInstance,
} from './app.js';
import { closeLogger } from './security/logger.js';

/** 内嵌模式启动选项（透传外部私有种子路径与打包态内置种子目录） */
export interface EmbeddedServerOptions extends CreateCutDeskServerOptions {
  privateSeedPath?: string;
  bundledSeedDir?: string;
}

/** 内嵌模式运行中的服务端句柄（供 Electron UtilityProcess 宿主与集成测试统一托管） */
export interface EmbeddedCutDeskServerHandle {
  readonly host: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly localHandshakeToken: string | undefined;
  readonly runtimeLockPath: string;
  readonly instance: CutDeskServerInstance;
  readonly httpServer: ServerType;
  /** 查询当前 SQLite 中排队、运行中或轮询中的活跃任务数 */
  getActiveJobCount: () => number;
  /** 幂等优雅关停：停 HTTP、收拢核心引擎、执行 WAL checkpoint(TRUNCATE) 并清理锁文件 */
  checkpointAndClose: () => Promise<void>;
}

function formatBaseUrl(host: string, port: number): string {
  const hostPart = host.includes(':') ? `[${host}]` : host;
  return `http://${hostPart}:${port}`;
}

function closeHttpServer(httpServer: ServerType): Promise<void> {
  return new Promise((resolve) => {
    if (!httpServer.listening) {
      resolve();
      return;
    }
    httpServer.close(() => resolve());
    // 主动释放 SSE / Keep-Alive 长连接，避免桌面端退出被悬空连接阻塞
    if (
      'closeAllConnections' in httpServer &&
      typeof httpServer.closeAllConnections === 'function'
    ) {
      httpServer.closeAllConnections();
    }
  });
}

/** 启动内嵌式 CutDesk HTTP 服务内核（支持 port: 0 随机端口与退出前 WAL 安全落盘） */
export async function startEmbeddedCutDeskServer(
  options: EmbeddedServerOptions = {},
): Promise<EmbeddedCutDeskServerHandle> {
  const instance = createCutDeskServer(options);
  instance.jobEngine.recoverInFlightJobs();

  const { httpServer, actualPort } = await new Promise<{
    httpServer: ServerType;
    actualPort: number;
  }>((resolve, reject) => {
    let settled = false;
    const onListenError = (err: Error) => {
      if (settled) return;
      settled = true;
      instance.close();
      reject(err);
    };

    const server = serve(
      {
        fetch: instance.app.fetch,
        hostname: instance.config.host,
        port: instance.config.port,
      },
      (info) => {
        if (settled) return;
        settled = true;
        server.off('error', onListenError);
        resolve({ httpServer: server, actualPort: info.port });
      },
    );
    server.once('error', onListenError);
  });

  const runtimeLockPath = instance.writeRuntimeLockFile(actualPort);
  const baseUrl = formatBaseUrl(instance.config.host, actualPort);
  instance.logger.info(
    {
      host: instance.config.host,
      port: actualPort,
      dataDir: instance.config.dataDir,
      runtimeLockPath,
    },
    'CutDesk 内嵌服务端内核已启动',
  );

  let closed = false;
  let closingPromise: Promise<void> | null = null;

  const getActiveJobCount = (): number => {
    if (closed || !instance.sqlite.open) return 0;
    const row = instance.sqlite
      .prepare("SELECT COUNT(*) AS count FROM jobs WHERE status IN ('queued', 'running', 'polling')")
      .get() as { count: number };
    return row.count;
  };

  const checkpointAndClose = (): Promise<void> => {
    if (closingPromise) return closingPromise;
    closingPromise = (async () => {
      await closeHttpServer(httpServer);
      instance.directorRegistry.close();
      instance.jobEngine.close();
      instance.sseHub.close();
      if (instance.sqlite.open) {
        instance.sqlite.pragma('wal_checkpoint(TRUNCATE)');
      }
      instance.removeRuntimeLockFile();
      if (instance.sqlite.open) {
        instance.sqlite.close();
      }
      closeLogger(instance.logger);
      closed = true;
    })();
    return closingPromise;
  };

  return {
    host: instance.config.host,
    port: actualPort,
    baseUrl,
    localHandshakeToken: instance.config.localHandshakeToken,
    runtimeLockPath,
    instance,
    httpServer,
    getActiveJobCount,
    checkpointAndClose,
  };
}
