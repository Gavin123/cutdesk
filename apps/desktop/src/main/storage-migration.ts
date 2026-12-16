import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const STORAGE_POINTER_FILENAME = 'storage-pointer.json';

export interface StoragePointerRecord {
  dataDir: string;
  updatedAt: string;
}

export interface ResolveActiveDataDirOptions {
  userDataDir: string;
  pointerFilePath?: string;
  env?: Record<string, string | undefined>;
}

export interface MigrateDataDirectoryParams {
  sourceDir: string;
  targetDir: string;
  pointerFilePath: string;
  /** 复制前回调：主进程用于优雅关闭 UtilityProcess 并完成 SQLite WAL TRUNCATE */
  beforeCopy?: () => Promise<void>;
  /** 指针切换后回调：主进程用于重启 UtilityProcess 接入新目录 */
  afterSwitch?: (newDir: string) => Promise<void>;
}

export interface MigrateDataDirectoryResult {
  sourceDir: string;
  targetDir: string;
  copiedFiles: number;
  copiedBytes: number;
  skippedFiles: string[];
  pointerFilePath: string;
  updatedAt: string;
}

/** 计算指针文件在 Electron userData 目录中的默认落点 */
export function resolvePointerFilePath(userDataDir: string): string {
  return path.join(path.resolve(userDataDir), STORAGE_POINTER_FILENAME);
}

/** 读取并校验 storage-pointer.json 指针记录 */
export function readStoragePointer(pointerFilePath: string): StoragePointerRecord | null {
  if (!fs.existsSync(pointerFilePath)) return null;
  const raw = fs.readFileSync(pointerFilePath, 'utf8');
  const parsed = JSON.parse(raw) as Partial<StoragePointerRecord>;
  if (typeof parsed.dataDir !== 'string' || parsed.dataDir.trim().length === 0) {
    throw new Error(`存储指针文件损坏，缺少合法 dataDir 字段：${pointerFilePath}`);
  }
  return {
    dataDir: path.resolve(parsed.dataDir.trim()),
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
  };
}

/** 原子写入 storage-pointer.json（先写 .tmp 再 renameSync，防止断电写半截） */
export function writeStoragePointerAtomic(
  pointerFilePath: string,
  dataDir: string,
): StoragePointerRecord {
  const resolvedPointer = path.resolve(pointerFilePath);
  const resolvedDataDir = path.resolve(dataDir);
  const record: StoragePointerRecord = {
    dataDir: resolvedDataDir,
    updatedAt: new Date().toISOString(),
  };

  fs.mkdirSync(path.dirname(resolvedPointer), { recursive: true });
  const tmpPath = `${resolvedPointer}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  fs.renameSync(tmpPath, resolvedPointer);
  return record;
}

/** 按优先级解析当前活跃数据目录：CUTDESK_DATA_DIR 环境变量 > 指针文件 > userData/data */
export function resolveActiveDataDir(options: ResolveActiveDataDirOptions): string {
  const env = options.env ?? process.env;
  const envDir = env['CUTDESK_DATA_DIR']?.trim();
  if (envDir) {
    return path.resolve(envDir);
  }

  const pointerPath = options.pointerFilePath ?? resolvePointerFilePath(options.userDataDir);
  const pointer = readStoragePointer(pointerPath);
  if (pointer) {
    return pointer.dataDir;
  }

  return path.resolve(path.join(options.userDataDir, 'data'));
}

/** 判断迁移时是否应排除运行期临时锁文件（锁文件重启后由新进程重建） */
export function shouldExcludeFromMigration(fileName: string): boolean {
  if (fileName === 'server.runtime.json') return true;
  const lower = fileName.toLowerCase();
  return (
    lower.endsWith('.db-wal') ||
    lower.endsWith('.db-shm') ||
    lower.endsWith('.sqlite-wal') ||
    lower.endsWith('.sqlite-shm')
  );
}

/** 流式计算单文件 SHA256，避免大视频素材撑爆主进程内存 */
export function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => {
      hash.update(chunk);
    });
    stream.on('error', (err) => {
      reject(err);
    });
    stream.on('end', () => {
      resolve(hash.digest('hex'));
    });
  });
}

/** 将路径的已存在前缀解析为 realpath，消除 macOS /var -> /private/var 等符号链接差异 */
function canonicalizePath(targetPath: string): string {
  const absolute = path.resolve(targetPath);
  const trailingSegments: string[] = [];
  let cursor = absolute;

  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    trailingSegments.unshift(path.basename(cursor));
    cursor = parent;
  }

  const realBase = fs.existsSync(cursor) ? fs.realpathSync(cursor) : cursor;
  return trailingSegments.length > 0 ? path.join(realBase, ...trailingSegments) : realBase;
}

/** 判断 child 是否严格位于 parent 目录内部 */
function isStrictSubPath(parentPath: string, childPath: string): boolean {
  const rel = path.relative(parentPath, childPath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** 校验源目录与目标目录路径关系及目标冲突状态，非法或非空直接 Fail-Fast */
function validateMigrationPaths(sourceDir: string, targetDir: string): void {
  const canonicalSource = canonicalizePath(sourceDir);
  const canonicalTarget = canonicalizePath(targetDir);

  if (canonicalSource === canonicalTarget) {
    throw new Error('目标目录与当前数据目录相同，无需执行迁移。');
  }
  if (isStrictSubPath(canonicalSource, canonicalTarget)) {
    throw new Error('禁止迁移到当前数据目录的子目录内，避免递归复制死循环。');
  }
  if (isStrictSubPath(canonicalTarget, canonicalSource)) {
    throw new Error('禁止将当前数据目录迁移到其父目录，避免目录覆盖冲突。');
  }

  if (fs.existsSync(targetDir)) {
    const stat = fs.statSync(targetDir);
    if (!stat.isDirectory()) {
      throw new Error(`目标路径已存在且不是目录，拒绝覆盖：${targetDir}`);
    }
    const ignorableMetaFiles = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);
    const meaningfulEntries = fs
      .readdirSync(targetDir)
      .filter((name) => !ignorableMetaFiles.has(name));
    if (meaningfulEntries.length > 0) {
      const hasDb = meaningfulEntries.includes('cutdesk.db');
      const hint = hasDb
        ? '目标目录已存在 cutdesk.db 数据库文件'
        : `目标目录非空（已包含 ${meaningfulEntries.length} 项文件/目录）`;
      throw new Error(`${hint}，为保护已有数据已拒绝覆盖，请选择空目录。`);
    }
  }
}

interface CopyPlanEntry {
  relPath: string;
  srcFile: string;
  dstFile: string;
  size: number;
}

/** 递归扫描源目录生成待复制文件清单与排除列表 */
function collectCopyPlan(
  sourceRoot: string,
  targetRoot: string,
  currentRel: string,
  files: CopyPlanEntry[],
  skippedFiles: string[],
  emptyDirs: string[],
): void {
  const currentSrc = currentRel ? path.join(sourceRoot, currentRel) : sourceRoot;
  const entries = fs.readdirSync(currentSrc, { withFileTypes: true });

  if (entries.length === 0 && currentRel) {
    emptyDirs.push(currentRel);
    return;
  }

  for (const entry of entries) {
    const relPath = currentRel ? path.join(currentRel, entry.name) : entry.name;
    if (entry.isDirectory()) {
      collectCopyPlan(sourceRoot, targetRoot, relPath, files, skippedFiles, emptyDirs);
      continue;
    }
    if (shouldExcludeFromMigration(entry.name)) {
      skippedFiles.push(relPath);
      continue;
    }
    if (!entry.isFile()) continue;

    const srcFile = path.join(sourceRoot, relPath);
    const dstFile = path.join(targetRoot, relPath);
    const stat = fs.statSync(srcFile);
    files.push({ relPath, srcFile, dstFile, size: stat.size });
  }
}

/** 回滚本次迁移在新目标目录写入的文件与新建目录 */
function rollbackCopiedTarget(
  targetDir: string,
  targetExistedBefore: boolean,
  copiedDstFiles: string[],
): void {
  for (const dstFile of copiedDstFiles) {
    if (fs.existsSync(dstFile)) {
      fs.rmSync(dstFile, { force: true });
    }
  }
  if (!targetExistedBefore) {
    fs.rmSync(targetDir, { recursive: true, force: true });
    return;
  }
  if (fs.existsSync(targetDir)) {
    for (const entry of fs.readdirSync(targetDir)) {
      fs.rmSync(path.join(targetDir, entry), { recursive: true, force: true });
    }
  }
}

/**
 * 跨磁盘无损存储迁移引擎：
 * 1. 路径防死循环与目标冲突 Fail-Fast 校验；
 * 2. 触发 beforeCopy（停止服务并完成 SQLite WAL TRUNCATE）；
 * 3. 递归复制（排除 runtime 锁与 WAL/SHM 临时文件）并逐文件比对 SHA256；
 * 4. 原子更新 storage-pointer.json；
 * 5. 触发 afterSwitch 重启服务，若切换失败自动将指针回滚至旧目录。
 */
export async function migrateDataDirectory(
  params: MigrateDataDirectoryParams,
): Promise<MigrateDataDirectoryResult> {
  const sourceDir = path.resolve(params.sourceDir);
  const targetDir = path.resolve(params.targetDir);
  const pointerFilePath = path.resolve(params.pointerFilePath);

  validateMigrationPaths(sourceDir, targetDir);

  const previousPointer = readStoragePointer(pointerFilePath);
  const targetExistedBefore = fs.existsSync(targetDir);

  await params.beforeCopy?.();

  const files: CopyPlanEntry[] = [];
  const skippedFiles: string[] = [];
  const emptyDirs: string[] = [];
  if (fs.existsSync(sourceDir)) {
    collectCopyPlan(sourceDir, targetDir, '', files, skippedFiles, emptyDirs);
  }

  fs.mkdirSync(targetDir, { recursive: true });
  const copiedDstFiles: string[] = [];
  let copiedBytes = 0;

  try {
    for (const relDir of emptyDirs) {
      fs.mkdirSync(path.join(targetDir, relDir), { recursive: true });
    }

    for (const item of files) {
      fs.mkdirSync(path.dirname(item.dstFile), { recursive: true });
      await fs.promises.copyFile(item.srcFile, item.dstFile);
      copiedDstFiles.push(item.dstFile);

      const [srcHash, dstHash] = await Promise.all([
        computeFileSha256(item.srcFile),
        computeFileSha256(item.dstFile),
      ]);
      if (srcHash !== dstHash) {
        throw new Error(`文件完整性校验失败（SHA256 不一致）：${item.relPath}`);
      }
      copiedBytes += item.size;
    }
  } catch (err) {
    rollbackCopiedTarget(targetDir, targetExistedBefore, copiedDstFiles);
    throw err;
  }

  const pointerRecord = writeStoragePointerAtomic(pointerFilePath, targetDir);

  if (params.afterSwitch) {
    try {
      await params.afterSwitch(targetDir);
    } catch (switchErr) {
      // 切盘重启失败时必须立刻恢复指针回旧目录，确保重启后数据不丢失
      const rollbackDir = previousPointer ? previousPointer.dataDir : sourceDir;
      writeStoragePointerAtomic(pointerFilePath, rollbackDir);
      throw switchErr;
    }
  }

  return {
    sourceDir,
    targetDir,
    copiedFiles: files.length,
    copiedBytes,
    skippedFiles,
    pointerFilePath,
    updatedAt: pointerRecord.updatedAt,
  };
}
