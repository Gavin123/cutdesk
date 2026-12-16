import type { SafeHttpClientPort } from '@cutdesk/providers';
import {
  BROWSER_UA,
  DEFAULT_WEB_TIMEOUT_MS,
  decodeHtmlEntities,
  stripTags,
  validatePublicHttpUrl,
} from './builtin-web-tools.js';

export interface WikiLookupOutput {
  lang: 'zh' | 'en';
  query: string;
  title: string;
  url: string;
  summary: string;
  relatedTitles: string[];
}

export interface WebpageMediaRefsOutput {
  url: string;
  title: string;
  description: string;
  ogImage: string | null;
  imageUrls: string[];
}

/** 检索中/英文维基百科词条摘要（适合影视年代、服化道、历史建筑与科幻概念考据） */
export async function runBuiltinWikiLookup(params: {
  query: string;
  lang?: 'zh' | 'en';
  httpClient: SafeHttpClientPort;
  signal?: AbortSignal;
}): Promise<WikiLookupOutput> {
  const query = params.query.trim();
  if (!query) throw new Error('百科检索词条 query 不能为空。');
  const lang: 'zh' | 'en' = params.lang === 'en' ? 'en' : /[\u4e00-\u9fa5]/.test(query) ? 'zh' : 'en';
  const host = `${lang}.wikipedia.org`;

  const searchRes = await params.httpClient.request({
    url: `https://${host}/w/api.php?action=opensearch&search=${encodeURIComponent(query)}&limit=5&namespace=0&format=json`,
    method: 'GET',
    headers: { 'User-Agent': 'CutDesk-Director-Studio/1.0 (https://github.com/cutdesk)' },
    timeoutMs: DEFAULT_WEB_TIMEOUT_MS,
    allowLocalService: false,
    signal: params.signal,
  });
  if (!searchRes.ok) throw new Error(`维基百科检索失败（HTTP ${searchRes.status}）。`);
  const parsed = JSON.parse(searchRes.bodyText) as [string, string[], string[], string[]];
  const titles = parsed[1] ?? [];
  const urls = parsed[3] ?? [];
  const bestTitle = titles[0] ?? query;
  const fallbackUrl = urls[0] ?? `https://${host}/wiki/${encodeURIComponent(bestTitle)}`;

  const summaryRes = await params.httpClient.request({
    url: `https://${host}/api/rest_v1/page/summary/${encodeURIComponent(bestTitle)}`,
    method: 'GET',
    headers: { 'User-Agent': 'CutDesk-Director-Studio/1.0', Accept: 'application/json' },
    timeoutMs: DEFAULT_WEB_TIMEOUT_MS,
    allowLocalService: false,
    signal: params.signal,
  });
  if (summaryRes.ok) {
    const sumJson = JSON.parse(summaryRes.bodyText) as {
      title?: string;
      extract?: string;
      content_urls?: { desktop?: { page?: string } };
    };
    return {
      lang,
      query,
      title: sumJson.title ?? bestTitle,
      url: sumJson.content_urls?.desktop?.page ?? fallbackUrl,
      summary: (sumJson.extract ?? '').trim().slice(0, 2000),
      relatedTitles: titles.slice(1, 5),
    };
  }
  return {
    lang,
    query,
    title: bestTitle,
    url: fallbackUrl,
    summary: '未命中精确词条摘要，请改用 web_search 进一步核查。',
    relatedTitles: titles.slice(1, 5),
  };
}

/** 从公开参考网页提取标题、摘要及前 8 张参考配图 URL（供美术视觉风格参考） */
export async function runBuiltinExtractWebpageMediaRefs(params: {
  url: string;
  httpClient: SafeHttpClientPort;
  signal?: AbortSignal;
}): Promise<WebpageMediaRefsOutput> {
  const parsed = validatePublicHttpUrl(params.url);
  const res = await params.httpClient.request({
    url: parsed.toString(),
    method: 'GET',
    headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html' },
    timeoutMs: DEFAULT_WEB_TIMEOUT_MS,
    allowLocalService: false,
    signal: params.signal,
  });
  if (!res.ok) throw new Error(`读取参考网页失败（HTTP ${res.status}）。`);
  const html = res.bodyText;
  const title = stripTags(html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '') || parsed.hostname;
  const description = decodeHtmlEntities(
    html.match(/<meta\b[^>]*property=["']og:description["'][^>]*content=["']([^"']+)["']/i)?.[1]
      ?? html.match(/<meta\b[^>]*name=["']description["'][^>]*content=["']([^"']+)["']/i)?.[1]
      ?? '',
  ).trim();
  const rawOgImg = decodeHtmlEntities(
    html.match(/<meta\b[^>]*property=["']og:image["'][^>]*content=["']([^"']+)["']/i)?.[1] ?? '',
  ).trim();
  const toAbsHttp = (candidate: string): string | null => {
    if (!candidate || candidate.startsWith('data:')) return null;
    try {
      const resolved = new URL(candidate, parsed);
      return resolved.protocol === 'http:' || resolved.protocol === 'https:' ? resolved.toString() : null;
    } catch {
      return null;
    }
  };
  const ogImage = toAbsHttp(rawOgImg);
  const urls = new Set<string>(ogImage ? [ogImage] : []);
  for (const m of html.matchAll(/<img\b[^>]*src=["']([^"']+)["']/gi)) {
    if (urls.size >= 8) break;
    const abs = toAbsHttp(decodeHtmlEntities(m[1] ?? '').trim());
    if (abs && !/\.(?:svg|ico)(?:\?|$)/i.test(abs)) urls.add(abs);
  }
  return {
    url: parsed.toString(),
    title: title.slice(0, 180),
    description: description.slice(0, 360),
    ogImage,
    imageUrls: Array.from(urls).slice(0, 8),
  };
}

/** 返回精准的当前本地日期、时间、星期与年份信息（零延迟消除 LLM 时间幻觉） */
export function runBuiltinCurrentTime(timezone?: string): Record<string, string | number> {
  const now = new Date();
  const tz = timezone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  let formatted = now.toISOString();
  let weekday = '';
  try {
    formatted = new Intl.DateTimeFormat('zh-CN', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(now);
    weekday = new Intl.DateTimeFormat('zh-CN', { timeZone: tz, weekday: 'long' }).format(now);
  } catch {
    // 非法时区名回退 UTC 格式化
  }
  return { isoUtc: now.toISOString(), localFormatted: formatted, weekday, year: now.getFullYear(), timezone: tz };
}
