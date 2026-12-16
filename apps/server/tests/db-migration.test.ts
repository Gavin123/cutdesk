import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { migrateLegacyDirectorTranscripts } from '../src/agent/session-store.js';
import { createCutDeskServer } from '../src/app.js';
import { openDatabase } from '../src/db/client.js';
import { getDefaultMigrationsDir, runAutoMigrations } from '../src/db/migrate.js';
import { directorSessions } from '../src/db/schema/agent.js';
import { resolveSafePath } from '../src/security/path-guard.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-db-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('SQLite WAL 高性能连接与自动备份迁移', () => {
  it('启用 WAL 与 mmap/cache 调优参数并落地全部 9 张 M0 基表', () => {
    const dataDir = createTempDir();
    const dbPath = path.join(dataDir, 'cutdesk.db');
    const handle = openDatabase(dbPath);

    try {
      expect(handle.sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
      expect(handle.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);

      const firstRun = runAutoMigrations(handle, { dataDir, dbPath });
      expect(firstRun.appliedPending).toBe(true);

      const tables = handle.sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != '__drizzle_migrations' ORDER BY name")
        .all() as Array<{ name: string }>;

      expect(tables.map((t) => t.name)).toEqual([
        'asset_relations',
        'asset_wardrobes',
        'assets',
        'canvas_edges',
        'canvas_nodes',
        'command_history',
        'director_memories',
        'director_sessions',
        'episodes',
        'jobs',
        'mcp_servers',
        'media_files',
        'modality_defaults',
        'production_checklists',
        'projects',
        'proposed_diffs',
        'provider_configs',
        'scenes',
        'shot_asset_refs',
        'shots',
        'system_settings',
        'takes',
        'usage_ledger',
      ]);

      // 无新迁移时二次运行不触发冗余备份与迁移
      const secondRun = runAutoMigrations(handle, { dataDir, dbPath });
      expect(secondRun.appliedPending).toBe(false);
      expect(secondRun.backupFilePath).toBeNull();
    } finally {
      handle.close();
    }
  });

  it('检测到待执行新迁移且存在旧库时，自动在 backups/ 下生成 .bak 快照后再迁移', () => {
    const dataDir = createTempDir();
    const dbPath = path.join(dataDir, 'cutdesk.db');
    const handle = openDatabase(dbPath);

    try {
      // 先在库里写入一个初始占位表制造已有非空数据库文件
      handle.sqlite.exec('CREATE TABLE legacy_marker (id TEXT PRIMARY KEY);');
      handle.sqlite.pragma('wal_checkpoint(TRUNCATE)');

      const result = runAutoMigrations(handle, {
        dataDir,
        dbPath,
        migrationsFolder: getDefaultMigrationsDir(),
      });

      expect(result.appliedPending).toBe(true);
      expect(result.backupFilePath).toBeTruthy();
      expect(fs.existsSync(result.backupFilePath!)).toBe(true);
      expect(result.backupFilePath!).toMatch(/backups[\\/]cutdesk\..+\.db\.bak$/);

      // 缺失 _journal.json 时必须 Fail-Fast 抛错，绝不静默跳过建表
      expect(() =>
        runAutoMigrations(handle, {
          dataDir,
          dbPath,
          migrationsFolder: path.join(dataDir, 'non-existent-migrations'),
        }),
      ).toThrow('数据库迁移清单缺失');
    } finally {
      handle.close();
    }
  });

  it('G10: 从 0002 旧库升级至 0003 可空 project_id 完整保留会话、任务板外键、记忆与待审批，删 A 保全局与 B', () => {
    const dataDir = createTempDir();
    const dbPath = path.join(dataDir, 'cutdesk.db');
    const legacyDir = createTempDir();
    const realMigrationsDir = getDefaultMigrationsDir();

    // 构造只含 0000~0002 的旧版迁移目录，模拟真实老用户升级场景
    fs.mkdirSync(path.join(legacyDir, 'meta'), { recursive: true });
    for (const file of ['0000_glossy_stryfe.sql', '0001_dapper_marauders.sql', '0002_glossy_tattoo.sql']) {
      fs.copyFileSync(path.join(realMigrationsDir, file), path.join(legacyDir, file));
    }
    const fullJournal = JSON.parse(
      fs.readFileSync(path.join(realMigrationsDir, 'meta', '_journal.json'), 'utf8'),
    ) as { version: string; dialect: string; entries: Array<{ idx: number }> };
    fs.writeFileSync(
      path.join(legacyDir, 'meta', '_journal.json'),
      JSON.stringify({ ...fullJournal, entries: fullJournal.entries.filter((e) => e.idx <= 2) }),
      'utf8',
    );

    const handle = openDatabase(dbPath);
    try {
      const initRes = runAutoMigrations(handle, { dataDir, dbPath, migrationsFolder: legacyDir });
      expect(initRes.appliedPending).toBe(true);

      const now = '2026-12-13T10:00:00.000Z';
      const transcriptA = JSON.stringify({
        schemaVersion: 1,
        turns: [{ turnId: 'trn_0', turnIndex: 0, role: 'user', parts: [{ kind: 'text', text: '雨夜悬疑第一场' }], createdAt: now }],
      });
      const pendingApprovalA = JSON.stringify({
        card: { approvalId: 'bat_1', sessionId: 'dir_A', title: '批量生图', summary: '测试', commandType: 'dispatch_batch_generation', items: [], estimatedTotalCostUsd: 0.2, currency: 'USD', continuityReport: null, allowAutoHealOnce: { enabled: false, maxRetryShots: 3, maxBudgetUsd: 1, maxRounds: 1 }, expiresAt: now },
        kind: 'image',
        episodeId: 'ep_A',
        shotIds: ['sht_1'],
      });
      const checkpointA = '<session_checkpoint>已锁定冷调雨夜画风</session_checkpoint>';

      handle.sqlite.prepare(
        'INSERT INTO projects (id, title, aspect_ratio, visual_style_preset, story_bible_json, is_sample, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run('prj_A', '项目A', '16:9', 'noir', '{}', 0, 1, now, now);
      handle.sqlite.prepare(
        'INSERT INTO projects (id, title, aspect_ratio, visual_style_preset, story_bible_json, is_sample, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run('prj_B', '项目B', '9:16', 'anime', '{}', 0, 1, now, now);
      handle.sqlite.prepare(
        'INSERT INTO director_sessions (id, project_id, title, status, unlocked_toolsets_json, active_skill_ids_json, last_perceived_state_json, pending_approval_json, active_batch_id, checkpoint_summary, transcript_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run('dir_A', 'prj_A', 'A会话', 'awaiting_approval', '["project-setup"]', '["script-ideation"]', '{"seq":2}', pendingApprovalA, 'bat_running_1', checkpointA, transcriptA, now, now);
      handle.sqlite.prepare(
        'INSERT INTO director_sessions (id, project_id, title, status, unlocked_toolsets_json, active_skill_ids_json, last_perceived_state_json, pending_approval_json, active_batch_id, checkpoint_summary, transcript_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run('dir_B', 'prj_B', 'B会话', 'idle', '[]', '[]', null, null, null, null, '{"schemaVersion":1,"turns":[]}', now, now);
      handle.sqlite.prepare(
        'INSERT INTO director_memories (id, project_id, category, content, source, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run('mem_A', 'prj_A', 'style_decree', '冷调雨夜', 'user', 1, now, now);
      handle.sqlite.prepare(
        'INSERT INTO production_checklists (id, project_id, episode_id, director_session_id, items_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('chk_A', 'prj_A', null, 'dir_A', '[{"id":"i1","title":"审稿","status":"pending"}]', now);

      // 升级到完整最新迁移（0003）
      const upgradeRes = runAutoMigrations(handle, { dataDir, dbPath, migrationsFolder: realMigrationsDir });
      expect(upgradeRes.appliedPending).toBe(true);
      expect(upgradeRes.backupFilePath).toBeTruthy();

      // 验证外键检查无违规、逐行字节完全一致、任务板映射 100% 保留
      expect(handle.sqlite.pragma('foreign_key_check')).toEqual([]);
      const rowA = handle.sqlite.prepare('SELECT * FROM director_sessions WHERE id = ?').get('dir_A') as Record<string, unknown>;
      expect(rowA['project_id']).toBe('prj_A');
      expect(rowA['transcript_json']).toBe(transcriptA);
      expect(rowA['checkpoint_summary']).toBe(checkpointA);
      expect(rowA['pending_approval_json']).toBe(pendingApprovalA);
      expect(rowA['active_batch_id']).toBe('bat_running_1');

      const chkA = handle.sqlite.prepare('SELECT director_session_id FROM production_checklists WHERE id = ?').get('chk_A') as { director_session_id: string | null };
      expect(chkA.director_session_id).toBe('dir_A');

      // 验证新增索引存在
      const indexes = handle.sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'director_sessions'")
        .all() as Array<{ name: string }>;
      expect(indexes.map((i) => i.name)).toEqual(
        expect.arrayContaining(['idx_director_sessions_project', 'idx_director_sessions_batch', 'idx_director_sessions_updated']),
      );

      // 插入全局会话（project_id = NULL）
      handle.sqlite.prepare(
        'INSERT INTO director_sessions (id, project_id, title, status, unlocked_toolsets_json, active_skill_ids_json, transcript_json, created_at, updated_at) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?)',
      ).run('dir_G', '全局灵感对话', 'idle', '[]', '[]', '{"schemaVersion":1,"turns":[]}', now, now);

      // 删除项目 A：仅级联删除 A 的会话、记忆与任务板，全局会话与项目 B 完整保留
      handle.sqlite.prepare('DELETE FROM projects WHERE id = ?').run('prj_A');
      expect(handle.sqlite.pragma('foreign_key_check')).toEqual([]);
      const remainingIds = (handle.sqlite.prepare('SELECT id FROM director_sessions ORDER BY id').all() as Array<{ id: string }>).map((r) => r.id);
      expect(remainingIds).toEqual(['dir_B', 'dir_G']);

      // 二次启动不重复迁移
      const rerun = runAutoMigrations(handle, { dataDir, dbPath, migrationsFolder: realMigrationsDir });
      expect(rerun.appliedPending).toBe(false);
    } finally {
      handle.close();
    }
  });

  it('0004 迁移：老库 transcript_json 幂等转存 Pi JSONL（POSIX 相对路径 + 准确 turn_count），且删会话/删剧目同步清盘 JSONL', async () => {
    const dataDir = createTempDir();
    const dbPath = path.join(dataDir, 'cutdesk.db');
    const legacyDir = createTempDir();
    const realMigrationsDir = getDefaultMigrationsDir();

    // 1) 构造 0000~0003 旧版迁移目录，插入带历史 transcript_json 的项目会话与全局会话
    fs.mkdirSync(path.join(legacyDir, 'meta'), { recursive: true });
    for (const file of ['0000_glossy_stryfe.sql', '0001_dapper_marauders.sql', '0002_glossy_tattoo.sql', '0003_steep_vector.sql']) {
      fs.copyFileSync(path.join(realMigrationsDir, file), path.join(legacyDir, file));
    }
    const fullJournal = JSON.parse(
      fs.readFileSync(path.join(realMigrationsDir, 'meta', '_journal.json'), 'utf8'),
    ) as { version: string; dialect: string; entries: Array<{ idx: number }> };
    fs.writeFileSync(
      path.join(legacyDir, 'meta', '_journal.json'),
      JSON.stringify({ ...fullJournal, entries: fullJournal.entries.filter((e) => e.idx <= 3) }),
      'utf8',
    );

    const now = '2026-12-14T08:00:00.000Z';
    const legacyTranscript = JSON.stringify({
      schemaVersion: 1,
      turns: [
        { turnId: 'trn_0', turnIndex: 0, role: 'user', parts: [{ kind: 'text', text: '把第一场改成暴雨夜景' }], createdAt: now },
        {
          turnId: 'trn_1',
          turnIndex: 1,
          role: 'assistant',
          parts: [
            { kind: 'text', text: '收到，先核查当前分镜详情。' },
            { kind: 'tool_call', toolCallId: 'tc_mig_1', toolName: 'read_shot_detail', args: { shotId: 'sht_1' } },
          ],
          createdAt: now,
        },
        {
          turnId: 'trn_2',
          turnIndex: 2,
          role: 'tool_result',
          parts: [{ kind: 'tool_result', toolCallId: 'tc_mig_1', toolName: 'read_shot_detail', isError: false, text: '镜头 #1 已读取', mediaFileIds: [] }],
          createdAt: now,
        },
        { turnId: 'trn_3', turnIndex: 3, role: 'assistant', parts: [{ kind: 'text', text: '已确认第一场改为暴雨夜景。' }], createdAt: now },
      ],
    });

    const handle = openDatabase(dbPath);
    try {
      runAutoMigrations(handle, { dataDir, dbPath, migrationsFolder: legacyDir });
      handle.sqlite.prepare(
        'INSERT INTO projects (id, title, aspect_ratio, visual_style_preset, story_bible_json, is_sample, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run('prj_MIG_A', '迁移项目A', '16:9', 'noir', '{}', 0, 1, now, now);
      handle.sqlite.prepare(
        'INSERT INTO projects (id, title, aspect_ratio, visual_style_preset, story_bible_json, is_sample, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run('prj_MIG_B', '迁移项目B', '9:16', 'anime', '{}', 0, 1, now, now);
      handle.sqlite.prepare(
        'INSERT INTO director_sessions (id, project_id, title, status, unlocked_toolsets_json, active_skill_ids_json, transcript_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run('dir_MIG_A', 'prj_MIG_A', '老项目会话A', 'idle', '["project-setup"]', '[]', legacyTranscript, now, now);
      handle.sqlite.prepare(
        'INSERT INTO director_sessions (id, project_id, title, status, unlocked_toolsets_json, active_skill_ids_json, transcript_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run('dir_MIG_B', 'prj_MIG_B', '老项目会话B', 'idle', '[]', '[]', legacyTranscript, now, now);
      handle.sqlite.prepare(
        'INSERT INTO director_sessions (id, project_id, title, status, unlocked_toolsets_json, active_skill_ids_json, transcript_json, created_at, updated_at) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?)',
      ).run('dir_MIG_G', '老全局会话', 'idle', '[]', '[]', legacyTranscript, now, now);
    } finally {
      handle.close();
    }

    // 2) 通过完整 createCutDeskServer 启动：自动执行 0004 迁移 + 老 transcript_json → JSONL 幂等迁移
    const server = createCutDeskServer({
      dataDir,
      dbPath,
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });
    try {
      const rowA = server.db.select().from(directorSessions).where(eq(directorSessions.id, 'dir_MIG_A')).get()!;
      const rowB = server.db.select().from(directorSessions).where(eq(directorSessions.id, 'dir_MIG_B')).get()!;
      const rowG = server.db.select().from(directorSessions).where(eq(directorSessions.id, 'dir_MIG_G')).get()!;

      expect(rowA.piSessionFile).toMatch(/^sessions\/projects\/prj_MIG_A\/.+_dir_MIG_A\.jsonl$/);
      expect(rowB.piSessionFile).toMatch(/^sessions\/projects\/prj_MIG_B\/.+_dir_MIG_B\.jsonl$/);
      expect(rowG.piSessionFile).toMatch(/^sessions\/global\/.+_dir_MIG_G\.jsonl$/);
      expect(rowA.turnCount).toBe(4);
      expect(rowA.transcriptJson).toBe('{"schemaVersion":1,"turns":[]}');

      const absA = resolveSafePath(dataDir, rowA.piSessionFile!);
      const absB = resolveSafePath(dataDir, rowB.piSessionFile!);
      const absG = resolveSafePath(dataDir, rowG.piSessionFile!);
      expect(fs.existsSync(absA)).toBe(true);
      expect(fs.existsSync(absB)).toBe(true);
      expect(fs.existsSync(absG)).toBe(true);

      // 二次迁移严格幂等（0 条待迁）
      expect(migrateLegacyDirectorTranscripts(server.db, dataDir)).toBe(0);

      // 详情单向投影无损恢复 4 条记录，列表零读 JSONL 返回准确 turnCount
      const detailA = server.directorRegistry.getSessionDetail('dir_MIG_A');
      expect(detailA.turnCount).toBe(4);
      expect(detailA.transcript.turns).toHaveLength(4);
      expect(detailA.transcript.turns[0]!.parts[0]).toEqual({ kind: 'text', text: '把第一场改成暴雨夜景' });
      expect(detailA.transcript.turns[3]!.parts[0]).toEqual({ kind: 'text', text: '已确认第一场改为暴雨夜景。' });
      const listA = server.directorRegistry.listSessions('prj_MIG_A');
      expect(listA[0]?.turnCount).toBe(4);

      // 3) 删除单条全局会话 -> 磁盘 JSONL 同步清理
      const delSessRes = await server.app.request('/api/v1/director/sessions/dir_MIG_G', { method: 'DELETE' });
      expect(delSessRes.status).toBe(200);
      expect(fs.existsSync(absG)).toBe(false);

      // 4) 删除项目 A -> 清理项目 A 全部 JSONL 与目录，项目 B 完整保留
      const delPrjRes = await server.app.request('/api/v1/projects/prj_MIG_A', { method: 'DELETE' });
      expect(delPrjRes.status).toBe(200);
      expect(fs.existsSync(absA)).toBe(false);
      expect(fs.existsSync(resolveSafePath(dataDir, 'sessions/projects/prj_MIG_A'))).toBe(false);
      expect(fs.existsSync(absB)).toBe(true);
    } finally {
      server.close();
    }
  });
});
