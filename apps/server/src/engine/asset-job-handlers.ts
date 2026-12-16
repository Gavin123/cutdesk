import {
  compileCharacterStudioPrompt,
  compileImageStylePrompt,
  ProviderError,
  type LocalMediaDescriptor,
  type MediaProcessorPort,
  type ProviderPluginRegistry,
  type ProviderRuntimeConfig,
  type S3StagingUploadPort,
  type SafeHttpClientPort,
} from '@cutdesk/providers';
import { ID_PREFIXES, type AspectRatio } from '@cutdesk/shared';
import { and, desc, eq } from 'drizzle-orm';
import type { CutDeskDb } from '../db/client.js';
import { createEntityId } from '../db/client.js';
import { canvasNodes } from '../db/schema/agent.js';
import {
  mediaFiles,
  modalityDefaults,
  projects,
  providerConfigs,
  usageLedger,
} from '../db/schema/foundation.js';
import { assets, assetWardrobes, shots, takes } from '../db/schema/production.js';
import type { MediaIngestService } from '../media/ingest.js';
import { createGcpAuthProvider } from '../providers/gcp-vertex-auth.js';
import { createGrokAuthProvider } from '../providers/grok-build-auth.js';
import { toRuntimeProviderConfig } from '../routes/provider-mapper.js';
import { resolveProjectStylePreset } from '../styles/style-preset-store.js';
import type { DurableJobEngine } from './job-engine.js';
import {
  resolveDiskMediaDescriptor,
  resolveShotReferenceImagesForStills,
} from './shot-video-builder.js';
import type { SseHub } from './sse-hub.js';

export interface AssetJobHandlersDeps {
  db: CutDeskDb;
  masterKey: Buffer;
  httpClient: SafeHttpClientPort;
  mediaProcessor: MediaProcessorPort;
  s3Staging: S3StagingUploadPort;
  providerRegistry: ProviderPluginRegistry;
  mediaIngest: MediaIngestService;
  sseHub: SseHub;
  jobEngine: DurableJobEngine;
}

/** 按精确 providerConfigId 或默认 image 路由解析运行期图像生成渠道（Fail-Fast 零串台、零 mock 模型名回退） */
export function resolveImageChannel(
  db: CutDeskDb,
  masterKey: Buffer,
  providerConfigId: string | null,
): { config: ProviderRuntimeConfig; defaultModelId: string | null } {
  let effectiveId = providerConfigId;
  let routeModel: string | null = null;

  if (!effectiveId) {
    const def = db.select().from(modalityDefaults).where(eq(modalityDefaults.modality, 'image')).get();
    if (!def) {
      throw new ProviderError(
        'PROVIDER_NOT_FOUND',
        '尚未配置默认图像生成渠道（image），请先在设置中心配置并绑定默认图像渠道。',
      );
    }
    effectiveId = def.providerConfigId;
    routeModel = def.modelId;
  }

  const row = db.select().from(providerConfigs).where(eq(providerConfigs.id, effectiveId)).get();
  if (!row) {
    throw new ProviderError('PROVIDER_NOT_FOUND', `图像渠道 "${effectiveId}" 不存在。`);
  }
  if (row.modality !== 'image') {
    throw new ProviderError(
      'PROVIDER_MODALITY_MISMATCH',
      `渠道「${row.name}」模态为 ${row.modality}，禁止用于图像生成。`,
    );
  }
  if (!row.enabled) {
    throw new ProviderError('PROVIDER_DISABLED', `图像渠道「${row.name}」已停用。`);
  }
  return {
    config: toRuntimeProviderConfig(row, masterKey),
    defaultModelId: routeModel ?? row.defaultModel ?? (row.providerId === 'mock-studio' ? 'mock-still-image' : null),
  };
}

/** 计算指定归属主体与模态的下一个不可变 Take 版本号 */
export function nextTakeVersionNo(
  db: CutDeskDb,
  ownerType: string,
  ownerId: string,
  modality: string,
): number {
  const latest = db
    .select({ versionNo: takes.versionNo })
    .from(takes)
    .where(and(eq(takes.ownerType, ownerType), eq(takes.ownerId, ownerId), eq(takes.modality, modality)))
    .orderBy(desc(takes.versionNo))
    .get();
  return (latest?.versionNo ?? 0) + 1;
}

/** 按非角色资产槽位强化生图提示词，严守场景无人空镜与道具白底居中红线 */
function buildNonCharacterSlotPrompt(
  rawPrompt: string,
  slot: 'asset_portrait' | 'shot_first_frame' | 'canvas_freeform',
  assetType: string | null,
): string {
  if (slot !== 'asset_portrait') return rawPrompt;
  if (assetType === 'scene') return `${rawPrompt}，电影级无人空镜，严禁出现任何人物`;
  if (assetType === 'prop') return `${rawPrompt}，单体道具设定图，纯净白底居中展示，无人物无文字`;
  return rawPrompt;
}

/** 从资产主定妆槽解析图生图参考锚点 */
function resolveAssetPortraitReference(
  db: CutDeskDb,
  mediaIngest: MediaIngestService,
  mediaId: string | null | undefined,
): LocalMediaDescriptor[] {
  if (!mediaId) return [];
  const row = db.select().from(mediaFiles).where(eq(mediaFiles.id, mediaId)).get();
  if (!row) return [];
  const descItem = resolveDiskMediaDescriptor(new Map([[row.id, row]]), mediaIngest, row.id);
  return descItem ? [descItem] : [];
}

/** 注册 M1.3 `image_generate` 异步任务处理器（单人白底双槽 + 图生图参考锚点 + 不可变 takes + CAS 乐观锁） */
export function registerAssetJobHandlers(deps: AssetJobHandlersDeps): void {
  const { db, masterKey, httpClient, mediaProcessor, s3Staging, providerRegistry, mediaIngest, sseHub, jobEngine } =
    deps;
  const gcpAuthProvider = createGcpAuthProvider(httpClient);
  const grokAuthProvider = createGrokAuthProvider(mediaIngest.dataDir, httpClient);

  jobEngine.registerHandler('image_generate', {
    async execute(ctx) {
      const payload = ctx.job.payload;
      const rawSlot = String(payload['slot'] ?? 'asset_portrait');
      if (
        rawSlot !== 'asset_portrait' &&
        rawSlot !== 'wardrobe' &&
        rawSlot !== 'shot_first_frame' &&
        rawSlot !== 'canvas_freeform'
      ) {
        throw new ProviderError(
          'VALIDATION_ERROR',
          `不支持的生图槽位 "${rawSlot}"，仅允许 asset_portrait / wardrobe / shot_first_frame / canvas_freeform。`,
        );
      }
      const slot = rawSlot;

      const { config, defaultModelId } = resolveImageChannel(db, masterKey, ctx.job.providerConfigId);
      const plugin = providerRegistry.getForModality(config.providerId, 'image');
      const modelId = ctx.job.modelId ?? defaultModelId;
      if (!modelId) {
        throw new ProviderError('VALIDATION_ERROR', `图像渠道「${config.name}」未配置默认模型 ID。`);
      }

      const project = db.select().from(projects).where(eq(projects.id, ctx.job.projectId)).get();
      const rawPrompt = String(payload['prompt'] ?? '').trim();
      if (!rawPrompt) {
        throw new ProviderError('VALIDATION_ERROR', '生图任务缺少 prompt 提示词。');
      }

      const assetId = typeof payload['assetId'] === 'string' ? payload['assetId'] : ctx.job.targetEntityId;
      const ownerAsset =
        slot !== 'shot_first_frame' && slot !== 'canvas_freeform' && assetId
          ? db.select().from(assets).where(eq(assets.id, assetId)).get()
          : undefined;

      const stylePreset = resolveProjectStylePreset(db, project?.visualStylePreset);
      const fallbackStyleText = stylePreset ? undefined : project?.visualStylePreset || undefined;
      const isCharacterStudioSlot =
        slot === 'wardrobe' || (slot === 'asset_portrait' && ownerAsset?.assetType === 'character');
      const compiledStyle = isCharacterStudioSlot
        ? compileCharacterStudioPrompt({
            basePrompt: rawPrompt,
            preset: stylePreset,
            visualStylePreset: fallbackStyleText,
            assetName: ownerAsset?.name,
            continuityBrief: ownerAsset?.continuityBrief,
            poseMode: slot === 'wardrobe' ? 'wardrobe' : 'portrait',
          })
        : compileImageStylePrompt({
            basePrompt: buildNonCharacterSlotPrompt(rawPrompt, slot, ownerAsset?.assetType ?? null),
            preset: stylePreset,
            visualStylePreset: fallbackStyleText,
          });

      // 注入一致性图生图参考锚点：造型/视角单图锚定主定妆卡，分镜首帧锚定角色主定妆与无人空镜
      let referenceImages: LocalMediaDescriptor[] = [];
      if (slot === 'wardrobe') {
        referenceImages = resolveAssetPortraitReference(
          db,
          mediaIngest,
          ownerAsset?.identityPortraitMediaId,
        );
      } else if (slot === 'shot_first_frame' && ctx.job.targetEntityId) {
        referenceImages = resolveShotReferenceImagesForStills(db, mediaIngest, ctx.job.targetEntityId);
      }

      ctx.reportProgress(20, `正在调用「${config.name}」生成图像...`);

      const genRes = await plugin.image!.generateImage(
        {
          modelId,
          prompt: compiledStyle.prompt,
          negativePrompt: compiledStyle.negativePrompt || undefined,
          aspectRatio: String(payload['aspectRatio'] ?? project?.aspectRatio ?? '16:9') as AspectRatio,
          ...(referenceImages.length > 0 ? { referenceImages } : {}),
        },
        { config, httpClient, mediaProcessor, s3Staging, gcpAuthProvider, grokAuthProvider, signal: ctx.signal },
      );

      ctx.reportProgress(65, '正在校验并落盘三级缩略图...');

      let imgBuffer: Buffer;
      let mimeType = genRes.mimeType || 'image/png';
      if (genRes.imageBase64) {
        imgBuffer = Buffer.from(genRes.imageBase64, 'base64');
      } else if (genRes.imageUrl) {
        const dl = await httpClient.request({
          url: genRes.imageUrl,
          method: 'GET',
          allowLocalService: config.isLocalService,
          signal: ctx.signal,
        });
        if (!dl.ok || !dl.bodyBase64) {
          throw new ProviderError('PROVIDER_UPSTREAM_ERROR', `下载生成图像失败（HTTP ${dl.status}）。`);
        }
        imgBuffer = Buffer.from(dl.bodyBase64, 'base64');
        mimeType = dl.headers['content-type'] ?? mimeType;
      } else {
        throw new ProviderError('PROVIDER_UPSTREAM_ERROR', '图像渠道未返回图片地址或 Base64 载荷。');
      }

      const mediaRef = await mediaIngest.ingest({
        projectId: ctx.job.projectId,
        mediaKind: 'image',
        mimeType,
        buffer: imgBuffer,
      });

      const ownerType =
        slot === 'wardrobe'
          ? 'wardrobe'
          : slot === 'shot_first_frame'
            ? 'shot'
            : slot === 'canvas_freeform'
              ? 'canvas_node'
              : 'asset';
      const ownerId = ctx.job.targetEntityId ?? '';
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

      let casApplied = false;
      const expectedEpoch = ctx.job.expectedEpoch;
      if (slot === 'asset_portrait' && ownerId) {
        const res = db
          .update(assets)
          .set({ identityPortraitMediaId: mediaRef.id, updatedAt: now })
          .where(
            expectedEpoch !== null
              ? and(eq(assets.id, ownerId), eq(assets.portraitEpoch, expectedEpoch))
              : eq(assets.id, ownerId),
          )
          .run();
        casApplied = res.changes > 0;
      } else if (slot === 'wardrobe' && ownerId) {
        const res = db
          .update(assetWardrobes)
          .set({ wardrobeMediaId: mediaRef.id, updatedAt: now })
          .where(
            expectedEpoch !== null
              ? and(eq(assetWardrobes.id, ownerId), eq(assetWardrobes.epoch, expectedEpoch))
              : eq(assetWardrobes.id, ownerId),
          )
          .run();
        casApplied = res.changes > 0;
      } else if (slot === 'shot_first_frame' && ownerId) {
        const res = db
          .update(shots)
          .set({ activeImageTakeId: takeId, updatedAt: now })
          .where(
            expectedEpoch !== null
              ? and(eq(shots.id, ownerId), eq(shots.imageEpoch, expectedEpoch))
              : eq(shots.id, ownerId),
          )
          .run();
        casApplied = res.changes > 0;
      } else if (slot === 'canvas_freeform' && ownerId) {
        const nodeRow = db.select().from(canvasNodes).where(eq(canvasNodes.id, ownerId)).get();
        if (nodeRow) {
          const prevPayload = nodeRow.freeformPayloadJson
            ? (JSON.parse(nodeRow.freeformPayloadJson) as Record<string, unknown>)
            : {};
          const prevTakeIds = Array.isArray(prevPayload['takeIds'])
            ? (prevPayload['takeIds'] as string[])
            : [];
          const nextPayload = {
            ...prevPayload,
            takeIds: [...prevTakeIds, takeId],
            activeTakeId: takeId,
          };
          db.update(canvasNodes)
            .set({ freeformPayloadJson: JSON.stringify(nextPayload), updatedAt: now })
            .where(eq(canvasNodes.id, ownerId))
            .run();
          casApplied = true;
        }
      }

      const est = plugin.estimateCost({ modality: 'image', modelId, count: 1 }, config.pricingSettings);
      const costUsd = est.estimatedCostUsd;
      db.insert(usageLedger)
        .values({
          id: createEntityId(ID_PREFIXES.usage),
          jobId: ctx.job.id,
          providerConfigId: config.id,
          modality: 'image',
          modelId,
          unitType: 'image',
          unitCount: 1,
          costUsd,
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
          patch: { takeId, mediaFileId: mediaRef.id, slot, casApplied },
        },
        ctx.job.projectId,
      );

      ctx.reportProgress(100, casApplied ? '图像已落盘并设为当前槽位' : '图像已归档至历史 Take');
      return {
        kind: 'succeeded',
        result: { takeId, mediaFileId: mediaRef.id, slot, casApplied, referenceCount: referenceImages.length },
        actualCostUsd: costUsd,
      };
    },
  });
}
