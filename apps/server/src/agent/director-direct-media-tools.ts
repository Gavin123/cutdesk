import {
  compileImageStylePrompt,
  createDefaultProviderRegistry,
  ProviderError,
  type CanonicalVideoReferenceSlot,
  type LocalMediaDescriptor,
} from '@cutdesk/providers';
import type { AspectRatio, DirectorRichMediaItem } from '@cutdesk/shared';
import { and, eq } from 'drizzle-orm';
import { mediaFiles, projects } from '../db/schema/foundation.js';
import { resolveImageChannel } from '../engine/asset-job-handlers.js';
import { resolveDiskMediaDescriptor } from '../engine/shot-video-builder.js';
import { resolveVideoChannel } from '../engine/video-job-handler.js';
import { resolveProjectStylePreset } from '../styles/style-preset-store.js';
import {
  buildDirectProviderContext,
  buildPreviewImagesForVision,
  buildVideoPreviewFrameForVision,
  makeDirectMediaId,
  resolveImagePayloadBuffer,
  resolveMergedReferenceDescriptors,
  resolveVideoPayloadBuffer,
  sleepWithAbort,
} from './director-direct-media-helpers.js';
import type { DirectorToolBuildDeps } from './director-tools.js';
import type { EngineTool } from './pi-adapter/session-port.js';

const IMAGE_ASPECT_RATIOS = new Set(['16:9', '9:16', '3:4', '4:3', '1:1']);
const VIDEO_ASPECT_RATIOS = new Set(['16:9', '9:16', '1:1']);
const MAX_VIDEO_POLL_ATTEMPTS = 180;

/** 构建聊天内直出图片与视频预览工具（0 延迟骨架预占 SSE + 完成后同 ID 替换并持久化） */
export function buildDirectorDirectMediaTools(deps: DirectorToolBuildDeps): EngineTool[] {
  const generateImagePreview: EngineTool = {
    name: 'generate_image_preview',
    label: '生成概念图',
    description:
      '在聊天内直接生成 1~4 张概念图/垫图变体（单次快速创作免审批弹窗），调用前立刻广播骨架预占卡，完成后同 ID 替换为高清图片并永久落盘。',
    safetyClass: 'reversible_mutation',
    executionMode: 'sequential',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '生图提示词（描述构图、光影与主体细节）' },
        label: { type: 'string', description: '图片卡片标题，如「赛博雨夜概念图」' },
        aspectRatio: { type: 'string', enum: ['16:9', '9:16', '3:4', '4:3', '1:1'] },
        count: { type: 'integer', minimum: 1, maximum: 4, description: '生成张数（1~4，默认 1）' },
        referenceMediaIds: { type: 'array', items: { type: 'string' }, maxItems: 4 },
        providerConfigId: { type: 'string', description: '可选图像渠道 ID，省略则用默认图像渠道' },
      },
      required: ['prompt'],
    },
    execute: async (callId, params, signal) => {
      if (!deps.mediaIngest) {
        throw new ProviderError('INTERNAL_ERROR', '当前服务未注入 mediaIngest，无法落盘生成图像。');
      }
      const rawPrompt = typeof params['prompt'] === 'string' ? params['prompt'].trim() : '';
      if (!rawPrompt) throw new ProviderError('VALIDATION_ERROR', '生图提示词 prompt 不能为空。');

      const explicitProviderId =
        typeof params['providerConfigId'] === 'string' && params['providerConfigId'].trim()
          ? params['providerConfigId'].trim()
          : null;
      const { config, defaultModelId } = resolveImageChannel(deps.db, deps.masterKey, explicitProviderId);
      const modelId = defaultModelId;
      if (!modelId) {
        throw new ProviderError('VALIDATION_ERROR', `图像渠道「${config.name}」未配置默认模型 ID。`);
      }
      const plugin = (deps.providerRegistry ?? createDefaultProviderRegistry()).getForModality(config.providerId, 'image');

      const rawRatio = typeof params['aspectRatio'] === 'string' ? params['aspectRatio'] : '16:9';
      const aspectRatio = (IMAGE_ASPECT_RATIOS.has(rawRatio) ? rawRatio : '16:9') as AspectRatio;
      const count =
        typeof params['count'] === 'number' && Number.isFinite(params['count'])
          ? Math.max(1, Math.min(4, Math.floor(params['count'])))
          : 1;
      const baseLabel =
        typeof params['label'] === 'string' && params['label'].trim() ? params['label'].trim().slice(0, 80) : '概念图';

      const project = deps.db.select().from(projects).where(eq(projects.id, deps.projectId)).get();
      const stylePreset = resolveProjectStylePreset(deps.db, project?.visualStylePreset);
      const styled = compileImageStylePrompt({
        basePrompt: rawPrompt,
        preset: stylePreset,
        visualStylePreset: stylePreset ? undefined : project?.visualStylePreset || undefined,
      });
      const referenceImages = resolveMergedReferenceDescriptors(deps, params['referenceMediaIds']);

      const placeholders: DirectorRichMediaItem[] = Array.from({ length: count }, (_, idx) => ({
        id: makeDirectMediaId('drm_img', idx),
        kind: 'image',
        url: 'pending://image',
        thumbUrl: null,
        mediaFileId: null,
        label: count > 1 ? `${baseLabel} #${idx + 1}` : baseLabel,
        prompt: rawPrompt,
        aspectRatio,
        model: modelId,
        provider: config.name,
        status: 'processing',
      }));
      deps.emitRichMedia?.(placeholders, callId);

      const providerCtx = buildDirectProviderContext(deps, config, signal);
      const finalItems = await Promise.all(
        placeholders.map(async (placeholder) => {
          try {
            const genRes = await plugin.image!.generateImage(
              {
                modelId,
                prompt: styled.prompt,
                negativePrompt: styled.negativePrompt || undefined,
                aspectRatio,
                ...(referenceImages.length > 0 ? { referenceImages } : {}),
              },
              providerCtx,
            );
            const { buffer, mimeType } = await resolveImagePayloadBuffer({
              deps,
              config,
              imageBase64: genRes.imageBase64,
              imageUrl: genRes.imageUrl,
              defaultMimeType: genRes.mimeType,
              signal,
            });
            const ingested = await deps.mediaIngest!.ingest({
              projectId: deps.projectId,
              mediaKind: 'image',
              mimeType,
              buffer,
            });
            const completed: DirectorRichMediaItem = {
              ...placeholder,
              url: ingested.previewUrl ?? ingested.originalUrl,
              thumbUrl: ingested.thumbUrl,
              mediaFileId: ingested.id,
              status: 'completed',
            };
            deps.emitRichMedia?.([completed], callId);
            return completed;
          } catch (err) {
            if (signal?.aborted) {
              return { ...placeholder, status: 'failed' as const, error: '已停止生成' };
            }
            const failed: DirectorRichMediaItem = {
              ...placeholder,
              status: 'failed',
              error: err instanceof Error ? err.message : '图像生成失败',
            };
            deps.emitRichMedia?.([failed], callId);
            return failed;
          }
        }),
      );

      if (signal?.aborted) {
        throw new ProviderError('CANCELLED', '概念图生成已被用户停止。');
      }
      const mediaFileIds = finalItems.map((i) => (i.status === 'completed' ? i.mediaFileId : null)).filter((id): id is string => Boolean(id));
      const completedCount = mediaFileIds.length;
      if (completedCount === 0) {
        throw new ProviderError('PROVIDER_UPSTREAM_ERROR', finalItems[0]?.error ?? '概念图生成全部失败。');
      }

      const visionImages = await buildPreviewImagesForVision(deps, finalItems);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              completedCount,
              totalCount: count,
              aspectRatio,
              referenceCount: referenceImages.length,
              richMedia: finalItems,
            }),
          },
          ...visionImages,
        ],
        richMedia: finalItems,
        details: { mediaFileIds },
        compactSummary: `[直出概念图] 已生成 ${completedCount}/${count} 张「${baseLabel}」(${aspectRatio})。`,
      };
    },
  };

  const generateVideoPreview: EngineTool = {
    name: 'generate_video_preview',
    label: '生成视频预览',
    description:
      '在聊天内直接生成 1 条短视频预览（单次试验免审批弹窗），调用前立刻广播视频预占卡，轮询完成后落盘并同 ID 替换为可播放视频。',
    safetyClass: 'reversible_mutation',
    executionMode: 'sequential',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '视频画面与运镜提示词' },
        label: { type: 'string', description: '视频预览卡片标题' },
        aspectRatio: { type: 'string', enum: ['16:9', '9:16', '1:1'] },
        durationSec: { type: 'integer', minimum: 2, maximum: 15, description: '目标时长（2~15 秒，默认 5 秒）' },
        firstFrameMediaId: { type: 'string', description: '可选首帧媒体 ID（省略且本轮有用户垫图时自动取首张）' },
        referenceMediaIds: { type: 'array', items: { type: 'string' }, maxItems: 4 },
        generateAudio: { type: 'boolean', description: '是否启用模型原生声画同步，默认 false' },
        providerConfigId: { type: 'string', description: '可选视频渠道 ID，省略则用默认视频渠道' },
      },
      required: ['prompt'],
    },
    execute: async (callId, params, signal) => {
      if (!deps.mediaIngest) {
        throw new ProviderError('INTERNAL_ERROR', '当前服务未注入 mediaIngest，无法落盘预览视频。');
      }
      const rawPrompt = typeof params['prompt'] === 'string' ? params['prompt'].trim() : '';
      if (!rawPrompt) throw new ProviderError('VALIDATION_ERROR', '视频提示词 prompt 不能为空。');

      const explicitProviderId =
        typeof params['providerConfigId'] === 'string' && params['providerConfigId'].trim()
          ? params['providerConfigId'].trim()
          : null;
      const { config, defaultModelId } = resolveVideoChannel(deps.db, deps.masterKey, explicitProviderId);
      const modelId = defaultModelId ?? (config.providerId === 'mock-studio' ? 'mock-seedance-2.5' : null);
      if (!modelId) {
        throw new ProviderError('VALIDATION_ERROR', `视频渠道「${config.name}」未配置默认模型 ID。`);
      }
      const plugin = (deps.providerRegistry ?? createDefaultProviderRegistry()).getForModality(config.providerId, 'video');

      const rawRatio = typeof params['aspectRatio'] === 'string' ? params['aspectRatio'] : '16:9';
      const aspectRatio = (VIDEO_ASPECT_RATIOS.has(rawRatio) ? rawRatio : '16:9') as AspectRatio;
      const durationSec =
        typeof params['durationSec'] === 'number' && Number.isFinite(params['durationSec'])
          ? Math.max(2, Math.min(15, Math.round(params['durationSec'])))
          : 5;
      const label =
        typeof params['label'] === 'string' && params['label'].trim() ? params['label'].trim().slice(0, 80) : '视频预览';

      const placeholder: DirectorRichMediaItem = {
        id: makeDirectMediaId('drm_vid', 0),
        kind: 'video',
        url: 'pending://video',
        thumbUrl: null,
        mediaFileId: null,
        label,
        prompt: rawPrompt,
        aspectRatio,
        durationSec,
        model: modelId,
        provider: config.name,
        status: 'processing',
      };
      deps.emitRichMedia?.([placeholder], callId);

      try {
        const turnAtts = deps.getTurnAttachments?.() ?? [];
        const firstFrameId =
          (typeof params['firstFrameMediaId'] === 'string' && params['firstFrameMediaId'].trim()) ||
          turnAtts.find((a) => Boolean(a.mediaFileId))?.mediaFileId ||
          null;
        let firstFrameDesc: LocalMediaDescriptor | undefined;
        let firstFrameThumbUrl: string | null = null;
        if (firstFrameId) {
          const ffRow = deps.db
            .select()
            .from(mediaFiles)
            .where(and(eq(mediaFiles.id, firstFrameId), eq(mediaFiles.projectId, deps.projectId)))
            .get();
          if (ffRow) {
            firstFrameDesc = resolveDiskMediaDescriptor(new Map([[ffRow.id, ffRow]]), deps.mediaIngest, ffRow.id) ?? undefined;
            firstFrameThumbUrl = ffRow.thumbRelPath ? `/api/v1/media/${ffRow.id}/thumb` : `/api/v1/media/${ffRow.id}/original`;
          }
        }

        const refDescs = resolveMergedReferenceDescriptors(
          deps,
          params['referenceMediaIds'],
          firstFrameDesc ? new Set([firstFrameDesc.mediaFileId]) : new Set(),
        );
        const references: CanonicalVideoReferenceSlot[] = refDescs.map((media, i) => ({
          role: 'scene_env',
          label: `参考图 ${i + 1}`,
          semanticTag: `参考图${i + 1}`,
          media,
        }));

        const project = deps.db.select().from(projects).where(eq(projects.id, deps.projectId)).get();
        const providerCtx = buildDirectProviderContext(deps, config, signal);
        const submitted = await plugin.video!.submitTask(
          {
            modelId,
            semanticPrompt: rawPrompt,
            aspectRatio,
            durationSec,
            visualStylePreset: project?.visualStylePreset || undefined,
            references,
            ...(firstFrameDesc ? { firstFrame: firstFrameDesc } : {}),
            generateAudio: params['generateAudio'] === true,
          },
          providerCtx,
        );

        let videoUrl = submitted.videoUrl;
        let videoBase64 = submitted.videoBase64;
        if (submitted.status !== 'succeeded') {
          if (!submitted.externalTaskId) {
            throw new ProviderError('PROVIDER_UPSTREAM_ERROR', '视频渠道未返回可轮询的 externalTaskId。');
          }
          const pollIntervalMs = config.providerId === 'mock-studio' ? 10 : 2000;
          let succeeded = false;
          for (let attempt = 0; attempt < MAX_VIDEO_POLL_ATTEMPTS; attempt += 1) {
            if (signal?.aborted) {
              await plugin.video!.cancelTask?.(submitted.externalTaskId, providerCtx);
              throw new ProviderError('CANCELLED', '视频预览生成已被取消。');
            }
            await sleepWithAbort(pollIntervalMs, signal);
            const polled = await plugin.video!.pollTask(submitted.externalTaskId, providerCtx);
            if (polled.status === 'succeeded') {
              videoUrl = polled.videoUrl;
              videoBase64 = polled.videoBase64;
              succeeded = true;
              break;
            }
            if (polled.status === 'failed') {
              throw new ProviderError(polled.errorCode ?? 'PROVIDER_UPSTREAM_ERROR', polled.errorMessage ?? '视频生成失败。');
            }
          }
          if (!succeeded) {
            throw new ProviderError('PROVIDER_TIMEOUT', '视频预览轮询超时，请稍后重试。');
          }
        }

        const { buffer, mimeType } = await resolveVideoPayloadBuffer({
          deps,
          config,
          seed: placeholder.id,
          durationSec,
          videoBase64,
          videoUrl,
          signal,
        });
        const ingested = await deps.mediaIngest.ingest({
          projectId: deps.projectId,
          mediaKind: 'video',
          mimeType,
          buffer,
          durationMs: Math.round(durationSec * 1000),
        });
        const completed: DirectorRichMediaItem = {
          ...placeholder,
          url: ingested.originalUrl,
          thumbUrl: firstFrameThumbUrl ?? ingested.thumbUrl,
          mediaFileId: ingested.id,
          status: 'completed',
        };
        deps.emitRichMedia?.([completed], callId);

        const frameBlock = await buildVideoPreviewFrameForVision(deps, ingested.id, durationSec);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                mediaFileId: ingested.id,
                url: ingested.originalUrl,
                aspectRatio,
                durationSec,
                richMedia: [completed],
              }),
            },
            ...(frameBlock ? [frameBlock] : []),
          ],
          richMedia: [completed],
          details: { mediaFileIds: [ingested.id] },
          compactSummary: `[直出视频预览] 已生成 ${durationSec}s 视频「${label}」(${aspectRatio})。`,
        };
      } catch (err) {
        if (!signal?.aborted) {
          const failed: DirectorRichMediaItem = {
            ...placeholder,
            status: 'failed',
            error: err instanceof Error ? err.message : '视频预览生成失败',
          };
          deps.emitRichMedia?.([failed], callId);
        }
        throw err;
      }
    },
  };

  return [generateImagePreview, generateVideoPreview];
}
