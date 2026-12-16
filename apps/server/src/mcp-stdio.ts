import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';

/**
 * CutDesk 对外 MCP Stdio 薄 HTTP 转发桥（严禁直连 SQLite！零数据库依赖！）：
 * 供 Claude Code / Cursor / OpenCode 以子进程方式拉起，
 * 读取 ${CUTDESK_DATA_DIR}/server.runtime.json 中的活跃端口与本机握手令牌，
 * 将 Stdio JSON-RPC 透明转发至本机唯一活跃 Core Server 的 /api/v1/mcp，
 * 彻底杜绝多进程 SQLite 写锁冲突与 SSE / 并发信号量脑裂。
 */

export interface RuntimeLockFilePayload {
  pid: number;
  host: string;
  port: number;
  localHandshakeToken: string | null;
  startedAt: string;
}

export interface McpStdioBridgeOptions {
  dataDir?: string;
  runtimeLockPath?: string;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  errorOutput?: NodeJS.WritableStream;
  fetchImpl?: typeof fetch;
}

/** 解析本机活跃 Core Server 的运行时锁文件（未启动时清晰报错，绝不私自开第二个数据库引擎） */
export function readRuntimeLockFile(options?: {
  dataDir?: string;
  runtimeLockPath?: string;
  env?: NodeJS.ProcessEnv;
}): RuntimeLockFilePayload {
  const env = options?.env ?? process.env;
  const dataDir =
    options?.dataDir ??
    env['CUTDESK_DATA_DIR']?.trim() ??
    path.join(os.homedir(), '.cutdesk');
  const lockPath = options?.runtimeLockPath ?? path.join(dataDir, 'server.runtime.json');

  if (!fs.existsSync(lockPath)) {
    throw new Error(
      `未检测到运行中的 CutDesk 服务（缺少 ${lockPath}）。请先启动 CutDesk 桌面端或 Core Server，mcp-stdio 桥严禁直接打开本地数据库。`,
    );
  }
  const raw = fs.readFileSync(lockPath, 'utf8');
  const parsed = JSON.parse(raw) as Partial<RuntimeLockFilePayload>;
  if (typeof parsed.port !== 'number' || parsed.port <= 0) {
    throw new Error(`运行时锁文件 ${lockPath} 缺少有效端口信息。`);
  }
  return {
    pid: parsed.pid ?? 0,
    host: parsed.host && parsed.host !== '0.0.0.0' ? parsed.host : '127.0.0.1',
    port: parsed.port,
    localHandshakeToken: parsed.localHandshakeToken ?? null,
    startedAt: parsed.startedAt ?? '',
  };
}

/** 将单条 JSON-RPC 消息转发至本机 Core Server /api/v1/mcp */
export async function forwardJsonRpcToCoreServer(
  lock: RuntimeLockFilePayload,
  jsonLine: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  const endpoint = `http://${lock.host}:${lock.port}/api/v1/mcp`;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (lock.localHandshakeToken) {
    headers['Authorization'] = `Bearer ${lock.localHandshakeToken}`;
  }

  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers,
    body: jsonLine,
  });

  // JSON-RPC Notification（如 notifications/initialized）可能返回 202 空体
  if (res.status === 202 || res.status === 204) {
    return null;
  }

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Core Server /api/v1/mcp 返回 HTTP ${res.status}：${text.slice(0, 240)}`);
  }

  const trimmed = text.trim();
  if (!trimmed) return null;

  // 若服务端返回 SSE 封装帧，则提取 data: 后的 JSON 负载
  if (trimmed.startsWith('event:') || trimmed.startsWith('data:')) {
    const dataLines = trimmed
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    return dataLines.length > 0 ? dataLines.join('\n') : null;
  }
  return trimmed;
}

/** 启动 Stdio ↔ 本机 HTTP 透明转发循环 */
export function startMcpStdioBridge(options: McpStdioBridgeOptions = {}): {
  close: () => void;
  done: Promise<void>;
} {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const errorOutput = options.errorOutput ?? process.stderr;
  const fetchImpl = options.fetchImpl ?? fetch;

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  const pending = new Set<Promise<void>>();

  const handleLine = async (rawLine: string): Promise<void> => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let parsedId: string | number | null = null;
    try {
      const msg = JSON.parse(trimmed) as { id?: string | number | null };
      if (msg.id !== undefined) parsedId = msg.id;
    } catch {
      const errResp = {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'JSON-RPC 解析失败' },
      };
      output.write(`${JSON.stringify(errResp)}\n`);
      return;
    }

    try {
      const lock = readRuntimeLockFile({
        dataDir: options.dataDir,
        runtimeLockPath: options.runtimeLockPath,
      });
      const responseText = await forwardJsonRpcToCoreServer(lock, trimmed, fetchImpl);
      if (responseText) {
        output.write(`${responseText}\n`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      errorOutput.write(`[cutdesk-mcp-stdio] ${message}\n`);
      if (parsedId !== null) {
        const errResp = {
          jsonrpc: '2.0',
          id: parsedId,
          error: { code: -32000, message },
        };
        output.write(`${JSON.stringify(errResp)}\n`);
      }
    }
  };

  rl.on('line', (line) => {
    const task = handleLine(line).finally(() => {
      pending.delete(task);
    });
    pending.add(task);
  });

  const done = new Promise<void>((resolve) => {
    rl.on('close', () => {
      void Promise.allSettled(Array.from(pending)).then(() => resolve());
    });
  });

  return {
    close: () => rl.close(),
    done,
  };
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  startMcpStdioBridge();
}
