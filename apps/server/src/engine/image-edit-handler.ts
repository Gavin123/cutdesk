import fs from 'node:fs';
import { ProviderError, type LocalMediaDescriptor } from '@cutdesk/providers';
import { ID_PREFIXES, type AspectRatio } from '@cutdesk/shared';
import { and, eq } from 'drizzle-orm';
import { createEntityId, type CutDeskDb } from '../db/client.js';
import { canvasNodes } from '../db/schema/agent.js';
import { mediaFiles, projects, usageLedger } from '../db/schema/foundation.js';
import { assets, assetWardrobes, shots, takes } from '../db/schema/production.js';
import type { MediaIngestService } from '../media/ingest.js';
import { createGcpAuthProvider } from '../providers/gcp-vertex-auth.js';
import { createGrokAuthProvider } from '../providers/grok-build-auth.js';
import { resolveSafePath } from '../security/path-guard.js';
import { nextTakeVersionNo, resolveImageChannel, type AssetJobHandlersDeps } from './asset-job-handlers.js';
import { resolveDiskMediaDescriptor } from './shot-video-builder.js';

export type ImageEditSlot = 'asset_portrait' | 'wardrobe' | 'shot_first_frame' | 'canvas_freeform';

const SLOT_OWNER_MAP: Record<ImageEditSlot, 'asset' | 'wardrobe' | 'shot' | 'canvas_node'> = {
  asset_portrait: 'asset',
  wardrobe: 'wardrobe',
  shot_first_frame: 'shot',
  canvas_freeform: 'canvas_node',
};

function isImageEditSlot(v: string): v is ImageEditSlot {
  return v === 'asset_portrait' || v === 'wardrobe' || v === 'shot_first_frame' || v === 'canvas_freeform';
}

/** 校验并加载指定剧目下的图像媒体描述（不存在、跨项目、非图片或磁盘缺失时 Fail-Fast） */
function loadProjectImage(
  db: CutDeskDb,
  mediaIngest: MediaIngestService,
  projectId: string,
  mediaId: string,
  label: string,
): LocalMediaDescriptor {
  const row = db.select().from(mediaFiles).where(eq(mediaFiles.id, mediaId)).get();
  if (!row) throw new ProviderError('NOT_FOUND', `${label} "${mediaId}" 不存在。`);
  if (row.projectId !== projectId) {
    throw new ProviderError('VALIDATION_ERROR', `${label} "${mediaId}" 不属于当前剧目。`);
  }
  if (row.mediaKind !== 'image') {
    throw new ProviderError('VALIDATION_ERROR', `${label} "${mediaId}" 并非图像文件。`);
  }
  const desc = resolveDiskMediaDescriptor(new Map([[row.id, row]]), mediaIngest, row.id);
  if (!desc) throw new ProviderError('NOT_FOUND', `${label} "${mediaId}" 对应的磁盘文件缺失。`);
  return desc;
}

/** 按槽位执行可选 CAS 自动采纳写回（autoAdopt=false 时非画布槽位绝不改动原激活槽） */
function applyEditSlotAdoption(
  db: CutDeskDb,
  p: {
    slot: ImageEditSlot;
    ownerId: string;
    takeId: string;
    mediaFileId: string;
    expectedEpoch: number | null;
    autoAdopt: boolean;
    now: string;
  },
): boolean {
  if (p.slot === 'canvas_freeform') {
    const nodeRow = db.select().from(canvasNodes).where(eq(canvasNodes.id, p.ownerId)).get();
    if (!nodeRow) return false;
    const prev = nodeRow.freeformPayloadJson ? (JSON.parse(nodeRow.freeformPayloadJson) as Record<string, unknown>) : {};
    const prevTakeIds = Array.isArray(prev['takeIds']) ? (prev['takeIds'] as string[]) : [];
    const next = { ...prev, takeIds: [...prevTakeIds, p.takeId], ...(p.autoAdopt ? { activeTakeId: p.takeId } : {}) };
    db.update(canvasNodes).set({ freeformPayloadJson: JSON.stringify(next), updatedAt: p.now }).where(eq(canvasNodes.id, p.ownerId)).run();
    return p.autoAdopt;
  }
  if (!p.autoAdopt) return false;

  if (p.slot === 'asset_portrait') {
    const cond = p.expectedEpoch !== null ? and(eq(assets.id, p.ownerId), eq(assets.portraitEpoch, p.expectedEpoch)) : eq(assets.id, p.ownerId);
    return db.update(assets).set({ identityPortraitMediaId: p.mediaFileId, updatedAt: p.now }).where(cond).run().changes > 0;
  }
  if (p.slot === 'wardrobe') {
    const cond = p.expectedEpoch !== null ? and(eq(assetWardrobes.id, p.ownerId), eq(assetWardrobes.epoch, p.expectedEpoch)) : eq(assetWardrobes.id, p.ownerId);
    return db.update(assetWardrobes).set({ wardrobeMediaId: p.mediaFileId, updatedAt: p.now }).where(cond).run().changes > 0;
  }
  const cond = p.expectedEpoch !== null ? and(eq(shots.id, p.ownerId), eq(shots.imageEpoch, p.expectedEpoch)) : eq(shots.id, p.ownerId);
  return db.update(shots).set({ activeImageTakeId: p.takeId, updatedAt: p.now }).where(cond).run().changes > 0;
}

function cleanupTempMask(absPath: string | null): void {
  if (absPath && fs.existsSync(absPath)) fs.unlinkSync(absPath);
}

/** 注册 `image_edit` 异步任务处理器（原图编辑 + 可选局部 Mask + 不可变 Take + 可控 CAS 采纳） */
export function registerImageEditJobHandler(deps: AssetJobHandlersDeps & { dataDir: string }): void {
  const { db, dataDir, masterKey, httpClient, mediaProcessor, s3Staging, providerRegistry, mediaIngest, sseHub, jobEngine } = deps;
  const gcpAuthProvider = createGcpAuthProvider(httpClient);
  const grokAuthProvider = createGrokAuthProvider(mediaIngest.dataDir, httpClient);

  jobEngine.registerHandler('image_edit', {
    async execute(ctx) {
      const payload = ctx.job.payload;
      const rawSlot = String(payload['slot'] ?? '');
      if (!isImageEditSlot(rawSlot)) {
        throw new ProviderError('VALIDATION_ERROR', `不支持的编辑槽位 "${rawSlot}"。`);
      }
      const slot = rawSlot;
      const ownerType = SLOT_OWNER_MAP[slot];
      const ownerId = ctx.job.targetEntityId ?? '';
      if (!ownerId) throw new ProviderError('VALIDATION_ERROR', '图片编辑任务缺少目标实体 targetEntityId。');

      const sourceMediaId = typeof payload['sourceMediaId'] === 'string' ? payload['sourceMediaId'].trim() : '';
      const prompt = typeof payload['prompt'] === 'string' ? payload['prompt'].trim() : '';
      if (!sourceMediaId || !prompt) {
        throw new ProviderError('VALIDATION_ERROR', '图片编辑任务缺少 sourceMediaId 或 prompt。');
      }
      const negativePrompt = typeof payload['negativePrompt'] === 'string' && payload['negativePrompt'].trim() ? payload['negativePrompt'].trim() : undefined;
      const size = typeof payload['size'] === 'string' && payload['size'].trim() ? payload['size'].trim() : undefined;

      const sourceImage = loadProjectImage(db, mediaIngest, ctx.job.projectId, sourceMediaId, '原图');
      const referenceImages: LocalMediaDescriptor[] = [];
      if (Array.isArray(payload['referenceMediaIds'])) {
        for (const id of payload['referenceMediaIds']) {
          if (typeof id !== 'string' || !id.trim()) {
            throw new ProviderError('VALIDATION_ERROR', 'referenceMediaIds 包含非法媒体标识。');
          }
          referenceImages.push(loadProjectImage(db, mediaIngest, ctx.job.projectId, id.trim(), '附加参考图'));
        }
      }

      let maskAbsPath: string | null = null;
      let maskImage: LocalMediaDescriptor | undefined;
      const maskRelPath = typeof payload['maskRelPath'] === 'string' && payload['maskRelPath'].trim() ? payload['maskRelPath'].trim() : null;
      if (maskRelPath) {
        maskAbsPath = resolveSafePath(dataDir, maskRelPath);
        if (!fs.existsSync(maskAbsPath)) {
          throw new ProviderError('NOT_FOUND', '局部编辑遮罩文件不存在或已被清理。');
        }
        maskImage = {
          mediaFileId: `mask_${ctx.job.id}`,
          mediaKind: 'image',
          mimeType: 'image/png',
          byteSize: fs.statSync(maskAbsPath).size,
          storageKey: maskRelPath,
        };
      }

      const { config, defaultModelId } = resolveImageChannel(db, masterKey, ctx.job.providerConfigId);
      const plugin = providerRegistry.getForModality(config.providerId, 'image');
      const modelId = ctx.job.modelId ?? defaultModelId;
      if (!modelId) {
        throw new ProviderError('VALIDATION_ERROR', `图像渠道「${config.name}」未配置默认模型 ID。`);
      }

      const project = db.select().from(projects).where(eq(projects.id, ctx.job.projectId)).get();
      const aspectRatio = String(payload['aspectRatio'] ?? project?.aspectRatio ?? '16:9') as AspectRatio;
      const autoAdopt = slot === 'canvas_freeform' ? payload['autoAdopt'] !== false : payload['autoAdopt'] === true;

      try {
        ctx.reportProgress(20, `正在调用「${config.name}」执行图片二次编辑...`);
        const genRes = await plugin.image!.generateImage(
          {
            modelId,
            prompt,
            ...(negativePrompt ? { negativePrompt } : {}),
            visualStylePreset: project?.visualStylePreset || undefined,
            aspectRatio,
            ...(size ? { size } : {}),
            sourceImage,
            ...(maskImage ? { maskImage } : {}),
            editMode: maskImage ? 'inpaint' : 'global_edit',
            ...(referenceImages.length > 0 ? { referenceImages } : {}),
          },
          { config, httpClient, mediaProcessor, s3Staging, gcpAuthProvider, grokAuthProvider, signal: ctx.signal },
        );

        ctx.reportProgress(65, '正在校验并入库编辑产物...');
        let imgBuffer: Buffer;
        let mimeType = genRes.mimeType || 'image/png';
        if (genRes.imageBase64) {
          imgBuffer = Buffer.from(genRes.imageBase64, 'base64');
        } else if (genRes.imageUrl) {
          const dl = await httpClient.request({ url: genRes.imageUrl, method: 'GET', allowLocalService: config.isLocalService, signal: ctx.signal });
          if (!dl.ok || !dl.bodyBase64) {
            throw new ProviderError('PROVIDER_UPSTREAM_ERROR', `下载编辑后图像失败（HTTP ${dl.status}）。`);
          }
          imgBuffer = Buffer.from(dl.bodyBase64, 'base64');
          mimeType = dl.headers['content-type'] ?? mimeType;
        } else {
          throw new ProviderError('PROVIDER_UPSTREAM_ERROR', '图像渠道未返回图片地址或 Base64 载荷。');
        }

        const mediaRef = await mediaIngest.ingest({ projectId: ctx.job.projectId, mediaKind: 'image', mimeType, buffer: imgBuffer });
        const takeId = createEntityId(ID_PREFIXES.take);
        const now = new Date().toISOString();
        const versionNo = nextTakeVersionNo(db, ownerType, ownerId, 'image');
        db.insert(takes)
          .values({
            id: takeId,
            ownerType,
            ownerId,
            modality: 'image',
            versionNo,
            mediaFileId: mediaRef.id,
            providerConfigId: config.id,
            modelId,
            compiledPromptSnapshot: genRes.compiledPrompt,
            jobId: ctx.job.id,
            isStarred: false,
            createdAt: now,
          })
          .run();

        const casApplied = applyEditSlotAdoption(db, { slot, ownerId, takeId, mediaFileId: mediaRef.id, expectedEpoch: ctx.job.expectedEpoch, autoAdopt, now });
        const actualCostUsd = plugin.estimateCost({ modality: 'image', modelId, count: 1 }, config.pricingSettings).estimatedCostUsd;
        db.insert(usageLedger)
          .values({
            id: createEntityId(ID_PREFIXES.usage),
            jobId: ctx.job.id,
            providerConfigId: config.id,
            modality: 'image',
            modelId,
            unitType: 'image',
            unitCount: 1,
            costUsd: actualCostUsd,
            createdAt: now,
          })
          .run();

        sseHub.publish(
          {
            type: 'entity.updated',
            projectId: ctx.job.projectId,
            entityType: ownerType,
            entityId: ownerId,
            operation: 'patched',
            patch: { takeId, mediaFileId: mediaRef.id, sourceMediaId, slot, autoAdopt, casApplied, versionNo },
          },
          ctx.job.projectId,
        );

        cleanupTempMask(maskAbsPath);
        ctx.reportProgress(100, casApplied ? '编辑完成并已自动采纳' : '编辑完成，已存入待对比历史版本');
        return {
          kind: 'succeeded',
          result: { takeId, mediaFileId: mediaRef.id, sourceMediaId, slot, autoAdopt, casApplied, versionNo, modelId, providerConfigId: config.id },
          actualCostUsd,
        };
      } catch (err) {
        if (!(err instanceof ProviderError && err.retryable && ctx.job.attempts < ctx.job.maxAttempts)) {
          cleanupTempMask(maskAbsPath);
        }
        throw err;
      }
    },
  });
}
