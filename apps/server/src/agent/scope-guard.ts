import { ProviderError } from '@cutdesk/providers';
import type { ClientUiBeacon, DirectorScope } from '@cutdesk/shared';
import { and, eq } from 'drizzle-orm';
import type { CutDeskDb } from '../db/client.js';
import { canvasNodes } from '../db/schema/agent.js';
import { jobs, mediaFiles } from '../db/schema/foundation.js';
import { assets, assetWardrobes, episodes, shots, type takes } from '../db/schema/production.js';

/** 由数据库行 projectId 推导唯一不可变会话作用域 */
export function resolveSessionScope(row: { projectId: string | null }): DirectorScope {
  return row.projectId === null
    ? { scope: 'global', projectId: null }
    : { scope: 'project', projectId: row.projectId };
}

/** 校验剧集存在且归属指定项目 */
export function assertEpisodeInProject(
  db: CutDeskDb,
  projectId: string,
  episodeId: string,
): typeof episodes.$inferSelect {
  const row = db
    .select()
    .from(episodes)
    .where(and(eq(episodes.id, episodeId), eq(episodes.projectId, projectId)))
    .get();
  if (!row) {
    throw new ProviderError('FORBIDDEN', `剧集 "${episodeId}" 不存在或不属于当前剧目，已拒绝越界访问。`);
  }
  return row;
}

/** 校验分镜存在且经剧集归属指定项目 */
export function assertShotInProject(
  db: CutDeskDb,
  projectId: string,
  shotId: string,
): typeof shots.$inferSelect {
  const row = db.select().from(shots).where(eq(shots.id, shotId)).get();
  if (!row) {
    throw new ProviderError('FORBIDDEN', `分镜 "${shotId}" 不存在或不属于当前剧目，已拒绝越界访问。`);
  }
  const ep = db
    .select({ id: episodes.id })
    .from(episodes)
    .where(and(eq(episodes.id, row.episodeId), eq(episodes.projectId, projectId)))
    .get();
  if (!ep) {
    throw new ProviderError('FORBIDDEN', `分镜 "${shotId}" 不属于当前剧目，已拒绝跨项目访问。`);
  }
  return row;
}

/** 校验资产存在且归属指定项目 */
export function assertAssetInProject(
  db: CutDeskDb,
  projectId: string,
  assetId: string,
): typeof assets.$inferSelect {
  const row = db
    .select()
    .from(assets)
    .where(and(eq(assets.id, assetId), eq(assets.projectId, projectId)))
    .get();
  if (!row) {
    throw new ProviderError('FORBIDDEN', `资产 "${assetId}" 不存在或不属于当前剧目，已拒绝越界访问。`);
  }
  return row;
}

/** 校验媒体文件存在且归属指定项目 */
export function assertMediaInProject(
  db: CutDeskDb,
  projectId: string,
  mediaFileId: string,
): typeof mediaFiles.$inferSelect {
  const row = db
    .select()
    .from(mediaFiles)
    .where(and(eq(mediaFiles.id, mediaFileId), eq(mediaFiles.projectId, projectId)))
    .get();
  if (!row) {
    throw new ProviderError('FORBIDDEN', `媒体文件 "${mediaFileId}" 不存在或不属于当前剧目，已拒绝越界访问。`);
  }
  return row;
}

/** 校验后台任务存在且归属指定项目 */
export function assertJobInProject(
  db: CutDeskDb,
  projectId: string,
  jobId: string,
): typeof jobs.$inferSelect {
  const row = db
    .select()
    .from(jobs)
    .where(and(eq(jobs.id, jobId), eq(jobs.projectId, projectId)))
    .get();
  if (!row) {
    throw new ProviderError('FORBIDDEN', `后台任务 "${jobId}" 不存在或不属于当前剧目，已拒绝越界操作。`);
  }
  return row;
}

/** 校验 Take 记录是否归属指定项目（覆盖 shot / asset / wardrobe / canvas_node / episode） */
export function isTakeInProject(
  db: CutDeskDb,
  projectId: string,
  take: typeof takes.$inferSelect,
): boolean {
  if (take.ownerType === 'shot') {
    const sh = db.select({ episodeId: shots.episodeId }).from(shots).where(eq(shots.id, take.ownerId)).get();
    if (!sh) return false;
    return Boolean(
      db
        .select({ id: episodes.id })
        .from(episodes)
        .where(and(eq(episodes.id, sh.episodeId), eq(episodes.projectId, projectId)))
        .get(),
    );
  }
  if (take.ownerType === 'asset') {
    return Boolean(
      db
        .select({ id: assets.id })
        .from(assets)
        .where(and(eq(assets.id, take.ownerId), eq(assets.projectId, projectId)))
        .get(),
    );
  }
  if (take.ownerType === 'wardrobe') {
    const w = db
      .select({ assetId: assetWardrobes.assetId })
      .from(assetWardrobes)
      .where(eq(assetWardrobes.id, take.ownerId))
      .get();
    if (!w) return false;
    return Boolean(
      db
        .select({ id: assets.id })
        .from(assets)
        .where(and(eq(assets.id, w.assetId), eq(assets.projectId, projectId)))
        .get(),
    );
  }
  if (take.ownerType === 'canvas_node') {
    return Boolean(
      db
        .select({ id: canvasNodes.id })
        .from(canvasNodes)
        .where(and(eq(canvasNodes.id, take.ownerId), eq(canvasNodes.projectId, projectId)))
        .get(),
    );
  }
  if (take.ownerType === 'episode') {
    return Boolean(
      db
        .select({ id: episodes.id })
        .from(episodes)
        .where(and(eq(episodes.id, take.ownerId), eq(episodes.projectId, projectId)))
        .get(),
    );
  }
  return false;
}

/** 校验前端上报信标与目标总导演会话作用域是否严格匹配（同时兼容旧协议无 workspace 的项目单测） */
export function validateBeaconForSessionScope(
  sessionScope: DirectorScope,
  beacon: ClientUiBeacon,
): { ok: true } | { ok: false; message: string } {
  const wsScope = beacon.workspace?.scope;
  const beaconPid = beacon.activeIds.projectId;

  if (sessionScope.scope === 'global') {
    if (beaconPid !== null || wsScope?.scope === 'project') {
      return { ok: false, message: '当前工作区已绑定具体项目，请切换至该项目对话后再发送。' };
    }
    return { ok: true };
  }

  // 项目会话校验
  if (beaconPid !== null && beaconPid !== sessionScope.projectId) {
    return { ok: false, message: '页面项目与导演会话不一致，请切换后重试。' };
  }
  if (wsScope) {
    if (wsScope.scope !== 'project' || wsScope.projectId !== sessionScope.projectId) {
      return { ok: false, message: '当前工作区已切换至全局或其他项目，请切换对应会话后重试。' };
    }
    return { ok: true };
  }

  // 旧客户端无 workspace 元数据时的保护：明确在无项目工坊且未带 projectId
  if (beaconPid === null && (beacon.surface === 'writer' || beacon.surface === 'viral')) {
    return { ok: false, message: '当前工坊未绑定该项目，请先选择项目或使用全局对话。' };
  }
  return { ok: true };
}
