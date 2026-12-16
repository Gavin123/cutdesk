import { serve } from '@hono/node-server';
import { createCutDeskServer } from './app.js';

const serverInstance = createCutDeskServer();
serverInstance.jobEngine.recoverInFlightJobs();

const httpServer = serve(
  {
    fetch: serverInstance.app.fetch,
    hostname: serverInstance.config.host,
    port: serverInstance.config.port,
  },
  (info) => {
    serverInstance.writeRuntimeLockFile(info.port);
    serverInstance.logger.info(
      { host: serverInstance.config.host, port: info.port, dataDir: serverInstance.config.dataDir },
      'CutDesk 服务端内核已启动',
    );
  },
);

let shuttingDown = false;
function gracefulShutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  serverInstance.logger.info({ signal }, '收到退出信号，正在优雅释放服务资源');
  httpServer.close(() => {
    serverInstance.close();
    process.exit(0);
  });
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
