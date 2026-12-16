import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { app, utilityProcess, type UtilityProcess } from 'electron';
import type {
  UtilityHostInboundMessage,
  UtilityHostOutboundMessage,
} from '../utility/server-host.js';
import {
  buildAugmentedDesktopPath,
  type FfmpegBootstrapStatus,
} from './ffmpeg-bootstrap.js';

export interface DesktopRuntimeSnapshot {
  host: string;
  port: number;
  serverUrl: string;
  dataDir: string;
  localHandshakeToken: string;
}

export interface DesktopRuntimeBridgeOptions {
  serverHostScriptPath: string;
  staticWebDir?: string;
  privateSeedPath?: string;
  bundledSeedDir?: string;
  getFfmpegStatus: () => FfmpegBootstrapStatus | null;
}

/** 解析桌面端外部私有种子文件与打包态 optional-seed 目录（开源态默认为空目录） */
function resolveDesktopPrivateSeedOptions(options: DesktopRuntimeBridgeOptions): {
  privateSeedPath?: string;
  bundledSeedDir?: string;
} {
  const rawSeedPath =
    options.privateSeedPath?.trim() || process.env['CUTDESK_PRIVATE_SEED_FILE']?.trim();
  const privateSeedPath = rawSeedPath ? path.resolve(rawSeedPath) : undefined;

  const explicitBundled = options.bundledSeedDir?.trim();
  if (explicitBundled) {
    return { privateSeedPath, bundledSeedDir: path.resolve(explicitBundled) };
  }

  if (app.isPackaged) {
    const appPath = app.getAppPath();
    const unpackedSeedDir = path.join(
      appPath.replace(/app\.asar$/i, 'app.asar.unpacked'),
      'optional-seed',
    );
    if (fs.existsSync(unpackedSeedDir)) {
      return { privateSeedPath, bundledSeedDir: unpackedSeedDir };
    }
  }

  return { privateSeedPath };
}

export interface DesktopRuntimeStartOptions {
  /** 优先复用的端口（切盘重启时尽量保留原端口，失败自动回退 port: 0 随机端口） */
  preferredPort?: number;
  /** 同一次桌面进程生命周期内切盘重启时复用本次会话握手令牌，防止 SSE 与媒体标签 401 */
  preferredToken?: string;
}
interface PendingRequest {
  resolve: (value: UtilityHostOutboundMessage) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** 管理 Electron UtilityProcess 服务端宿主的启动、探活、优雅关库与切盘重启生命周期 */
export class DesktopRuntimeBridge {
  private child: UtilityProcess | null = null;
  private snapshot: DesktopRuntimeSnapshot | null = null;
  private stopPromise: Promise<void> | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private reqSeq = 0;

  constructor(private readonly options: DesktopRuntimeBridgeOptions) {}

  /** 返回当前已就绪的服务端连接快照 */
  getSnapshot(): DesktopRuntimeSnapshot {
    if (!this.snapshot) {
      throw new Error('CutDesk 本地服务内核尚未就绪。');
    }
    return this.snapshot;
  }

  /** 判断 UtilityProcess 是否正在运行 */
  isRunning(): boolean {
    return this.child !== null && this.snapshot !== null;
  }

  /** 拉起 UtilityProcess 并等待内嵌服务监听就绪（指定 preferredPort 被占时自动回退随机端口） */
  async start(
    dataDir: string,
    startOptions?: DesktopRuntimeStartOptions,
  ): Promise<DesktopRuntimeSnapshot> {
    const preferredPort = startOptions?.preferredPort;
    const preferredToken = startOptions?.preferredToken;
    if (preferredPort && preferredPort > 0) {
      try {
        return await this.spawnAndStart(dataDir, preferredPort, preferredToken);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(
          `[runtime-bridge] 复用原端口 ${preferredPort} 失败，自动回退随机端口: ${msg}\n`,
        );
      }
    }
    return this.spawnAndStart(dataDir, 0, preferredToken);
  }

  private async spawnAndStart(
    dataDir: string,
    port: number,
    preferredToken?: string,
  ): Promise<DesktopRuntimeSnapshot> {
    if (this.child) {
      throw new Error('UtilityProcess 服务端宿主已在运行，禁止重复启动。');
    }

    const localHandshakeToken =
      preferredToken && preferredToken.trim().length > 0
        ? preferredToken.trim()
        : crypto.randomBytes(32).toString('hex');
    const ffmpeg = this.options.getFfmpegStatus();

    const child = utilityProcess.fork(this.options.serverHostScriptPath, [], {
      serviceName: 'cutdesk-server-host',
      env: {
        ...process.env,
        PATH: buildAugmentedDesktopPath(process.env['PATH']),
        CUTDESK_DATA_DIR: dataDir,
      },
    });
    this.child = child;

    const readyPromise = new Promise<DesktopRuntimeSnapshot>((resolve, reject) => {
      let settled = false;
      const startTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.forceTerminateChild();
        reject(new Error('内嵌服务端 UtilityProcess 启动超时（>20s）。'));
      }, 20_000);

      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(startTimer);
        child.off('message', onStartupMessage);
        this.forceTerminateChild();
        reject(err);
      };

      const onStartupMessage = (raw: unknown) => {
        const msg = raw as UtilityHostOutboundMessage;
        if (msg.type === 'ready') {
          if (settled) return;
          settled = true;
          clearTimeout(startTimer);
          child.off('message', onStartupMessage);
          const nextSnapshot: DesktopRuntimeSnapshot = {
            host: msg.host,
            port: msg.port,
            serverUrl: `http://${msg.host}:${msg.port}`,
            dataDir: msg.dataDir,
            localHandshakeToken: msg.localHandshakeToken,
          };
          this.snapshot = nextSnapshot;
          resolve(nextSnapshot);
          return;
        }
        if (msg.type === 'error' && !msg.reqId && !settled) {
          finishReject(new Error(`内嵌服务端启动失败：${msg.message}`));
        }
      };

      const onEarlyExit = (code: number) => {
        if (!settled) {
          finishReject(new Error(`内嵌服务端 UtilityProcess 意外退出（code=${code}）。`));
        }
      };

      child.on('message', onStartupMessage);
      child.once('exit', onEarlyExit);
    });

    child.on('message', (raw: unknown) => {
      this.handleRuntimeMessage(raw as UtilityHostOutboundMessage);
    });

    child.on('exit', (code) => {
      this.rejectAllPending(new Error(`UtilityProcess 已退出（code=${code}）。`));
      if (this.child === child) {
        this.child = null;
        this.snapshot = null;
      }
    });

    child.on('error', (type, location) => {
      process.stderr.write(`[runtime-bridge] UtilityProcess 致命错误 (${type}): ${location}\n`);
    });

    // 仅当 FFmpeg 来自显式环境变量时才透传 CUTDESK_FFMPEG_PATH，避免把 data-dir-bin / system-path 误报为 env
    const passEnvFfmpeg = ffmpeg?.available && ffmpeg.source === 'env';
    const seedOpts = resolveDesktopPrivateSeedOptions(this.options);
    const startMsg: UtilityHostInboundMessage = {
      type: 'start',
      staticWebDir: this.options.staticWebDir,
      dataDir,
      localHandshakeToken,
      port,
      ffmpegPath: passEnvFfmpeg && ffmpeg.ffmpegPath ? ffmpeg.ffmpegPath : undefined,
      ffprobePath: passEnvFfmpeg && ffmpeg.ffprobePath ? ffmpeg.ffprobePath : undefined,
      privateSeedPath: seedOpts.privateSeedPath,
      bundledSeedDir: seedOpts.bundledSeedDir,
    };
    child.postMessage(startMsg);

    return readyPromise;
  }

  /** 查询当前 UtilityProcess 正在执行的活跃后台任务数 */
  async queryActiveJobs(): Promise<number> {
    if (!this.child || !this.snapshot) return 0;
    const reqId = this.nextReqId('jobs');
    try {
      const reply = await this.sendRequest(
        { type: 'query-active-jobs', reqId },
        reqId,
        3000,
      );
      if (reply.type === 'active-jobs') {
        return reply.count;
      }
      return 0;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[runtime-bridge] 查询活跃任务超时或失败: ${msg}\n`);
      return 0;
    }
  }

  /** 通知 UtilityProcess 执行 SQLite WAL TRUNCATE 并优雅退出（防并发重入，超时兜底强杀） */
  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    const child = this.child;
    if (!child) return Promise.resolve();

    const task = (async () => {
      const reqId = this.nextReqId('shutdown');
      const exitPromise = new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
      });

      try {
        await this.sendRequest({ type: 'shutdown', reqId }, reqId, 8000);
        await Promise.race([
          exitPromise,
          new Promise<void>((resolve) => {
            setTimeout(resolve, 2000);
          }),
        ]);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[runtime-bridge] 优雅停止 UtilityProcess 超时，执行终止: ${msg}\n`);
      } finally {
        if (this.child === child) {
          child.kill();
          this.child = null;
          this.snapshot = null;
        }
        this.rejectAllPending(new Error('UtilityProcess 已停止。'));
        this.stopPromise = null;
      }
    })();

    this.stopPromise = task;
    return task;
  }

  /** 停止当前进程并切换到新数据目录重启 */
  async restart(newDataDir: string): Promise<DesktopRuntimeSnapshot> {
    await this.stop();
    return this.start(newDataDir);
  }

  private nextReqId(prefix: string): string {
    this.reqSeq += 1;
    return `${prefix}_${Date.now()}_${this.reqSeq}`;
  }

  private sendRequest(
    message: UtilityHostInboundMessage,
    reqId: string,
    timeoutMs: number,
  ): Promise<UtilityHostOutboundMessage> {
    const child = this.child;
    if (!child) {
      return Promise.reject(new Error('UtilityProcess 未运行。'));
    }

    return new Promise<UtilityHostOutboundMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error(`UtilityProcess 请求超时（${reqId}, >${timeoutMs}ms）。`));
      }, timeoutMs);

      this.pending.set(reqId, { resolve, reject, timer });
      child.postMessage(message);
    });
  }

  private handleRuntimeMessage(msg: UtilityHostOutboundMessage): void {
    if ('reqId' in msg && msg.reqId) {
      const entry = this.pending.get(msg.reqId);
      if (!entry) return;
      this.pending.delete(msg.reqId);
      clearTimeout(entry.timer);
      if (msg.type === 'error') {
        entry.reject(new Error(msg.message));
      } else {
        entry.resolve(msg);
      }
      return;
    }

    if (msg.type === 'error') {
      process.stderr.write(`[runtime-bridge] UtilityProcess 运行期异常: ${msg.message}\n`);
    }
  }

  private forceTerminateChild(): void {
    if (this.child) {
      this.child.kill();
      this.child = null;
    }
    this.snapshot = null;
    this.rejectAllPending(new Error('UtilityProcess 已被强制终止。'));
  }

  private rejectAllPending(err: Error): void {
    for (const [reqId, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(reqId);
    }
  }
}
