import fs from 'node:fs';
import path from 'node:path';

export class PathTraversalError extends Error {
  readonly code = 'PATH_TRAVERSAL_BLOCKED' as const;

  constructor(message: string) {
    super(message);
    this.name = 'PathTraversalError';
  }
}

/** 安全执行 lstat（不跟随符号链接），仅当路径不存在（ENOENT/ENOTDIR）时返回 null */
function lstatIfExists(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return null;
    }
    throw err;
  }
}

/**
 * 本地文件读写安全路径解析器（基于 lstat + realpath 校验前缀，彻底封死 ../、符号链接与悬空软链越权）。
 * 若目标文件尚未创建，则向上查找最近已存在祖先节点进行校验。
 */
export function resolveSafePath(rootDir: string, relativePath: string): string {
  if (!relativePath || relativePath.includes('\0')) {
    throw new PathTraversalError('文件路径非法或包含空字节。');
  }
  if (path.isAbsolute(relativePath)) {
    throw new PathTraversalError('禁止直接传入宿主机绝对路径。');
  }

  fs.mkdirSync(rootDir, { recursive: true });
  const realRoot = fs.realpathSync(rootDir);
  const candidate = path.resolve(realRoot, relativePath);

  // 初步词法前缀校验
  const lexicalRel = path.relative(realRoot, candidate);
  if (lexicalRel.startsWith('..') || path.isAbsolute(lexicalRel)) {
    throw new PathTraversalError('检测到目录穿越企图，已拒绝访问。');
  }

  // 基于 lstat 向上查找最近已存在节点，避免 fs.existsSync 漏判悬空符号链接（dangling symlink）
  let cursor = candidate;
  const pendingSegments: string[] = [];
  let existingStat = lstatIfExists(cursor);
  while (existingStat === null) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      throw new PathTraversalError('无法定位安全的根目录祖先路径。');
    }
    pendingSegments.unshift(path.basename(cursor));
    cursor = parent;
    existingStat = lstatIfExists(cursor);
  }

  if (existingStat.isSymbolicLink() && !fs.existsSync(cursor)) {
    throw new PathTraversalError('检测到指向未知目标的悬空符号链接，已拒绝访问。');
  }

  const realExisting = fs.realpathSync(cursor);
  const finalResolved = path.join(realExisting, ...pendingSegments);
  const realRel = path.relative(realRoot, finalResolved);

  if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
    throw new PathTraversalError('符号链接越出受控数据目录，已拒绝访问。');
  }

  return finalResolved;
}
