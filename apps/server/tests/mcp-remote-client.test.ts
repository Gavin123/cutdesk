import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SafeHttpClientPort, SafeHttpRequest, SafeHttpStreamResponse } from '@cutdesk/providers';
import { afterEach, describe, expect, it } from 'vitest';
import { buildDirectorExternalMcpTools } from '../src/agent/director-mcp-tools.js';
import { createCutDeskServer } from '../src/app.js';
import { callExternalMcpTool, probeExternalMcpTools } from '../src/mcp/external-client.js';
import { truncateMcpOutputBytes } from '../src/mcp/sandbox-client.js';
import { loadOrCreateSecretKey } from '../src/security/crypto.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-mcp-remote-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface StreamableHarnessStats {
  methods: string[];
  toolCallCount: number;
  deleteCount: number;
  sessionIdsSeen: string[];
  headersSeen: Array<Record<string, string>>;
}

/** 构造内存态标准 MCP Streamable HTTP 服务端仿真 SafeHttpClientPort（真实走官方 Client 握手与 SSE 分块） */
function createStreamableHttpMcpFixture(options?: {
  mode?: 'sse_notifications_then_result' | 'json_direct' | 'repeat_cursor' | 'tool_is_error' | 'hang_call' | 'chinese_large';
}): { httpClient: SafeHttpClientPort; stats: StreamableHarnessStats } {
  const mode = options?.mode ?? 'sse_notifications_then_result';
  const stats: StreamableHarnessStats = {
    methods: [],
    toolCallCount: 0,
    deleteCount: 0,
    sessionIdsSeen: [],
    headersSeen: [],
  };
  let nextSessionSeq = 0;

  const makePostResponse = (req: SafeHttpRequest): SafeHttpStreamResponse => {
    const hdrs = req.headers ?? {};
    stats.headersSeen.push({ ...hdrs });
    const incomingSid = hdrs['mcp-session-id'] ?? hdrs['Mcp-Session-Id'];
    if (incomingSid) stats.sessionIdsSeen.push(incomingSid);

    const payload = JSON.parse(req.body ?? '{}') as {
      id?: string | number;
      method?: string;
      params?: Record<string, unknown>;
    };
    const method = payload.method ?? '';
    stats.methods.push(method);

    if (method === 'initialize') {
      nextSessionSeq += 1;
      const sid = `sid_stream_${nextSessionSeq}`;
      return {
        ok: true,
        status: 200,
        headers: {
          'content-type': 'application/json',
          'mcp-session-id': sid,
        },
        chunks: (async function* () {
          yield JSON.stringify({
            jsonrpc: '2.0',
            id: payload.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'mock-streamable-mcp', version: '1.0.0' },
            },
          });
        })(),
      };
    }

    if (method === 'notifications/initialized') {
      return {
        ok: true,
        status: 202,
        headers: {} as Record<string, string>,
        chunks: (async function* () { /* empty */ })(),
      };
    }

    if (method === 'tools/list') {
      const cursor = payload.params?.['cursor'] as string | undefined;
      if (mode === 'repeat_cursor') {
        return {
          ok: true,
          status: 200,
          headers: { 'content-type': 'application/json' },
          chunks: (async function* () {
            yield JSON.stringify({
              jsonrpc: '2.0',
              id: payload.id,
              result: {
                tools: [{ name: 'loop_tool', description: '循环游标测试', inputSchema: { type: 'object', properties: {} } }],
                nextCursor: 'stuck_cursor_1',
              },
            });
          })(),
        };
      }
      const result = !cursor
        ? {
            tools: [{ name: 'search_docs', description: '检索文档', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }],
            nextCursor: 'page_2',
          }
        : {
            tools: [{ name: 'render_tag', description: '生成标签', inputSchema: { type: 'object', properties: {} } }],
          };
      return {
        ok: true,
        status: 200,
        headers: { 'content-type': 'application/json' },
        chunks: (async function* () {
          yield JSON.stringify({ jsonrpc: '2.0', id: payload.id, result });
        })(),
      };
    }

    if (method === 'tools/call') {
      stats.toolCallCount += 1;
      const toolName = String(payload.params?.['name'] ?? '');
      const toolArgs = (payload.params?.['arguments'] ?? {}) as Record<string, unknown>;
      const tag = String(toolArgs['tag'] ?? incomingSid ?? 'default');

      if (mode === 'hang_call') {
        return {
          ok: true,
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
          chunks: (async function* () {
            yield `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } })}\n\n`;
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(resolve, 10_000);
              const sig = req.signal as AbortSignal | undefined;
              sig?.addEventListener('abort', () => {
                clearTimeout(timer);
                reject(new DOMException('aborted', 'AbortError'));
              }, { once: true });
            });
          })(),
        };
      }

      if (mode === 'json_direct') {
        return {
          ok: true,
          status: 200,
          headers: { 'content-type': 'application/json' },
          chunks: (async function* () {
            yield JSON.stringify({
              jsonrpc: '2.0',
              id: payload.id,
              result: { content: [{ type: 'text', text: `json-direct:${toolName}:${tag}` }] },
            });
          })(),
        };
      }

      if (mode === 'tool_is_error') {
        return {
          ok: true,
          status: 200,
          headers: { 'content-type': 'application/json' },
          chunks: (async function* () {
            yield JSON.stringify({
              jsonrpc: '2.0',
              id: payload.id,
              result: { isError: true, content: [{ type: 'text', text: '业务校验失败：缺少关键词' }] },
            });
          })(),
        };
      }

      if (mode === 'chinese_large') {
        return {
          ok: true,
          status: 200,
          headers: { 'content-type': 'application/json' },
          chunks: (async function* () {
            yield JSON.stringify({
              jsonrpc: '2.0',
              id: payload.id,
              result: { content: [{ type: 'text', text: '青云问剑导演台测试文本'.repeat(200) }] },
            });
          })(),
        };
      }

      // 默认：SSE 先推两条通知，再将匹配 payload.id 的最终结果跨 chunk 拆片送出
      const finalResultJson = JSON.stringify({
        jsonrpc: '2.0',
        id: payload.id,
        result: { content: [{ type: 'text', text: `sse-final:${toolName}:${tag}:${incomingSid ?? ''}` }] },
      });
      const splitPoint = Math.floor(finalResultJson.length / 2);
      return {
        ok: true,
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        chunks: (async function* () {
          yield `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 10, total: 100 } })}\n\n`;
          yield `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'running' } })}\n\n`;
          yield `event: message\ndata: ${finalResultJson.slice(0, splitPoint)}`;
          yield `${finalResultJson.slice(splitPoint)}\n\n`;
        })(),
      };
    }

    return {
      ok: false,
      status: 400,
      headers: { 'content-type': 'application/json' },
      errorBodyText: `unsupported method ${method}`,
      chunks: (async function* () { /* empty */ })(),
    };
  };

  const httpClient: SafeHttpClientPort = {
    request: async (req) => {
      if (req.method === 'DELETE') {
        stats.deleteCount += 1;
        const sid = req.headers?.['mcp-session-id'] ?? req.headers?.['Mcp-Session-Id'];
        if (sid) stats.sessionIdsSeen.push(sid);
        return { ok: true, status: 204, headers: {}, bodyText: '' };
      }
      throw new Error(`意外的非流式请求 ${req.method} ${req.url}`);
    },
    requestStream: async (req) => {
      if (req.method === 'GET') {
        return {
          ok: false,
          status: 405,
          headers: {},
          errorBodyText: 'GET SSE not supported',
          chunks: (async function* () { /* empty */ })(),
        };
      }
      return makePostResponse(req);
    },
  };

  return { httpClient, stats };
}

/** 构造内存态旧版 MCP SSE 服务端仿真 SafeHttpClientPort（GET 下发 endpoint + 推送结果，POST 提交指令） */
function createLegacySseMcpFixture(): {
  httpClient: SafeHttpClientPort;
  stats: { getCount: number; postMethods: string[]; toolCallCount: number; streamClosed: boolean };
} {
  const stats = { getCount: 0, postMethods: [] as string[], toolCallCount: 0, streamClosed: false };
  const queue: string[] = [];
  let notify: (() => void) | null = null;
  const pushSse = (frame: string) => {
    queue.push(frame);
    notify?.();
    notify = null;
  };

  const httpClient: SafeHttpClientPort = {
    request: async () => {
      throw new Error('旧版 SSE 仿真不应走非流式通道');
    },
    requestStream: async (req) => {
      if (req.method === 'GET') {
        stats.getCount += 1;
        const sig = req.signal as AbortSignal | undefined;
        pushSse('event: endpoint\ndata: /legacy/messages?session=sse_01\n\n');
        return {
          ok: true,
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
          chunks: (async function* () {
            try {
              while (!sig?.aborted) {
                if (queue.length > 0) {
                  yield queue.shift()!;
                  continue;
                }
                await new Promise<void>((resolve) => {
                  notify = resolve;
                  sig?.addEventListener('abort', () => resolve(), { once: true });
                });
              }
            } finally {
              stats.streamClosed = true;
            }
          })(),
        };
      }

      const payload = JSON.parse(req.body ?? '{}') as {
        id?: string | number;
        method?: string;
        params?: Record<string, unknown>;
      };
      stats.postMethods.push(payload.method ?? '');

      if (payload.method === 'initialize') {
        pushSse(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: payload.id,
            result: {
              protocolVersion: '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: { name: 'legacy-sse-mcp', version: '1.0.0' },
            },
          })}\n\n`,
        );
      } else if (payload.method === 'tools/list') {
        pushSse(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: payload.id,
            result: {
              tools: [{ name: 'legacy_ping', description: '旧版 SSE 工具', inputSchema: { type: 'object', properties: {} } }],
            },
          })}\n\n`,
        );
      } else if (payload.method === 'tools/call') {
        stats.toolCallCount += 1;
        pushSse(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: payload.id,
            result: { content: [{ type: 'text', text: `legacy-ok:${String(payload.params?.['name'])}` }] },
          })}\n\n`,
        );
      }

      return {
        ok: true,
        status: 202,
        headers: {} as Record<string, string>,
        chunks: (async function* () { /* empty */ })(),
      };
    },
  };

  return { httpClient, stats };
}

describe('CD-001 阶段 C：外部 MCP 官方 SDK 远端客户端（T07）', () => {
  it('Streamable HTTP：真实握手 + 分页探测 + 多条通知先于分块结果 + 会话头透传 + DELETE 关闭，且 tools/call 恰好一次', async () => {
    const { httpClient, stats } = createStreamableHttpMcpFixture({ mode: 'sse_notifications_then_result' });
    const config = {
      url: 'https://mcp.example.invalid/mcp',
      headers: { Authorization: 'Bearer sk-mcp-secret' },
      env: {},
      args: [],
      allowLocalService: false,
      timeoutMs: 5_000,
      maxOutputBytes: 24_576,
    };

    const tools = await probeExternalMcpTools({ transport: 'streamable_http', config, httpClient });
    expect(tools.map((t) => t.name)).toEqual(['search_docs', 'render_tag']);
    expect(stats.methods).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/list']);
    expect(stats.deleteCount).toBe(1);
    expect(stats.headersSeen[0]!['Authorization'] ?? stats.headersSeen[0]!['authorization']).toBe('Bearer sk-mcp-secret');

    const callRes = await callExternalMcpTool({
      transport: 'streamable_http',
      config,
      toolName: 'search_docs',
      args: { tag: 'v1' },
      httpClient,
    });
    expect(callRes.isError).toBe(false);
    expect(callRes.text).toBe('sse-final:search_docs:v1:sid_stream_2');
    expect(stats.toolCallCount).toBe(1);
    expect(stats.deleteCount).toBe(2);
  });

  it('Streamable HTTP：支持 JSON 直返、识别业务 isError、阻止重复游标死循环，且两条并发会话严格隔离', async () => {
    const direct = createStreamableHttpMcpFixture({ mode: 'json_direct' });
    const baseCfg = {
      url: 'https://mcp.example.invalid/mcp',
      headers: {},
      env: {},
      args: [],
      allowLocalService: false,
      timeoutMs: 5_000,
      maxOutputBytes: 24_576,
    };
    const [resA, resB] = await Promise.all([
      callExternalMcpTool({ transport: 'streamable_http', config: baseCfg, toolName: 'search_docs', args: { tag: 'A' }, httpClient: direct.httpClient }),
      callExternalMcpTool({ transport: 'streamable_http', config: baseCfg, toolName: 'search_docs', args: { tag: 'B' }, httpClient: direct.httpClient }),
    ]);
    expect(resA.text).toBe('json-direct:search_docs:A');
    expect(resB.text).toBe('json-direct:search_docs:B');
    expect(direct.stats.toolCallCount).toBe(2);
    expect(direct.stats.deleteCount).toBe(2);

    const errFix = createStreamableHttpMcpFixture({ mode: 'tool_is_error' });
    const errRes = await callExternalMcpTool({
      transport: 'streamable_http',
      config: baseCfg,
      toolName: 'search_docs',
      args: {},
      httpClient: errFix.httpClient,
    });
    expect(errRes.isError).toBe(true);
    expect(errRes.text).toContain('缺少关键词');

    const loopFix = createStreamableHttpMcpFixture({ mode: 'repeat_cursor' });
    await expect(
      probeExternalMcpTools({ transport: 'streamable_http', config: baseCfg, httpClient: loopFix.httpClient }),
    ).rejects.toThrow(/重复游标/);
  });

  it('旧版 SSE 传输：真实 endpoint 事件握手 + 列表探测 + 单次调用 + 断开长连接清理', async () => {
    const { httpClient, stats } = createLegacySseMcpFixture();
    const config = {
      url: 'https://legacy-mcp.example.invalid/sse',
      headers: { 'X-Tenant': 'cutdesk' },
      env: {},
      args: [],
      allowLocalService: false,
      timeoutMs: 5_000,
      maxOutputBytes: 24_576,
    };

    const tools = await probeExternalMcpTools({ transport: 'sse', config, httpClient });
    expect(tools.map((t) => t.name)).toEqual(['legacy_ping']);
    expect(stats.getCount).toBe(1);
    expect(stats.streamClosed).toBe(true);

    const res = await callExternalMcpTool({
      transport: 'sse',
      config,
      toolName: 'legacy_ping',
      args: {},
      httpClient,
    });
    expect(res.isError).toBe(false);
    expect(res.text).toBe('legacy-ok:legacy_ping');
    expect(stats.toolCallCount).toBe(1);
    expect(stats.streamClosed).toBe(true);
  });

  it('超时中止、中文多字节安全截断无乱码，以及页面 REST 与总导演工具对同一外部 MCP 返回一致结果与停用拦截', async () => {
    // 1) 中文多字节按字节截断零乱码
    const zh = truncateMcpOutputBytes('导演台青云问剑'.repeat(100), 160);
    expect(zh.truncated).toBe(true);
    expect(Buffer.byteLength(zh.text, 'utf8')).toBeLessThanOrEqual(160);
    expect(zh.text).not.toContain('\uFFFD');

    // 2) 超时中止挂起调用
    const hang = createStreamableHttpMcpFixture({ mode: 'hang_call' });
    await expect(
      callExternalMcpTool({
        transport: 'streamable_http',
        config: {
          url: 'https://mcp.example.invalid/mcp',
          headers: {},
          env: {},
          args: [],
          allowLocalService: false,
          timeoutMs: 120,
          maxOutputBytes: 24_576,
        },
        toolName: 'search_docs',
        args: {},
        httpClient: hang.httpClient,
      }),
    ).rejects.toThrow(/超时|中止/);

    // 3) 页面 REST 路由与总导演工具同源对比（含中文截断 & 停用拦截）
    const sharedFixture = createStreamableHttpMcpFixture({ mode: 'chinese_large' });
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      httpClient: sharedFixture.httpClient,
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      const createRes = await server.app.request('/api/v1/mcp-clients', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '统一远端 MCP',
          transport: 'streamable_http',
          enabled: true,
          config: {
            url: 'https://mcp.example.invalid/mcp',
            headers: {},
            env: {},
            maxOutputBytes: 1024,
          },
        }),
      });
      expect(createRes.status).toBe(201);
      const serverId = ((await createRes.json()) as { data: { id: string } }).data.id;

      // 页面 REST 探测与调用
      const restProbe = await server.app.request(`/api/v1/mcp-clients/${serverId}/probe`, { method: 'POST' });
      expect(restProbe.status).toBe(200);
      const restTools = ((await restProbe.json()) as { data: { tools: Array<{ name: string }> } }).data.tools;

      const restCall = await server.app.request(`/api/v1/mcp-clients/${serverId}/call`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolName: 'search_docs', arguments: {} }),
      });
      expect(restCall.status).toBe(200);
      const restCallData = ((await restCall.json()) as { data: { text: string; truncated: boolean; isError: boolean } }).data;

      // 总导演工具探测与调用
      const masterKey = loadOrCreateSecretKey(dataDir);
      const [listTool, callTool] = buildDirectorExternalMcpTools({
        db: server.db,
        masterKey,
        httpClient: sharedFixture.httpClient,
        projectId: 'prj_dummy',
        sessionId: 'ses_dummy',
      } as never);
      const dirProbeRes = await listTool!.execute('c1', { serverId });
      const dirTools = (JSON.parse((dirProbeRes.content[0] as { text: string }).text) as { tools: Array<{ name: string }> }).tools;
      const dirCallRes = await callTool!.execute('c2', { serverId, toolName: 'search_docs', arguments: {} });

      expect(dirTools).toEqual(restTools);
      expect((dirCallRes.content[0] as { text: string }).text).toBe(restCallData.text);
      expect(restCallData.truncated).toBe(true);
      expect(restCallData.text).not.toContain('\uFFFD');

      // 停用后两边均拒绝调用，且不再产生新出站
      const callsBeforeDisable = sharedFixture.stats.toolCallCount;
      await server.app.request(`/api/v1/mcp-clients/${serverId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
      const disabledRest = await server.app.request(`/api/v1/mcp-clients/${serverId}/call`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolName: 'search_docs', arguments: {} }),
      });
      expect(disabledRest.status).toBe(400);
      const disabledDir = await callTool!.execute('c3', { serverId, toolName: 'search_docs', arguments: {} });
      expect((disabledDir.content[0] as { text: string }).text).toContain('已被停用');
      expect(sharedFixture.stats.toolCallCount).toBe(callsBeforeDisable);
    } finally {
      server.close();
    }
  });
});
