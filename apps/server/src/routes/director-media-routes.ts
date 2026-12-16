import fs from 'node:fs';
import {
  DirectorAttachmentRefSchema,
  ID_PREFIXES,
  type CanvasNode,
  type DirectorAttachmentRef,
} from '@cutdesk/shared';
import { and, eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { z } from 'zod';
import { createEntityId } from '../db/client.js';
import { canvasNodes, directorSessions } from '../db/schema/agent.js';
import { mediaFiles } from '../db/schema/foundation.js';
import { assets, episodes, shots, takes } from '../db/schema/production.js';
import { nextTakeVersionNo } from '../engine/asset-job-handlers.js';
import type { CutDeskAppDeps } from './types.js';

const MAX_ATTACHMENT_BYTES = 12 * 1024 * 1024;
const ALLOWED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
]);

const UploadAttachmentBodySchema = z.object({
  projectId: z.string().min(1),
  dataBase64: z.string().min(1),
  mimeType: z.string().min(1),
  fileName: z.string().max(200).optional(),
  label: z.string().max(120).optional(),
  source: z.enum(['upload', 'paste']).default('upload'),
});

const AdoptMediaBodySchema = z.object({
  projectId: z.string().min(1),
  mediaFileId: z.string().min(1),
  target: z.enum(['canvas', 'asset_portrait', 'shot_first_frame']),
  assetId: z.string().min(1).optional(),
  shotId: z.string().min(1).optional(),
  label: z.string().max(120).optional(),
  prompt: z.string().max(4000).optional(),
});

/** 剥离可选 data URL 前缀并严格校验图片 Base64 载荷大小 */
function decodeImageBase64(raw: string): Buffer {
  const cleaned = raw.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '').trim();
  return Buffer.from(cleaned, 'base64');
}

/** 挂载总导演附件上传与聊天产物一键反哺工作台路由 */
export function registerDirectorMediaRoutes(router: Hono, deps: CutDeskAppDeps): void {
  router.post('/sessions/:sessionId/attachments', async (c) => {
    const sessionId = c.req.param('sessionId');
    const parsed = UploadAttachmentBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '附件参数不合法' } },
        400,
      );
    }

    const sessionRow = deps.db
      .select()
      .from(directorSessions)
      .where(eq(directorSessions.id, sessionId))
      .get();
    if (!sessionRow) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: `总导演会话 "${sessionId}" 不存在。` } }, 404);
    }
    if (sessionRow.projectId === null) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: '全局对话暂不支持上传项目参考图，请先选择或创建剧目。' } },
        400,
      );
    }
    if (sessionRow.projectId !== parsed.data.projectId) {
      return c.json({ ok: false, error: { code: 'FORBIDDEN', message: '目标会话与所属剧目不匹配。' } }, 403);
    }

    const normalizedMime = parsed.data.mimeType.split(';')[0]!.trim().toLowerCase();
    if (!ALLOWED_IMAGE_MIMES.has(normalizedMime)) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: `不支持的附件图片类型 "${parsed.data.mimeType}"，仅支持 PNG/JPEG/WEBP/GIF。` } },
        400,
      );
    }

    const buffer = decodeImageBase64(parsed.data.dataBase64);
    if (buffer.byteLength === 0 || buffer.byteLength > MAX_ATTACHMENT_BYTES) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: '附件图片大小必须大于 0 且不超过 12MB。' } },
        400,
      );
    }

    const ingested = await deps.mediaIngest.ingest({
      projectId: parsed.data.projectId,
      mediaKind: 'image',
      mimeType: normalizedMime === 'image/jpg' ? 'image/jpeg' : normalizedMime,
      buffer,
    });

    const attachment: DirectorAttachmentRef = DirectorAttachmentRefSchema.parse({
      id: `att_${ingested.id}`,
      mediaFileId: ingested.id,
      url: ingested.previewUrl ?? ingested.originalUrl,
      thumbUrl: ingested.thumbUrl,
      label: (parsed.data.label?.trim() || parsed.data.fileName?.trim() || '参考图').slice(0, 120),
      mimeType: ingested.mimeType,
      source: parsed.data.source,
    });

    return c.json({ ok: true, data: attachment }, 201);
  });

  router.post('/media/adopt', async (c) => {
    const parsed = AdoptMediaBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '反哺参数不合法' } },
        400,
      );
    }

    const { projectId, mediaFileId, target, assetId, shotId, label, prompt } = parsed.data;
    const mediaRow = deps.db
      .select()
      .from(mediaFiles)
      .where(and(eq(mediaFiles.id, mediaFileId), eq(mediaFiles.projectId, projectId)))
      .get();
    if (!mediaRow) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标媒体不存在或不属于当前剧目。' } }, 404);
    }
    const variant = deps.mediaIngest.resolveMediaVariantPath(mediaFileId, 'original');
    if (!variant || !fs.existsSync(variant.absPath)) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标媒体物理文件已缺失，无法采纳。' } }, 404);
    }

    const now = new Date().toISOString();

    if (target === 'canvas') {
      const modality: 'image' | 'video' = mediaRow.mediaKind === 'video' ? 'video' : 'image';
      const existingCount = deps.db
        .select({ id: canvasNodes.id })
        .from(canvasNodes)
        .where(eq(canvasNodes.projectId, projectId))
        .all().length;
      const offset = (existingCount % 8) * 36;
      const { output } = await deps.commandDispatcher.dispatch(
        'canvas.node_upsert',
        {
          projectId,
          nodeKind: 'freeform',
          x: 120 + offset,
          y: 120 + offset,
          width: 320,
          freeformPayload: {
            title: (label?.trim() || (modality === 'video' ? '聊天生成视频' : '聊天生成概念图')).slice(0, 120),
            prompt: prompt?.trim() ?? '',
            modality,
            nodeRole: modality,
            mediaFileId,
            takeIds: [],
            notes: '来自总导演聊天流一键采纳',
          },
        },
        { actor: 'user', projectId },
      );

      const createdNode = output as CanvasNode;
      const takeId = createEntityId(ID_PREFIXES.take);
      const versionNo = nextTakeVersionNo(deps.db, 'canvas_node', createdNode.id, modality);
      deps.db
        .insert(takes)
        .values({
          id: takeId,
          ownerType: 'canvas_node',
          ownerId: createdNode.id,
          modality,
          versionNo,
          mediaFileId,
          providerConfigId: null,
          modelId: null,
          compiledPromptSnapshot: prompt?.trim() ?? '',
          jobId: null,
          isStarred: false,
          createdAt: now,
        })
        .run();

      const nextPayload = {
        ...(createdNode.nodeKind === 'freeform' ? createdNode.freeformPayload : {}),
        mediaFileId,
        takeIds: [takeId],
        activeTakeId: takeId,
      };
      deps.db
        .update(canvasNodes)
        .set({ freeformPayloadJson: JSON.stringify(nextPayload), updatedAt: now })
        .where(eq(canvasNodes.id, createdNode.id))
        .run();

      deps.sseHub.publish(
        {
          type: 'entity.updated',
          projectId,
          entityType: 'canvas_node',
          entityId: createdNode.id,
          operation: 'patched',
          patch: { takeId, mediaFileId, activeTakeId: takeId },
        },
        projectId,
      );

      return c.json({
        ok: true,
        data: { target, nodeId: createdNode.id, takeId, mediaFileId, route: `/canvas/${projectId}` },
      });
    }

    if (target === 'asset_portrait') {
      if (!assetId) {
        return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: '设为资产主定妆图必须提供 assetId。' } }, 400);
      }
      if (mediaRow.mediaKind !== 'image') {
        return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: '资产主定妆图仅支持图片类型媒体。' } }, 400);
      }
      const asset = deps.db
        .select()
        .from(assets)
        .where(and(eq(assets.id, assetId), eq(assets.projectId, projectId)))
        .get();
      if (!asset) {
        return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标资产不存在或不属于当前剧目。' } }, 404);
      }

      const takeId = createEntityId(ID_PREFIXES.take);
      const versionNo = nextTakeVersionNo(deps.db, 'asset', asset.id, 'image');
      deps.db
        .insert(takes)
        .values({
          id: takeId,
          ownerType: 'asset',
          ownerId: asset.id,
          modality: 'image',
          versionNo,
          mediaFileId,
          providerConfigId: null,
          modelId: null,
          compiledPromptSnapshot: prompt?.trim() || asset.portraitGenPrompt,
          jobId: null,
          isStarred: false,
          createdAt: now,
        })
        .run();

      deps.db
        .update(assets)
        .set({
          identityPortraitMediaId: mediaFileId,
          portraitEpoch: asset.portraitEpoch + 1,
          updatedAt: now,
        })
        .where(eq(assets.id, asset.id))
        .run();

      deps.sseHub.publish(
        {
          type: 'entity.updated',
          projectId,
          entityType: 'asset',
          entityId: asset.id,
          operation: 'patched',
          patch: { identityPortraitMediaId: mediaFileId, takeId },
        },
        projectId,
      );

      return c.json({ ok: true, data: { target, assetId: asset.id, takeId, mediaFileId } });
    }

    // target === 'shot_first_frame'
    if (!shotId) {
      return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: '设为分镜首帧必须提供 shotId。' } }, 400);
    }
    if (mediaRow.mediaKind !== 'image') {
      return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: '分镜首帧仅支持图片类型媒体。' } }, 400);
    }
    const shot = deps.db.select().from(shots).where(eq(shots.id, shotId)).get();
    if (!shot) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: `目标分镜 "${shotId}" 不存在。` } }, 404);
    }
    const ep = deps.db
      .select()
      .from(episodes)
      .where(and(eq(episodes.id, shot.episodeId), eq(episodes.projectId, projectId)))
      .get();
    if (!ep) {
      return c.json({ ok: false, error: { code: 'FORBIDDEN', message: '目标分镜不属于当前剧目。' } }, 403);
    }

    const takeId = createEntityId(ID_PREFIXES.take);
    const versionNo = nextTakeVersionNo(deps.db, 'shot', shot.id, 'image');
    deps.db
      .insert(takes)
      .values({
        id: takeId,
        ownerType: 'shot',
        ownerId: shot.id,
        modality: 'image',
        versionNo,
        mediaFileId,
        providerConfigId: null,
        modelId: null,
        compiledPromptSnapshot: prompt?.trim() || shot.visualPrompt,
        jobId: null,
        isStarred: false,
        createdAt: now,
      })
      .run();

    await deps.commandDispatcher.dispatch(
      'shot.select_take',
      { shotId: shot.id, modality: 'image', takeId },
      { actor: 'user', projectId, episodeId: shot.episodeId },
    );

    return c.json({ ok: true, data: { target, shotId: shot.id, takeId, mediaFileId } });
  });
}
