import {
  ProviderError,
  type CanonicalVideoRequest,
  type MediaProcessorPort,
  type ProviderPluginRegistry,
  type ProviderRuntimeConfig,
  type S3StagingUploadPort,
  type SafeHttpClientPort,
} from '@cutdesk/providers';
import type { AspectRatio } from '@cutdesk/shared';
import { eq } from 'drizzle-orm';
import type { CutDeskDb } from '../db/client.js';
import { modalityDefaults, projects, providerConfigs } from '../db/schema/foundation.js';
import type { MediaIngestService } from '../media/ingest.js';
import { createGcpAuthProvider } from '../providers/gcp-vertex-auth.js';
import { createGrokAuthProvider } from '../providers/grok-build-auth.js';
import { toRuntimeProviderConfig } from '../routes/provider-mapper.js';
import type { DurableJobEngine } from './job-engine.js';
import { buildShotVideoRequest } from './shot-video-builder.js';
import { finalizeShotVideoTake } from './shot-video-finalizer.js';
import type { SseHub } from './sse-hub.js';

export interface VideoGenerateHandlerDeps {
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

/** 按精确 providerConfigId（或 video 默认路由）解析运行期视频渠道，严禁静默降级 mock 或跨模态串台 */
export function resolveVideoChannel(
  db: CutDeskDb,
  masterKey: Buffer,
  providerConfigId: string | null,
): { config: ProviderRuntimeConfig; defaultModelId: string | null } {
  let effectiveConfigId = providerConfigId;
  let routeDefaultModel: string | null = null;

  if (!effectiveConfigId) {
    const def = db
      .select()
      .from(modalityDefaults)
      .where(eq(modalityDefaults.modality, 'video'))
      .get();
    if (!def) {
      throw new ProviderError(
        'PROVIDER_NOT_FOUND',
        '尚未配置默认视频生成渠道（video），请先在设置中心添加渠道并绑定默认路由。',
      );
    }
    effectiveConfigId = def.providerConfigId;
    routeDefaultModel = def.modelId;
  }

  const row = db.select().from(providerConfigs).where(eq(providerConfigs.id, effectiveConfigId)).get();
  if (!row) {
    throw new ProviderError('PROVIDER_NOT_FOUND', `目标视频渠道 "${effectiveConfigId}" 不存在。`);
  }
  if (row.modality !== 'video') {
    throw new ProviderError(
      'PROVIDER_MODALITY_MISMATCH',
      `渠道「${row.name}」的模态为 ${row.modality}，严禁用于 video 生成任务。`,
    );
  }
  if (!row.enabled) {
    throw new ProviderError('PROVIDER_DISABLED', `渠道「${row.name}」已停用，拒绝静默切换至其他渠道。`);
  }

  return {
    config: toRuntimeProviderConfig(row, masterKey),
    defaultModelId: routeDefaultModel ?? row.defaultModel,
  };
}

/** 注册 video_generate 异步处理器（与 compileShotDialectPreview 同源构建参考图/首帧/画幅，并持久化方言与用量流水） */
export function registerVideoGenerateJobHandler(deps: VideoGenerateHandlerDeps): void {
  const { db, masterKey, httpClient, mediaProcessor, s3Staging, providerRegistry, mediaIngest, sseHub, jobEngine } =
    deps;
  const gcpAuthProvider = createGcpAuthProvider(httpClient);
  const grokAuthProvider = createGrokAuthProvider(mediaIngest.dataDir, httpClient);

  jobEngine.registerHandler('video_generate', {
    async execute(ctx) {
      const { config: runtimeCfg, defaultModelId } = resolveVideoChannel(
        db,
        masterKey,
        ctx.job.providerConfigId,
      );
      const plugin = providerRegistry.getForModality(runtimeCfg.providerId, 'video');
      const modelId = ctx.job.modelId ?? defaultModelId;
      if (!modelId) {
        throw new ProviderError('VALIDATION_ERROR', `渠道「${runtimeCfg.name}」未指定视频模型 ID。`);
      }

      const payload = ctx.job.payload;
      let videoReq: CanonicalVideoRequest;
      if (ctx.job.targetEntityType === 'shot' && ctx.job.targetEntityId) {
        videoReq = buildShotVideoRequest(db, mediaIngest, {
          shotId: ctx.job.targetEntityId,
          modelId,
          mode: 'execution',
        }).request;
      } else {
        const prj = db.select().from(projects).where(eq(projects.id, ctx.job.projectId)).get();
        videoReq = {
          modelId,
          semanticPrompt: String(payload['semanticPrompt'] ?? '镜头动作演练'),
          aspectRatio:
            (payload['aspectRatio'] as AspectRatio | undefined) ??
            (prj?.aspectRatio as AspectRatio | undefined) ??
            '16:9',
          durationSec: typeof payload['durationSec'] === 'number' ? payload['durationSec'] : 5,
          visualStylePreset:
            typeof payload['visualStylePreset'] === 'string'
              ? payload['visualStylePreset']
              : prj?.visualStylePreset || undefined,
          references: [],
        };
      }

      ctx.reportProgress(10, '正在编译方言并提交四维一致性视频任务');
      const submitted = await plugin.video!.submitTask(videoReq, {
        config: runtimeCfg,
        httpClient,
        mediaProcessor,
        s3Staging,
        gcpAuthProvider,
        grokAuthProvider,
        signal: ctx.signal,
      });

      const costEstimate = plugin.estimateCost(
        { modality: 'video', modelId, durationSec: videoReq.durationSec, count: 1 },
        runtimeCfg.pricingSettings,
      );

      if (submitted.status === 'succeeded') {
        if (ctx.job.targetEntityType === 'shot' && ctx.job.targetEntityId) {
          const persisted = await finalizeShotVideoTake({
            deps: { db, httpClient, mediaIngest, sseHub },
            projectId: ctx.job.projectId,
            shotId: ctx.job.targetEntityId,
            expectedEpoch: ctx.job.expectedEpoch,
            providerConfigId: runtimeCfg.id,
            providerId: runtimeCfg.providerId,
            isLocalService: runtimeCfg.isLocalService,
            modelId,
            jobId: ctx.job.id,
            compiledPrompt: submitted.compiledPrompt,
            durationSec: videoReq.durationSec,
            costUsd: costEstimate.estimatedCostUsd,
            videoBase64: submitted.videoBase64,
            videoUrl: submitted.videoUrl,
            signal: ctx.signal,
          });
          return {
            kind: 'succeeded',
            actualCostUsd: costEstimate.estimatedCostUsd,
            result: {
              ...persisted,
              videoUrl: submitted.videoUrl,
              compiledPrompt: submitted.compiledPrompt,
              warnings: submitted.warnings,
            },
          };
        }
        return {
          kind: 'succeeded',
          actualCostUsd: costEstimate.estimatedCostUsd,
          result: {
            videoUrl: submitted.videoUrl,
            videoBase64: submitted.videoBase64,
            compiledPrompt: submitted.compiledPrompt,
            warnings: submitted.warnings,
          },
        };
      }

      return {
        kind: 'polling',
        externalTaskId: submitted.externalTaskId!,
        progressPct: 15,
        progressMsg: '上游已受理，等待视频渲染',
        payloadPatch: {
          compiledPrompt: submitted.compiledPrompt,
          resolvedDurationSec: videoReq.durationSec,
          resolvedModelId: modelId,
          estimatedCostUsd: costEstimate.estimatedCostUsd,
        },
      };
    },

    async poll(externalTaskId, ctx) {
      const { config: runtimeCfg, defaultModelId } = resolveVideoChannel(
        db,
        masterKey,
        ctx.job.providerConfigId,
      );
      const plugin = providerRegistry.getForModality(runtimeCfg.providerId, 'video');
      const pollRes = await plugin.video!.pollTask(externalTaskId, {
        config: runtimeCfg,
        httpClient,
        mediaProcessor,
        gcpAuthProvider,
        grokAuthProvider,
        signal: ctx.signal,
      });

      if (pollRes.status === 'succeeded') {
        const resolvedModelId =
          (typeof ctx.job.payload['resolvedModelId'] === 'string'
            ? ctx.job.payload['resolvedModelId']
            : null) ??
          ctx.job.modelId ??
          defaultModelId ??
          'video-model';
        const durationSec =
          typeof ctx.job.payload['resolvedDurationSec'] === 'number'
            ? ctx.job.payload['resolvedDurationSec']
            : typeof ctx.job.payload['durationSec'] === 'number'
              ? ctx.job.payload['durationSec']
              : 5;
        const costUsd =
          typeof ctx.job.payload['estimatedCostUsd'] === 'number'
            ? ctx.job.payload['estimatedCostUsd']
            : plugin.estimateCost(
                { modality: 'video', modelId: resolvedModelId, durationSec, count: 1 },
                runtimeCfg.pricingSettings,
              ).estimatedCostUsd;
        const compiledPrompt =
          typeof ctx.job.payload['compiledPrompt'] === 'string' &&
          ctx.job.payload['compiledPrompt'].length > 0
            ? ctx.job.payload['compiledPrompt']
            : String(ctx.job.payload['semanticPrompt'] ?? '');

        if (ctx.job.targetEntityType === 'shot' && ctx.job.targetEntityId) {
          const persisted = await finalizeShotVideoTake({
            deps: { db, httpClient, mediaIngest, sseHub },
            projectId: ctx.job.projectId,
            shotId: ctx.job.targetEntityId,
            expectedEpoch: ctx.job.expectedEpoch,
            providerConfigId: runtimeCfg.id,
            providerId: runtimeCfg.providerId,
            isLocalService: runtimeCfg.isLocalService,
            modelId: resolvedModelId,
            jobId: ctx.job.id,
            compiledPrompt,
            durationSec,
            costUsd,
            videoBase64: pollRes.videoBase64,
            videoUrl: pollRes.videoUrl,
            signal: ctx.signal,
          });
          return {
            status: 'succeeded',
            progressPct: 100,
            actualCostUsd: costUsd,
            result: { ...persisted, compiledPrompt, videoUrl: pollRes.videoUrl },
          };
        }
        return {
          status: 'succeeded',
          progressPct: 100,
          actualCostUsd: costUsd,
          result: { videoUrl: pollRes.videoUrl, videoBase64: pollRes.videoBase64, compiledPrompt },
        };
      }
      if (pollRes.status === 'failed') {
        return {
          status: 'failed',
          errorCode: pollRes.errorCode ?? 'PROVIDER_UPSTREAM_ERROR',
          errorMessage: pollRes.errorMessage ?? '上游视频任务失败',
        };
      }
      return { status: 'polling', progressPct: pollRes.progressPct, progressMsg: '视频渲染中' };
    },

    async cancel(externalTaskId, job) {
      const { config: runtimeCfg } = resolveVideoChannel(db, masterKey, job.providerConfigId);
      const plugin = providerRegistry.getForModality(runtimeCfg.providerId, 'video');
      if (!plugin.video?.cancelTask) return;
      await plugin.video.cancelTask(externalTaskId, {
        config: runtimeCfg,
        httpClient,
        mediaProcessor,
        gcpAuthProvider,
        grokAuthProvider,
      });
    },
  });
}
