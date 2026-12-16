import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { McpServerTransportConfig } from '@cutdesk/shared';

/** 允许继承给外部 stdio MCP 子进程的最小无害系统环境变量白名单 */
const SAFE_SYSTEM_ENV_KEYS = new Set([
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'SHELL',
  'TERM',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SYSTEMROOT',
  'SystemRoot',
  'COMSPEC',
  'ComSpec',
  'PATHEXT',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
]);

/** 永远严禁透传给外部子进程的机密环境变量黑名单（含前缀/关键字防护） */
const BLOCKED_SECRET_PATTERNS = [
  /^CUTDESK_SECRET_KEY$/i,
  /^CUTDESK_ACCESS_TOKEN$/i,
  /^CUTDESK_LOCAL_HANDSHAKE_TOKEN$/i,
  /^CUTDESK_.*(KEY|TOKEN|SECRET)/i,
];

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 24_576;

/** 自动补全桌面端缺失的 Homebrew / nvm / uvx / pipx 常见命令行工具路径 */
export function buildAugmentedToolPath(basePath?: string): string {
  const home = os.homedir();
  const candidates = [
    ...(basePath ? basePath.split(path.delimiter).filter(Boolean) : []),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    path.join(home, '.local', 'bin'),
    path.join(home, '.cargo', 'bin'),
  ];

  // 自动嗅探 nvm 最新 Node bin 目录
  const nvmDir = path.join(home, '.nvm', 'versions', 'node');
  if (fs.existsSync(nvmDir)) {
    try {
      const versions = fs.readdirSync(nvmDir).sort().reverse();
      if (versions[0]) {
        candidates.push(path.join(nvmDir, versions[0], 'bin'));
      }
    } catch {
      // 忽略目录不可读
    }
  }

  return Array.from(new Set(candidates)).join(path.delimiter);
}

/** 构造外部 Stdio MCP 子进程严格白名单环境变量（绝对剥离 CUTDESK_SECRET_KEY / CUTDESK_ACCESS_TOKEN 等宿主密钥） */
export function buildSanitizedStdioEnv(
  customEnv: Record<string, string> = {},
  hostEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const clean: Record<string, string> = {};

  for (const [k, v] of Object.entries(hostEnv)) {
    if (v === undefined) continue;
    if (BLOCKED_SECRET_PATTERNS.some((re) => re.test(k))) continue;
    if (SAFE_SYSTEM_ENV_KEYS.has(k)) {
      clean[k] = v;
    }
  }

  clean['PATH'] = buildAugmentedToolPath(hostEnv['PATH']);

  // 合并用户在该 MCP 显式声明的环境变量，但依然拦截 CutDesk 内核密钥名
  for (const [k, v] of Object.entries(customEnv)) {
    if (BLOCKED_SECRET_PATTERNS.some((re) => re.test(k))) continue;
    clean[k] = v;
  }

  return clean;
}

/** 按最大字节上限截断外部 MCP 工具输出（默认 24KB），按 UTF-8 字符边界安全回退防中文半字乱码 */
export function truncateMcpOutputBytes(text: string, maxBytes = DEFAULT_MAX_OUTPUT_BYTES): {
  text: string;
  truncated: boolean;
  originalBytes: number;
} {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false, originalBytes: buf.byteLength };
  }
  const suffix = `\n...[输出超出 ${maxBytes} 字节安全上限（原长 ${buf.byteLength} 字节），已自动截断]`;
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  let sliceLen = Math.max(0, maxBytes - suffixBytes);
  // 避免在多字节 UTF-8 字符中间切断产生 U+FFFD 乱码：遇到延续字节(10xxxxxx)回退至首字节前
  if (sliceLen > 0 && sliceLen < buf.byteLength) {
    while (sliceLen > 0 && (buf[sliceLen]! & 0xc0) === 0x80) {
      sliceLen -= 1;
    }
  }
  const sliced = buf.subarray(0, sliceLen).toString('utf8');
  return {
    text: `${sliced}${suffix}`,
    truncated: true,
    originalBytes: buf.byteLength,
  };
}

export interface McpDiscoveredTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpToolCallResult {
  isError: boolean;
  text: string;
  truncated: boolean;
  originalBytes: number;
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
  signal?: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error(`外部 MCP ${label} 已取消。`));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error(`外部 MCP ${label} 已取消。`));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      reject(new Error(`外部 MCP ${label} 超时（>${timeoutMs}ms），已强行中止子进程。`));
    }, timeoutMs);
    promise.then(
      (val) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/**
 * 受控隔离外部 Stdio MCP Client 沙箱宿主：
 * 环境变量白名单清洗 + 30s 超时强制中止 + 24KB 字节安全截断
 */
export class SandboxedMcpStdioHost {
  async probeTools(config: McpServerTransportConfig, signal?: AbortSignal): Promise<McpDiscoveredTool[]> {
    const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    return this.runWithClient(config, timeoutMs, signal, async (client) => {
      const tools: McpDiscoveredTool[] = [];
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < 50; page += 1) {
        const listed = await client.listTools(cursor ? { cursor } : undefined);
        for (const t of listed.tools) {
          tools.push({
            name: t.name,
            description: t.description ?? '',
            inputSchema: (t.inputSchema ?? { type: 'object', properties: {} }) as Record<string, unknown>,
          });
        }
        if (!listed.nextCursor) break;
        if (seenCursors.has(listed.nextCursor)) {
          throw new Error(`外部 MCP 工具列表分页出现重复游标（${listed.nextCursor}），已中止防死循环。`);
        }
        seenCursors.add(listed.nextCursor);
        cursor = listed.nextCursor;
      }
      return tools;
    });
  }

  async callTool(
    config: McpServerTransportConfig,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpToolCallResult> {
    const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxOutputBytes = config.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    return this.runWithClient(config, timeoutMs, signal, async (client) => {
      const res = await client.callTool({ name: toolName, arguments: args });
      const rawContent = Array.isArray(res.content) ? res.content : [];
      const joined = rawContent
        .map((part) => {
          if (part && typeof part === 'object' && 'text' in part && typeof part.text === 'string') {
            return part.text;
          }
          return JSON.stringify(part);
        })
        .join('\n');
      const truncated = truncateMcpOutputBytes(joined, maxOutputBytes);
      return {
        isError: Boolean(res.isError),
        text: truncated.text,
        truncated: truncated.truncated,
        originalBytes: truncated.originalBytes,
      };
    });
  }

  private async runWithClient<T>(
    config: McpServerTransportConfig,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    fn: (client: Client) => Promise<T>,
  ): Promise<T> {
    const command = config.command?.trim();
    if (!command) {
      throw new Error('stdio 类型 MCP 缺少可执行命令 command。');
    }
    const sanitizedEnv = buildSanitizedStdioEnv(config.env);
    const transport = new StdioClientTransport({
      command,
      args: config.args ?? [],
      ...(config.cwd ? { cwd: config.cwd } : {}),
      env: sanitizedEnv,
      stderr: 'pipe',
    });
    const client = new Client({ name: 'cutdesk-sandbox-client', version: '0.1.0' });

    try {
      return await withTimeout(
        (async () => {
          await client.connect(transport);
          return await fn(client);
        })(),
        timeoutMs,
        `stdio(${command})`,
        signal,
      );
    } finally {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
    }
  }
}

/** 解析标准 mcpServers JSON 片段（兼容 Claude Desktop / Cursor / OpenCode 粘贴导入） */
export function parseImportedMcpServersJson(rawJson: string): Array<{
  name: string;
  transport: 'stdio' | 'streamable_http' | 'sse';
  config: McpServerTransportConfig;
}> {
  const parsed = JSON.parse(rawJson) as {
    mcpServers?: Record<string, Record<string, unknown>>;
  };
  const root =
    parsed && typeof parsed === 'object' && parsed.mcpServers && typeof parsed.mcpServers === 'object'
      ? parsed.mcpServers
      : (parsed as unknown as Record<string, Record<string, unknown>>);

  if (!root || typeof root !== 'object' || Array.isArray(root)) {
    throw new Error('导入内容必须是包含 mcpServers 对象的合法 JSON。');
  }

  const out: Array<{
    name: string;
    transport: 'stdio' | 'streamable_http' | 'sse';
    config: McpServerTransportConfig;
  }> = [];

  for (const [name, entry] of Object.entries(root)) {
    if (!entry || typeof entry !== 'object') continue;
    const command = typeof entry['command'] === 'string' ? entry['command'].trim() : undefined;
    const url = typeof entry['url'] === 'string' ? entry['url'].trim() : undefined;
    if (!command && !url) {
      throw new Error(`MCP 条目 "${name}" 缺少必填的 command（stdio）或 url（HTTP/SSE）。`);
    }
    if (!command && url && !/^https?:\/\//i.test(url)) {
      throw new Error(`MCP 条目 "${name}" 的 url 格式非法，必须以 http:// 或 https:// 开头。`);
    }
    const transport: 'stdio' | 'streamable_http' | 'sse' = command
      ? 'stdio'
      : entry['transport'] === 'sse'
        ? 'sse'
        : 'streamable_http';
    const args = Array.isArray(entry['args']) ? entry['args'].map(String) : [];
    const envObj =
      entry['env'] && typeof entry['env'] === 'object' && !Array.isArray(entry['env'])
        ? Object.fromEntries(
            Object.entries(entry['env'] as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
          )
        : {};
    const headersObj =
      entry['headers'] && typeof entry['headers'] === 'object' && !Array.isArray(entry['headers'])
        ? Object.fromEntries(
            Object.entries(entry['headers'] as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
          )
        : {};

    out.push({
      name: name.slice(0, 80),
      transport,
      config: {
        ...(command ? { command } : {}),
        args,
        ...(typeof entry['cwd'] === 'string' ? { cwd: entry['cwd'] } : {}),
        env: envObj,
        ...(url ? { url } : {}),
        headers: headersObj,
        allowLocalService: Boolean(entry['allowLocalService']),
        timeoutMs: DEFAULT_TIMEOUT_MS,
        maxOutputBytes: DEFAULT_MAX_OUTPUT_BYTES,
      },
    });
  }

  if (out.length === 0) {
    throw new Error('未在 JSON 中解析出任何有效的 MCP 服务器条目。');
  }
  return out;
}
