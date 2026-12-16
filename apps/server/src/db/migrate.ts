import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import type { DatabaseHandle } from './client.js';

/** 默认 Drizzle SQL 迁移目录（兼容 src/ 开发态、dist/ 构建态与 Electron app.asar.unpacked 打包态） */
export function getDefaultMigrationsDir(): string {
  const fromMeta = fileURLToPath(new URL('./migrations', import.meta.url));
  const unpacked = fromMeta.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
  if (unpacked !== fromMeta && fs.existsSync(unpacked)) return unpacked;
  if (fs.existsSync(fromMeta)) return fromMeta;
  // dist/db/migrate.js 回退读取同包源码目录中的 SQL 迁移脚本
  return fileURLToPath(new URL('../../src/db/migrations', import.meta.url));
}

export interface MigrationRunResult {
  appliedPending: boolean;
  backupFilePath: string | null;
}

/** 读取 journal.json 计算当前待执行迁移数量，缺失迁移清单直接 Fail-Fast 报错 */
function hasPendingMigrations(handle: DatabaseHandle, migrationsFolder: string): boolean {
  const journalPath = path.join(migrationsFolder, 'meta', '_journal.json');
  if (!fs.existsSync(journalPath)) {
    throw new Error(`数据库迁移清单缺失：未找到 ${journalPath}，拒绝跳过自动建表。`);
  }

  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as {
    entries?: Array<{ when: number }>;
  };
  const entries = journal.entries ?? [];
  if (entries.length === 0) return false;

  const tableExists = handle.sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'")
    .get();
  if (!tableExists) return true;

  const latest = handle.sqlite
    .prepare('SELECT MAX(created_at) AS max_created FROM __drizzle_migrations')
    .get() as { max_created: number | null } | undefined;

  const latestApplied = latest?.max_created ?? 0;
  return entries.some((entry) => entry.when > latestApplied);
}

/** 启动自动迁移：检测到待执行迁移且存在旧数据库文件时，先 checkpoint 并备份至 backups/*.bak */
export function runAutoMigrations(
  handle: DatabaseHandle,
  options: { dataDir: string; dbPath: string; migrationsFolder?: string },
): MigrationRunResult {
  const migrationsFolder = options.migrationsFolder ?? getDefaultMigrationsDir();
  const pending = hasPendingMigrations(handle, migrationsFolder);
  if (!pending) {
    return { appliedPending: false, backupFilePath: null };
  }

  let backupFilePath: string | null = null;
  if (
    options.dbPath !== ':memory:' &&
    fs.existsSync(options.dbPath) &&
    fs.statSync(options.dbPath).size > 0
  ) {
    // 备份前先做 WAL checkpoint 确保主库单文件一致完整
    handle.sqlite.pragma('wal_checkpoint(TRUNCATE)');
    const backupsDir = path.join(options.dataDir, 'backups');
    fs.mkdirSync(backupsDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    backupFilePath = path.join(backupsDir, `cutdesk.${stamp}.db.bak`);
    fs.copyFileSync(options.dbPath, backupFilePath);
  }

  migrate(handle.db, { migrationsFolder });
  const fkViolations = handle.sqlite.pragma('foreign_key_check') as unknown[];
  if (fkViolations.length > 0) {
    throw new Error(`数据库迁移后检测到 ${fkViolations.length} 条外键完整性违规，请检查备份文件并修复。`);
  }
  return { appliedPending: true, backupFilePath };
}
