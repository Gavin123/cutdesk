import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { safeFetch } from '../security/ssrf.js';

const execFileAsync = promisify(execFile);

const MAX_VIDEO_BYTES = 150 * 1024 * 1024;
const MAX_HTML_BYTES = 1024 * 1024;
const DIRECT_VIDEO_EXT_RE = /\.(mp4|mov|m4v|webm)(?:$|[?#])/i;
const SAFE_HTTP_PROTOCOLS = new Set(['http:', 'https:']);

export interface ImportedViralVideo {
  buffer: Buffer;
  mimeType: string;
  fileName: string;
  title: string;
  sourceUrl: string;
  resolvedVia: 'direct_url' | 'webpage_extract' | 'yt_dlp';
}

export type VideoUrlFetcher = (url: string, opts: { timeoutMs?: number; signal?: AbortSignal; headers?: Record<string, string> }) => Promise<Response>;

function defaultFetcher(
  url: string,
  opts: { timeoutMs?: number; signal?: AbortSignal; headers?: Record<string, string> },
): Promise<Response> {
  return safeFetch(url, {
    method: 'GET',
    allowLocalService: false,
    timeoutMs: opts.timeoutMs ?? 60_000,
    signal: opts.signal,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      Accept: '*/*',
      ...(opts.headers ?? {}),
    },
  });
}

/** 校验并规范化外部视频 URL（仅允许公开 http/https） */
export function normalizeExternalVideoUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('请输入合法的视频链接（必须以 http:// 或 https:// 开头）。');
  }
  if (!SAFE_HTTP_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`不支持的链接协议 "${parsed.protocol}"，仅允许公开 http/https 链接。`);
  }
  return parsed.toString();
}

/** 依据常见视频容器魔数识别 MIME（mp4/mov/webm/mkv） */
export function detectVideoMimeFromBuffer(buf: Buffer): string | null {
  if (buf.length < 12) return null;
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii').trim().toLowerCase();
    return brand === 'qt' ? 'video/quicktime' : 'video/mp4';
  }
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return 'video/webm';
  }
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'AVI ') {
    return 'video/x-msvideo';
  }
  return null;
}

function deriveFileNameFromUrl(rawUrl: string, mimeType: string, fallbackTitle?: string): { fileName: string; title: string } {
  const ext = mimeType.includes('webm') ? '.webm' : mimeType.includes('quicktime') ? '.mov' : '.mp4';
  const cleanTitle = fallbackTitle?.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80);
  if (cleanTitle) {
    const safeStem = cleanTitle.replace(/[\\/:*?"<>|]/g, '_').slice(0, 64) || 'viral-video';
    return { fileName: `${safeStem}${ext}`, title: cleanTitle };
  }
  try {
    const u = new URL(rawUrl);
    const rawBase = decodeURIComponent(path.posix.basename(u.pathname)).trim();
    const stem = rawBase.replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]/g, '_').slice(0, 64);
    if (stem && stem !== '/' && stem.length >= 2) {
      return { fileName: `${stem}${ext}`, title: stem };
    }
    const hostTitle = u.hostname.replace(/^www\./, '');
    return { fileName: `${hostTitle}-clip${ext}`, title: `${hostTitle} 参考视频` };
  } catch {
    return { fileName: `viral-clip${ext}`, title: '在线参考视频' };
  }
}

async function readBoundedBuffer(res: Response, maxBytes: number): Promise<Buffer> {
  const lenHeader = res.headers.get('content-length');
  if (lenHeader) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`视频体积超过上限（最大允许 ${Math.round(maxBytes / (1024 * 1024))}MB）。`);
    }
  }
  if (!res.body) {
    const arr = await res.arrayBuffer();
    if (arr.byteLength > maxBytes) {
      throw new Error(`视频体积超过上限（最大允许 ${Math.round(maxBytes / (1024 * 1024))}MB）。`);
    }
    return Buffer.from(arr);
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`视频体积超过上限（最大允许 ${Math.round(maxBytes / (1024 * 1024))}MB）。`);
      }
      chunks.push(Buffer.from(value));
    }
  }
  return Buffer.concat(chunks, total);
}

/** 从公开网页 HTML 中提取标题与公开视频直链（og:video / twitter:player:stream / JSON-LD / video 标签） */
export function extractDirectVideoFromHtml(html: string, pageUrl: string): { title?: string; videoUrl?: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch?.[1]?.replace(/\s+/g, ' ').trim();
  const patterns = [
    /<meta[^>]+(?:property|name)=["']og:video:secure_url["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']og:video:secure_url["']/i,
    /<meta[^>]+(?:property|name)=["']og:video(?::url)?["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']og:video(?::url)?["']/i,
    /<meta[^>]+(?:property|name)=["']twitter:player:stream["'][^>]+content=["']([^"']+)["']/i,
    /"contentUrl"\s*:\s*"(https?:[^"\\]+\.(?:mp4|mov|webm|m4v)(?:[^"\\]*))"/i,
    /<video[^>]+src=["']([^"']+)["']/i,
    /<source[^>]+src=["']([^"']+)["'][^>]*type=["']video\//i,
    /<source[^>]+type=["']video\/[^"']+["'][^>]*src=["']([^"']+)["']/i,
  ];
  for (const re of patterns) {
    const m = html.match(re);
    const rawCandidate = m?.[1]?.replace(/&amp;/g, '&').trim();
    if (!rawCandidate) continue;
    try {
      const resolved = new URL(rawCandidate, pageUrl);
      if (SAFE_HTTP_PROTOCOLS.has(resolved.protocol)) {
        return { ...(title ? { title } : {}), videoUrl: resolved.toString() };
      }
    } catch {
      continue;
    }
  }
  return title ? { title } : {};
}

async function tryDownloadViaLocalYtDlp(url: string, fallbackTitle?: string): Promise<ImportedViralVideo | null> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `cutdesk-viral-ytdlp-${crypto.randomBytes(4).toString('hex')}-`));
  try {
    const outTpl = path.join(tmpDir, 'video.%(ext)s');
    await execFileAsync(
      'yt-dlp',
      [
        '--no-playlist',
        '--no-warnings',
        '--max-filesize',
        '150M',
        '-f',
        'bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best',
        '--merge-output-format',
        'mp4',
        '-o',
        outTpl,
        '--',
        url,
      ],
      { timeout: 90_000, maxBuffer: 2 * 1024 * 1024 },
    );
    const files = fs.readdirSync(tmpDir).filter((f) => /\.(mp4|mov|webm|mkv)$/i.test(f));
    const first = files[0];
    if (!first) return null;
    const fullPath = path.join(tmpDir, first);
    const stat = fs.statSync(fullPath);
    if (stat.size <= 0 || stat.size > MAX_VIDEO_BYTES) return null;
    const buffer = fs.readFileSync(fullPath);
    const mimeType = detectVideoMimeFromBuffer(buffer) ?? 'video/mp4';
    const derived = deriveFileNameFromUrl(url, mimeType, fallbackTitle);
    return { buffer, mimeType, fileName: derived.fileName, title: derived.title, sourceUrl: url, resolvedVia: 'yt_dlp' };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** 受控从公开视频直链、含视频元信息的网页或本机 yt-dlp 导入爆款参考视频（全程走 SSRF 校验） */
export async function importVideoFromUrl(params: {
  rawUrl: string;
  signal?: AbortSignal;
  fetcher?: VideoUrlFetcher;
  allowYtDlp?: boolean;
}): Promise<ImportedViralVideo> {
  const normalizedUrl = normalizeExternalVideoUrl(params.rawUrl);
  const fetchFn = params.fetcher ?? defaultFetcher;
  const firstRes = await fetchFn(normalizedUrl, { timeoutMs: 60_000, signal: params.signal });
  if (!firstRes.ok) {
    throw new Error(`无法访问视频链接（HTTP ${firstRes.status}），请确认链接公开可访问或直接拖拽本地视频。`);
  }

  const contentType = (firstRes.headers.get('content-type') ?? '').toLowerCase();
  const looksHtml = contentType.includes('text/html') || contentType.includes('application/xhtml');
  const looksVideo = contentType.startsWith('video/') || DIRECT_VIDEO_EXT_RE.test(normalizedUrl);

  if (looksVideo && !looksHtml) {
    const buffer = await readBoundedBuffer(firstRes, MAX_VIDEO_BYTES);
    const detectedMime = detectVideoMimeFromBuffer(buffer) ?? (contentType.startsWith('video/') ? contentType.split(';')[0]!.trim() : null);
    if (!detectedMime) {
      throw new Error('目标链接返回的不是有效视频文件（缺少 MP4/MOV/WebM 视频头），请检查直链地址。');
    }
    const derived = deriveFileNameFromUrl(normalizedUrl, detectedMime);
    return { buffer, mimeType: detectedMime, fileName: derived.fileName, title: derived.title, sourceUrl: normalizedUrl, resolvedVia: 'direct_url' };
  }

  if (looksHtml) {
    const htmlBuf = await readBoundedBuffer(firstRes, MAX_HTML_BYTES);
    const extracted = extractDirectVideoFromHtml(htmlBuf.toString('utf8'), normalizedUrl);
    if (extracted.videoUrl) {
      const videoRes = await fetchFn(extracted.videoUrl, { timeoutMs: 60_000, signal: params.signal });
      if (videoRes.ok) {
        const videoBuf = await readBoundedBuffer(videoRes, MAX_VIDEO_BYTES);
        const videoCt = (videoRes.headers.get('content-type') ?? '').toLowerCase();
        const detectedMime = detectVideoMimeFromBuffer(videoBuf) ?? (videoCt.startsWith('video/') ? videoCt.split(';')[0]!.trim() : null);
        if (detectedMime) {
          const derived = deriveFileNameFromUrl(extracted.videoUrl, detectedMime, extracted.title);
          return {
            buffer: videoBuf,
            mimeType: detectedMime,
            fileName: derived.fileName,
            title: derived.title,
            sourceUrl: normalizedUrl,
            resolvedVia: 'webpage_extract',
          };
        }
      }
    }
    if (params.allowYtDlp !== false) {
      const viaYtDlp = await tryDownloadViaLocalYtDlp(normalizedUrl, extracted.title);
      if (viaYtDlp) return viaYtDlp;
    }
    throw new Error('该网页未暴露可直接下载的视频直链（常见于短视频平台防盗链页）。请粘贴 .mp4/.mov 视频直链、直接拖拽本地视频，或在本机安装 yt-dlp 后重试。');
  }

  // application/octet-stream 等无明确扩展名链接：下载后按二进制魔数核验
  const fallbackBuf = await readBoundedBuffer(firstRes, MAX_VIDEO_BYTES);
  const magicMime = detectVideoMimeFromBuffer(fallbackBuf);
  if (!magicMime) {
    throw new Error(`该链接返回的内容类型（${contentType || '未知'}）不是支持的视频文件，请提供 MP4/MOV/WebM 直链。`);
  }
  const derived = deriveFileNameFromUrl(normalizedUrl, magicMime);
  return { buffer: fallbackBuf, mimeType: magicMime, fileName: derived.fileName, title: derived.title, sourceUrl: normalizedUrl, resolvedVia: 'direct_url' };
}
