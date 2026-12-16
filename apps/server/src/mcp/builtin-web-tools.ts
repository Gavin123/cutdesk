import type { SafeHttpClientPort } from '@cutdesk/providers';

export interface WebSearchItem {
  title: string;
  url: string;
  snippet: string;
  publishedAt?: string;
}

export interface WebSearchOutput {
  engine: 'tavily' | 'brave' | 'bing_rss' | 'duckduckgo';
  query: string;
  results: WebSearchItem[];
  warnings?: string[];
}

export interface WebFetchOutput {
  url: string;
  title: string;
  description: string;
  content: string;
  truncated: boolean;
  totalChars: number;
}

export const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
export const DEFAULT_WEB_TIMEOUT_MS = 15_000;
const MAX_FETCH_CHARS = 16_000;

export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    });
}

/** 先展开 CDATA 再去除 HTML 标签并收敛空白，防止误删 RSS CDATA 正文 */
export function stripTags(html: string): string {
  const withoutCdata = html.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  return decodeHtmlEntities(withoutCdata.replace(/<[^>]+>/g, ' '))
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function validatePublicHttpUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`网页地址格式非法：${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`仅允许访问 http/https 公开网页，收到协议：${parsed.protocol}`);
  }
  return parsed;
}

/** 解析 Bing RSS XML 条目（零密钥且中英文影视/热点检索稳定） */
export function parseBingRssItems(xml: string, maxResults: number): WebSearchItem[] {
  const items: WebSearchItem[] = [];
  for (const match of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    if (items.length >= maxResults) break;
    const block = match[1] ?? '';
    const title = stripTags(block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '');
    const url = decodeHtmlEntities(block.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i)?.[1] ?? '').trim();
    const snippet = stripTags(block.match(/<description\b[^>]*>([\s\S]*?)<\/description>/i)?.[1] ?? '');
    const pubDate = stripTags(block.match(/<pubDate\b[^>]*>([\s\S]*?)<\/pubDate>/i)?.[1] ?? '');
    if (!title || !url) continue;
    items.push({
      title: title.slice(0, 180),
      url,
      snippet: snippet.slice(0, 360),
      ...(pubDate ? { publishedAt: pubDate } : {}),
    });
  }
  return items;
}

/** 解析 DuckDuckGo HTML 精简页搜索结果（零密钥备选引擎） */
export function parseDuckDuckGoHtmlItems(html: string, maxResults: number): WebSearchItem[] {
  const items: WebSearchItem[] = [];
  const linkRe = /<a\b[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe = /<(?:a|div|span)\b[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/gi;
  const snippets = Array.from(html.matchAll(snippetRe)).map((m) => stripTags(m[1] ?? ''));
  let idx = 0;
  for (const match of html.matchAll(linkRe)) {
    if (items.length >= maxResults) break;
    const rawHref = decodeHtmlEntities(match[1] ?? '').trim();
    const title = stripTags(match[2] ?? '');
    let url = rawHref;
    if (rawHref.includes('uddg=')) {
      const m = rawHref.match(/[?&]uddg=([^&]+)/);
      if (m?.[1]) {
        try { url = decodeURIComponent(m[1]); } catch { url = rawHref; }
      }
    }
    if (title && /^https?:\/\//i.test(url)) {
      items.push({ title: title.slice(0, 180), url, snippet: (snippets[idx] ?? '').slice(0, 360) });
    }
    idx += 1;
  }
  return items;
}

/** 执行内置联网检索：可选 Tavily/Brave Key 优先，缺省零密钥走 Bing RSS + DuckDuckGo 双路冗余 */
export async function runBuiltinWebSearch(params: {
  query: string;
  maxResults?: number;
  httpClient: SafeHttpClientPort;
  tavilyApiKey?: string;
  braveApiKey?: string;
  signal?: AbortSignal;
}): Promise<WebSearchOutput> {
  const query = params.query.trim();
  if (!query) throw new Error('搜索关键词 query 不能为空。');
  const maxResults = Math.max(1, Math.min(10, Math.floor(params.maxResults ?? 5)));
  const warnings: string[] = [];

  if (params.tavilyApiKey?.trim()) {
    try {
      const res = await params.httpClient.request({
        url: 'https://api.tavily.com/search',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_key: params.tavilyApiKey.trim(), query, max_results: maxResults, search_depth: 'basic' }),
        timeoutMs: DEFAULT_WEB_TIMEOUT_MS,
        allowLocalService: false,
        signal: params.signal,
      });
      if (res.ok) {
        const parsed = JSON.parse(res.bodyText) as {
          results?: Array<{ title?: string; url?: string; content?: string; published_date?: string }>;
        };
        const items = (parsed.results ?? [])
          .filter((r) => r.title && r.url)
          .slice(0, maxResults)
          .map((r) => ({
            title: String(r.title).slice(0, 180),
            url: String(r.url),
            snippet: String(r.content ?? '').slice(0, 360),
            ...(r.published_date ? { publishedAt: String(r.published_date) } : {}),
          }));
        if (items.length > 0) return { engine: 'tavily', query, results: items };
      } else {
        warnings.push(`Tavily 返回 HTTP ${res.status}，已自动回退零密钥检索。`);
      }
    } catch (err) {
      warnings.push(`Tavily 请求失败（${err instanceof Error ? err.message : '未知错误'}），已自动回退零密钥检索。`);
    }
  }

  if (params.braveApiKey?.trim()) {
    try {
      const res = await params.httpClient.request({
        url: `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${maxResults}`,
        method: 'GET',
        headers: { Accept: 'application/json', 'X-Subscription-Token': params.braveApiKey.trim() },
        timeoutMs: DEFAULT_WEB_TIMEOUT_MS,
        allowLocalService: false,
        signal: params.signal,
      });
      if (res.ok) {
        const parsed = JSON.parse(res.bodyText) as {
          web?: { results?: Array<{ title?: string; url?: string; description?: string; age?: string }> };
        };
        const items = (parsed.web?.results ?? [])
          .filter((r) => r.title && r.url)
          .slice(0, maxResults)
          .map((r) => ({
            title: String(r.title).slice(0, 180),
            url: String(r.url),
            snippet: stripTags(String(r.description ?? '')).slice(0, 360),
            ...(r.age ? { publishedAt: String(r.age) } : {}),
          }));
        if (items.length > 0) return { engine: 'brave', query, results: items };
      } else {
        warnings.push(`Brave 返回 HTTP ${res.status}，已自动回退零密钥检索。`);
      }
    } catch (err) {
      warnings.push(`Brave 请求失败（${err instanceof Error ? err.message : '未知错误'}），已自动回退零密钥检索。`);
    }
  }

  try {
    const bingRes = await params.httpClient.request({
      url: `https://www.bing.com/search?format=rss&q=${encodeURIComponent(query)}&setlang=zh-hans`,
      method: 'GET',
      headers: { 'User-Agent': BROWSER_UA, Accept: 'application/rss+xml, application/xml, text/xml' },
      timeoutMs: DEFAULT_WEB_TIMEOUT_MS,
      allowLocalService: false,
      signal: params.signal,
    });
    if (bingRes.ok) {
      const items = parseBingRssItems(bingRes.bodyText, maxResults);
      if (items.length > 0) {
        return { engine: 'bing_rss', query, results: items, ...(warnings.length > 0 ? { warnings } : {}) };
      }
    }
  } catch (err) {
    warnings.push(`Bing RSS 不可达：${err instanceof Error ? err.message : '网络异常'}`);
  }

  const ddgRes = await params.httpClient.request({
    url: `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
    method: 'GET',
    headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html' },
    timeoutMs: DEFAULT_WEB_TIMEOUT_MS,
    allowLocalService: false,
    signal: params.signal,
  });
  const ddgItems = ddgRes.ok ? parseDuckDuckGoHtmlItems(ddgRes.bodyText, maxResults) : [];
  return { engine: 'duckduckgo', query, results: ddgItems, ...(warnings.length > 0 ? { warnings } : {}) };
}

/** 经受控 SSRF 安全通道抓取公开网页并清洗提取结构化正文 */
export async function runBuiltinWebFetch(params: {
  url: string;
  maxChars?: number;
  httpClient: SafeHttpClientPort;
  signal?: AbortSignal;
}): Promise<WebFetchOutput> {
  const parsed = validatePublicHttpUrl(params.url);
  const maxChars = Math.max(500, Math.min(MAX_FETCH_CHARS, Math.floor(params.maxChars ?? 6_000)));
  const res = await params.httpClient.request({
    url: parsed.toString(),
    method: 'GET',
    headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html, text/plain, application/json;q=0.9' },
    timeoutMs: DEFAULT_WEB_TIMEOUT_MS,
    allowLocalService: false,
    signal: params.signal,
  });
  if (!res.ok) throw new Error(`抓取网页失败（HTTP ${res.status}）：${parsed.hostname}`);
  const raw = res.bodyText;
  const contentType = (res.headers['content-type'] ?? '').toLowerCase();
  if (contentType.includes('application/json') || contentType.includes('text/plain')) {
    const clean = raw.trim();
    return {
      url: parsed.toString(),
      title: parsed.hostname,
      description: '',
      content: clean.slice(0, maxChars),
      truncated: clean.length > maxChars,
      totalChars: clean.length,
    };
  }
  const title = stripTags(raw.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '') || parsed.hostname;
  const description = decodeHtmlEntities(
    raw.match(/<meta\b[^>]*name=["']description["'][^>]*content=["']([^"']+)["']/i)?.[1]
      ?? raw.match(/<meta\b[^>]*property=["']og:description["'][^>]*content=["']([^"']+)["']/i)?.[1]
      ?? '',
  ).trim();
  const bodyHtml = raw
    .replace(/<(script|style|noscript|svg|iframe|nav|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr|blockquote|article|section|br)>/gi, '\n');
  const cleanText = stripTags(bodyHtml);
  return {
    url: parsed.toString(),
    title: title.slice(0, 180),
    description: description.slice(0, 360),
    content: cleanText.slice(0, maxChars),
    truncated: cleanText.length > maxChars,
    totalChars: cleanText.length,
  };
}

export {
  runBuiltinCurrentTime,
  runBuiltinExtractWebpageMediaRefs,
  runBuiltinWikiLookup,
  type WebpageMediaRefsOutput,
  type WikiLookupOutput,
} from './builtin-reference-tools.js';
