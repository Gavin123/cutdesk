import { AspectRatioSchema } from '@cutdesk/shared';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { mediaFiles } from '../db/schema/foundation.js';
import { assets, takes } from '../db/schema/production.js';
import { toMediaAssetRef } from '../media/ingest.js';
import { toTakeRecord } from './studio-graph.js';
import {
  adoptTakeOnSlot,
  executeAssetLocalUpload,
  persistEditMaskAtomically,
  prepareEditTargetEntity,
  SLOT_TO_OWNER_TYPE,
  validateProjectImageMedia,
} from './studio-image-edit-helpers.js';
import type { CutDeskAppDeps } from './types.js';

const EditSlotSchema = z.enum(['asset_portrait', 'wardrobe', 'shot_first_frame', 'canvas_freeform']);
const HistoryOwnerTypeSchema = z.enum(['asset', 'wardrobe', 'shot', 'canvas_node']);

const EditImageBodySchema = z.object({
  projectId: z.string().min(1),
  slot: EditSlotSchema,
  targetEntityId: z.string().min(1),
  sourceMediaId: z.string().min(1),
  prompt: z.string().trim().min(1).max(4000),
  negativePrompt: z.string().trim().max(1000).optional(),
  maskDataBase64: z.string().min(1).optional(),
  referenceMediaIds: z.array(z.string().min(1)).max(8).optional(),
  aspectRatio: AspectRatioSchema.optional(),
  size: z.string().trim().min(1).max(32).optional(),
  providerConfigId: z.string().min(1).optional(),
  modelId: z.string().min(1).optional(),
  autoAdopt: z.boolean().optional(),
});

const AdoptTakeBodySchema = z.object({
  projectId: z.string().min(1),
  slot: EditSlotSchema,
  targetEntityId: z.string().min(1),
  takeId: z.string().min(1),
});

const UploadAssetImageBodySchema = z.object({
  slot: z.enum(['asset_portrait', 'wardrobe']),
  wardrobeId: z.string().min(1).optional(),
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
  dataBase64: z.string().min(1),
});

/** AI 图片二次编辑工作台、不可变 Take 对比采纳、历史版本查询与资产本地上传换图路由 */
export function createStudioImageEditRoutes(deps: CutDeskAppDeps): Hono {
  const router = new Hono();

  router.post('/images/edit', async (c) => {
    const parsed = EditImageBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '参数非法' } },
        400,
      );
    }

    const input = parsed.data;
    const srcCheck = validateProjectImageMedia(deps, input.projectId, input.sourceMediaId, '原图');
    if (!srcCheck.ok) {
      return c.json({ ok: false, error: { code: srcCheck.code, message: srcCheck.message } }, srcCheck.status);
    }
    for (const refId of input.referenceMediaIds ?? []) {
      const refCheck = validateProjectImageMedia(deps, input.projectId, refId, '附加参考图');
      if (!refCheck.ok) {
        return c.json({ ok: false, error: { code: refCheck.code, message: refCheck.message } }, refCheck.status);
      }
    }

    const effectiveAutoAdopt = input.slot === 'canvas_freeform' ? input.autoAdopt !== false : input.autoAdopt === true;
    const targetRes = prepareEditTargetEntity(deps, {
      projectId: input.projectId,
      slot: input.slot,
      targetEntityId: input.targetEntityId,
      bumpEpoch: effectiveAutoAdopt,
      now: new Date().toISOString(),
    });
    if (!targetRes.ok) {
      return c.json({ ok: false, error: { code: targetRes.code, message: targetRes.message } }, targetRes.status);
    }

    let maskRelPath: string | undefined;
    if (input.maskDataBase64) {
      try {
        maskRelPath = persistEditMaskAtomically(deps.config.dataDir, input.maskDataBase64);
      } catch (err) {
        return c.json(
          { ok: false, error: { code: 'VALIDATION_ERROR', message: err instanceof Error ? err.message : '遮罩数据非法' } },
          400,
        );
      }
    }

    const job = deps.jobEngine.enqueue({
      projectId: input.projectId,
      episodeId: targetRes.episodeId,
      jobType: 'image_edit',
      initiator: 'user',
      targetEntityType: SLOT_TO_OWNER_TYPE[input.slot],
      targetEntityId: input.targetEntityId,
      expectedEpoch: targetRes.expectedEpoch,
      providerConfigId: input.providerConfigId ?? null,
      modelId: input.modelId ?? null,
      payload: {
        slot: input.slot,
        ...(targetRes.assetId ? { assetId: targetRes.assetId } : {}),
        ...(targetRes.wardrobeId ? { wardrobeId: targetRes.wardrobeId } : {}),
        sourceMediaId: input.sourceMediaId,
        prompt: input.prompt,
        ...(input.negativePrompt ? { negativePrompt: input.negativePrompt } : {}),
        ...(maskRelPath ? { maskRelPath } : {}),
        ...(input.referenceMediaIds?.length ? { referenceMediaIds: input.referenceMediaIds } : {}),
        ...(input.aspectRatio ? { aspectRatio: input.aspectRatio } : {}),
        ...(input.size ? { size: input.size } : {}),
        autoAdopt: effectiveAutoAdopt,
      },
    });
    return c.json({ ok: true, data: { job } }, 202);
  });

  router.post('/images/adopt-take', async (c) => {
    const parsed = AdoptTakeBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '参数非法' } },
        400,
      );
    }
    const { projectId, slot, targetEntityId, takeId } = parsed.data;
    const expectedOwnerType = SLOT_TO_OWNER_TYPE[slot];
    const takeRow = deps.db.select().from(takes).where(eq(takes.id, takeId)).get();
    if (!takeRow) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标 Take 版本不存在。' } }, 404);
    }
    if (takeRow.modality !== 'image') {
      return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: '仅允许采纳图像模态的 Take 版本。' } }, 400);
    }
    if (takeRow.ownerType !== expectedOwnerType || takeRow.ownerId !== targetEntityId) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: '目标 Take 不属于当前实体或槽位，拒绝跨实体采纳。' } },
        400,
      );
    }

    const adopted = adoptTakeOnSlot(deps, {
      projectId,
      slot,
      targetEntityId,
      takeId: takeRow.id,
      mediaFileId: takeRow.mediaFileId,
      now: new Date().toISOString(),
    });
    if (!adopted.ok) {
      return c.json({ ok: false, error: { code: adopted.code, message: adopted.message } }, adopted.status);
    }

    deps.sseHub.publish(
      {
        type: 'entity.updated',
        projectId,
        entityType: expectedOwnerType,
        entityId: targetEntityId,
        operation: 'patched',
        patch: { adoptedTakeId: takeRow.id, mediaFileId: takeRow.mediaFileId, slot },
      },
      projectId,
    );
    return c.json({ ok: true, data: { adopted: true, takeId: takeRow.id, mediaFileId: takeRow.mediaFileId } });
  });

  router.get('/images/history', (c) => {
    const parsedOwnerType = HistoryOwnerTypeSchema.safeParse(c.req.query('ownerType'));
    const ownerId = c.req.query('ownerId')?.trim() ?? '';
    if (!parsedOwnerType.success || !ownerId) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: '必须提供合法的 ownerType 与非空 ownerId。' } },
        400,
      );
    }

    const rows = deps.db
      .select()
      .from(takes)
      .where(and(eq(takes.ownerType, parsedOwnerType.data), eq(takes.ownerId, ownerId), eq(takes.modality, 'image')))
      .orderBy(desc(takes.versionNo))
      .all();
    const mediaIds = Array.from(new Set(rows.map((r) => r.mediaFileId)));
    const mediaRows =
      mediaIds.length > 0 ? deps.db.select().from(mediaFiles).where(inArray(mediaFiles.id, mediaIds)).all() : [];

    return c.json({
      ok: true,
      data: {
        ownerType: parsedOwnerType.data,
        ownerId,
        takes: rows.map(toTakeRecord),
        media: mediaRows.map(toMediaAssetRef),
      },
    });
  });

  router.post('/assets/:assetId/upload-image', async (c) => {
    const assetRow = deps.db.select().from(assets).where(eq(assets.id, c.req.param('assetId'))).get();
    if (!assetRow) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标资产不存在。' } }, 404);
    }
    const parsed = UploadAssetImageBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '上传参数非法' } },
        400,
      );
    }
    const res = await executeAssetLocalUpload(deps, { assetRow, ...parsed.data });
    if (!res.ok) {
      return c.json({ ok: false, error: { code: res.code, message: res.message } }, res.status);
    }
    return c.json({ ok: true, data: { take: res.take, media: res.media } }, 201);
  });

  return router;
}
