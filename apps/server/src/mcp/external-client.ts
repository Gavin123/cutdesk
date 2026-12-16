import type { SafeHttpClientPort } from '@cutdesk/providers';
import type { McpServerTransportConfig, McpTransportType } from '@cutdesk/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createSdkFetchFromHttpClient } from '../security/sdk-fetch.js';
import {
  SandboxedMcpStdioHost,
  truncateMcpOutputBytes,
  type McpDiscoveredTool,
  type McpToolCallResult,
} from './sandbox-client.js';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 24_576;
const MAX_LIST_TOOLS_PAGES = 50;

const sharedStdioHost = new SandboxedMcpStdioHost();

export interface ExternalMcpBaseParams {
  transport: McpTransportType;
  config: McpServerTransportConfig;
  httpClient: SafeHttpClientPort;
  signal?: AbortSignal;
}

export interface ExternalMcpCallParams extends ExternalMcpBaseParams {
  toolName: string;
  args: Record<string, unknown>;
}

/** 构造统一总时限与外部取消合并控制器（连接、分页与调用共用一次有界时限） */
function createBoundedBudget(timeoutMs: number, outerSignal?: AbortSignal): {
  controller: AbortController;
  signal: AbortSignal;
  isTimedOut: () => boolean;
  cleanup: () => void;
} {
  const controller = new AbortController();
  let timedOut = false;

  const onOuterAbort = () => {
    controller.abort(outerSignal?.reason ?? new DOMException('外部 MCP 操作已取消', 'AbortError'));
  };
  if (outerSignal) {
    if (outerSignal.aborted) {
      onOuterAbort();
    } else {
      outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`外部 MCP 操作超时（>${timeoutMs}ms），已中止连接。`));
  }, timeoutMs);
  timer.unref();

  return {
    controller,
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort);
    },
  };
}

/** 按官方 SDK 分页拉取全部外部 MCP 工具，带重复游标防护与取消检测 */
export async function listAllMcpToolsWithClient(
  client: Client,
  signal: AbortSignal,
): Promise<McpDiscoveredTool[]> {
  const tools: McpDiscoveredTool[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  for (let page = 0; page < MAX_LIST_TOOLS_PAGES; page += 1) {
    if (signal.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('外部 MCP 探测已取消或超时。');
    }
    const listed = await client.listTools(cursor ? { cursor } : undefined, { signal });
    for (const tool of listed.tools) {
      tools.push({
        name: tool.name,
        description: tool.description ?? '',
        inputSchema: (tool.inputSchema ?? { type: 'object', properties: {} }) as Record<string, unknown>,
      });
    }
    const nextCursor = listed.nextCursor;
    if (!nextCursor) break;
    if (seenCursors.has(nextCursor)) {
      throw new Error(`外部 MCP 工具列表分页出现重复游标（${nextCursor}），已中止防死循环。`);
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return tools;
}

/** 统一格式化官方 SDK callTool 返回内容并按字节安全截断（保留 isError 业务标志） */
export function formatMcpCallToolResult(
  raw: Record<string, unknown>,
  maxOutputBytes: number,
): McpToolCallResult {
  const contentList = Array.isArray(raw['content']) ? raw['content'] : [];
  const joined = contentList
    .map((part) => {
      if (part && typeof part === 'object' && 'text' in part && typeof (part as { text?: unknown }).text === 'string') {
        return (part as { text: string }).text;
      }
      return JSON.stringify(part);
    })
    .join('\n');
  const truncated = truncateMcpOutputBytes(joined, maxOutputBytes);
  return {
    isError: Boolean(raw['isError']),
    text: truncated.text,
    truncated: truncated.truncated,
    originalBytes: truncated.originalBytes,
  };
}

/** 建立官方远端 MCP Client（严格按声明的 streamable_http 或 sse，绝不握手失败后静默切协议） */
async function runWithRemoteMcpClient<T>(
  params: ExternalMcpBaseParams,
  fn: (client: Client, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const rawUrl = params.config.url?.trim();
  if (!rawUrl) {
    throw new Error('HTTP/SSE 类型 MCP 缺少接口地址 url。');
  }
  let targetUrl: URL;
  try {
    targetUrl = new URL(rawUrl);
  } catch {
    throw new Error(`外部 MCP 接口地址非法：${rawUrl}`);
  }
  if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
    throw new Error(`外部 MCP 仅支持 http/https 协议地址，收到：${targetUrl.protocol}`);
  }

  const timeoutMs = params.config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const budget = createBoundedBudget(timeoutMs, params.signal);
  // 远端 MCP 长连接/多请求共用外层 budget.signal 控制总时限，单请求不叠挂短超时
  const sdkFetch = createSdkFetchFromHttpClient({
    httpClient: params.httpClient,
    allowLocalService: params.config.allowLocalService ?? false,
    outerSignal: budget.signal,
    timeoutMs: 0,
  });

  const requestInit: RequestInit | undefined =
    Object.keys(params.config.headers).length > 0
      ? { headers: { ...params.config.headers } }
      : undefined;

  const transport =
    params.transport === 'streamable_http'
      ? new StreamableHTTPClientTransport(targetUrl, {
          fetch: sdkFetch,
          ...(requestInit ? { requestInit } : {}),
          reconnectionOptions: {
            maxReconnectionDelay: 1000,
            initialReconnectionDelay: 200,
            reconnectionDelayGrowFactor: 1.5,
            maxRetries: 0,
          },
        })
      : new SSEClientTransport(targetUrl, {
          fetch: sdkFetch,
          ...(requestInit ? { requestInit } : {}),
        });

  const client = new Client({ name: 'cutdesk-external-mcp-client', version: '0.1.0' });

  try {
    if (budget.signal.aborted) {
      throw budget.signal.reason instanceof Error ? budget.signal.reason : new Error('外部 MCP 操作已取消。');
    }
    await client.connect(transport, { signal: budget.signal });
    return await fn(client, budget.signal);
  } catch (err) {
    if (budget.isTimedOut()) {
      throw new Error(`外部 MCP 远端操作超时（>${timeoutMs}ms），已中止连接。`, { cause: err });
    }
    throw err;
  } finally {
    // 正常结束时为 Streamable HTTP 会话发送显式 DELETE 终止会话；异常/取消时不阻塞原始错误
    if (
      transport instanceof StreamableHTTPClientTransport
      && transport.sessionId
      && !budget.signal.aborted
    ) {
      await transport.terminateSession().catch(() => {});
    }
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    if (!budget.signal.aborted) {
      budget.controller.abort();
    }
    budget.cleanup();
  }
}

/** 统一探测外部 MCP 工具列表（stdio / streamable_http / sse 同源入口） */
export async function probeExternalMcpTools(params: ExternalMcpBaseParams): Promise<McpDiscoveredTool[]> {
  if (params.transport === 'stdio') {
    return sharedStdioHost.probeTools(params.config, params.signal);
  }
  return runWithRemoteMcpClient(params, (client, signal) => listAllMcpToolsWithClient(client, signal));
}

/** 统一调用外部 MCP 工具（stdio / streamable_http / sse 同源入口，单次调用不跨协议重发） */
export async function callExternalMcpTool(params: ExternalMcpCallParams): Promise<McpToolCallResult> {
  if (params.transport === 'stdio') {
    return sharedStdioHost.callTool(params.config, params.toolName, params.args, params.signal);
  }
  const maxOutputBytes = params.config.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  return runWithRemoteMcpClient(params, async (client, signal) => {
    const res = await client.callTool(
      { name: params.toolName, arguments: params.args },
      undefined,
      { signal },
    );
    return formatMcpCallToolResult(res, maxOutputBytes);
  });
}
