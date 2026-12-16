import fs from 'node:fs';
import path from 'node:path';
import type Electron from 'electron';
import {
  startEmbeddedCutDeskServer,
  type EmbeddedCutDeskServerHandle,
} from '@cutdesk/server/embedded';

/** 主进程 -> UtilityProcess 指令契约 */
export type UtilityHostInboundMessage =
  | {
      type: 'start';
      staticWebDir?: string;
      dataDir: string;
      localHandshakeToken: string;
      ffmpegPath?: string;
      ffprobePath?: string;
      port?: number;
      privateSeedPath?: string;
      bundledSeedDir?: string;
    }
  | {
      type: 'query-active-jobs';
      reqId: string;
    }
  | {
      type: 'shutdown';
      reqId: string;
    };

/** UtilityProcess -> 主进程回执契约 */
export type UtilityHostOutboundMessage =
  | {
      type: 'ready';
      host: string;
      port: number;
      dataDir: string;
      localHandshakeToken: string;
    }
  | {
      type: 'active-jobs';
      reqId: string;
      count: number;
    }
  | {
      type: 'shutdown-ok';
      reqId: string;
    }
  | {
      type: 'error';
      reqId?: string;
      message: string;
    };

let activeHandle: EmbeddedCutDeskServerHandle | null = null;
let isShuttingDown = false;

/** 获取 UtilityProcess 父进程通信端口（独立 Node 调试态为 undefined） */
function getParentPort(): Electron.ParentPort | undefined {
  return (process as NodeJS.Process & { parentPort?: Electron.ParentPort }).parentPort;
}

/** 安全向主进程发送结构化消息 */
function sendToParent(port: Electron.ParentPort, message: UtilityHostOutboundMessage): void {
  port.postMessage(message);
}

/** 若主进程探测到独立 FFmpeg 路径，则同步注入环境变量供服务端使用 */
function applyFfmpegEnv(ffmpegPath?: string, ffprobePath?: string): void {
  if (ffmpegPath && ffmpegPath.trim().length > 0) {
    const trimmed = ffmpegPath.trim();
    process.env['CUTDESK_FFMPEG_PATH'] = trimmed;

    if (!ffprobePath && (trimmed.includes('/') || trimmed.includes('\\'))) {
      const probeName = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
      const siblingProbe = path.join(path.dirname(trimmed), probeName);
      if (fs.existsSync(siblingProbe)) {
        process.env['CUTDESK_FFPROBE_PATH'] = siblingProbe;
      }
    }
  }
  if (ffprobePath && ffprobePath.trim().length > 0) {
    process.env['CUTDESK_FFPROBE_PATH'] = ffprobePath.trim();
  }
}

/** 执行 SQLite WAL TRUNCATE 并关闭嵌入式服务内核（幂等） */
async function shutdownEmbeddedServer(): Promise<void> {
  if (isShuttingDown) return;
  isShuttingDown = true;
  if (activeHandle) {
    const handle = activeHandle;
    activeHandle = null;
    await handle.checkpointAndClose();
  }
}

/** 处理主进程经 parentPort 发来的生命周期指令 */
async function handleParentMessage(
  port: Electron.ParentPort,
  msg: UtilityHostInboundMessage,
): Promise<void> {
  if (msg.type === 'start') {
    if (activeHandle) {
      sendToParent(port, {
        type: 'ready',
        host: activeHandle.host,
        port: activeHandle.port,
        dataDir: activeHandle.instance.config.dataDir,
        localHandshakeToken: activeHandle.localHandshakeToken ?? msg.localHandshakeToken,
      });
      return;
    }

    applyFfmpegEnv(msg.ffmpegPath, msg.ffprobePath);
    const handle = await startEmbeddedCutDeskServer({
      host: '127.0.0.1',
      port: msg.port ?? 0,
      staticWebDir: msg.staticWebDir,
      dataDir: msg.dataDir,
      localHandshakeToken: msg.localHandshakeToken,
      privateSeedPath: msg.privateSeedPath,
      bundledSeedDir: msg.bundledSeedDir,
    });
    activeHandle = handle;

    sendToParent(port, {
      type: 'ready',
      host: handle.host,
      port: handle.port,
      dataDir: handle.instance.config.dataDir,
      localHandshakeToken: handle.localHandshakeToken ?? msg.localHandshakeToken,
    });
    return;
  }

  if (msg.type === 'query-active-jobs') {
    const count = activeHandle ? activeHandle.getActiveJobCount() : 0;
    sendToParent(port, {
      type: 'active-jobs',
      reqId: msg.reqId,
      count,
    });
    return;
  }

  if (msg.type === 'shutdown') {
    await shutdownEmbeddedServer();
    sendToParent(port, {
      type: 'shutdown-ok',
      reqId: msg.reqId,
    });
    setImmediate(() => process.exit(0));
  }
}

/** 独立调试模式启动入口（无 Electron parentPort 时通过环境变量拉起嵌入式服务） */
async function bootstrapStandaloneFromEnv(): Promise<void> {
  const dataDir = process.env['CUTDESK_DATA_DIR']?.trim() || path.resolve('./data');
  const staticWebDir = process.env['CUTDESK_STATIC_WEB_DIR']?.trim() || undefined;
  const localHandshakeToken =
    process.env['CUTDESK_HANDSHAKE_TOKEN']?.trim() || 'standalone-dev-handshake';
  const rawPort = process.env['CUTDESK_PORT'] ? Number(process.env['CUTDESK_PORT']) : 0;

  const privateSeedPath = process.env['CUTDESK_PRIVATE_SEED_FILE']?.trim() || undefined;
  const bundledSeedDir = process.env['CUTDESK_BUNDLED_SEED_DIR']?.trim() || undefined;

  applyFfmpegEnv(process.env['CUTDESK_FFMPEG_PATH'], process.env['CUTDESK_FFPROBE_PATH']);
  const handle = await startEmbeddedCutDeskServer({
    host: '127.0.0.1',
    port: Number.isInteger(rawPort) && rawPort >= 0 ? rawPort : 0,
    staticWebDir,
    dataDir,
    localHandshakeToken,
    privateSeedPath,
    bundledSeedDir,
  });
  activeHandle = handle;

  process.stdout.write(
    `${JSON.stringify({ type: 'ready', host: handle.host, port: handle.port, dataDir: handle.instance.config.dataDir })}\n`,
  );

  const onSignal = (): void => {
    void shutdownEmbeddedServer().finally(() => {
      process.exit(0);
    });
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
}

/** 启动 UtilityProcess 服务端宿主 */
function bootServerHost(): void {
  const port = getParentPort();

  process.on('uncaughtException', (err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[server-host] 未捕获异常: ${message}\n`);
    if (port) {
      sendToParent(port, { type: 'error', message });
    }
  });

  process.on('unhandledRejection', (reason) => {
    const message = reason instanceof Error ? reason.message : String(reason);
    process.stderr.write(`[server-host] 未处理 Promise 拒绝: ${message}\n`);
    if (port) {
      sendToParent(port, { type: 'error', message });
    }
  });

  if (!port) {
    void bootstrapStandaloneFromEnv().catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[server-host] 独立启动失败: ${message}\n`);
      process.exit(1);
    });
    return;
  }

  port.on('message', (event: Electron.MessageEvent) => {
    const msg = event.data as UtilityHostInboundMessage;
    void handleParentMessage(port, msg).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      const reqId = 'reqId' in msg ? msg.reqId : undefined;
      sendToParent(port, { type: 'error', reqId, message });
    });
  });
}

bootServerHost();
