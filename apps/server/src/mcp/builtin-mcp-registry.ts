import type { SafeHttpClientPort } from '@cutdesk/providers';
import type {
  BuiltinMcpServerRecord,
  CommunityMcpPreset,
} from '@cutdesk/shared';
import { eq } from 'drizzle-orm';
import type { CutDeskDb } from '../db/client.js';
import { systemSettings } from '../db/schema/foundation.js';
import { decryptSecret, encryptSecret, maskApiKey } from '../security/crypto.js';
import {
  runBuiltinCurrentTime,
  runBuiltinExtractWebpageMediaRefs,
  runBuiltinWebFetch,
  runBuiltinWebSearch,
  runBuiltinWikiLookup,
} from './builtin-web-tools.js';

export const BUILTIN_MCP_WEB_SEARCH_ID = 'builtin_web_search';
export const BUILTIN_MCP_STUDIO_UTILS_ID = 'builtin_studio_utils';

const BUILTIN_MCP_PREFS_KEY = '_internal_builtin_mcp_prefs';

interface StoredBuiltinMcpEntry {
  enabled?: boolean;
  encryptedSecrets?: Record<string, string>;
}

type StoredBuiltinMcpPrefs = Record<string, StoredBuiltinMcpEntry>;

interface BuiltinMcpDefinition {
  id: string;
  name: string;
  description: string;
  category: 'web_search' | 'studio_utils';
  defaultEnabled: boolean;
  zeroKeyReady: boolean;
  tools: Array<{ name: string; label: string; description: string }>;
  secretFields: Array<{ key: string; label: string; placeholder: string }>;
}

const BUILTIN_MCP_DEFINITIONS: readonly BuiltinMcpDefinition[] = [
  {
    id: BUILTIN_MCP_WEB_SEARCH_ID,
    name: '内置 · 联网搜索与网页阅读',
    description: '零密钥开箱即用（Bing RSS + DuckDuckGo 双路检索、公开网页正文提取、维基百科考据），支持选填 Tavily / Brave Key 增强排序质量；全程走 SSRF 安全网关。',
    category: 'web_search',
    defaultEnabled: true,
    zeroKeyReady: true,
    tools: [
      { name: 'web_search', label: '联网实时检索', description: '实时搜索热点短剧题材、最新视频模型参数、影视镜头术语与新闻资料。' },
      { name: 'web_fetch', label: '抓取网页正文内容', description: '安全读取用户提供的参考文章/文档 URL 并提炼干净正文（防 SSRF）。' },
      { name: 'wiki_lookup', label: '维基百科考据检索', description: '快速检索中/英文维基词条，考据年代背景、历史服化道与建筑风格。' },
    ],
    secretFields: [
      { key: 'tavilyApiKey', label: 'Tavily API Key（可选增强）', placeholder: 'tvly-xxxx（留空即可零密钥运行）' },
      { key: 'braveApiKey', label: 'Brave Search API Key（可选增强）', placeholder: 'BSAxxxx（留空即可零密钥运行）' },
    ],
  },
  {
    id: BUILTIN_MCP_STUDIO_UTILS_ID,
    name: '内置 · 实时时间与参考图提取',
    description: '提供精准当前日期时间上下文与公开参考网页配图/封面提取，辅助时事创作与视觉风格收集。',
    category: 'studio_utils',
    defaultEnabled: true,
    zeroKeyReady: true,
    tools: [
      { name: 'current_time_and_calendar', label: '查询当前时间与日期', description: '返回当前精确本地时间、星期、年份与时区，避免时间幻觉。' },
      { name: 'extract_webpage_media_refs', label: '提取参考网页配图与元数据', description: '提取公开参考网页的标题、OG 封面图与配图 URL 供美术参考。' },
    ],
    secretFields: [],
  },
];

/** 常用社区开源外部 MCP 一键预设模板（供设置中心快速填充导入，零强制依赖） */
export const COMMUNITY_MCP_PRESETS: readonly CommunityMcpPreset[] = [
  {
    id: 'preset-context7',
    name: 'Context7 文档检索',
    description: '实时查询主流框架、AI SDK 与开源工具最新官方文档。',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@upstash/context7-mcp@latest'],
  },
  {
    id: 'preset-fetch',
    name: 'MCP Official Fetch',
    description: '官方网页抓取 MCP（需本机安装 uvx）。',
    transport: 'stdio',
    command: 'uvx',
    args: ['mcp-server-fetch'],
  },
  {
    id: 'preset-playwright',
    name: 'Playwright 浏览器自动化',
    description: '控制无头浏览器浏览动态网页与抓取可视化内容。',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest', '--headless'],
  },
  {
    id: 'preset-tavily',
    name: 'Tavily 深度检索 MCP',
    description: '通过 Tavily 官方 MCP 执行深度网页研究（需在 env 中配置 TAVILY_API_KEY）。',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'tavily-mcp@latest'],
    requiresApiKeyHint: '需配置环境变量 TAVILY_API_KEY',
  },
];

function readPrefs(db: CutDeskDb): StoredBuiltinMcpPrefs {
  const row = db.select().from(systemSettings).where(eq(systemSettings.key, BUILTIN_MCP_PREFS_KEY)).get();
  if (!row) return {};
  try {
    const parsed: unknown = JSON.parse(row.valueJson);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as StoredBuiltinMcpPrefs) : {};
  } catch {
    return {};
  }
}

function writePrefs(db: CutDeskDb, prefs: StoredBuiltinMcpPrefs): void {
  const now = new Date().toISOString();
  const valueJson = JSON.stringify(prefs);
  db.insert(systemSettings)
    .values({ key: BUILTIN_MCP_PREFS_KEY, valueJson, updatedAt: now })
    .onConflictDoUpdate({ target: systemSettings.key, set: { valueJson, updatedAt: now } })
    .run();
}

function decryptOptionalSecret(ciphertext: string | undefined, masterKey: Buffer): string | undefined {
  if (!ciphertext) return undefined;
  try {
    return decryptSecret(ciphertext, masterKey).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** 读取指定内置 MCP 套件的运行期配置（含解密后的可选增强 Key） */
export function resolveBuiltinMcpRuntime(
  db: CutDeskDb,
  masterKey: Buffer,
  id: string,
): { enabled: boolean; secrets: Record<string, string | undefined> } {
  const def = BUILTIN_MCP_DEFINITIONS.find((d) => d.id === id);
  if (!def) return { enabled: false, secrets: {} };
  const entry = readPrefs(db)[id];
  const enabled = entry?.enabled ?? def.defaultEnabled;
  const secrets: Record<string, string | undefined> = {};
  for (const field of def.secretFields) {
    secrets[field.key] = decryptOptionalSecret(entry?.encryptedSecrets?.[field.key], masterKey);
  }
  return { enabled, secrets };
}

/** 列出全部内置实用 MCP 套件（敏感可选 Key 严格仅返掩码） */
export function listBuiltinMcpServers(db: CutDeskDb, masterKey: Buffer): BuiltinMcpServerRecord[] {
  const prefs = readPrefs(db);
  return BUILTIN_MCP_DEFINITIONS.map((def) => {
    const entry = prefs[def.id];
    const enabled = entry?.enabled ?? def.defaultEnabled;
    const optionalSecrets = def.secretFields.map((field) => {
      const plain = decryptOptionalSecret(entry?.encryptedSecrets?.[field.key], masterKey);
      return {
        key: field.key,
        label: field.label,
        placeholder: field.placeholder,
        configured: Boolean(plain),
        maskedValue: maskApiKey(plain),
      };
    });
    const activeEngineHint =
      def.id === BUILTIN_MCP_WEB_SEARCH_ID
        ? optionalSecrets.find((s) => s.key === 'tavilyApiKey' && s.configured)
          ? 'Tavily 增强检索（带零密钥自动回退）'
          : optionalSecrets.find((s) => s.key === 'braveApiKey' && s.configured)
            ? 'Brave Search 增强检索（带零密钥自动回退）'
            : '零密钥直连（Bing RSS + DuckDuckGo + Wikipedia）'
        : '本地零延迟 + SSRF 安全网页元信息提取';
    return {
      id: def.id,
      name: def.name,
      description: def.description,
      category: def.category,
      enabled,
      zeroKeyReady: def.zeroKeyReady,
      activeEngineHint,
      tools: def.tools,
      optionalSecrets,
    };
  });
}

/** 更新指定内置 MCP 套件的启停状态或可选加密 Key（传空字符串表示清除该 Key） */
export function updateBuiltinMcpServer(
  db: CutDeskDb,
  masterKey: Buffer,
  id: string,
  patch: { enabled?: boolean; secrets?: Record<string, string> },
): BuiltinMcpServerRecord {
  const def = BUILTIN_MCP_DEFINITIONS.find((d) => d.id === id);
  if (!def) throw new Error(`内置 MCP 套件 "${id}" 不存在。`);
  const prefs = readPrefs(db);
  const current: StoredBuiltinMcpEntry = {
    enabled: prefs[id]?.enabled ?? def.defaultEnabled,
    encryptedSecrets: { ...(prefs[id]?.encryptedSecrets ?? {}) },
  };
  if (typeof patch.enabled === 'boolean') current.enabled = patch.enabled;
  if (patch.secrets) {
    const allowedKeys = new Set(def.secretFields.map((f) => f.key));
    for (const [k, raw] of Object.entries(patch.secrets)) {
      if (!allowedKeys.has(k)) continue;
      const trimmed = raw.trim();
      if (!trimmed) delete current.encryptedSecrets![k];
      else current.encryptedSecrets![k] = encryptSecret(trimmed, masterKey);
    }
  }
  prefs[id] = current;
  writePrefs(db, prefs);
  return listBuiltinMcpServers(db, masterKey).find((item) => item.id === id)!;
}

/** 在线探测指定内置实用 MCP 套件健康度与返回样例 */
export async function probeBuiltinMcpServer(params: {
  db: CutDeskDb;
  masterKey: Buffer;
  httpClient: SafeHttpClientPort;
  id: string;
  signal?: AbortSignal;
}): Promise<{ ok: boolean; summary: string; tools: BuiltinMcpServerRecord['tools'] }> {
  const def = BUILTIN_MCP_DEFINITIONS.find((d) => d.id === params.id);
  if (!def) throw new Error(`内置 MCP 套件 "${params.id}" 不存在。`);
  if (params.id === BUILTIN_MCP_WEB_SEARCH_ID) {
    const rt = resolveBuiltinMcpRuntime(params.db, params.masterKey, params.id);
    const res = await runBuiltinWebSearch({
      query: 'AI video generation cinema',
      maxResults: 2,
      httpClient: params.httpClient,
      tavilyApiKey: rt.secrets['tavilyApiKey'],
      braveApiKey: rt.secrets['braveApiKey'],
      signal: params.signal,
    });
    return {
      ok: res.results.length > 0,
      summary: `引擎=${res.engine}，返回 ${res.results.length} 条结果（首条：${res.results[0]?.title ?? '无'}）`,
      tools: def.tools,
    };
  }
  const timeInfo = runBuiltinCurrentTime();
  return {
    ok: true,
    summary: `本地时钟与元数据提取就绪（当前：${timeInfo['localFormatted']} ${timeInfo['weekday']}）`,
    tools: def.tools,
  };
}

export {
  runBuiltinCurrentTime,
  runBuiltinExtractWebpageMediaRefs,
  runBuiltinWebFetch,
  runBuiltinWebSearch,
  runBuiltinWikiLookup,
};
