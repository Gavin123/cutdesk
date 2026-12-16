import crypto from 'node:crypto';
import type { SafeHttpClientPort } from '@cutdesk/providers';
import type { CutDeskDb } from '../db/client.js';
import {
  assertDriveGoogleUrl,
  createDriveApiContext,
  escapeDriveQueryLiteral,
  FOLDER_MIME,
  GOOGLE_DRIVE_FILES_API,
  GOOGLE_DRIVE_UPLOAD_API,
  listDriveFiles,
  MODEL_CATEGORIES,
  resolveDriveFolderId,
  type DriveApiContext,
} from './colab-drive.js';
import type {
  ColabDriveLayoutInitResult,
  ColabDriveLayoutInspectResult,
} from './colab-types.js';

const MANIFEST_FILE_NAME = '.cutdesk-manifest.json';
const WORKFLOWS_README_NAME = 'README.txt';

/** CutDesk Google Drive 标准相对子目录清单（1:1 映射云端 ComfyUI 目录） */
export const STANDARD_DRIVE_SUBPATHS: readonly (readonly string[])[] = [
  ['cache'],
  ['workflows'],
  ['workflows', 'custom'],
  ['models'],
  ...MODEL_CATEGORIES.map((cat) => ['models', cat] as const),
  ['exports'],
];

const WORKFLOWS_README_CONTENT = [
  'CutDesk（导演台）Google Drive 标准 ComfyUI 目录说明',
  '================================================',
  '',
  '1. 自定义工作流放置规则（本目录：workflows/custom/）：',
  '   - 每套工作流由 <workflow_id>.json（ComfyUI API 导出的工作流）与 <workflow_id>.meta.json 成对组成。',
  '   - 放好后在 CutDesk 桌面端 Colab 弹窗点击「同步工作流」即可自动识别。',
  '',
  '2. 模型权重放置规则（../models/ 子目录与 ComfyUI 原生结构 1:1 对应）：',
  ...MODEL_CATEGORIES.map((cat) => `   - models/${cat}/`),
  '',
  '3. 缓存与回写加速：',
  '   - cache/ 可选存放预打包 ComfyUI 运行时（comfy_env_h3.tar.zst），无缓存时自动走开源 GitHub 拉取。',
  '   - 在 CutDesk 开启「HF 权重自动回存 Drive」后，从 HuggingFace 拉取的模型会自动归档至 models/，下次开机秒级直拉。',
  '',
].join('\n');

export const toDriveFolderWebUrl = (folderId: string): string =>
  `https://drive.google.com/drive/folders/${encodeURIComponent(folderId)}`;

async function findChildFolderId(ctx: DriveApiContext, parentId: string, name: string): Promise<string | null> {
  const q = `name = '${escapeDriveQueryLiteral(name)}' and '${escapeDriveQueryLiteral(parentId)}' in parents and mimeType = '${FOLDER_MIME}' and trashed = false`;
  const found = await listDriveFiles(ctx, q, 'id,name');
  return found[0]?.id ?? null;
}

async function createDriveFolder(ctx: DriveApiContext, parentId: string, name: string): Promise<string> {
  const url = new URL(GOOGLE_DRIVE_FILES_API);
  url.searchParams.set('supportsAllDrives', 'true');
  url.searchParams.set('fields', 'id,name');
  const resp = await ctx.httpClient.request({
    url: assertDriveGoogleUrl(url.toString()),
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ctx.accessToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      name,
      mimeType: FOLDER_MIME,
      parents: [parentId],
    }),
    timeoutMs: 30_000,
    signal: ctx.signal,
  });
  if (!resp.ok) {
    throw new Error(`创建 Google Drive 目录 "${name}" 失败 (HTTP ${resp.status})，请检查网盘写入权限。`);
  }
  const parsed = JSON.parse(resp.bodyText || '{}') as { id?: string };
  if (!parsed.id) throw new Error(`创建 Google Drive 目录 "${name}" 返回缺少文件夹 ID。`);
  return parsed.id;
}

/** 若目标目录下尚不存在指定文本文件，则通过 Drive API v3 multipart 上传写入（幂等不覆盖用户改动） */
async function ensureDriveTextFile(
  ctx: DriveApiContext,
  parentId: string,
  fileName: string,
  content: string,
  mimeType: string,
): Promise<'created' | 'reused'> {
  const q = `name = '${escapeDriveQueryLiteral(fileName)}' and '${escapeDriveQueryLiteral(parentId)}' in parents and mimeType != '${FOLDER_MIME}' and trashed = false`;
  const existing = await listDriveFiles(ctx, q, 'id,name');
  if (existing[0]?.id) return 'reused';

  const boundary = `cutdesk_${crypto.randomBytes(8).toString('hex')}`;
  const metadata = JSON.stringify({ name: fileName, parents: [parentId], mimeType });
  const body = [
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    metadata,
    `--${boundary}`,
    `Content-Type: ${mimeType}; charset=UTF-8`,
    '',
    content,
    `--${boundary}--`,
    '',
  ].join('\r\n');

  const url = new URL(GOOGLE_DRIVE_UPLOAD_API);
  url.searchParams.set('uploadType', 'multipart');
  url.searchParams.set('supportsAllDrives', 'true');
  url.searchParams.set('fields', 'id,name');

  const resp = await ctx.httpClient.request({
    url: assertDriveGoogleUrl(url.toString()),
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ctx.accessToken}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
      Accept: 'application/json',
    },
    body,
    timeoutMs: 30_000,
    signal: ctx.signal,
  });
  if (!resp.ok) {
    throw new Error(`写入 Google Drive 指引文件 "${fileName}" 失败 (HTTP ${resp.status})。`);
  }
  return 'created';
}

/** 幂等逐级确保路径存在：先查后建，防止重复运行产生同名分裂文件夹 */
export async function ensureDriveFolderPath(
  ctx: DriveApiContext,
  segments: readonly string[],
  folderCache: Map<string, string>,
): Promise<{ folderId: string; created: boolean }> {
  let parentId = ctx.rootFolderId || ctx.teamDriveId || 'root';
  let createdLast = false;
  const walked: string[] = [];

  for (const seg of segments) {
    walked.push(seg);
    const cacheKey = walked.join('/');
    const cachedId = folderCache.get(cacheKey);
    if (cachedId) {
      parentId = cachedId;
      createdLast = false;
      continue;
    }
    const existingId = await findChildFolderId(ctx, parentId, seg);
    if (existingId) {
      folderCache.set(cacheKey, existingId);
      parentId = existingId;
      createdLast = false;
    } else {
      const createdId = await createDriveFolder(ctx, parentId, seg);
      folderCache.set(cacheKey, createdId);
      parentId = createdId;
      createdLast = true;
    }
  }
  return { folderId: parentId, created: createdLast };
}

/** 只读检查当前配置路径的 Google Drive 标准目录完整性，返回缺失清单与直达网页链接 */
export async function inspectColabDriveLayout(params: {
  db: CutDeskDb;
  dataDir: string;
  httpClient: SafeHttpClientPort;
  signal?: AbortSignal;
}): Promise<ColabDriveLayoutInspectResult> {
  const { ctx, config } = await createDriveApiContext(params);
  const existingPaths: string[] = [];
  const missingPaths: string[] = [];

  const engineRootFolderId = await resolveDriveFolderId(ctx, ctx.subpathSegments);
  if (!engineRootFolderId) {
    return {
      source: 'drive_api',
      remoteDir: config.rcloneRemoteDir,
      ready: false,
      engineRootFolderId: null,
      engineRootUrl: null,
      modelsFolderId: null,
      modelsFolderUrl: null,
      workflowsFolderId: null,
      workflowsFolderUrl: null,
      existingPaths: [],
      missingPaths: STANDARD_DRIVE_SUBPATHS.map((segs) => segs.join('/')),
      checkedAt: new Date().toISOString(),
    };
  }

  let modelsFolderId: string | null = null;
  let workflowsFolderId: string | null = null;
  const idByRel = new Map<string, string>([['', engineRootFolderId]]);

  for (const segs of STANDARD_DRIVE_SUBPATHS) {
    const rel = segs.join('/');
    const parentRel = segs.slice(0, -1).join('/');
    const parentId = idByRel.get(parentRel);
    const name = segs[segs.length - 1]!;
    const foundId = parentId ? await findChildFolderId(ctx, parentId, name) : null;
    if (foundId) {
      idByRel.set(rel, foundId);
      existingPaths.push(rel);
      if (rel === 'models') modelsFolderId = foundId;
      if (rel === 'workflows/custom') workflowsFolderId = foundId;
    } else {
      missingPaths.push(rel);
    }
  }

  return {
    source: 'drive_api',
    remoteDir: config.rcloneRemoteDir,
    ready: missingPaths.length === 0,
    engineRootFolderId,
    engineRootUrl: toDriveFolderWebUrl(engineRootFolderId),
    modelsFolderId,
    modelsFolderUrl: modelsFolderId ? toDriveFolderWebUrl(modelsFolderId) : null,
    workflowsFolderId,
    workflowsFolderUrl: workflowsFolderId ? toDriveFolderWebUrl(workflowsFolderId) : null,
    existingPaths,
    missingPaths,
    checkedAt: new Date().toISOString(),
  };
}

/** 一键幂等初始化 CutDesk Google Drive 标准 ComfyUI 目录树、.cutdesk-manifest.json 与中文说明 */
export async function initColabDriveLayout(params: {
  db: CutDeskDb;
  dataDir: string;
  httpClient: SafeHttpClientPort;
  signal?: AbortSignal;
}): Promise<ColabDriveLayoutInitResult> {
  const { ctx, config } = await createDriveApiContext(params);
  const folderCache = new Map<string, string>();
  const createdPaths: string[] = [];
  const reusedPaths: string[] = [];

  const rootRes = await ensureDriveFolderPath(ctx, ctx.subpathSegments, folderCache);
  const rootLabel = ctx.subpathSegments.join('/') || '/';
  if (rootRes.created) createdPaths.push(rootLabel);
  else reusedPaths.push(rootLabel);

  let modelsFolderId = '';
  let workflowsFolderId = '';

  for (const subSegs of STANDARD_DRIVE_SUBPATHS) {
    const fullSegs = [...ctx.subpathSegments, ...subSegs];
    const relLabel = subSegs.join('/');
    const res = await ensureDriveFolderPath(ctx, fullSegs, folderCache);
    if (res.created) createdPaths.push(relLabel);
    else reusedPaths.push(relLabel);
    if (relLabel === 'models') modelsFolderId = res.folderId;
    if (relLabel === 'workflows/custom') workflowsFolderId = res.folderId;
  }

  const nowIso = new Date().toISOString();
  const manifestJson = JSON.stringify(
    {
      schemaVersion: 1,
      app: 'CutDesk',
      engineRoot: ctx.subpathSegments.join('/'),
      modelCategories: [...MODEL_CATEGORIES],
      initializedAt: nowIso,
    },
    null,
    2,
  );
  const manifestState = await ensureDriveTextFile(ctx, rootRes.folderId, MANIFEST_FILE_NAME, `${manifestJson}\n`, 'application/json');
  if (manifestState === 'created') createdPaths.push(MANIFEST_FILE_NAME);
  else reusedPaths.push(MANIFEST_FILE_NAME);

  if (workflowsFolderId) {
    const readmeState = await ensureDriveTextFile(ctx, workflowsFolderId, WORKFLOWS_README_NAME, WORKFLOWS_README_CONTENT, 'text/plain');
    if (readmeState === 'created') createdPaths.push(`workflows/custom/${WORKFLOWS_README_NAME}`);
    else reusedPaths.push(`workflows/custom/${WORKFLOWS_README_NAME}`);
  }

  return {
    source: 'drive_api',
    remoteDir: config.rcloneRemoteDir,
    engineRootFolderId: rootRes.folderId,
    engineRootUrl: toDriveFolderWebUrl(rootRes.folderId),
    modelsFolderId,
    modelsFolderUrl: toDriveFolderWebUrl(modelsFolderId),
    workflowsFolderId,
    workflowsFolderUrl: toDriveFolderWebUrl(workflowsFolderId),
    createdPaths,
    reusedPaths,
    initializedAt: nowIso,
  };
}
