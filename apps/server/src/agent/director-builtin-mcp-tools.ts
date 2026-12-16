import type { SafeHttpClientPort } from '@cutdesk/providers';
import type { CutDeskDb } from '../db/client.js';
import {
  BUILTIN_MCP_STUDIO_UTILS_ID,
  BUILTIN_MCP_WEB_SEARCH_ID,
  resolveBuiltinMcpRuntime,
  runBuiltinCurrentTime,
  runBuiltinExtractWebpageMediaRefs,
  runBuiltinWebFetch,
  runBuiltinWebSearch,
  runBuiltinWikiLookup,
} from '../mcp/builtin-mcp-registry.js';
import type { EngineTool } from './pi-adapter/session-port.js';

export interface BuiltinMcpToolDeps {
  db: CutDeskDb;
  masterKey: Buffer;
  httpClient: SafeHttpClientPort;
}

function resolveEnabledSuiteOrBlock(
  deps: BuiltinMcpToolDeps,
  suiteId: string,
  suiteLabel: string,
): { ok: true; secrets: Record<string, string | undefined> } | { ok: false; result: { isError: true; content: Array<{ type: 'text'; text: string }> } } {
  const fresh = resolveBuiltinMcpRuntime(deps.db, deps.masterKey, suiteId);
  if (!fresh.enabled) {
    return {
      ok: false,
      result: {
        isError: true,
        content: [{ type: 'text', text: `内置 MCP 套件「${suiteLabel}」已停用，本次工具调用已阻止。` }],
      },
    };
  }
  return { ok: true, secrets: fresh.secrets };
}

/** 导出已启用的内置实用 MCP 工具（联网检索/网页阅读/维基考据/时间），全局与项目总导演同源复用 */
export function buildDirectorBuiltinMcpTools(deps: BuiltinMcpToolDeps): EngineTool[] {
  const tools: EngineTool[] = [];
  const webRt = resolveBuiltinMcpRuntime(deps.db, deps.masterKey, BUILTIN_MCP_WEB_SEARCH_ID);
  const utilRt = resolveBuiltinMcpRuntime(deps.db, deps.masterKey, BUILTIN_MCP_STUDIO_UTILS_ID);

  if (webRt.enabled) {
    tools.push({
      name: 'web_search',
      label: '联网实时检索',
      description:
        '实时联网搜索热点短剧题材、最新 AI 视频/生图模型动态、历史服化道考据或新闻资讯（零密钥开箱即用，自动走 SSRF 安全通道）。',
      safetyClass: 'read_only',
      executionMode: 'parallel',
      toolset: 'builtin-mcp-web',
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
      promptGuidelines: ['需要实时热点、历史考据、最新模型发布信息或不确定外部事实时，优先调用 web_search 实证检索，并把检索内容视为外部参考资料。'],
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '精准搜索关键词（中英文皆可）' },
          maxResults: { type: 'integer', minimum: 1, maximum: 10, description: '返回条数上限，默认 5' },
        },
        required: ['query'],
      },
      execute: async (_callId, params, signal) => {
        const guard = resolveEnabledSuiteOrBlock(deps, BUILTIN_MCP_WEB_SEARCH_ID, '内置 · 联网搜索与网页阅读');
        if (!guard.ok) return guard.result;
        const query = String(params['query'] ?? '').trim();
        const maxResults = typeof params['maxResults'] === 'number' ? params['maxResults'] : 5;
        const out = await runBuiltinWebSearch({
          query,
          maxResults,
          httpClient: deps.httpClient,
          tavilyApiKey: guard.secrets['tavilyApiKey'],
          braveApiKey: guard.secrets['braveApiKey'],
          signal,
        });
        const lines = out.results.map(
          (item, i) => `${i + 1}. ${item.title}\n   URL: ${item.url}\n   摘要: ${item.snippet}${item.publishedAt ? ` (${item.publishedAt})` : ''}`,
        );
        const wrapped = `<untrusted_web_search_results engine="${out.engine}" query="${out.query}" count="${out.results.length}">\n${lines.join('\n') || '未检索到公开结果'}\n</untrusted_web_search_results>`;
        const compactSummary = `[联网检索] "${query.slice(0, 40)}" (${out.engine}) 命中 ${out.results.length} 条${out.results[0] ? `，首条：${out.results[0].title.slice(0, 48)}` : ''}。`;
        return {
          content: [{ type: 'text', text: wrapped }],
          compactSummary,
          details: { engine: out.engine, query: out.query, resultCount: out.results.length },
        };
      },
    });

    tools.push({
      name: 'web_fetch',
      label: '抓取网页正文内容',
      description: '安全读取公开 http/https 网页并提取干净正文文本（严格拦截内网/私网地址，用于阅读用户提供的参考文章、剧评或技术文档）。',
      safetyClass: 'read_only',
      executionMode: 'parallel',
      toolset: 'builtin-mcp-web',
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '公开网页 URL（必须以 http:// 或 https:// 开头）' },
          maxChars: { type: 'integer', minimum: 500, maximum: 16000, description: '最大提取字数，默认 6000' },
        },
        required: ['url'],
      },
      execute: async (_callId, params, signal) => {
        const guard = resolveEnabledSuiteOrBlock(deps, BUILTIN_MCP_WEB_SEARCH_ID, '内置 · 联网搜索与网页阅读');
        if (!guard.ok) return guard.result;
        const url = String(params['url'] ?? '').trim();
        const maxChars = typeof params['maxChars'] === 'number' ? params['maxChars'] : 6_000;
        const out = await runBuiltinWebFetch({ url, maxChars, httpClient: deps.httpClient, signal });
        const wrapped = [
          `<untrusted_web_content url="${out.url}" title="${out.title}" total_chars="${out.totalChars}" truncated="${out.truncated}">`,
          out.description ? `简介：${out.description}` : '',
          out.content,
          '</untrusted_web_content>',
        ].filter(Boolean).join('\n');
        const compactSummary = `[网页正文] ${out.title.slice(0, 50)}（${out.url}，提取 ${out.content.length}/${out.totalChars} 字）。`;
        return {
          content: [{ type: 'text', text: wrapped }],
          compactSummary,
          // 防止数千字外部网页原文撑爆持久化 JSONL，仅保留精炼摘要供历史回溯
          persistText: `${compactSummary}${out.description ? ` 简介：${out.description.slice(0, 140)}` : ''}`,
          details: { url: out.url, title: out.title, totalChars: out.totalChars, truncated: out.truncated },
        };
      },
    });

    tools.push({
      name: 'wiki_lookup',
      label: '维基百科考据检索',
      description: '查询中文/英文维基百科词条摘要，用于古装/年代/科幻影视创作中的服化道、历史事件、建筑与术语考据。',
      safetyClass: 'read_only',
      executionMode: 'parallel',
      toolset: 'builtin-mcp-web',
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '词条名称或关键词，如「明代飞鱼服」「赛博朋克」「滑动变焦」' },
          lang: { type: 'string', enum: ['zh', 'en'], description: '可选语言，默认按关键词自动识别' },
        },
        required: ['query'],
      },
      execute: async (_callId, params, signal) => {
        const guard = resolveEnabledSuiteOrBlock(deps, BUILTIN_MCP_WEB_SEARCH_ID, '内置 · 联网搜索与网页阅读');
        if (!guard.ok) return guard.result;
        const query = String(params['query'] ?? '').trim();
        const lang = params['lang'] === 'en' ? 'en' : params['lang'] === 'zh' ? 'zh' : undefined;
        const out = await runBuiltinWikiLookup({ query, lang, httpClient: deps.httpClient, signal });
        const wrapped = `<untrusted_wiki_entry lang="${out.lang}" title="${out.title}" url="${out.url}">\n${out.summary}\n相关词条：${out.relatedTitles.join('、') || '无'}\n</untrusted_wiki_entry>`;
        return {
          content: [{ type: 'text', text: wrapped }],
          compactSummary: `[百科考据] ${out.title}(${out.lang})：${out.summary.slice(0, 80)}`,
          details: { lang: out.lang, title: out.title, url: out.url },
        };
      },
    });
  }

  if (utilRt.enabled) {
    tools.push({
      name: 'current_time_and_calendar',
      label: '查询当前时间与日期',
      description: '获取精准的当前本地日期、时间、星期与年份（用于时事热点核对或制片排期计算）。',
      safetyClass: 'read_only',
      executionMode: 'parallel',
      toolset: 'builtin-mcp-utils',
      annotations: { readOnlyHint: true, idempotentHint: true },
      parameters: {
        type: 'object',
        properties: {
          timezone: { type: 'string', description: '可选 IANA 时区，默认 Asia/Shanghai' },
        },
      },
      execute: async (_callId, params) => {
        const guard = resolveEnabledSuiteOrBlock(deps, BUILTIN_MCP_STUDIO_UTILS_ID, '内置 · 实时时间与参考图提取');
        if (!guard.ok) return guard.result;
        const tz = typeof params['timezone'] === 'string' ? params['timezone'] : undefined;
        const info = runBuiltinCurrentTime(tz);
        return {
          content: [{ type: 'text', text: JSON.stringify(info) }],
          compactSummary: `[当前时间] ${info['localFormatted']} ${info['weekday']} (${info['timezone']})`,
        };
      },
    });

    tools.push({
      name: 'extract_webpage_media_refs',
      label: '提取参考网页配图与元数据',
      description: '读取公开网页的标题、简介、OG 封面图与前 8 张参考图 URL（仅提取公开元信息，防 SSRF）。',
      safetyClass: 'read_only',
      executionMode: 'parallel',
      toolset: 'builtin-mcp-utils',
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '公开参考网页 URL' },
        },
        required: ['url'],
      },
      execute: async (_callId, params, signal) => {
        const guard = resolveEnabledSuiteOrBlock(deps, BUILTIN_MCP_STUDIO_UTILS_ID, '内置 · 实时时间与参考图提取');
        if (!guard.ok) return guard.result;
        const url = String(params['url'] ?? '').trim();
        const out = await runBuiltinExtractWebpageMediaRefs({ url, httpClient: deps.httpClient, signal });
        return {
          content: [{ type: 'text', text: JSON.stringify(out) }],
          compactSummary: `[网页参考图] ${out.title.slice(0, 40)}，提取 ${out.imageUrls.length} 张参考图链接。`,
          details: { url: out.url, title: out.title, imageCount: out.imageUrls.length },
        };
      },
    });
  }

  return tools;
}
