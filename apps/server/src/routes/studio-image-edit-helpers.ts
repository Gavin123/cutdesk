import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ID_PREFIXES, type MediaAssetRef, type Take } from '@cutdesk/shared';
import { and, eq } from 'drizzle-orm';
import { createEntityId } from '../db/client.js';
import { canvasNodes } from '../db/schema/agent.js';
import { mediaFiles } from '../db/schema/foundation.js';
import { assets, assetWardrobes, episodes, shots, takes } from '../db/schema/production.js';
import { nextTakeVersionNo } from '../engine/asset-job-handlers.js';
import type { ImageEditSlot } from '../engine/image-edit-handler.js';
import { resolveSafePath } from '../security/path-guard.js';
import { toTakeRecord } from './studio-graph.js';
import type { CutDeskAppDeps } from './types.js';

export const MAX_MASK_BYTES = 5 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export const SLOT_TO_OWNER_TYPE: Record<ImageEditSlot, 'asset' | 'wardrobe' | 'shot' | 'canvas_node'> = {
  asset_portrait: 'asset',
  wardrobe: 'wardrobe',
  shot_first_frame: 'shot',
  canvas_freeform: 'canvas_node',
};

export interface RouteErrorResult {
  ok: false;
  status: 400 | 404;
  code: 'NOT_FOUND' | 'VALIDATION_ERROR';
  message: string;
}

/** 严格解码 Base64 字符串并校验字节上限 */
export function decodeStrictBase64(raw: string, maxBytes: number, label: string): Buffer {
  const cleaned = raw.replace(/\s+/g, '');
  if (!cleaned || cleaned.length % 4 !== 0 || !BASE64_PATTERN.test(cleaned)) {
    throw new Error(`${label} Base64 编码格式不合法。`);
  }
  const buf = Buffer.from(cleaned, 'base64');
  if (buf.byteLength < 1 || buf.byteLength > maxBytes) {
    throw new Error(`${label} 大小必须在 1B 至 ${Math.round(maxBytes / (1024 * 1024))}MB 之间。`);
  }
  return buf;
}

/** 校验媒体记录存在、归属目标剧目且为图像类型 */
export function validateProjectImageMedia(
  deps: CutDeskAppDeps,
  projectId: string,
  mediaId: string,
  label: string,
): { ok: true } | RouteErrorResult {
  const row = deps.db.select().from(mediaFiles).where(eq(mediaFiles.id, mediaId)).get();
  if (!row) return { ok: false, status: 404, code: 'NOT_FOUND', message: `${label} "${mediaId}" 不存在。` };
  if (row.projectId !== projectId) {
    return { ok: false, status: 400, code: 'VALIDATION_ERROR', message: `${label} "${mediaId}" 不属于目标剧目。` };
  }
  if (row.mediaKind !== 'image') {
    return { ok: false, status: 400, code: 'VALIDATION_ERROR', message: `${label} "${mediaId}" 不是图像文件。` };
  }
  return { ok: true };
}

/** 校验编辑目标实体归属剧目，并在 autoAdopt=true 时递增 CAS epoch */
export function prepareEditTargetEntity(
  deps: CutDeskAppDeps,
  p: { projectId: string; slot: ImageEditSlot; targetEntityId: string; bumpEpoch: boolean; now: string },
):
  | { ok: true; episodeId: string | null; expectedEpoch: number | null; assetId?: string; wardrobeId?: string }
  | RouteErrorResult {
  if (p.slot === 'asset_portrait') {
    const row = deps.db.select().from(assets).where(and(eq(assets.id, p.targetEntityId), eq(assets.projectId, p.projectId))).get();
    if (!row) return { ok: false, status: 404, code: 'NOT_FOUND', message: '目标资产不存在或不属于当前剧目。' };
    let expectedEpoch: number | null = null;
    if (p.bumpEpoch) {
      expectedEpoch = row.portraitEpoch + 1;
      deps.db.update(assets).set({ portraitEpoch: expectedEpoch, updatedAt: p.now }).where(eq(assets.id, row.id)).run();
    }
    return { ok: true, episodeId: null, expectedEpoch, assetId: row.id };
  }
  if (p.slot === 'wardrobe') {
    const wRow = deps.db.select().from(assetWardrobes).where(eq(assetWardrobes.id, p.targetEntityId)).get();
    const owner = wRow ? deps.db.select().from(assets).where(and(eq(assets.id, wRow.assetId), eq(assets.projectId, p.projectId))).get() : undefined;
    if (!wRow || !owner) return { ok: false, status: 404, code: 'NOT_FOUND', message: '目标造型卡不存在或不属于当前剧目。' };
    let expectedEpoch: number | null = null;
    if (p.bumpEpoch) {
      expectedEpoch = wRow.epoch + 1;
      deps.db.update(assetWardrobes).set({ epoch: expectedEpoch, updatedAt: p.now }).where(eq(assetWardrobes.id, wRow.id)).run();
    }
    return { ok: true, episodeId: null, expectedEpoch, assetId: owner.id, wardrobeId: wRow.id };
  }
  if (p.slot === 'shot_first_frame') {
    const shotRow = deps.db.select().from(shots).where(eq(shots.id, p.targetEntityId)).get();
    const epRow = shotRow ? deps.db.select().from(episodes).where(and(eq(episodes.id, shotRow.episodeId), eq(episodes.projectId, p.projectId))).get() : undefined;
    if (!shotRow || !epRow) return { ok: false, status: 404, code: 'NOT_FOUND', message: '目标分镜不存在或不属于当前剧目。' };
    let expectedEpoch: number | null = null;
    if (p.bumpEpoch) {
      expectedEpoch = shotRow.imageEpoch + 1;
      deps.db.update(shots).set({ imageEpoch: expectedEpoch, updatedAt: p.now }).where(eq(shots.id, shotRow.id)).run();
    }
    return { ok: true, episodeId: epRow.id, expectedEpoch };
  }
  const nodeRow = deps.db
    .select()
    .from(canvasNodes)
    .where(and(eq(canvasNodes.id, p.targetEntityId), eq(canvasNodes.projectId, p.projectId), eq(canvasNodes.nodeKind, 'freeform')))
    .get();
  if (!nodeRow) return { ok: false, status: 404, code: 'NOT_FOUND', message: '目标画布自由节点不存在或不属于当前剧目。' };
  return { ok: true, episodeId: nodeRow.episodeId, expectedEpoch: null };
}

/** 原子落盘局部编辑遮罩 PNG 至受控 tmp/edit-masks 目录 */
export function persistEditMaskAtomically(dataDir: string, rawMaskInput: string): string {
  const trimmed = rawMaskInput.trim();
  if (trimmed.startsWith('data:') && !/^data:image\/png;base64,/i.test(trimmed)) {
    throw new Error('局部编辑遮罩仅支持 PNG 格式（image/png）。');
  }
  const buf = decodeStrictBase64(trimmed.replace(/^data:image\/png;base64,/i, ''), MAX_MASK_BYTES, '遮罩图');
  const maskFileName = `msk_${crypto.randomUUID().replace(/-/g, '')}.png`;
  const relPath = path.posix.join('tmp', 'edit-masks', maskFileName);
  const absPath = resolveSafePath(dataDir, relPath);
  const tmpPath = `${absPath}.tmp`;
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(tmpPath, buf);
  fs.renameSync(tmpPath, absPath);
  return relPath;
}

/** 校验目标实体归属剧目，递增 epoch 并将指定 Take 设为当前活跃图像 */
export function adoptTakeOnSlot(
  deps: CutDeskAppDeps,
  p: { projectId: string; slot: ImageEditSlot; targetEntityId: string; takeId: string; mediaFileId: string; now: string },
): { ok: true } | RouteErrorResult {
  if (p.slot === 'asset_portrait') {
    const row = deps.db.select().from(assets).where(and(eq(assets.id, p.targetEntityId), eq(assets.projectId, p.projectId))).get();
    if (!row) return { ok: false, status: 404, code: 'NOT_FOUND', message: '目标资产不存在或不属于当前剧目。' };
    deps.db.update(assets).set({ identityPortraitMediaId: p.mediaFileId, portraitEpoch: row.portraitEpoch + 1, updatedAt: p.now }).where(eq(assets.id, row.id)).run();
    return { ok: true };
  }
  if (p.slot === 'wardrobe') {
    const wRow = deps.db.select().from(assetWardrobes).where(eq(assetWardrobes.id, p.targetEntityId)).get();
    const owner = wRow ? deps.db.select().from(assets).where(and(eq(assets.id, wRow.assetId), eq(assets.projectId, p.projectId))).get() : undefined;
    if (!wRow || !owner) return { ok: false, status: 404, code: 'NOT_FOUND', message: '目标造型卡不存在或不属于当前剧目。' };
    deps.db.update(assetWardrobes).set({ wardrobeMediaId: p.mediaFileId, epoch: wRow.epoch + 1, updatedAt: p.now }).where(eq(assetWardrobes.id, wRow.id)).run();
    return { ok: true };
  }
  if (p.slot === 'shot_first_frame') {
    const shotRow = deps.db.select().from(shots).where(eq(shots.id, p.targetEntityId)).get();
    const epRow = shotRow ? deps.db.select().from(episodes).where(and(eq(episodes.id, shotRow.episodeId), eq(episodes.projectId, p.projectId))).get() : undefined;
    if (!shotRow || !epRow) return { ok: false, status: 404, code: 'NOT_FOUND', message: '目标分镜不存在或不属于当前剧目。' };
    deps.db.update(shots).set({ activeImageTakeId: p.takeId, imageEpoch: shotRow.imageEpoch + 1, updatedAt: p.now }).where(eq(shots.id, shotRow.id)).run();
    return { ok: true };
  }
  const nodeRow = deps.db
    .select()
    .from(canvasNodes)
    .where(and(eq(canvasNodes.id, p.targetEntityId), eq(canvasNodes.projectId, p.projectId), eq(canvasNodes.nodeKind, 'freeform')))
    .get();
  if (!nodeRow) return { ok: false, status: 404, code: 'NOT_FOUND', message: '目标画布节点不存在或不属于当前剧目。' };
  const prev = nodeRow.freeformPayloadJson ? (JSON.parse(nodeRow.freeformPayloadJson) as Record<string, unknown>) : {};
  const prevTakeIds = Array.isArray(prev['takeIds']) ? (prev['takeIds'] as string[]) : [];
  const nextTakeIds = prevTakeIds.includes(p.takeId) ? prevTakeIds : [...prevTakeIds, p.takeId];
  deps.db
    .update(canvasNodes)
    .set({ freeformPayloadJson: JSON.stringify({ ...prev, takeIds: nextTakeIds, activeTakeId: p.takeId }), updatedAt: p.now })
    .where(eq(canvasNodes.id, nodeRow.id))
    .run();
  return { ok: true };
}

/** 资产本地上传换图入库、不可变 Take 归档、epoch 递增与 SSE 广播 */
export async function executeAssetLocalUpload(
  deps: CutDeskAppDeps,
  p: {
    assetRow: typeof assets.$inferSelect;
    slot: 'asset_portrait' | 'wardrobe';
    wardrobeId?: string;
    mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
    dataBase64: string;
  },
): Promise<{ ok: true; take: Take; media: MediaAssetRef } | RouteErrorResult> {
  let wardrobeRow: typeof assetWardrobes.$inferSelect | undefined;
  if (p.slot === 'wardrobe') {
    if (!p.wardrobeId) return { ok: false, status: 400, code: 'VALIDATION_ERROR', message: '上传造型图时必须指定 wardrobeId。' };
    wardrobeRow = deps.db.select().from(assetWardrobes).where(eq(assetWardrobes.id, p.wardrobeId)).get();
    if (!wardrobeRow || wardrobeRow.assetId !== p.assetRow.id) {
      return { ok: false, status: 404, code: 'NOT_FOUND', message: '目标造型卡不存在或不属于该资产。' };
    }
  }

  const trimmed = p.dataBase64.trim();
  const prefixMatch = /^data:([^;]+);base64,/i.exec(trimmed);
  if (prefixMatch && prefixMatch[1]!.toLowerCase() !== p.mimeType) {
    return { ok: false, status: 400, code: 'VALIDATION_ERROR', message: '上传图片 Data URI 的 MIME 类型与声明不一致。' };
  }
  let imgBuffer: Buffer;
  try {
    imgBuffer = decodeStrictBase64(trimmed.replace(/^data:[^;]+;base64,/i, ''), MAX_UPLOAD_BYTES, '上传图片');
  } catch (err) {
    return { ok: false, status: 400, code: 'VALIDATION_ERROR', message: err instanceof Error ? err.message : '图片数据非法' };
  }

  let media: MediaAssetRef;
  try {
    media = await deps.mediaIngest.ingest({ projectId: p.assetRow.projectId, mediaKind: 'image', mimeType: p.mimeType, buffer: imgBuffer });
  } catch (_err) {
    return { ok: false, status: 400, code: 'VALIDATION_ERROR', message: '无法解析上传的图像文件，请确认内容为有效的 PNG/JPEG/WebP。' };
  }

  const ownerType = p.slot === 'wardrobe' ? 'wardrobe' : 'asset';
  const ownerId = p.slot === 'wardrobe' ? wardrobeRow!.id : p.assetRow.id;
  const now = new Date().toISOString();
  const takeId = createEntityId(ID_PREFIXES.take);
  deps.db
    .insert(takes)
    .values({
      id: takeId,
      ownerType,
      ownerId,
      modality: 'image',
      versionNo: nextTakeVersionNo(deps.db, ownerType, ownerId, 'image'),
      mediaFileId: media.id,
      providerConfigId: null,
      modelId: 'local-upload',
      compiledPromptSnapshot: '本地上传换图',
      jobId: null,
      isStarred: false,
      createdAt: now,
    })
    .run();

  if (p.slot === 'asset_portrait') {
    deps.db
      .update(assets)
      .set({ identityPortraitMediaId: media.id, portraitEpoch: p.assetRow.portraitEpoch + 1, updatedAt: now })
      .where(eq(assets.id, p.assetRow.id))
      .run();
  } else {
    deps.db
      .update(assetWardrobes)
      .set({ wardrobeMediaId: media.id, epoch: wardrobeRow!.epoch + 1, updatedAt: now })
      .where(eq(assetWardrobes.id, wardrobeRow!.id))
      .run();
  }

  deps.sseHub.publish(
    {
      type: 'entity.updated',
      projectId: p.assetRow.projectId,
      entityType: ownerType,
      entityId: ownerId,
      operation: 'patched',
      patch: { takeId, mediaFileId: media.id, slot: p.slot, source: 'local_upload' },
    },
    p.assetRow.projectId,
  );
  const savedTake = deps.db.select().from(takes).where(eq(takes.id, takeId)).get()!;
  return { ok: true, take: toTakeRecord(savedTake), media };
}
