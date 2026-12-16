import fs from 'node:fs';
import path from 'node:path';
import type { IdPrefix } from '@cutdesk/shared';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { ulid } from 'ulid';
import * as schema from './schema/index.js';

export type CutDeskDb = BetterSQLite3Database<typeof schema>;

export interface DatabaseHandle {
  sqlite: Database.Database;
  db: CutDeskDb;
  close: () => void;
}

/** 生成全站统一的语义前缀有序 ULID */
export function createEntityId(prefix: IdPrefix): string {
  return `${prefix}_${ulid()}`;
}

/** 打开高性能 SQLite WAL + 256MB mmap 连接（严格遵循 ARCHITECTURE.md §6 参数） */
export function openDatabase(dbPath: string): DatabaseHandle {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const sqlite = new Database(dbPath);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('synchronous = NORMAL');
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('temp_store = MEMORY');
  sqlite.pragma('cache_size = -64000'); // 64MB 页缓存
  sqlite.pragma('mmap_size = 268435456'); // 256MB 内存映射
  sqlite.pragma('busy_timeout = 5000');

  const db = drizzle(sqlite, { schema });
  return {
    sqlite,
    db,
    close: () => sqlite.close(),
  };
}
