import fs from 'node:fs';
import path from 'node:path';
import { ProviderError, type ProviderRuntimeConfig, type SafeHttpClientPort } from '@cutdesk/providers';
import {
  CanonicalTranscriptEnvelopeSchema,
  ID_PREFIXES,
  type BatchApprovalCard,
  type CanonicalTurnRecord,
  type DirectorAttachmentRef,
  type DirectorScope,
  type DirectorSessionDetail,
  type DirectorSessionStatus,
  type DirectorSessionSummary,
} from '@cutdesk/shared';
import { desc, eq, isNull } from 'drizzle-orm';
import { createEntityId, type CutDeskDb } from '../db/client.js';
import { directorSessions } from '../db/schema/agent.js';
import { modalityDefaults, projects, providerConfigs } from '../db/schema/foundation.js';
import { toRuntimeProviderConfig } from '../routes/provider-mapper.js';
import { resolveSafePath } from '../security/path-guard.js';
import {
  createDirectorLiveRuntime,
  createSessionJsonlFile,
  migrateLegacyEnvelopeToJsonl,
  projectSessionFileToCanonical,
  resolveEffectiveReasoningEffort,
  type DirectorRuntimeHandle,
  type ReasoningEffortLevel,
  type SubscriptionPiBridge,
} from './pi-adapter/index.js';

export interface PendingApprovalMeta {
  card: BatchApprovalCard;
  kind: 'video' | 'image' | 'tts';
  episodeId: string;
  shotIds: string[];
}

export type CreateSessionInput =
  | { scope: 'global'; projectId: null; title?: string }
  | { scope: 'project'; projectId: string; title?: string };

export type DirectorRuntimeFactoryOverride = (params: {
  sessionId: string;
  projectId: string | null;
  config: ProviderRuntimeConfig | null;
  modelId: string | null;
  reasoningEffort?: ReasoningEffortLevel;
}) => DirectorRuntimeHandle;

const EMPTY_LEGACY_TRANSCRIPT_JSON = '{"schemaVersion":1,"turns":[]}';

export function parseSessionJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** 计算全局或项目会话 JSONL 目录（受 resolveSafePath 保护） */
export function resolveSessionDir(dataDir: string, projectId: string | null): string {
  return resolveSafePath(dataDir, projectId ? `sessions/projects/${projectId}` : 'sessions/global');
}

/** 计算与宿主 ~/.pi/agent 彻底隔离的 Pi agentDir */
export function resolveIsolatedPiAgentDir(dataDir: string): string {
  return resolveSafePath(dataDir, 'pi-agent-isolated');
}

/** 将 JSONL 绝对路径规范化为 POSIX 相对路径（对齐 realpath 兼容 macOS /var 软链与跨盘 dataDir 迁移） */
export function toPosixRelSessionPath(dataDir: string, absPath: string): string {
  fs.mkdirSync(dataDir, { recursive: true });
  const realRoot = fs.realpathSync(dataDir);
  let cursor = path.resolve(absPath);
  const tail: string[] = [];
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(path.basename(cursor));
    cursor = parent;
  }
  const realTarget = fs.existsSync(cursor) ? path.join(fs.realpathSync(cursor), ...tail) : path.resolve(absPath);
  const rel = path.relative(realRoot, realTarget).split(path.sep).join('/');
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new ProviderError('VALIDATION_ERROR', `会话文件路径越出数据目录边界："${rel}"。`);
  }
  resolveSafePath(dataDir, rel);
  return rel;
}

/** 将 SQLite 中保存的 POSIX 相对路径解析为安全绝对路径 */
export function resolveSessionAbsPath(dataDir: string, relPath: string): string {
  return resolveSafePath(dataDir, relPath);
}

/** 删除单个会话对应的磁盘 JSONL 文件（不存在时静默跳过） */
export function deleteSessionJsonlFile(dataDir: string, piSessionFile: string | null | undefined): void {
  if (!piSessionFile) return;
  fs.rmSync(resolveSessionAbsPath(dataDir, piSessionFile), { force: true });
}

/** 删除整座剧目对应的磁盘 sessions/projects/<projectId> 目录 */
export function deleteProjectSessionsDir(dataDir: string, projectId: string): void {
  fs.rmSync(resolveSessionDir(dataDir, projectId), { recursive: true, force: true });
}

/** 幂等确保单条旧库会话已迁移到 Pi JSONL 并写回 pi_session_file / turn_count */
export function ensureSessionMigrated(
  db: CutDeskDb,
  dataDir: string,
  row: typeof directorSessions.$inferSelect,
): typeof directorSessions.$inferSelect {
  if (row.piSessionFile) return row;

  const envelope = CanonicalTranscriptEnvelopeSchema.parse(
    parseSessionJson(row.transcriptJson, { schemaVersion: 1, turns: [] }),
  );
  const sessionDir = resolveSessionDir(dataDir, row.projectId);
  const migrated =
    envelope.turns.length > 0
      ? migrateLegacyEnvelopeToJsonl({ cwd: dataDir, sessionDir, sessionId: row.id, envelope })
      : { ...createSessionJsonlFile({ cwd: dataDir, sessionDir, sessionId: row.id }), turnCount: 0 };
  const relPath = toPosixRelSessionPath(dataDir, migrated.sessionFileAbs);
  db.update(directorSessions)
    .set({ piSessionFile: relPath, turnCount: migrated.turnCount, transcriptJson: EMPTY_LEGACY_TRANSCRIPT_JSON })
    .where(eq(directorSessions.id, row.id))
    .run();

  return { ...row, piSessionFile: relPath, turnCount: migrated.turnCount, transcriptJson: EMPTY_LEGACY_TRANSCRIPT_JSON };
}

/** 启动一次性幂等迁移：将所有 pi_session_file IS NULL 的老库会话历史转存至 JSONL */
export function migrateLegacyDirectorTranscripts(db: CutDeskDb, dataDir: string): number {
  const legacyRows = db.select().from(directorSessions).where(isNull(directorSessions.piSessionFile)).all();
  for (const row of legacyRows) ensureSessionMigrated(db, dataDir, row);
  return legacyRows.length;
}

/** 将 SQLite 会话索引行映射为摘要契约（O(1) 零读 JSONL，直接消费 turn_count） */
export function mapSessionRowToSummary(
  row: typeof directorSessions.$inferSelect,
  projectTitle?: string,
): DirectorSessionSummary {
  let turnCount = row.turnCount;
  if (!row.piSessionFile && turnCount === 0 && row.transcriptJson.length > EMPTY_LEGACY_TRANSCRIPT_JSON.length) {
    const legacy = parseSessionJson<{ turns?: unknown[] }>(row.transcriptJson, { turns: [] });
    if (Array.isArray(legacy.turns)) turnCount = legacy.turns.length;
  }
  const base = {
    id: row.id,
    title: row.title,
    status: row.status as DirectorSessionStatus,
    unlockedToolsets: parseSessionJson<string[]>(row.unlockedToolsetsJson, []),
    activeSkillIds: parseSessionJson<string[]>(row.activeSkillIdsJson, []),
    activeBatchId: row.activeBatchId,
    hasPendingApproval: Boolean(row.pendingApprovalJson),
    turnCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
  if (row.projectId === null) return { ...base, scope: 'global', projectId: null };
  return { ...base, scope: 'project', projectId: row.projectId, ...(projectTitle ? { projectTitle } : {}) };
}

/** 将 SQLite 索引行 + 磁盘 JSONL 单向投影映射为完整详情契约 */
export function mapSessionRowToDetail(
  db: CutDeskDb,
  dataDir: string,
  row: typeof directorSessions.$inferSelect,
  projectTitle?: string,
): DirectorSessionDetail {
  const migrated = ensureSessionMigrated(db, dataDir, row);
  const projected = projectSessionFileToCanonical(resolveSessionAbsPath(dataDir, migrated.piSessionFile!));
  const summary = mapSessionRowToSummary({ ...migrated, turnCount: projected.turnCount }, projectTitle);
  const pendingMeta = parseSessionJson<PendingApprovalMeta | null>(migrated.pendingApprovalJson, null);
  return {
    ...summary,
    checkpointSummary: migrated.checkpointSummary,
    pendingApproval: pendingMeta?.card ?? null,
    transcript: projected.envelope,
  };
}

/** 按作用域在数据库侧直接过滤历史会话（零读磁盘 JSONL） */
export function listDirectorSessionsByScope(
  db: CutDeskDb,
  params: { scope: 'global' | 'project' | 'all'; projectId?: string; limit?: number },
): DirectorSessionSummary[] {
  const safeLimit = Math.max(1, Math.min(200, Math.floor(params.limit ?? 50)));
  if (params.scope === 'global') {
    return db
      .select()
      .from(directorSessions)
      .where(isNull(directorSessions.projectId))
      .orderBy(desc(directorSessions.updatedAt))
      .limit(safeLimit)
      .all()
      .map((row) => mapSessionRowToSummary(row));
  }
  if (params.scope === 'project') {
    if (!params.projectId) throw new ProviderError('VALIDATION_ERROR', '按项目查询历史会话必须提供 projectId。');
    return db
      .select({ session: directorSessions, projectTitle: projects.title })
      .from(directorSessions)
      .leftJoin(projects, eq(directorSessions.projectId, projects.id))
      .where(eq(directorSessions.projectId, params.projectId))
      .orderBy(desc(directorSessions.updatedAt))
      .all()
      .map((r) => mapSessionRowToSummary(r.session, r.projectTitle ?? undefined));
  }
  return db
    .select({ session: directorSessions, projectTitle: projects.title })
    .from(directorSessions)
    .leftJoin(projects, eq(directorSessions.projectId, projects.id))
    .orderBy(desc(directorSessions.updatedAt))
    .limit(safeLimit)
    .all()
    .map((r) => mapSessionRowToSummary(r.session, r.projectTitle ?? undefined));
}

export const listProjectDirectorSessions = (db: CutDeskDb, projectId: string): DirectorSessionSummary[] =>
  listDirectorSessionsByScope(db, { scope: 'project', projectId });

export const listGlobalDirectorSessions = (db: CutDeskDb, limit = 50): DirectorSessionSummary[] =>
  listDirectorSessionsByScope(db, { scope: 'global', limit });

export const listAllDirectorSessions = (db: CutDeskDb, limit = 50): DirectorSessionSummary[] =>
  listDirectorSessionsByScope(db, { scope: 'all', limit });

/** 查询单条会话详情（自动触发老库迁移与 JSONL 投影） */
export function getDirectorSessionDetailById(
  db: CutDeskDb,
  dataDir: string,
  sessionId: string,
): DirectorSessionDetail {
  const row = db
    .select({ session: directorSessions, projectTitle: projects.title })
    .from(directorSessions)
    .leftJoin(projects, eq(directorSessions.projectId, projects.id))
    .where(eq(directorSessions.id, sessionId))
    .get();
  if (!row) throw new ProviderError('NOT_FOUND', `总导演会话 "${sessionId}" 不存在。`);
  return mapSessionRowToDetail(db, dataDir, row.session, row.projectTitle ?? undefined);
}

/** 创建新的总导演会话索引并预分配符合 Pi 命名规范的 JSONL 相对路径（延迟落盘） */
export function createDirectorSessionRow(
  db: CutDeskDb,
  dataDir: string,
  input: CreateSessionInput | string,
  legacyTitle?: string,
): DirectorSessionDetail {
  const normalized: CreateSessionInput =
    typeof input === 'string'
      ? { scope: 'project', projectId: input, ...(legacyTitle ? { title: legacyTitle } : {}) }
      : input;

  let defaultTitle = '全局对话 · 总导演';
  let projectId: string | null = null;
  if (normalized.scope === 'project') {
    const project = db.select().from(projects).where(eq(projects.id, normalized.projectId)).get();
    if (!project) throw new ProviderError('NOT_FOUND', `目标剧目 "${normalized.projectId}" 不存在。`);
    projectId = project.id;
    defaultTitle = `${project.title} · 总导演`;
  }

  const id = createEntityId(ID_PREFIXES.directorSession);
  const now = new Date().toISOString();
  const { sessionFileAbs } = createSessionJsonlFile({
    cwd: dataDir,
    sessionDir: resolveSessionDir(dataDir, projectId),
    sessionId: id,
  });

  db.insert(directorSessions)
    .values({
      id,
      projectId,
      title: (normalized.title?.trim() || defaultTitle).slice(0, 120),
      status: 'idle',
      unlockedToolsetsJson: '[]',
      activeSkillIdsJson: '[]',
      lastPerceivedStateJson: null,
      pendingApprovalJson: null,
      activeBatchId: null,
      checkpointSummary: null,
      transcriptJson: EMPTY_LEGACY_TRANSCRIPT_JSON,
      piSessionFile: toPosixRelSessionPath(dataDir, sessionFileAbs),
      turnCount: 0,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return getDirectorSessionDetailById(db, dataDir, id);
}

/** 重命名总导演会话标题 */
export function renameDirectorSessionTitle(
  db: CutDeskDb,
  dataDir: string,
  sessionId: string,
  title: string,
): DirectorSessionDetail {
  const trimmed = title.trim().slice(0, 120);
  if (!trimmed) throw new ProviderError('VALIDATION_ERROR', '会话标题不能为空。');
  const existing = db.select({ id: directorSessions.id }).from(directorSessions).where(eq(directorSessions.id, sessionId)).get();
  if (!existing) throw new ProviderError('NOT_FOUND', `总导演会话 "${sessionId}" 不存在。`);
  db.update(directorSessions).set({ title: trimmed, updatedAt: new Date().toISOString() }).where(eq(directorSessions.id, sessionId)).run();
  return getDirectorSessionDetailById(db, dataDir, sessionId);
}

/** 首条用户消息自动提炼前 28 字清晰标题（仅覆盖默认「xxx · 总导演」标题） */
export function resolveAutoSessionTitle(
  db: CutDeskDb,
  sessionId: string,
  existingTurns: readonly CanonicalTurnRecord[],
  userText: string,
): string | undefined {
  if (existingTurns.some((t) => t.role === 'user')) return undefined;
  const row = db.select({ title: directorSessions.title }).from(directorSessions).where(eq(directorSessions.id, sessionId)).get();
  if (!row || !row.title.endsWith('· 总导演')) return undefined;
  const compact = userText.replace(/\s+/g, ' ').trim();
  if (!compact) return undefined;
  return compact.length > 28 ? `${compact.slice(0, 28)}…` : compact;
}

/** 将用户本轮随消息传入的垫图附件格式化为简洁上下文摘要 */
export function formatTurnAttachmentsSummary(attachments: readonly DirectorAttachmentRef[]): string {
  if (attachments.length === 0) return '';
  const lines = attachments.slice(0, 4).map(
    (att, idx) =>
      `- 附件${idx + 1}: label="${att.label}"${att.mediaFileId ? ` mediaFileId="${att.mediaFileId}"` : ''} source="${att.source}"`,
  );
  return `<turn_attachments count="${Math.min(attachments.length, 4)}">\n${lines.join('\n')}\n</turn_attachments>`;
}

/** 更新 SQLite 会话业务索引行（严禁再将对话正文写入 transcript_json） */
export function persistDirectorSessionIndex(
  db: CutDeskDb,
  params: {
    sessionId: string;
    status: DirectorSessionStatus;
    unlockedToolsets: string[];
    activeSkillIds: string[];
    pendingApproval: PendingApprovalMeta | null;
    activeBatchId: string | null;
    checkpointSummary: string | null;
    turnCount: number;
    piSessionFile?: string;
    title?: string;
  },
): void {
  db.update(directorSessions)
    .set({
      ...(params.title ? { title: params.title } : {}),
      ...(params.piSessionFile ? { piSessionFile: params.piSessionFile } : {}),
      status: params.status,
      unlockedToolsetsJson: JSON.stringify(params.unlockedToolsets),
      activeSkillIdsJson: JSON.stringify(params.activeSkillIds),
      pendingApprovalJson: params.pendingApproval ? JSON.stringify(params.pendingApproval) : null,
      activeBatchId: params.activeBatchId,
      checkpointSummary: params.checkpointSummary,
      turnCount: params.turnCount,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(directorSessions.id, params.sessionId))
    .run();
}

/** 解析当前激活文本模态渠道并构造总导演运行期句柄（全局与项目会话共用） */
export function resolveDirectorRuntimeHandle(params: {
  db: CutDeskDb;
  masterKey: Buffer;
  httpClient: SafeHttpClientPort;
  subscriptionBridge?: SubscriptionPiBridge;
  dataDir?: string;
  sessionId: string;
  projectId: string | null;
  scope?: DirectorScope;
  override?: DirectorRuntimeFactoryOverride;
}): DirectorRuntimeHandle {
  const def = params.db.select().from(modalityDefaults).where(eq(modalityDefaults.modality, 'text')).get();
  const cfgRow = def
    ? params.db.select().from(providerConfigs).where(eq(providerConfigs.id, def.providerConfigId)).get()
    : undefined;
  const runtimeConfig: ProviderRuntimeConfig | null =
    cfgRow && cfgRow.enabled ? toRuntimeProviderConfig(cfgRow, params.masterKey) : null;
  const modelId = def?.modelId ?? runtimeConfig?.defaultModel ?? null;
  const defaultParams = parseSessionJson<Record<string, unknown>>(def?.defaultParamsJson, {});
  const reasoningEffort = resolveEffectiveReasoningEffort(defaultParams, runtimeConfig?.extraConfig);
  if (params.override) {
    return params.override({
      sessionId: params.sessionId,
      projectId: params.projectId,
      config: runtimeConfig,
      modelId,
      reasoningEffort,
    });
  }
  return createDirectorLiveRuntime({
    config: runtimeConfig,
    modelId,
    httpClient: params.httpClient,
    subscriptionBridge: params.subscriptionBridge,
    ...(params.dataDir ? { dataDir: params.dataDir } : {}),
    reasoningEffort,
  });
}
