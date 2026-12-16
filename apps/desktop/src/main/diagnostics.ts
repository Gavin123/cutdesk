import fs from 'node:fs';
import type { BrowserWindow } from 'electron';
import type { FfmpegBootstrapStatus } from './ffmpeg-bootstrap.js';

export interface DesktopShellDiagnosticsMeta {
  appVersion: string;
  electronVersion: string;
  chromeVersion: string;
  nodeVersion: string;
  platform: NodeJS.Platform;
  arch: string;
  dataDir: string;
  ffmpeg: FfmpegBootstrapStatus | null;
}

export interface DesktopDiagnosticsBundle {
  schemaVersion: '1.0';
  exportedAt: string;
  sanitized: true;
  desktop: DesktopShellDiagnosticsMeta;
  serverDiagnostics: Record<string, unknown> | null;
  serverFetchError: string | null;
}

export interface BuildDesktopDiagnosticsParams {
  serverBaseUrl: string;
  localHandshakeToken: string;
  dataDir: string;
  appVersion: string;
  ffmpegStatus?: FfmpegBootstrapStatus | null;
  runtimeVersions?: {
    electron?: string;
    chrome?: string;
    node?: string;
  };
  platform?: NodeJS.Platform;
  arch?: string;
  fetchImpl?: typeof fetch;
}

export interface DiagnosticsSanitizationReport {
  safe: boolean;
  violations: string[];
}

export interface ExportDiagnosticsDialogResult {
  ok: boolean;
  canceled?: boolean;
  filePath?: string;
  sizeBytes?: number;
  error?: string;
}

/** 敏感字段键名匹配规则（诊断包绝不允许出现任何明文密钥、凭据或会话令牌） */
const SENSITIVE_KEY_PATTERN =
  /(api[_-]?key|secret[_-]?key|access[_-]?token|handshake[_-]?token|password|private[_-]?key|authorization|cookie|credential)/i;

/** 常见明文密钥/Bearer/密文/查询令牌脱敏规则（与服务端 logger.ts 保持同源标准） */
const RAW_SECRET_REDACT_RULES: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  { pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/, replacement: '[REDACTED]' },
  { pattern: /\bAIza[0-9A-Za-z_-]{20,}/, replacement: '[REDACTED]' },
  { pattern: /\benc:v1:[A-Za-z0-9+/=:-]+/, replacement: '[REDACTED]' },
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/i, replacement: 'Bearer [REDACTED]' },
  { pattern: /([?&]token=)(?!\[REDACTED\])[^&\s"']+/i, replacement: '$1[REDACTED]' },
  { pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, replacement: '[REDACTED]' },
];

/** 判断键名是否属于敏感凭据键（放行显式脱敏掩码字段如 maskedApiKey / apiKeyMask，但其值仍受明文值正则校验） */
function isSensitiveKeyName(key: string): boolean {
  if (/^masked|mask(ed)?$/i.test(key)) return false;
  return SENSITIVE_KEY_PATTERN.test(key);
}

/** 递归脱敏未知对象树，移除或掩码敏感键与显式禁止泄漏的运行时令牌 */
export function sanitizeDiagnosticsValue(
  value: unknown,
  forbiddenSecrets: readonly string[] = [],
): unknown {
  const activeSecrets = forbiddenSecrets.filter((item) => item.trim().length >= 8);

  if (typeof value === 'string') {
    let next = value;
    for (const secret of activeSecrets) {
      if (next.includes(secret)) {
        next = next.split(secret).join('[REDACTED]');
      }
    }
    for (const rule of RAW_SECRET_REDACT_RULES) {
      if (rule.pattern.test(next)) {
        next = next.replace(new RegExp(rule.pattern.source, `${rule.pattern.flags}g`), rule.replacement);
      }
    }
    return next;
  }

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeDiagnosticsValue(item, activeSecrets));
  }

  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, rawChild] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveKeyName(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = sanitizeDiagnosticsValue(rawChild, activeSecrets);
      }
    }
    return out;
  }

  return value;
}

/** 纯函数校验诊断包脱敏完整性：检测明文敏感值与禁止泄漏的令牌 */
export function assertDiagnosticsSanitized(
  bundle: unknown,
  forbiddenSecrets: readonly string[] = [],
): DiagnosticsSanitizationReport {
  const violations: string[] = [];
  const activeSecrets = forbiddenSecrets.filter((item) => item.trim().length >= 8);

  const visit = (node: unknown, currentPath: string): void => {
    if (typeof node === 'string') {
      for (const secret of activeSecrets) {
        if (node.includes(secret)) {
          violations.push(`${currentPath}: 检测到禁止导出的敏感令牌明文`);
        }
      }
      for (const rule of RAW_SECRET_REDACT_RULES) {
        if (rule.pattern.test(node)) {
          violations.push(`${currentPath}: 检测到疑似明文密钥、密文或查询令牌内容`);
        }
      }
      return;
    }

    if (Array.isArray(node)) {
      node.forEach((item, index) => visit(item, `${currentPath}[${index}]`));
      return;
    }

    if (node !== null && typeof node === 'object') {
      for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
        const nextPath = `${currentPath}.${key}`;
        if (isSensitiveKeyName(key) && child !== '[REDACTED]' && child !== null) {
          violations.push(`${nextPath}: 敏感键未被脱敏`);
        }
        visit(child, nextPath);
      }
    }
  };

  visit(bundle, '$');
  return {
    safe: violations.length === 0,
    violations,
  };
}

/** 请求本机服务端诊断包接口并合并桌面壳元数据，执行严格脱敏校验 */
export async function buildDesktopDiagnosticsBundle(
  params: BuildDesktopDiagnosticsParams,
): Promise<DesktopDiagnosticsBundle> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const endpoint = `${params.serverBaseUrl.replace(/\/+$/, '')}/api/v1/system/diagnostics-bundle`;

  let serverDiagnostics: Record<string, unknown> | null = null;
  let serverFetchError: string | null = null;

  try {
    const response = await fetchImpl(endpoint, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${params.localHandshakeToken}`,
      },
      signal: AbortSignal.timeout(8000),
    });

    if (!response.ok) {
      serverFetchError = `服务端诊断接口返回 HTTP ${response.status}`;
    } else {
      const json = (await response.json()) as {
        ok?: boolean;
        data?: Record<string, unknown>;
        error?: { message?: string };
      };
      if (json.ok && json.data && typeof json.data === 'object') {
        serverDiagnostics = json.data;
      } else if (json.ok === false) {
        serverFetchError = json.error?.message ?? '服务端返回诊断错误响应';
      } else {
        serverDiagnostics = json as Record<string, unknown>;
      }
    }
  } catch (err) {
    serverFetchError = err instanceof Error ? err.message : String(err);
  }

  const forbiddenSecrets = [params.localHandshakeToken];
  const rawBundle: DesktopDiagnosticsBundle = {
    schemaVersion: '1.0',
    exportedAt: new Date().toISOString(),
    sanitized: true,
    desktop: {
      appVersion: params.appVersion,
      electronVersion: params.runtimeVersions?.electron ?? process.versions.electron ?? 'unknown',
      chromeVersion: params.runtimeVersions?.chrome ?? process.versions.chrome ?? 'unknown',
      nodeVersion: params.runtimeVersions?.node ?? process.versions.node,
      platform: params.platform ?? process.platform,
      arch: params.arch ?? process.arch,
      dataDir: params.dataDir,
      ffmpeg: params.ffmpegStatus ?? null,
    },
    serverDiagnostics: serverDiagnostics
      ? (sanitizeDiagnosticsValue(serverDiagnostics, forbiddenSecrets) as Record<string, unknown>)
      : null,
    serverFetchError: serverFetchError
      ? (sanitizeDiagnosticsValue(serverFetchError, forbiddenSecrets) as string)
      : null,
  };

  const report = assertDiagnosticsSanitized(rawBundle, forbiddenSecrets);
  if (!report.safe) {
    throw new Error(`诊断包脱敏自检未通过：${report.violations.join('; ')}`);
  }
  return rawBundle;
}

/** 弹出原生保存对话框并将通过脱敏校验的诊断包写入 .json 文件 */
export async function exportDiagnosticsWithDialog(
  parentWindow: BrowserWindow | null,
  params: BuildDesktopDiagnosticsParams,
): Promise<ExportDiagnosticsDialogResult> {
  const { dialog } = await import('electron');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const dialogOptions = {
    title: '导出 CutDesk 脱敏诊断包',
    defaultPath: `cutdesk-diagnostics-${stamp}.json`,
    filters: [{ name: 'JSON 诊断报告', extensions: ['json'] }],
  };
  const saveResult = parentWindow
    ? await dialog.showSaveDialog(parentWindow, dialogOptions)
    : await dialog.showSaveDialog(dialogOptions);

  if (saveResult.canceled || !saveResult.filePath) {
    return { ok: true, canceled: true };
  }

  try {
    const bundle = await buildDesktopDiagnosticsBundle(params);
    const content = `${JSON.stringify(bundle, null, 2)}\n`;
    fs.writeFileSync(saveResult.filePath, content, 'utf8');

    return {
      ok: true,
      canceled: false,
      filePath: saveResult.filePath,
      sizeBytes: Buffer.byteLength(content, 'utf8'),
    };
  } catch (err) {
    return {
      ok: false,
      canceled: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
