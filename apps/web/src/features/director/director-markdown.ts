import type { DirectorRichMediaItem } from '@cutdesk/shared';

export interface DirectorMarkdownOptions {
  resolveMediaUrl?: (url: string) => string;
}

const WRAP_CODE_LANGS = new Set(['prompt', 'text', 'markdown', 'md']);
const IMG_MD_RE = /!\[([^\]]*)\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
const LINK_MD_RE = /\[([^\]]+)\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;

/** 转义 HTML 特殊字符，阻断原始标签注入 */
function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 清理 URL 控制字符并按协议白名单校验安全链接 */
function sanitizeUrl(raw: string, allowMailto: boolean): string | null {
  const cleaned = Array.from(raw.trim())
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code >= 0x20 && code !== 0x7f;
    })
    .join('');
  if (!cleaned) return null;
  if (cleaned.startsWith('/') && !cleaned.startsWith('//')) return cleaned;
  const lower = cleaned.toLowerCase();
  if (lower.startsWith('http://') || lower.startsWith('https://')) return cleaned;
  return allowMailto && lower.startsWith('mailto:') ? cleaned : null;
}

function normalizeMediaPath(url: string): string {
  return (url.trim().split('#')[0] ?? '').split('?')[0]!.replace(/\/+$/, '');
}

function extractMediaFileId(url: string): string | null {
  return normalizeMediaPath(url).match(/^\/api\/v1\/media\/([^/]+)/)?.[1] ?? null;
}

function parseFence(line: string): { marker: '`' | '~'; count: number; lang: string } | null {
  const m = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
  if (!m) return null;
  const fence = m[1]!;
  const lang = ((m[2] ?? '').trim().split(/\s+/)[0] ?? '').toLowerCase().replace(/[^a-z0-9_+#-]/g, '');
  return { marker: fence[0] as '`' | '~', count: fence.length, lang };
}

function isClosingFence(line: string, open: { marker: '`' | '~'; count: number }): boolean {
  const f = parseFence(line);
  if (!f || f.marker !== open.marker || f.count < open.count) return false;
  return line.trim().replace(new RegExp(`^\\${open.marker}+`), '').trim() === '';
}

/** 剥离正文中与富媒体画廊重复的 Markdown 图片，跳过围栏代码块内部 */
export function stripDuplicateMarkdownImages(
  raw: string,
  mediaItems: DirectorRichMediaItem[],
): string {
  if (!raw || mediaItems.length === 0) return raw;
  const pathSet = new Set<string>();
  const idSet = new Set<string>();
  for (const item of mediaItems) {
    const p1 = normalizeMediaPath(item.url);
    if (p1) pathSet.add(p1);
    const id1 = extractMediaFileId(item.url);
    if (id1) idSet.add(id1);
    if (item.mediaFileId) idSet.add(item.mediaFileId);
    if (item.thumbUrl) {
      const p2 = normalizeMediaPath(item.thumbUrl);
      if (p2) pathSet.add(p2);
      const id2 = extractMediaFileId(item.thumbUrl);
      if (id2) idSet.add(id2);
    }
  }

  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let fence: { marker: '`' | '~'; count: number } | null = null;

  for (const line of lines) {
    if (fence) {
      out.push(line);
      if (isClosingFence(line, fence)) fence = null;
      continue;
    }
    const opened = parseFence(line);
    if (opened) {
      fence = opened;
      out.push(line);
      continue;
    }
    let stripped = false;
    const replaced = line.replace(IMG_MD_RE, (full, _alt: string, angleUrl?: string, bareUrl?: string) => {
      const targetUrl = (angleUrl ?? bareUrl ?? '').trim();
      const norm = normalizeMediaPath(targetUrl);
      const mid = extractMediaFileId(targetUrl);
      if ((norm && pathSet.has(norm)) || (mid && idSet.has(mid))) {
        stripped = true;
        return '';
      }
      return full;
    });
    if (stripped && replaced.trim() === '') continue;
    out.push(stripped ? replaced.replace(/\s{2,}/g, ' ').trimEnd() : line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function formatEmphasis(escaped: string): string {
  return escaped
    .replace(/\*\*\*([^*]+?)\*\*\*/g, '<strong><em>$1</em></strong>')
    .replace(/\*\*([^*]+?)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_]+?)__/g, '<strong>$1</strong>')
    .replace(/~~([^~]+?)~~/g, '<del>$1</del>')
    .replace(/(^|[^*])\*([^*\n]+?)\*(?!\*)/g, '$1<em>$2</em>');
}

/** 渲染安全行内 Markdown（代码、内联图片、超链接与强调） */
function renderInline(raw: string, opts?: DirectorMarkdownOptions): string {
  const tokens: string[] = [];
  const hold = (html: string): string => {
    const idx = tokens.length;
    tokens.push(html);
    return `\uE000MDTOK${idx}\uE001`;
  };
  let text = raw.replace(/`([^`\n]+)`/g, (_m, code: string) =>
    hold(`<code class="cd-md-inline-code">${escapeHtml(code)}</code>`),
  );
  text = text.replace(IMG_MD_RE, (_m, alt: string, angleUrl?: string, bareUrl?: string) => {
    const safe = sanitizeUrl(angleUrl ?? bareUrl ?? '', false);
    if (!safe) return escapeHtml(alt);
    const src = escapeHtml(opts?.resolveMediaUrl ? opts.resolveMediaUrl(safe) : safe);
    return hold(
      `<img class="cd-md-img" src="${src}" data-lightbox-src="${src}" alt="${escapeHtml(alt || '图片预览')}" loading="lazy" />`,
    );
  });
  text = text.replace(LINK_MD_RE, (_m, label: string, angleUrl?: string, bareUrl?: string) => {
    const safe = sanitizeUrl(angleUrl ?? bareUrl ?? '', true);
    const inner = formatEmphasis(escapeHtml(label));
    if (!safe) return hold(inner);
    return hold(
      `<a class="cd-md-link" href="${escapeHtml(safe)}" target="_blank" rel="noopener noreferrer">${inner}</a>`,
    );
  });
  return formatEmphasis(escapeHtml(text)).replace(
    /\uE000MDTOK(\d+)\uE001/g,
    (_m, idx: string) => tokens[Number(idx)] ?? '',
  );
}

function splitTableRow(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

function parseTableAligns(line: string): Array<'left' | 'center' | 'right'> | null {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return null;
  const cells = splitTableRow(trimmed);
  if (cells.length === 0) return null;
  const aligns: Array<'left' | 'center' | 'right'> = [];
  for (const c of cells) {
    if (!/^:?-{3,}:?$/.test(c)) return null;
    aligns.push(c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : 'left');
  }
  return aligns;
}

function renderCodeBlock(lang: string, codeLines: string[]): string {
  const wrap = WRAP_CODE_LANGS.has(lang) ? ' whitespace-pre-wrap break-words' : '';
  return `<div class="cd-md-code-block"><div class="cd-md-code-head"><span class="cd-md-code-lang">${escapeHtml(lang || 'text')}</span><button type="button" class="cd-md-copy-btn" data-copy-code="1">复制</button></div><pre class="cd-md-pre${wrap}"><code class="cd-md-code${wrap}">${escapeHtml(codeLines.join('\n'))}</code></pre></div>`;
}

interface ListEntry {
  indent: number;
  ordered: boolean;
  html: string;
}

function parseListLine(line: string, opts?: DirectorMarkdownOptions): ListEntry | null {
  const m = line.match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/);
  if (!m) return null;
  const indent = m[1]!.replace(/\t/g, '  ').length;
  const body = m[3]!;
  const task = body.match(/^\[(x|X| )\]\s+(.*)$/);
  if (task) {
    const done = task[1]!.toLowerCase() === 'x';
    const box = done
      ? '<span class="cd-md-task cd-md-task-done" aria-hidden="true">✓</span>'
      : '<span class="cd-md-task" aria-hidden="true"></span>';
    return { indent, ordered: false, html: `${box}<span>${renderInline(task[2]!, opts)}</span>` };
  }
  return { indent, ordered: /\d+\./.test(m[2]!), html: renderInline(body, opts) };
}

function renderNestedList(entries: ListEntry[]): string {
  const stack: Array<{ indent: number; tag: 'ul' | 'ol' }> = [];
  const parts: string[] = [];
  for (const item of entries) {
    const tag: 'ul' | 'ol' = item.ordered ? 'ol' : 'ul';
    while (stack.length > 0 && item.indent < stack[stack.length - 1]!.indent) {
      parts.push(`</li></${stack.pop()!.tag}>`);
    }
    if (stack.length === 0 || item.indent > stack[stack.length - 1]!.indent) {
      stack.push({ indent: item.indent, tag });
      parts.push(`<${tag} class="cd-md-list cd-md-${tag}"><li>${item.html}`);
    } else if (stack[stack.length - 1]!.tag !== tag) {
      parts.push(`</li></${stack.pop()!.tag}>`);
      stack.push({ indent: item.indent, tag });
      parts.push(`<${tag} class="cd-md-list cd-md-${tag}"><li>${item.html}`);
    } else {
      parts.push(`</li><li>${item.html}`);
    }
  }
  while (stack.length > 0) parts.push(`</li></${stack.pop()!.tag}>`);
  return parts.join('');
}

function isBlockStart(lines: string[], idx: number): boolean {
  const line = lines[idx]!;
  if (line.trim() === '' || parseFence(line)) return true;
  if (/^(#{1,6}\s+|\s{0,3}(?:\*{3,}|-{3,}|_{3,})\s*$|\s{0,3}>\s?|\s*(?:[-*+]|\d+\.)\s+)/.test(line)) {
    return true;
  }
  return idx + 1 < lines.length && line.includes('|') && parseTableAligns(lines[idx + 1]!) !== null;
}

/** 零依赖安全流式 Markdown 渲染器（支持流式未闭合代码块自动闭合、GFM 表格、任务清单与防 XSS） */
export function renderDirectorMarkdown(raw: string, opts?: DirectorMarkdownOptions): string {
  if (!raw) return '';
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const html: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === '') { i += 1; continue; }

    const fence = parseFence(line);
    if (fence) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        if (isClosingFence(lines[i]!, fence)) { i += 1; break; }
        codeLines.push(lines[i]!);
        i += 1;
      }
      html.push(renderCodeBlock(fence.lang, codeLines));
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (heading) {
      const lv = heading[1]!.length;
      html.push(`<h${lv} class="cd-md-h cd-md-h${lv}">${renderInline(heading[2]!, opts)}</h${lv}>`);
      i += 1; continue;
    }
    if (/^\s{0,3}(?:\*{3,}|-{3,}|_{3,})\s*$/.test(line)) { html.push('<hr class="cd-md-hr" />'); i += 1; continue; }
    if (/^\s{0,3}>\s?/.test(line)) {
      const qLines: string[] = [];
      while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i]!)) { qLines.push(lines[i]!.replace(/^\s{0,3}>\s?/, '')); i += 1; }
      html.push(`<blockquote class="cd-md-quote">${renderDirectorMarkdown(qLines.join('\n'), opts)}</blockquote>`);
      continue;
    }

    const aligns = i + 1 < lines.length && line.includes('|') ? parseTableAligns(lines[i + 1]!) : null;
    if (aligns) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim() !== '' && lines[i]!.includes('|')) {
        rows.push(splitTableRow(lines[i]!));
        i += 1;
      }
      const ths = aligns.map((al, c) => `<th style="text-align:${al}">${renderInline(headers[c] ?? '', opts)}</th>`).join('');
      const trs = rows
        .map((r) => `<tr>${aligns.map((al, c) => `<td style="text-align:${al}">${renderInline(r[c] ?? '', opts)}</td>`).join('')}</tr>`)
        .join('');
      html.push(`<div class="cd-md-table-wrap"><table class="cd-md-table"><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table></div>`);
      continue;
    }

    const firstList = parseListLine(line, opts);
    if (firstList) {
      const entries: ListEntry[] = [firstList];
      i += 1;
      while (i < lines.length) {
        const parsed = parseListLine(lines[i]!, opts);
        if (!parsed) break;
        entries.push(parsed);
        i += 1;
      }
      html.push(renderNestedList(entries));
      continue;
    }

    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length && !isBlockStart(lines, i)) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    html.push(`<p class="cd-md-p">${paraLines.map((l) => renderInline(l, opts)).join('<br />')}</p>`);
  }
  return html.join('\n');
}
