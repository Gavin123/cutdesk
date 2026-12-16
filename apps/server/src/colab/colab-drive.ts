import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { SafeHttpClientPort } from '@cutdesk/providers';
import type { CutDeskDb } from '../db/client.js';
import { resolveSafePath } from '../security/path-guard.js';
import { ensureColabChannelsProvisioned } from './colab-bridge.js';
import type {
  ColabDriveModelEntry, ColabDriveModelScanResult, ColabDriveSyncResult, ColabDriveWorkflowReadiness,
} from './colab-types.js';
import { getColabSuiteConfig, resolveRcloneConfPath } from './colab-vault.js';
import { listMergedColabWorkflows, resolveDriveCustomWorkflowsDir } from './colab-workflows.js';

const GOOGLE_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_DRIVE_FILES_API = 'https://www.googleapis.com/drive/v3/files';
export const GOOGLE_DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3/files';
export const FOLDER_MIME = 'application/vnd.google-apps.folder';
const ALLOWED_GOOGLE_DRIVE_HOSTS = new Set(['oauth2.googleapis.com', 'www.googleapis.com']);
const TOKEN_REFRESH_MARGIN_MS = 60_000;
const MAX_JSON_FILE_BYTES = 2 * 1024 * 1024;
const MAX_LIST_PAGES = 20;
const SAFE_JSON_FILE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}\.json$/;
const MODEL_WEIGHT_EXT_RE = /\.(safetensors|ckpt|pt|pth|bin|gguf)$/i;
export const MODEL_CATEGORIES = [
  'checkpoints', 'diffusion_models', 'text_encoders', 'vae',
  'loras', 'latent_upscale_models', 'controlnet', 'embeddings',
] as const;

interface ParsedRcloneDriveSection {
  remoteName: string; clientId: string; clientSecret: string; teamDriveId: string;
  rootFolderId: string; accessToken: string; refreshToken: string; expiry: string;
}
export interface DriveApiContext {
  accessToken: string; remoteDir: string; subpathSegments: string[]; teamDriveId: string;
  rootFolderId: string; httpClient: SafeHttpClientPort; signal?: AbortSignal;
}
export interface DriveRawFile { id: string; name: string; mimeType?: string; size?: string; modifiedTime?: string; }

const driveTokenCache = new Map<string, { accessToken: string; expiresAtMs: number }>();

/** 清空 Google Drive 内存访问令牌缓存（用于测试隔离或凭据更新） */
export function clearColabDriveTokenCache(): void { driveTokenCache.clear(); }

export function assertDriveGoogleUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:' || !ALLOWED_GOOGLE_DRIVE_HOSTS.has(parsed.hostname)) {
    throw new Error(`拒绝访问非 Google Drive 官方域名：${parsed.hostname}`);
  }
  return parsed.toString();
}

export const escapeDriveQueryLiteral = (value: string): string => value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
const isSafeSubfolder = (name: string): boolean =>
  name.length > 0 && !name.includes('/') && !name.includes('\\') && name !== '.' && !name.includes('..');

/** 拆解 rclone 远程目录（形如 gdrive:Colab/ComfyUI）为 remote 与路径段 */
export function parseRcloneRemoteDir(remoteDir: string): { remoteName: string; subpathSegments: string[] } {
  const trimmed = remoteDir.trim();
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx <= 0) throw new Error(`网盘远程路径 "${trimmed}" 格式无效，应形如 gdrive:Colab/ComfyUI。`);
  const remoteName = trimmed.slice(0, colonIdx).trim();
  const subpath = trimmed.slice(colonIdx + 1).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  return { remoteName, subpathSegments: subpath ? subpath.split('/').filter((s) => s.length > 0 && s !== '.' && s !== '..') : [] };
}

/** 解析 rclone.conf INI 文本并提取指定 Google Drive remote 段 */
export function parseRcloneDriveConfig(confContent: string, remoteName: string): ParsedRcloneDriveSection {
  const sections = new Map<string, Record<string, string>>();
  let current: string | null = null;
  for (const rawLine of confContent.replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      current = line.slice(1, -1).trim();
      if (current && !sections.has(current)) sections.set(current, {});
      continue;
    }
    const eqIdx = current ? line.indexOf('=') : -1;
    if (current && eqIdx > 0) sections.get(current)![line.slice(0, eqIdx).trim().toLowerCase()] = line.slice(eqIdx + 1).trim();
  }
  const section = sections.get(remoteName);
  if (!section) throw new Error(`rclone.conf 中未找到配置段 [${remoteName}]（当前可用段：${Array.from(sections.keys()).join(', ') || '无'}）。`);
  if ((section['type'] ?? '').toLowerCase() !== 'drive') {
    throw new Error(`rclone.conf 中 [${remoteName}] 的 type 不是 Google Drive（当前为 "${section['type'] ?? '空'}"）。`);
  }
  const rawToken = section['token'] ?? '';
  if (!rawToken) throw new Error(`rclone.conf 中 [${remoteName}] 缺少 token OAuth 凭据，无法直连 Google Drive API。`);
  let tokenObj: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(rawToken);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('token 非 JSON 对象');
    tokenObj = parsed as Record<string, unknown>;
  } catch (err) {
    throw new Error(`rclone.conf 中 [${remoteName}] 的 token 字段不是合法 JSON。`, { cause: err });
  }
  const accessToken = typeof tokenObj['access_token'] === 'string' ? tokenObj['access_token'].trim() : '';
  const refreshToken = typeof tokenObj['refresh_token'] === 'string' ? tokenObj['refresh_token'].trim() : '';
  const expiry = typeof tokenObj['expiry'] === 'string' ? tokenObj['expiry'].trim() : '';
  if (!accessToken && !refreshToken) throw new Error(`rclone.conf 中 [${remoteName}] 的 token 缺少有效的 access_token 与 refresh_token。`);
  return {
    remoteName, clientId: section['client_id'] ?? '', clientSecret: section['client_secret'] ?? '',
    teamDriveId: section['team_drive'] ?? '', rootFolderId: section['root_folder_id'] ?? '',
    accessToken, refreshToken, expiry,
  };
}

async function resolveDriveAccessToken(sec: ParsedRcloneDriveSection, httpClient: SafeHttpClientPort, signal?: AbortSignal): Promise<string> {
  const fingerprint = crypto.createHash('sha256').update([sec.remoteName, sec.clientId, sec.refreshToken, sec.accessToken].join('|')).digest('hex');
  const nowMs = Date.now();
  const cached = driveTokenCache.get(fingerprint);
  if (cached && cached.expiresAtMs - nowMs > TOKEN_REFRESH_MARGIN_MS) return cached.accessToken;
  if (sec.accessToken) {
    const expMs = sec.expiry ? Date.parse(sec.expiry) : Number.NaN;
    if (Number.isFinite(expMs) && expMs - nowMs > TOKEN_REFRESH_MARGIN_MS) {
      driveTokenCache.set(fingerprint, { accessToken: sec.accessToken, expiresAtMs: expMs });
      return sec.accessToken;
    }
    if (!sec.expiry && !sec.refreshToken) return sec.accessToken;
  }
  if (!sec.refreshToken) throw new Error(`Google Drive [${sec.remoteName}] 访问令牌已过期且缺少 refresh_token，请重新生成 rclone.conf。`);
  if (!sec.clientId || !sec.clientSecret) throw new Error(`Google Drive [${sec.remoteName}] 缺少 client_id 或 client_secret，无法自动刷新访问令牌。`);

  const body = new URLSearchParams({
    client_id: sec.clientId, client_secret: sec.clientSecret, refresh_token: sec.refreshToken, grant_type: 'refresh_token',
  });
  const resp = await httpClient.request({
    url: assertDriveGoogleUrl(GOOGLE_OAUTH_TOKEN_URL), method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString(), timeoutMs: 20_000, signal,
  });
  let parsed: Record<string, unknown>;
  try { parsed = resp.bodyText ? (JSON.parse(resp.bodyText) as Record<string, unknown>) : {}; } catch (err) {
    throw new Error(`Google Drive OAuth 刷新返回非 JSON 响应 (HTTP ${resp.status})。`, { cause: err });
  }
  if (!resp.ok || typeof parsed['access_token'] !== 'string' || !parsed['access_token']) {
    const reason = typeof parsed['error_description'] === 'string' ? parsed['error_description'] : typeof parsed['error'] === 'string' ? parsed['error'] : `HTTP ${resp.status}`;
    throw new Error(`Google Drive OAuth 令牌刷新失败：${reason}`);
  }
  const ttlSec = typeof parsed['expires_in'] === 'number' && parsed['expires_in'] > 0 ? parsed['expires_in'] : 3599;
  const freshToken = parsed['access_token'];
  driveTokenCache.set(fingerprint, { accessToken: freshToken, expiresAtMs: Date.now() + ttlSec * 1000 });
  return freshToken;
}

export async function createDriveApiContext(params: { db: CutDeskDb; dataDir: string; httpClient: SafeHttpClientPort; signal?: AbortSignal }) {
  const config = getColabSuiteConfig(params.db, params.dataDir);
  const confPath = resolveRcloneConfPath(params.dataDir);
  if (!fs.existsSync(confPath)) {
    throw new Error('尚未配置网盘 rclone.conf 凭据，请先在「OAuth 账号池 & Drive 同步」中上传或导入配置包。');
  }
  const { remoteName, subpathSegments } = parseRcloneRemoteDir(config.rcloneRemoteDir);
  const section = parseRcloneDriveConfig(fs.readFileSync(confPath, 'utf8'), remoteName);
  const accessToken = await resolveDriveAccessToken(section, params.httpClient, params.signal);
  return {
    config,
    ctx: {
      accessToken, remoteDir: config.rcloneRemoteDir, subpathSegments, teamDriveId: section.teamDriveId,
      rootFolderId: section.rootFolderId, httpClient: params.httpClient, signal: params.signal,
    } satisfies DriveApiContext,
  };
}

export async function listDriveFiles(ctx: DriveApiContext, query: string, fields: string): Promise<DriveRawFile[]> {
  const all: DriveRawFile[] = [];
  let pageToken = '';
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const url = new URL(GOOGLE_DRIVE_FILES_API);
    url.searchParams.set('q', query);
    url.searchParams.set('fields', `nextPageToken,files(${fields})`);
    url.searchParams.set('pageSize', '200');
    url.searchParams.set('supportsAllDrives', 'true');
    url.searchParams.set('includeItemsFromAllDrives', 'true');
    if (ctx.teamDriveId) { url.searchParams.set('corpora', 'drive'); url.searchParams.set('driveId', ctx.teamDriveId); }
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const resp = await ctx.httpClient.request({
      url: assertDriveGoogleUrl(url.toString()), method: 'GET',
      headers: { Authorization: `Bearer ${ctx.accessToken}`, Accept: 'application/json' }, timeoutMs: 30_000, signal: ctx.signal,
    });
    if (!resp.ok) throw new Error(`Google Drive 目录查询失败 (HTTP ${resp.status})，请检查网盘凭据与目录权限。`);
    const parsed = JSON.parse(resp.bodyText || '{}') as { files?: DriveRawFile[]; nextPageToken?: string };
    if (Array.isArray(parsed.files)) all.push(...parsed.files);
    if (!parsed.nextPageToken) break;
    pageToken = parsed.nextPageToken;
  }
  return all;
}

/** 沿路径段逐级定位 Google Drive 目标文件夹 ID */
export async function resolveDriveFolderId(ctx: DriveApiContext, segments: readonly string[]): Promise<string | null> {
  let parentId = ctx.rootFolderId || ctx.teamDriveId || 'root';
  for (const seg of segments) {
    const q = `name = '${escapeDriveQueryLiteral(seg)}' and '${escapeDriveQueryLiteral(parentId)}' in parents and mimeType = '${FOLDER_MIME}' and trashed = false`;
    const found = await listDriveFiles(ctx, q, 'id,name');
    if (!found[0]?.id) return null;
    parentId = found[0].id;
  }
  return parentId;
}

async function downloadDriveFileText(ctx: DriveApiContext, fileId: string, fileName: string): Promise<string> {
  const url = new URL(`${GOOGLE_DRIVE_FILES_API}/${encodeURIComponent(fileId)}`);
  url.searchParams.set('alt', 'media');
  url.searchParams.set('supportsAllDrives', 'true');
  const resp = await ctx.httpClient.request({
    url: assertDriveGoogleUrl(url.toString()), method: 'GET',
    headers: { Authorization: `Bearer ${ctx.accessToken}` }, timeoutMs: 45_000, signal: ctx.signal,
  });
  if (!resp.ok) throw new Error(`下载 Google Drive 文件 "${fileName}" 失败 (HTTP ${resp.status})。`);
  if (Buffer.byteLength(resp.bodyText, 'utf8') > MAX_JSON_FILE_BYTES) throw new Error(`Google Drive 文件 "${fileName}" 体积超过 2MB 上限。`);
  return resp.bodyText;
}

function writeTextAtomic0600(targetPath: string, content: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, targetPath);
}

/** 直连 Google Drive API 同步远端 workflows/custom 全部自定义工作流 JSON 至本地保险箱 */
export async function syncColabDriveCustomWorkflows(params: {
  db: CutDeskDb; masterKey: Buffer; dataDir: string; httpClient: SafeHttpClientPort; signal?: AbortSignal;
}): Promise<ColabDriveSyncResult> {
  const { ctx, config } = await createDriveApiContext(params);
  const folderId = await resolveDriveFolderId(ctx, [...ctx.subpathSegments, 'workflows', 'custom']);
  if (!folderId) throw new Error(`Google Drive 未找到自定义工作流目录：${ctx.remoteDir}/workflows/custom`);

  const remoteFiles = await listDriveFiles(
    ctx, `'${escapeDriveQueryLiteral(folderId)}' in parents and mimeType != '${FOLDER_MIME}' and trashed = false`, 'id,name,size,mimeType',
  );
  const eligible = remoteFiles.filter((file) => {
    if (!SAFE_JSON_FILE_RE.test(file.name) || file.name.includes('..')) return false;
    const sizeNum = file.size ? Number(file.size) : 0;
    return !Number.isFinite(sizeNum) || sizeNum <= MAX_JSON_FILE_BYTES;
  });

  // 先完整下载并校验全部远端 JSON，避免中途断网污染或误删本地缓存
  const downloaded: Array<{ name: string; content: string }> = [];
  for (const file of eligible) {
    const rawText = await downloadDriveFileText(ctx, file.id, file.name);
    let parsed: unknown;
    try { parsed = JSON.parse(rawText); } catch (err) {
      throw new Error(`Google Drive 文件 "${file.name}" 不是合法 JSON，已中止同步。`, { cause: err });
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`Google Drive 文件 "${file.name}" 根节点必须为 JSON 对象。`);
    downloaded.push({ name: file.name, content: `${JSON.stringify(parsed, null, 2)}\n` });
  }

  const targetDir = resolveDriveCustomWorkflowsDir(params.dataDir);
  fs.mkdirSync(targetDir, { recursive: true });
  const remoteNames = new Set<string>();
  const syncedFiles: string[] = [];
  for (const item of downloaded) {
    writeTextAtomic0600(resolveSafePath(targetDir, item.name), item.content);
    remoteNames.add(item.name);
    syncedFiles.push(item.name);
  }
  syncedFiles.sort();

  const removedFiles: string[] = [];
  for (const localName of fs.readdirSync(targetDir)) {
    if (!localName.endsWith('.json') || remoteNames.has(localName)) continue;
    const orphanPath = resolveSafePath(targetDir, localName);
    if (fs.lstatSync(orphanPath).isFile()) { fs.rmSync(orphanPath, { force: true }); removedFiles.push(localName); }
  }
  removedFiles.sort();

  ensureColabChannelsProvisioned(params.db, params.masterKey, config, undefined, params.dataDir);
  const workflows = listMergedColabWorkflows(params.dataDir);
  return {
    source: 'drive_api', remoteDir: config.rcloneRemoteDir, syncedFiles, removedFiles,
    workflowsCount: workflows.length, customDriveCount: workflows.filter((w) => w.source === 'custom_drive').length,
    workflows, syncedAt: new Date().toISOString(),
  };
}

function toWeightEntry(file: DriveRawFile, category: string, prefix: string): ColabDriveModelEntry {
  const sizeNum = file.size ? Number(file.size) : 0;
  return {
    name: file.name, relPath: `${prefix}/${file.name}`, category,
    sizeBytes: Number.isFinite(sizeNum) && sizeNum >= 0 ? sizeNum : 0,
    ...(file.modifiedTime ? { modifiedTime: file.modifiedTime } : {}),
  };
}

/** 直连 Google Drive API 扫描 models 权重子目录并计算全部工作流的依赖就绪度 */
export async function scanColabDriveModels(params: {
  db: CutDeskDb; dataDir: string; httpClient: SafeHttpClientPort; signal?: AbortSignal;
}): Promise<ColabDriveModelScanResult> {
  const { ctx, config } = await createDriveApiContext(params);
  const modelsRootId = await resolveDriveFolderId(ctx, [...ctx.subpathSegments, 'models']);
  if (!modelsRootId) throw new Error(`Google Drive 未找到模型权重根目录：${ctx.remoteDir}/models`);

  const subFolders = await listDriveFiles(
    ctx, `'${escapeDriveQueryLiteral(modelsRootId)}' in parents and mimeType = '${FOLDER_MIME}' and trashed = false`, 'id,name',
  );
  const folderIdByName = new Map(subFolders.map((f) => [f.name, f.id]));
  const categories: Record<string, ColabDriveModelEntry[]> = {};
  const allEntries: ColabDriveModelEntry[] = [];

  for (const cat of MODEL_CATEGORIES) {
    const catId = folderIdByName.get(cat);
    if (!catId) continue;
    const children = await listDriveFiles(ctx, `'${escapeDriveQueryLiteral(catId)}' in parents and trashed = false`, 'id,name,mimeType,size,modifiedTime');
    const catEntries: ColabDriveModelEntry[] = [];
    for (const child of children) {
      if (child.mimeType === FOLDER_MIME && isSafeSubfolder(child.name)) {
        const nested = await listDriveFiles(
          ctx, `'${escapeDriveQueryLiteral(child.id)}' in parents and mimeType != '${FOLDER_MIME}' and trashed = false`, 'id,name,size,modifiedTime',
        );
        for (const nf of nested) if (MODEL_WEIGHT_EXT_RE.test(nf.name)) catEntries.push(toWeightEntry(nf, cat, `${cat}/${child.name}`));
      } else if (child.mimeType !== FOLDER_MIME && MODEL_WEIGHT_EXT_RE.test(child.name)) {
        catEntries.push(toWeightEntry(child, cat, cat));
      }
    }
    catEntries.sort((a, b) => a.relPath.localeCompare(b.relPath));
    categories[cat] = catEntries;
    allEntries.push(...catEntries);
  }

  const relPathsLower = allEntries.map((e) => e.relPath.toLowerCase());
  const relPathSet = new Set(relPathsLower);
  const fileNameSet = new Set(allEntries.map((e) => e.name.toLowerCase()));
  const workflowReadiness: Record<string, ColabDriveWorkflowReadiness> = {};
  for (const wf of listMergedColabWorkflows(params.dataDir)) {
    const missing = wf.requiredModels.filter((reqModel) => {
      const normReq = reqModel.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
      return !(relPathSet.has(normReq) || relPathsLower.some((p) => p.endsWith(`/${normReq}`)) || fileNameSet.has(path.posix.basename(normReq)));
    });
    workflowReadiness[wf.id] = { total: wf.requiredModels.length, ready: wf.requiredModels.length - missing.length, missing };
  }

  return {
    source: 'drive_api', remoteDir: config.rcloneRemoteDir, scannedAt: new Date().toISOString(),
    totalFiles: allEntries.length, categories, workflowReadiness,
  };
}
