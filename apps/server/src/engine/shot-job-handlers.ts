import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ProviderError,
  type MediaProcessorPort,
  type ProviderPluginRegistry,
  type S3StagingUploadPort,
  type SafeHttpClientPort,
} from '@cutdesk/providers';
import { ID_PREFIXES, type DialogueLine, type VoiceBinding } from '@cutdesk/shared';
import { and, eq } from 'drizzle-orm';
import { createEntityId, type CutDeskDb } from '../db/client.js';
import { mediaFiles, providerConfigs, usageLedger } from '../db/schema/foundation.js';
import { assets, shots, takes } from '../db/schema/production.js';
import {
  estimateNaturalSpeedForDuration,
  fitAudioBufferToTargetDuration,
} from '../media/audio-duration-control.js';
import {
  concatAudioBuffersToWav,
  extractTailFramePng,
  probeFfmpegCapabilities,
} from '../media/ffmpeg-runner.js';
import type { MediaIngestService } from '../media/ingest.js';
import { createGcpAuthProvider } from '../providers/gcp-vertex-auth.js';
import { toRuntimeProviderConfig } from '../routes/provider-mapper.js';
import { nextTakeVersionNo } from './asset-job-handlers.js';
import type { DurableJobEngine } from './job-engine.js';
import type { SseHub } from './sse-hub.js';

export { finalizeShotVideoTake } from './shot-video-finalizer.js';

export interface ShotJobHandlersDeps {
  db: CutDeskDb;
  dataDir: string;
  masterKey: Buffer;
  httpClient: SafeHttpClientPort;
  mediaProcessor: MediaProcessorPort;
  s3Staging: S3StagingUploadPort;
  providerRegistry: ProviderPluginRegistry;
  mediaIngest: MediaIngestService;
  sseHub: SseHub;
  jobEngine: DurableJobEngine;
}

/** 校验单句台词的角色精确 TTS 绑定与渠道启用态（Fail-Fast 严禁串音或回退 mock 模型名） */
function resolveLineTtsTarget(
  db: CutDeskDb,
  masterKey: Buffer,
  line: DialogueLine,
  shotNo: number,
) {
  if (!line.characterAssetId) {
    throw new ProviderError(
      'VALIDATION_ERROR',
      `第 ${shotNo} 镜台词「${line.speakerName}」未关联角色资产，无法绑定精确 TTS 音色。`,
    );
  }
  const speaker = db.select().from(assets).where(eq(assets.id, line.characterAssetId)).get();
  if (!speaker?.voiceBindingJson) {
    throw new ProviderError(
      'VALIDATION_ERROR',
      `台词角色「${line.speakerName}」尚未绑定精确 TTS 渠道与音色，请先前往资产工坊绑定。`,
    );
  }
  const binding = JSON.parse(speaker.voiceBindingJson) as VoiceBinding;
  const provRow = db
    .select()
    .from(providerConfigs)
    .where(eq(providerConfigs.id, binding.providerConfigId))
    .get();
  if (!provRow || provRow.modality !== 'tts' || !provRow.enabled) {
    throw new ProviderError(
      'PROVIDER_DISABLED',
      `角色「${speaker.name}」绑定的 TTS 渠道不可用或已停用，拒绝静默切换其他配音通道。`,
    );
  }
  const modelId =
    provRow.defaultModel ?? (provRow.providerId === 'mock-studio' ? 'mock-voice-tts' : null);
  if (!modelId) {
    throw new ProviderError('VALIDATION_ERROR', `TTS 渠道「${provRow.name}」未配置默认语音模型 ID。`);
  }
  return {
    speaker,
    binding,
    provRow,
    runtimeCfg: toRuntimeProviderConfig(provRow, masterKey),
    modelId,
  };
}

/** 注册 M1.4 角色配音合成（tts_synthesize）与尾帧接首帧抽取（tail_frame_extract）异步处理器 */
export function registerShotJobHandlers(deps: ShotJobHandlersDeps): void {
  const { db, masterKey, httpClient, mediaProcessor, s3Staging, providerRegistry, mediaIngest, sseHub, jobEngine } =
    deps;
  const gcpAuthProvider = createGcpAuthProvider(httpClient);

  jobEngine.registerHandler('tts_synthesize', {
    async execute(ctx) {
      const shotId = ctx.job.targetEntityId;
      if (!shotId) throw new ProviderError('VALIDATION_ERROR', '配音任务缺少目标分镜 ID。');
      const shot = db.select().from(shots).where(eq(shots.id, shotId)).get();
      if (!shot) throw new ProviderError('NOT_FOUND', `目标分镜 "${shotId}" 不存在。`);

      const lines = JSON.parse(shot.dialogueLinesJson) as DialogueLine[];
      if (lines.length === 0) {
        throw new ProviderError('VALIDATION_ERROR', `第 ${shot.shotNo} 镜没有需要合成的台词。`);
      }

      // 逐句前置校验全部角色的精确 TTS 绑定，避免合成半途失败浪费费用
      const resolvedLines = lines.map((line) => ({
        line,
        target: resolveLineTtsTarget(db, masterKey, line, shot.shotNo),
      }));

      const segmentBuffers: Array<{ buffer: Buffer; mimeType: string }> = [];
      let totalDurationMs = 0;
      let totalCostUsd = 0;
      const now = new Date().toISOString();

      for (let i = 0; i < resolvedLines.length; i += 1) {
        const { line, target } = resolvedLines[i]!;
        const plugin = providerRegistry.getForModality(target.provRow.providerId, 'tts');
        const pct = Math.round(((i + 0.5) / (resolvedLines.length + 0.5)) * 80);
        ctx.reportProgress(pct, `正在按「${target.speaker.name}」绑定音色合成第 ${i + 1}/${resolvedLines.length} 句...`);

        const targetDurationSec = line.targetDurationSec ?? target.binding.targetDurationSec ?? null;
        const durationMode = line.durationMode ?? target.binding.durationMode ?? 'natural';
        const baseSpeed = line.speedOverride ?? target.binding.baseSpeed;
        const appliedSpeed =
          targetDurationSec && durationMode !== 'natural'
            ? estimateNaturalSpeedForDuration({
                text: line.text,
                targetDurationSec,
                baseSpeed,
                mode: durationMode,
              })
            : baseSpeed;

        const audio = await plugin.tts!.synthesize(
          {
            modelId: target.modelId,
            voiceId: target.binding.voiceId,
            text: line.text,
            speed: appliedSpeed,
            format: 'wav',
            stylePrompt: target.binding.stylePrompt,
          },
          { config: target.runtimeCfg, httpClient, mediaProcessor, s3Staging, gcpAuthProvider, signal: ctx.signal },
        );

        const rawBuf = Buffer.from(audio.audioBase64, 'base64');
        if (targetDurationSec && durationMode !== 'natural') {
          const fitted = await fitAudioBufferToTargetDuration({
            buffer: rawBuf,
            mimeType: audio.mimeType,
            targetDurationSec,
            mode: durationMode,
            signal: ctx.signal,
          });
          segmentBuffers.push({ buffer: fitted.buffer, mimeType: fitted.mimeType });
          totalDurationMs += fitted.durationMs;
        } else {
          segmentBuffers.push({ buffer: rawBuf, mimeType: audio.mimeType });
          totalDurationMs += audio.durationMs ?? Math.round((shot.durationSec / resolvedLines.length) * 1000);
        }

        const est = plugin.estimateCost(
          { modality: 'tts', modelId: target.modelId, textChars: line.text.length },
          target.runtimeCfg.pricingSettings,
        );
        totalCostUsd += est.estimatedCostUsd;
        db.insert(usageLedger)
          .values({
            id: createEntityId(ID_PREFIXES.usage),
            jobId: ctx.job.id,
            providerConfigId: target.provRow.id,
            modality: 'tts',
            modelId: target.modelId,
            unitType: 'tts_1k_chars',
            unitCount: line.text.length / 1000,
            costUsd: est.estimatedCostUsd,
            createdAt: now,
          })
          .run();
      }

      let finalAudioBuf: Buffer;
      let finalMimeType: string;
      if (segmentBuffers.length === 1) {
        finalAudioBuf = segmentBuffers[0]!.buffer;
        finalMimeType = segmentBuffers[0]!.mimeType;
      } else {
        ctx.reportProgress(88, `正在拼接 ${segmentBuffers.length} 段多角色配音轨...`);
        finalAudioBuf = await concatAudioBuffersToWav(segmentBuffers, ctx.signal);
        finalMimeType = 'audio/wav';
      }

      const mediaRef = await mediaIngest.ingest({
        projectId: ctx.job.projectId,
        mediaKind: 'audio',
        mimeType: finalMimeType,
        buffer: finalAudioBuf,
        durationMs: totalDurationMs,
      });

      const primaryTarget = resolvedLines[0]!.target;
      const takeId = createEntityId(ID_PREFIXES.take);
      const versionNo = nextTakeVersionNo(db, 'shot', shot.id, 'tts');
      const combinedText = lines.map((l) => `${l.speakerName}: ${l.text}`).join('\n');
      db.insert(takes)
        .values({
          id: takeId,
          ownerType: 'shot',
          ownerId: shot.id,
          modality: 'tts',
          versionNo,
          mediaFileId: mediaRef.id,
          providerConfigId: primaryTarget.provRow.id,
          modelId: primaryTarget.modelId,
          compiledPromptSnapshot: combinedText,
          jobId: ctx.job.id,
          isStarred: false,
          createdAt: now,
        })
        .run();

      const casRes = db
        .update(shots)
        .set({ activeAudioTakeId: takeId, updatedAt: now })
        .where(
          ctx.job.expectedEpoch !== null
            ? and(eq(shots.id, shot.id), eq(shots.audioEpoch, ctx.job.expectedEpoch))
            : eq(shots.id, shot.id),
        )
        .run();
      const casApplied = casRes.changes > 0;

      sseHub.publish(
        {
          type: 'entity.updated',
          projectId: ctx.job.projectId,
          entityType: 'shot',
          entityId: shot.id,
          operation: 'patched',
          patch: { takeId, activeAudioTakeId: casApplied ? takeId : undefined },
        },
        ctx.job.projectId,
      );

      ctx.reportProgress(100, '角色配音已入库并绑定');
      return {
        kind: 'succeeded',
        result: { takeId, mediaFileId: mediaRef.id, casApplied, lineCount: lines.length },
        actualCostUsd: totalCostUsd,
      };
    },
  });

  jobEngine.registerHandler('tail_frame_extract', {
    async execute(ctx) {
      const targetShotId = ctx.job.targetEntityId;
      if (!targetShotId) throw new ProviderError('VALIDATION_ERROR', '抽帧任务缺少下游目标分镜 ID。');
      const targetShot = db.select().from(shots).where(eq(shots.id, targetShotId)).get();
      if (!targetShot) throw new ProviderError('NOT_FOUND', `目标分镜 "${targetShotId}" 不存在。`);

      const upstreamShotId =
        String(ctx.job.payload['upstreamShotId'] ?? '') || targetShot.tailFrameFromShotId;
      if (!upstreamShotId) {
        throw new ProviderError('VALIDATION_ERROR', '当前分镜未指定尾帧承接的上游分镜。');
      }
      const upstreamShot = db.select().from(shots).where(eq(shots.id, upstreamShotId)).get();
      if (!upstreamShot?.activeVideoTakeId) {
        throw new ProviderError('VALIDATION_ERROR', '上游镜头尚未生成定版视频，无法抽取尾帧。');
      }

      const sourceVideoTakeId = upstreamShot.activeVideoTakeId;
      const upstreamTake = db.select().from(takes).where(eq(takes.id, sourceVideoTakeId)).get();
      if (!upstreamTake) {
        throw new ProviderError('NOT_FOUND', '上游定版视频 Take 记录不存在。');
      }

      const mediaRow = db
        .select()
        .from(mediaFiles)
        .where(eq(mediaFiles.id, upstreamTake.mediaFileId))
        .get();
      const variant = mediaRow ? mediaIngest.resolveMediaVariantPath(mediaRow.id, 'original') : null;
      if (!variant || !fs.existsSync(variant.absPath)) {
        throw new ProviderError('NOT_FOUND', '上游定版视频物理文件不存在，无法抽取尾帧。');
      }

      const caps = await probeFfmpegCapabilities();
      if (!caps.available) {
        throw new ProviderError(
          'VALIDATION_ERROR',
          '当前宿主机未检测到 ffmpeg，无法抽取上游视频尾帧。',
        );
      }

      ctx.reportProgress(30, '正在经原生 FFmpeg 抽取上游镜头尾帧...');
      const tmpPng = path.join(os.tmpdir(), `cutdesk-tail-${targetShot.id}-${Date.now()}.png`);
      let pngBuf: Buffer;
      try {
        pngBuf = await extractTailFramePng(variant.absPath, tmpPng, ctx.signal);
      } catch (err) {
        if (ctx.signal.aborted) {
          throw err;
        }
        throw new ProviderError(
          'PROVIDER_UPSTREAM_ERROR',
          `FFmpeg 抽取上游尾帧失败：${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        if (fs.existsSync(tmpPng)) fs.unlinkSync(tmpPng);
      }

      const mediaRef = await mediaIngest.ingest({
        projectId: ctx.job.projectId,
        mediaKind: 'image',
        mimeType: 'image/png',
        buffer: pngBuf,
      });

      const now = new Date().toISOString();
      const takeId = createEntityId(ID_PREFIXES.take);
      const versionNo = nextTakeVersionNo(db, 'shot', targetShot.id, 'image');
      db.insert(takes)
        .values({
          id: takeId,
          ownerType: 'shot',
          ownerId: targetShot.id,
          modality: 'image',
          versionNo,
          mediaFileId: mediaRef.id,
          providerConfigId: null,
          modelId: 'ffmpeg-tail-frame',
          compiledPromptSnapshot: `承接第 ${upstreamShot.shotNo} 镜尾帧`,
          jobId: ctx.job.id,
          isStarred: false,
          createdAt: now,
        })
        .run();

      // 校验抽帧期间上游视频定版未再次切换，避免误解除新产生的 stale_upstream 标脏
      const latestUpstream = db.select().from(shots).where(eq(shots.id, upstreamShotId)).get();
      const upstreamStillMatches = latestUpstream?.activeVideoTakeId === sourceVideoTakeId;

      const casRes = db
        .update(shots)
        .set({
          activeImageTakeId: takeId,
          ...(upstreamStillMatches ? { continuityStatus: 'ok' } : {}),
          updatedAt: now,
        })
        .where(
          ctx.job.expectedEpoch !== null
            ? and(eq(shots.id, targetShot.id), eq(shots.imageEpoch, ctx.job.expectedEpoch))
            : eq(shots.id, targetShot.id),
        )
        .run();
      const casApplied = casRes.changes > 0;

      sseHub.publish(
        {
          type: 'entity.updated',
          projectId: ctx.job.projectId,
          entityType: 'shot',
          entityId: targetShot.id,
          operation: 'patched',
          patch: {
            activeImageTakeId: casApplied ? takeId : undefined,
            continuityStatus: casApplied && upstreamStillMatches ? 'ok' : undefined,
          },
        },
        ctx.job.projectId,
      );

      ctx.reportProgress(100, casApplied ? '已抽取上游尾帧并写回首帧' : '尾帧已归档至历史 Take');
      return {
        kind: 'succeeded',
        result: { takeId, mediaFileId: mediaRef.id, upstreamShotId, casApplied, upstreamStillMatches },
      };
    },
  });
}
