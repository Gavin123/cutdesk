import dns from 'node:dns/promises';
import net from 'node:net';
import {
  ProviderError,
  type SafeHttpClientPort,
  type SafeHttpRequest,
  type SafeHttpResponse,
  type SafeHttpStreamResponse,
} from '@cutdesk/providers';

const MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_MS = 30_000;

export interface SafeFetchOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  headers?: Record<string, string>;
  body?: string | Uint8Array | FormData;
  timeoutMs?: number;
  signal?: AbortSignal;
  allowLocalService?: boolean;
  /** 可选自定义 DNS 解析器（供单元测试确定性注入，生产默认 dns.lookup） */
  dnsLookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
}

/** 将 IPv4 地址转为 32 位无符号整数便于 CIDR 精确判断 */
function ipv4ToUint32(ip: string): number {
  const parts = ip.split('.').map((p) => Number(p));
  return (((parts[0]! << 24) >>> 0) + (parts[1]! << 16) + (parts[2]! << 8) + parts[3]!) >>> 0;
}

function inIpv4Cidr(ipNum: number, baseIp: string, prefixLen: number): boolean {
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return (ipNum & mask) === (ipv4ToUint32(baseIp) & mask);
}

/** 判断 IPv4 是否属于云元数据地址（永远封禁，即使 allowLocalService=true） */
function isCloudMetadataIpv4(ip: string): boolean {
  return inIpv4Cidr(ipv4ToUint32(ip), '169.254.0.0', 16);
}

/** 判断 IPv4 是否属于环回网段 */
function isLoopbackIpv4(ip: string): boolean {
  return inIpv4Cidr(ipv4ToUint32(ip), '127.0.0.0', 8);
}

/** 判断 IPv4 是否属于私网 / 保留网段 */
function isPrivateOrReservedIpv4(ip: string): boolean {
  const n = ipv4ToUint32(ip);
  return (
    inIpv4Cidr(n, '0.0.0.0', 8) ||
    inIpv4Cidr(n, '10.0.0.0', 8) ||
    inIpv4Cidr(n, '100.64.0.0', 10) ||
    inIpv4Cidr(n, '127.0.0.0', 8) ||
    inIpv4Cidr(n, '169.254.0.0', 16) ||
    inIpv4Cidr(n, '172.16.0.0', 12) ||
    inIpv4Cidr(n, '192.168.0.0', 16) ||
    inIpv4Cidr(n, '224.0.0.0', 4) ||
    inIpv4Cidr(n, '240.0.0.0', 4)
  );
}

/** 将任意合法 IPv6 字符串展开为 8 个 16-bit 无符号整数（彻底消灭缩写与十六进制映射绕过） */
function expandIpv6ToHextets(ip: string): number[] | null {
  const zoneIdx = ip.indexOf('%');
  const clean = (zoneIdx >= 0 ? ip.slice(0, zoneIdx) : ip).toLowerCase();

  // 若尾部包含点分十进制 IPv4（如 ::ffff:127.0.0.1），先转为两个 16-bit hex 段
  const lastColon = clean.lastIndexOf(':');
  let normalized = clean;
  if (lastColon >= 0 && clean.slice(lastColon + 1).includes('.')) {
    const ipv4Part = clean.slice(lastColon + 1);
    if (net.isIP(ipv4Part) !== 4) return null;
    const n = ipv4ToUint32(ipv4Part);
    const hi = ((n >>> 16) & 0xffff).toString(16);
    const lo = (n & 0xffff).toString(16);
    normalized = `${clean.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;

  const allGroups = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (allGroups.length !== 8) return null;

  const nums: number[] = [];
  for (const g of allGroups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    nums.push(parseInt(g, 16));
  }
  return nums;
}

/** 校验单个解析后的 IPv4 / IPv6 地址是否允许出站 */
export function assertAllowedIpAddress(ip: string, allowLocalService: boolean): void {
  const lower = ip.trim().toLowerCase();
  const version = net.isIP(lower);

  if (version === 4) {
    if (isCloudMetadataIpv4(lower)) {
      throw new ProviderError('SSRF_BLOCKED', `SSRF 拦截：禁止访问云元数据与链路本地地址 (${lower})。`);
    }
    if (isLoopbackIpv4(lower)) {
      if (allowLocalService) return;
      throw new ProviderError('SSRF_BLOCKED', `SSRF 拦截：未标记为本地服务的渠道禁止访问回环地址 (${lower})。`);
    }
    if (isPrivateOrReservedIpv4(lower)) {
      throw new ProviderError('SSRF_BLOCKED', `SSRF 拦截：禁止访问内网或保留地址 (${lower})。`);
    }
    return;
  }

  if (version === 6) {
    const hextets = expandIpv6ToHextets(lower);
    if (!hextets) {
      throw new ProviderError('SSRF_BLOCKED', `SSRF 拦截：无法解析的 IPv6 地址 (${ip})。`);
    }

    const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];

    // IPv4-mapped IPv6（::ffff:0:0/96，覆盖 ::ffff:127.0.0.1 与 URL 规范后的 ::ffff:7f00:1 / ::ffff:a9fe:a9fe）
    // 以及 NAT64 64:ff9b::/96 均还原为 IPv4 复用全套规则
    const isIpv4Mapped = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff;
    const isNat64 = h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0;
    if (isIpv4Mapped || isNat64) {
      const embeddedIpv4 = `${(h6 >>> 8) & 0xff}.${h6 & 0xff}.${(h7 >>> 8) & 0xff}.${h7 & 0xff}`;
      assertAllowedIpAddress(embeddedIpv4, allowLocalService);
      return;
    }

    // 未指定地址 ::
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0 && h6 === 0 && h7 === 0) {
      throw new ProviderError('SSRF_BLOCKED', 'SSRF 拦截：禁止访问 IPv6 未指定地址 (::)。');
    }

    // 环回地址 ::1（含 0:0:0:0:0:0:0:1）
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0 && h6 === 0 && h7 === 1) {
      if (allowLocalService) return;
      throw new ProviderError('SSRF_BLOCKED', 'SSRF 拦截：未标记为本地服务的渠道禁止访问 IPv6 回环地址 (::1)。');
    }

    // 唯一本地地址 fc00::/7、链路本地 fe80::/10、多播 ff00::/8
    if ((h0 & 0xfe00) === 0xfc00 || (h0 & 0xffc0) === 0xfe80 || (h0 & 0xff00) === 0xff00) {
      throw new ProviderError('SSRF_BLOCKED', `SSRF 拦截：禁止访问 IPv6 私网、链路本地或多播地址 (${lower})。`);
    }
    return;
  }

  throw new ProviderError('SSRF_BLOCKED', `SSRF 拦截：无法识别的解析目标地址 (${ip})。`);
}

/** 校验目标 URL 的协议与 DNS 解析后的所有真实 IP */
export async function validateOutboundUrl(
  rawUrl: string,
  allowLocalService: boolean,
  dnsLookup?: SafeFetchOptions['dnsLookup'],
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (_err) {
    throw new ProviderError('VALIDATION_ERROR', `非法出站 URL：${rawUrl}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ProviderError('SSRF_BLOCKED', `SSRF 拦截：仅允许 http/https 协议，拒绝 "${parsed.protocol}"。`);
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(hostname) !== 0) {
    assertAllowedIpAddress(hostname, allowLocalService);
    return parsed;
  }

  const lookupFn =
    dnsLookup ??
    ((host: string) => dns.lookup(host, { all: true, verbatim: true }));

  const records = await lookupFn(hostname);
  if (records.length === 0) {
    throw new ProviderError('SSRF_BLOCKED', `SSRF 拦截：域名 "${hostname}" 未解析到任何可用 IP。`);
  }
  for (const record of records) {
    assertAllowedIpAddress(record.address, allowLocalService);
  }

  return parsed;
}

const CROSS_ORIGIN_SENSITIVE_HEADERS =
  /^(?:authorization|proxy-authorization|cookie|x-api-key|api-key|x-auth-token|x-goog-api-key)$/i;

/** 跨域重定向时剥离敏感鉴权头，防止 API Key 泄露给第三方跳转域 */
function stripSensitiveHeadersForCrossOrigin(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const cleaned: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!CROSS_ORIGIN_SENSITIVE_HEADERS.test(k)) {
      cleaned[k] = v;
    }
  }
  return cleaned;
}

/** 统一 SSRF 防护出站 HTTP 客户端（逐跳校验重定向 + 跨域脱敏 + 超时控制） */
export async function safeFetch(rawUrl: string, options: SafeFetchOptions = {}): Promise<Response> {
  const allowLocalService = options.allowLocalService ?? false;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let currentUrl = rawUrl;
  let currentMethod = options.method ?? 'GET';
  let currentHeaders = options.headers ? { ...options.headers } : undefined;
  let currentBody = options.body;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const currentParsed = await validateOutboundUrl(currentUrl, allowLocalService, options.dnsLookup);

    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    signal.throwIfAborted();
    const timer = setTimeout(() => controller.abort(new Error('出站请求超时')), timeoutMs);
    let response: Response;
    try {
      response = await fetch(currentUrl, {
        method: currentMethod,
        headers: currentHeaders,
        body: currentBody,
        redirect: 'manual',
        signal,
      });
    } catch (err) {
      clearTimeout(timer);
      throw err;
    }
    clearTimeout(timer);

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) return response;
      await response.body?.cancel();
      if (hop === MAX_REDIRECTS) {
        throw new ProviderError('SSRF_BLOCKED', '出站请求重定向次数超限，已阻断。');
      }
      const nextParsed = new URL(location, currentUrl);
      if (nextParsed.origin !== currentParsed.origin) {
        currentHeaders = stripSensitiveHeadersForCrossOrigin(currentHeaders);
      }
      if (
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) && currentMethod === 'POST')
      ) {
        currentMethod = 'GET';
        currentBody = undefined;
        if (currentHeaders) {
          for (const key of Object.keys(currentHeaders)) {
            if (/^content-(?:type|length)$/i.test(key)) {
              delete currentHeaders[key];
            }
          }
        }
      }
      currentUrl = nextParsed.toString();
      continue;
    }

    return response;
  }

  throw new ProviderError('SSRF_BLOCKED', '出站请求重定向次数超限，已阻断。');
}

/** 判断响应 Content-Type 是否为二进制媒体载荷 */
function isBinaryContentType(contentType: string): boolean {
  const lower = contentType.toLowerCase();
  return (
    lower.startsWith('audio/') ||
    lower.startsWith('image/') ||
    lower.startsWith('video/') ||
    lower.includes('application/octet-stream')
  );
}

function extractLowerHeaders(response: Response): Record<string, string> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => { headers[key.toLowerCase()] = value; });
  return headers;
}

async function* readTextStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncIterable<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  const onAbort = () => { void reader.cancel(signal?.reason).catch(() => undefined); };
  if (signal) {
    if (signal.aborted) {
      await reader.cancel(signal.reason).catch(() => undefined);
      reader.releaseLock();
      throw new DOMException('请求已被中止', 'AbortError');
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    while (true) {
      if (signal?.aborted) throw new DOMException('请求已被中止', 'AbortError');
      const { done, value } = await reader.read();
      if (signal?.aborted) throw new DOMException('请求已被中止', 'AbortError');
      if (done) break;
      if (value) yield decoder.decode(value, { stream: true });
    }
    const tail = decoder.decode();
    if (tail) yield tail;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (!signal?.aborted) await reader.cancel();
    reader.releaseLock();
  }
}

/** 创建可注入 @cutdesk/providers 的 SafeHttpClientPort 适配器 */
export function createSafeHttpClientPort(dnsLookup?: SafeFetchOptions['dnsLookup']): SafeHttpClientPort {
  return {
    async request(req: SafeHttpRequest): Promise<SafeHttpResponse> {
      const abortSignal = req.signal instanceof AbortSignal ? req.signal : undefined;
      let body: SafeFetchOptions['body'] = req.body;
      const reqHeaders = req.headers ? { ...req.headers } : undefined;
      if (req.multipart && req.multipart.length > 0) {
        const form = new FormData();
        for (const field of req.multipart) {
          if (field.kind === 'text') form.append(field.name, field.value);
          else form.append(field.name, new Blob([Buffer.from(field.dataBase64, 'base64')], { type: field.mimeType }), field.filename);
        }
        body = form;
        if (reqHeaders) {
          for (const key of Object.keys(reqHeaders)) {
            if (key.toLowerCase() === 'content-type') delete reqHeaders[key];
          }
        }
      } else if (req.bodyBase64 !== undefined) {
        body = Buffer.from(req.bodyBase64, 'base64');
      }

      const response = await safeFetch(req.url, {
        method: req.method, headers: reqHeaders, body,
        timeoutMs: req.timeoutMs, signal: abortSignal, allowLocalService: req.allowLocalService, dnsLookup,
      });
      const headers = extractLowerHeaders(response);
      if (isBinaryContentType(headers['content-type'] ?? '')) {
        const buf = Buffer.from(await response.arrayBuffer());
        return { status: response.status, ok: response.ok, headers, bodyText: '', bodyBase64: buf.toString('base64') };
      }
      return { status: response.status, ok: response.ok, headers, bodyText: await response.text() };
    },

    async requestStream(req: SafeHttpRequest): Promise<SafeHttpStreamResponse> {
      const abortSignal = req.signal instanceof AbortSignal ? req.signal : undefined;
      const response = await safeFetch(req.url, {
        method: req.method, headers: req.headers ? { ...req.headers } : undefined, body: req.body,
        timeoutMs: req.timeoutMs ?? 90_000, signal: abortSignal, allowLocalService: req.allowLocalService, dnsLookup,
      });
      const headers = extractLowerHeaders(response);
      if (!response.ok) {
        let errorBodyText = '';
        if (response.body) {
          for await (const part of readTextStream(response.body, abortSignal)) {
            errorBodyText += part.slice(0, 8192 - errorBodyText.length);
            if (errorBodyText.length >= 8192) break;
          }
        }
        async function* emptyGen(): AsyncIterable<string> { /* 错误响应无流块 */ }
        return { status: response.status, ok: false, headers, errorBodyText, chunks: emptyGen() };
      }
      if (!response.body || response.status === 204 || response.status === 202) {
        if (response.body) {
          await response.body.cancel().catch(() => undefined);
        }
        async function* emptyGen(): AsyncIterable<string> { /* 空响应体无流块 */ }
        return { status: response.status, ok: true, headers, chunks: emptyGen() };
      }
      return { status: response.status, ok: true, headers, chunks: readTextStream(response.body, abortSignal) };
    },
  };
}
