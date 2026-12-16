import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SafeHttpClientPort, SafeHttpRequest } from '@cutdesk/providers';
import { afterEach, describe, expect, it } from 'vitest';
import { buildDirectorBuiltinMcpTools } from '../src/agent/director-builtin-mcp-tools.js';
import {
  createFauxPiRuntime,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
} from '../src/agent/pi-adapter/faux-harness.js';
import { createCutDeskServer } from '../src/app.js';
import {
  BUILTIN_MCP_STUDIO_UTILS_ID,
  BUILTIN_MCP_WEB_SEARCH_ID,
  listBuiltinMcpServers,
  updateBuiltinMcpServer,
} from '../src/mcp/builtin-mcp-registry.js';
import {
  parseBingRssItems,
  parseDuckDuckGoHtmlItems,
  runBuiltinWebFetch,
  runBuiltinWebSearch,
  runBuiltinWikiLookup,
} from '../src/mcp/builtin-web-tools.js';

function extractModelToolNames(context: {
  tools?: Array<{ name: string }>;
  messages?: Array<{ role?: string; toolsAdded?: Array<{ name: string }>; toolsRemoved?: Array<{ name: string }> }>;
}): string[] {
  const names = new Set<string>((context.tools ?? []).map((t) => t.name));
  for (const msg of context.messages ?? []) {
    if (msg.role !== 'system') continue;
    for (const added of msg.toolsAdded ?? []) names.add(added.name);
    for (const removed of msg.toolsRemoved ?? []) names.delete(removed.name);
  }
  return Array.from(names);
}

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-builtin-mcp-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('导演台内置实用 MCP 工具套件（WebSearch / WebFetch / Wiki / 时间）', () => {
  it('1. 零密钥开箱检索支持 Bing RSS 主路与 DuckDuckGo 自动回退，配置 Tavily Key 后优先走 Tavily', async () => {
    const rssXml = `<?xml version="1.0" encoding="utf-8"?><rss><channel>
      <item><title><![CDATA[2026 短剧热门题材趋势]]></title><link>https://example.com/trend</link><description>悬疑古装与赛博国风增长最快</description><pubDate>Mon, 14 Dec 2026 00:00:00 GMT</pubDate></item>
    </channel></rss>`;
    expect(parseBingRssItems(rssXml, 5)).toEqual([
      {
        title: '2026 短剧热门题材趋势',
        url: 'https://example.com/trend',
        snippet: '悬疑古装与赛博国风增长最快',
        publishedAt: 'Mon, 14 Dec 2026 00:00:00 GMT',
      },
    ]);

    const ddgHtml = `<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Ffilm">电影镜头语言</a><a class="result__snippet">滑动变焦与希区柯克镜头解析</a>`;
    expect(parseDuckDuckGoHtmlItems(ddgHtml, 5)).toEqual([
      {
        title: '电影镜头语言',
        url: 'https://example.org/film',
        snippet: '滑动变焦与希区柯克镜头解析',
      },
    ]);

    // 1) Bing RSS 成功路径
    const seenUrls: string[] = [];
    const bingClient: SafeHttpClientPort = {
      async request(req: SafeHttpRequest) {
        seenUrls.push(req.url);
        if (req.url.includes('bing.com/search?format=rss')) {
          return { ok: true, status: 200, headers: { 'content-type': 'application/xml' } as Record<string, string>, bodyText: rssXml };
        }
        return { ok: false, status: 404, headers: {} as Record<string, string>, bodyText: '' };
      },
    };
    const r1 = await runBuiltinWebSearch({ query: '短剧趋势', maxResults: 3, httpClient: bingClient });
    expect(r1.engine).toBe('bing_rss');
    expect(r1.results).toHaveLength(1);

    // 2) Bing 失败自动降级 DuckDuckGo
    const ddgClient: SafeHttpClientPort = {
      async request(req: SafeHttpRequest) {
        if (req.url.includes('bing.com')) {
          return { ok: false, status: 503, headers: {} as Record<string, string>, bodyText: 'busy' };
        }
        return { ok: true, status: 200, headers: { 'content-type': 'text/html' } as Record<string, string>, bodyText: ddgHtml };
      },
    };
    const r2 = await runBuiltinWebSearch({ query: '电影镜头', maxResults: 3, httpClient: ddgClient });
    expect(r2.engine).toBe('duckduckgo');
    expect(r2.results[0]?.url).toBe('https://example.org/film');

    // 3) 配置 Tavily Key 优先走 Tavily
    const tavilyClient: SafeHttpClientPort = {
      async request(req: SafeHttpRequest) {
        expect(req.url).toBe('https://api.tavily.com/search');
        expect(req.method).toBe('POST');
        return {
          ok: true,
          status: 200,
          headers: { 'content-type': 'application/json' },
          bodyText: JSON.stringify({
            results: [{ title: 'Tavily 精准结果', url: 'https://tavily.example/a', content: '高质量摘要' }],
          }),
        };
      },
    };
    const r3 = await runBuiltinWebSearch({
      query: 'Seedance 提示词',
      maxResults: 3,
      httpClient: tavilyClient,
      tavilyApiKey: 'tvly-test-key-1234',
    });
    expect(r3.engine).toBe('tavily');
    expect(r3.results[0]?.title).toBe('Tavily 精准结果');
  });

  it('2. web_fetch 剔除脚本样式并拦截非 http 协议；wiki_lookup 正确解析词条摘要', async () => {
    const httpClient: SafeHttpClientPort = {
      async request(req: SafeHttpRequest) {
        if (req.url.includes('wikipedia.org/w/api.php')) {
          return {
            ok: true,
            status: 200,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify(['飞鱼服', ['飞鱼服', '赐服'], [''], ['https://zh.wikipedia.org/wiki/%E9%A3%9E%E9%B1%BC%E6%9C%8D']]),
          };
        }
        if (req.url.includes('wikipedia.org/api/rest_v1/page/summary/')) {
          return {
            ok: true,
            status: 200,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              title: '飞鱼服',
              extract: '飞鱼服是明代锦衣卫等近侍官员受赐的高级官服，纹饰似蟒而带鱼尾。',
              content_urls: { desktop: { page: 'https://zh.wikipedia.org/wiki/飞鱼服' } },
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          bodyText: '<html><head><title>古装考据</title><script>alert(1)</script><style>.x{}</style></head><body><h1>正文标题</h1><p>明代青衫与灯笼光影考据。</p></body></html>',
        };
      },
    };

    const fetched = await runBuiltinWebFetch({ url: 'https://example.com/article', httpClient });
    expect(fetched.title).toBe('古装考据');
    expect(fetched.content).toContain('明代青衫与灯笼光影考据');
    expect(fetched.content).not.toContain('alert(1)');
    await expect(runBuiltinWebFetch({ url: 'file:///etc/passwd', httpClient })).rejects.toThrow(/仅允许访问 http\/https/);

    const wiki = await runBuiltinWikiLookup({ query: '飞鱼服', httpClient });
    expect(wiki.lang).toBe('zh');
    expect(wiki.title).toBe('飞鱼服');
    expect(wiki.summary).toContain('明代锦衣卫');
  });

  it('3. REST /api/v1/mcp-clients/builtins 启停、可选 Key AES-256-GCM 加密脱敏与总导演工具热生效', async () => {
    const dataDir = createTempDir();
    const mockHttp: SafeHttpClientPort = {
      async request() {
        return {
          ok: true,
          status: 200,
          headers: { 'content-type': 'application/xml' },
          bodyText: '<rss><channel><item><title>探针命中</title><link>https://example.com/ok</link><description>ok</description></item></channel></rss>',
        };
      },
    };

    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
      httpClient: mockHttp,
    });

    try {
      const listRes = await server.app.request('/api/v1/mcp-clients/builtins');
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        data: { builtins: Array<{ id: string; enabled: boolean; tools: Array<{ name: string }> }>; presets: unknown[] };
      };
      expect(listJson.data.builtins).toHaveLength(2);
      expect(listJson.data.presets.length).toBeGreaterThanOrEqual(4);
      expect(listJson.data.builtins[0]?.enabled).toBe(true);

      // 加密保存 Tavily Key，响应严格脱敏不回显明文
      const patchRes = await server.app.request(`/api/v1/mcp-clients/builtins/${BUILTIN_MCP_WEB_SEARCH_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secrets: { tavilyApiKey: 'tvly-super-secret-value-9988' } }),
      });
      expect(patchRes.status).toBe(200);
      const patchText = await patchRes.text();
      expect(patchText).not.toContain('tvly-super-secret-value-9988');
      expect(patchText).toContain('tvly****9988');

      // 探测内置工具成功
      const probeRes = await server.app.request(`/api/v1/mcp-clients/builtins/${BUILTIN_MCP_WEB_SEARCH_ID}/probe`, {
        method: 'POST',
      });
      expect(probeRes.status).toBe(200);

      // 停用 builtin_web_search 后，总导演工具列表不再暴露 web_search/web_fetch/wiki_lookup
      const masterKey = (server.directorRegistry as unknown as { deps: { masterKey: Buffer } }).deps.masterKey;
      const beforeTools = buildDirectorBuiltinMcpTools({ db: server.db, masterKey, httpClient: mockHttp });
      expect(beforeTools.map((t) => t.name)).toContain('web_search');

      updateBuiltinMcpServer(server.db, masterKey, BUILTIN_MCP_WEB_SEARCH_ID, { enabled: false });
      const afterTools = buildDirectorBuiltinMcpTools({ db: server.db, masterKey, httpClient: mockHttp });
      expect(afterTools.map((t) => t.name)).not.toContain('web_search');
      expect(afterTools.map((t) => t.name)).toContain('current_time_and_calendar');

      const records = listBuiltinMcpServers(server.db, masterKey);
      expect(records.find((r) => r.id === BUILTIN_MCP_WEB_SEARCH_ID)?.enabled).toBe(false);
    } finally {
      server.close();
    }
  });

  it('4. [回归#3] 生成期间停用联网套件立即阻止同轮后续与下轮调用，且连续开关及独立套件隔离正确（覆盖全局与项目会话）', async () => {
    for (const scopeMode of ['global', 'project'] as const) {
      const dataDir = createTempDir();
      let requestCount = 0;
      let releaseFirstHttp!: () => void;
      let firstHttpEntered!: () => void;
      const firstHttpStarted = new Promise<void>((resolve) => { firstHttpEntered = resolve; });
      const firstHttpGate = new Promise<void>((resolve) => { releaseFirstHttp = resolve; });

      const mockHttp: SafeHttpClientPort = {
        async request(req: SafeHttpRequest) {
          requestCount += 1;
          if (requestCount === 1 && req.url.includes('first.example')) {
            firstHttpEntered();
            await firstHttpGate;
          }
          return {
            ok: true,
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
            bodyText: '<html><head><title>测试参考页</title></head><body><p>正文内容已抓取。</p></body></html>',
          };
        },
      };

      const server = createCutDeskServer({
        dataDir,
        dbPath: path.join(dataDir, 'cutdesk.db'),
        logLevel: 'silent',
        sseOptions: { heartbeatIntervalMs: 0 },
        httpClient: mockHttp,
      });

      try {
        let projectId: string | null = null;
        if (scopeMode === 'project') {
          const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
          projectId = ((await sampleRes.json()) as { data: { projectId: string } }).data.projectId;
        }
        const session = server.directorRegistry.createSession(
          projectId
            ? { scope: 'project', projectId, title: '项目联网开关回归' }
            : { scope: 'global', projectId: null, title: '全局联网开关回归' },
        );

        const seenToolNamesPerTurn: string[][] = [];
        const faux = createFauxPiRuntime();
        const wrappedStreamFn: typeof faux.streamFn = (model, context, options) => {
          seenToolNamesPerTurn.push(extractModelToolNames(context as never));
          return faux.streamFn(model, context, options);
        };
        server.directorRegistry.setRuntimeFactoryForTest(() => ({
          model: faux.model,
          streamFn: wrappedStreamFn,
          supportsVision: true,
          isMock: true,
        }));

        // 第 1 轮：先发一次 web_fetch（挂起在模拟 HTTP 中），停用联网套件后再放行，同轮再调一次 web_fetch + 独立套件 current_time_and_calendar
        faux.setSteps([
          fauxAssistantMessage([fauxToolCall('web_fetch', { url: 'https://first.example/page' })], { stopReason: 'toolUse' }),
          fauxAssistantMessage(
            [
              fauxToolCall('web_fetch', { url: 'https://second.example/blocked' }),
              fauxToolCall('current_time_and_calendar', {}),
            ],
            { stopReason: 'toolUse' },
          ),
          fauxAssistantMessage([fauxText('第 1 轮完成')], { stopReason: 'stop' }),
        ]);

        const turn1Promise = server.directorRegistry.sendMessage(session.id, '抓取参考页并看时间', { waitForTurn: true });
        await firstHttpStarted;
        expect(requestCount).toBe(1);

        // 在会话运行期间连续开关：停用 -> 启用 -> 停用，最终应为停用态
        const rOff1 = await server.app.request(`/api/v1/mcp-clients/builtins/${BUILTIN_MCP_WEB_SEARCH_ID}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: false }),
        });
        expect(rOff1.status).toBe(200);
        await server.app.request(`/api/v1/mcp-clients/builtins/${BUILTIN_MCP_WEB_SEARCH_ID}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: true }),
        });
        const rOff2 = await server.app.request(`/api/v1/mcp-clients/builtins/${BUILTIN_MCP_WEB_SEARCH_ID}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: false }),
        });
        expect(rOff2.status).toBe(200);

        // 放行停用前已发出的第 1 个 HTTP 请求
        releaseFirstHttp();
        const turn1 = await turn1Promise;

        // 同轮第二次 web_fetch 必须被执行前守卫拦截（isError=true，HTTP 请求总数仍为 1），同时独立套件 current_time_and_calendar 正常成功
        expect(requestCount).toBe(1);
        const turn1ToolResults = turn1.detail.transcript.turns.flatMap((t) =>
          t.parts.filter((p) => p.kind === 'tool_result'),
        );
        const blockedSecondFetch = turn1ToolResults.filter((r) => r.toolName === 'web_fetch')[1];
        expect(blockedSecondFetch?.isError).toBe(true);
        expect(blockedSecondFetch?.text).toContain('已停用');
        const timeRes = turn1ToolResults.find((r) => r.toolName === 'current_time_and_calendar');
        expect(timeRes?.isError).toBe(false);

        // 下轮使用前自动驱逐旧 Actor 并重建最新工具集：第 2 轮进入模型时不应再暴露任何已停用的联网工具，尝试调用也绝不新增 HTTP 请求
        const turn2ToolSnapshotStart = seenToolNamesPerTurn.length;
        faux.setSteps([
          fauxAssistantMessage([fauxToolCall('web_fetch', { url: 'https://third.example/blocked' })], { stopReason: 'toolUse' }),
          fauxAssistantMessage([fauxText('第 2 轮完成')], { stopReason: 'stop' }),
        ]);
        await server.directorRegistry.sendMessage(session.id, '再抓一次网页', { waitForTurn: true });
        expect(requestCount).toBe(1);
        expect(seenToolNamesPerTurn[turn2ToolSnapshotStart]).not.toContain('web_fetch');
        expect(seenToolNamesPerTurn[turn2ToolSnapshotStart]).not.toContain('web_search');
        expect(seenToolNamesPerTurn[turn2ToolSnapshotStart]).toContain('current_time_and_calendar');

        // 再次启用联网套件后，原会话下一轮立刻恢复可用且可正常发起请求（且确保另一套件开关独立不受影响）
        const rOn = await server.app.request(`/api/v1/mcp-clients/builtins/${BUILTIN_MCP_WEB_SEARCH_ID}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: true }),
        });
        expect(rOn.status).toBe(200);
        const rUtilsOff = await server.app.request(`/api/v1/mcp-clients/builtins/${BUILTIN_MCP_STUDIO_UTILS_ID}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: false }),
        });
        expect(rUtilsOff.status).toBe(200);

        const turn3ToolSnapshotStart = seenToolNamesPerTurn.length;
        faux.setSteps([
          fauxAssistantMessage([fauxToolCall('web_fetch', { url: 'https://fourth.example/allowed' })], { stopReason: 'toolUse' }),
          fauxAssistantMessage([fauxText('重新启用后抓取成功')], { stopReason: 'stop' }),
        ]);
        const turn3 = await server.directorRegistry.sendMessage(session.id, '现在重新抓取', { waitForTurn: true });
        expect(requestCount).toBe(2);
        expect(seenToolNamesPerTurn[turn3ToolSnapshotStart]).toContain('web_fetch');
        expect(seenToolNamesPerTurn[turn3ToolSnapshotStart]).not.toContain('current_time_and_calendar');
        const turn3Fetch = turn3.detail.transcript.turns
          .flatMap((t) => t.parts.filter((p) => p.kind === 'tool_result'))
          .find((r) => r.toolName === 'web_fetch' && r.text.includes('测试参考页'));
        expect(turn3Fetch?.isError).toBe(false);
      } finally {
        server.close();
      }
    }
  });

  it('5. [回归#6] extract_webpage_media_refs 随套件默认激活，覆盖全局/项目真实调用、停用与重启用以及会话压缩后仍可调用', async () => {
    for (const scopeMode of ['global', 'project'] as const) {
      const dataDir = createTempDir();
      let refFetchCalls = 0;
      const mockHttp: SafeHttpClientPort = {
        async request() {
          refFetchCalls += 1;
          return {
            ok: true,
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
            bodyText: [
              '<html><head><title>长安霓虹美术参考</title>',
              '<meta name="description" content="赛博长安雨夜灯光参考图集">',
              '<meta property="og:image" content="https://cdn.example.com/og-cover.jpg">',
              '</head><body>',
              '<img src="https://cdn.example.com/shot-1.png" />',
              '<img src="/assets/shot-2.webp" />',
              '</body></html>',
            ].join(''),
          };
        },
      };

      const server = createCutDeskServer({
        dataDir,
        dbPath: path.join(dataDir, 'cutdesk.db'),
        logLevel: 'silent',
        sseOptions: { heartbeatIntervalMs: 0 },
        httpClient: mockHttp,
      });

      try {
        let projectId: string | null = null;
        if (scopeMode === 'project') {
          const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
          projectId = ((await sampleRes.json()) as { data: { projectId: string } }).data.projectId;
        }
        const session = server.directorRegistry.createSession(
          projectId
            ? { scope: 'project', projectId, title: '项目参考图提取回归' }
            : { scope: 'global', projectId: null, title: '全局参考图提取回归' },
        );

        const seenToolNames: string[][] = [];
        const faux = createFauxPiRuntime();
        server.directorRegistry.setRuntimeFactoryForTest(() => ({
          model: faux.model,
          streamFn: (model, context, options) => {
            seenToolNames.push(extractModelToolNames(context as never));
            return faux.streamFn(model, context, options);
          },
          supportsVision: true,
          isMock: true,
        }));

        // 1) 默认启用态：模型真实收到 extract_webpage_media_refs 并成功调用返回 OG 图与相对路径解析后的配图
        faux.setSteps([
          fauxAssistantMessage([fauxToolCall('extract_webpage_media_refs', { url: 'https://art.example.com/moodboard' })], { stopReason: 'toolUse' }),
          fauxAssistantMessage([fauxText('已提取美术参考图')], { stopReason: 'stop' }),
        ]);
        const r1 = await server.directorRegistry.sendMessage(session.id, '帮我提取这个参考网页的配图', { waitForTurn: true });
        expect(seenToolNames[0]).toContain('extract_webpage_media_refs');
        expect(refFetchCalls).toBe(1);
        const tr1 = r1.detail.transcript.turns.flatMap((t) => t.parts).find((p) => p.kind === 'tool_result' && p.toolName === 'extract_webpage_media_refs');
        expect(tr1?.kind === 'tool_result' && !tr1.isError).toBe(true);
        expect(tr1?.kind === 'tool_result' && tr1.text).toContain('https://cdn.example.com/og-cover.jpg');
        expect(tr1?.kind === 'tool_result' && tr1.text).toContain('https://art.example.com/assets/shot-2.webp');

        // 2) 会话压缩后仍保留在活跃工具列表且可调用
        faux.setSteps([fauxAssistantMessage([fauxText('压缩前再聊一轮')], { stopReason: 'stop' })]);
        await server.directorRegistry.sendMessage(session.id, '继续讨论光影', { waitForTurn: true });
        const slot = (server.directorRegistry as unknown as {
          actors: Map<string, { engine: { compact: () => Promise<unknown>; getActiveToolNames: () => string[] } }>;
        }).actors.get(session.id)!;
        await slot.engine.compact();
        expect(slot.engine.getActiveToolNames()).toContain('extract_webpage_media_refs');

        const afterCompactIdx = seenToolNames.length;
        faux.setSteps([
          fauxAssistantMessage([fauxToolCall('extract_webpage_media_refs', { url: 'https://art.example.com/after-compact' })], { stopReason: 'toolUse' }),
          fauxAssistantMessage([fauxText('压缩后依然可用')], { stopReason: 'stop' }),
        ]);
        await server.directorRegistry.sendMessage(session.id, '压缩后再提取一张参考图', { waitForTurn: true });
        expect(seenToolNames[afterCompactIdx]).toContain('extract_webpage_media_refs');
        expect(refFetchCalls).toBe(2);

        // 3) 停用套件后不可见且 0 HTTP 请求；重新启用后恢复可用
        await server.app.request(`/api/v1/mcp-clients/builtins/${BUILTIN_MCP_STUDIO_UTILS_ID}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: false }),
        });
        const afterDisableIdx = seenToolNames.length;
        faux.setSteps([fauxAssistantMessage([fauxText('套件已停用')], { stopReason: 'stop' })]);
        await server.directorRegistry.sendMessage(session.id, '停用后查看可用工具', { waitForTurn: true });
        expect(seenToolNames[afterDisableIdx]).not.toContain('extract_webpage_media_refs');
        expect(refFetchCalls).toBe(2);

        await server.app.request(`/api/v1/mcp-clients/builtins/${BUILTIN_MCP_STUDIO_UTILS_ID}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: true }),
        });
        const afterReenableIdx = seenToolNames.length;
        faux.setSteps([
          fauxAssistantMessage([fauxToolCall('extract_webpage_media_refs', { url: 'https://art.example.com/re-enabled' })], { stopReason: 'toolUse' }),
          fauxAssistantMessage([fauxText('重新启用提取成功')], { stopReason: 'stop' }),
        ]);
        await server.directorRegistry.sendMessage(session.id, '重启用后提取参考图', { waitForTurn: true });
        expect(seenToolNames[afterReenableIdx]).toContain('extract_webpage_media_refs');
        expect(refFetchCalls).toBe(3);
      } finally {
        server.close();
      }
    }
  });
});
