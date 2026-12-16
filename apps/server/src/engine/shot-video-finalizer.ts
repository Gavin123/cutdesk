import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProviderError, type SafeHttpClientPort } from '@cutdesk/providers';
import { ID_PREFIXES } from '@cutdesk/shared';
import { and, eq } from 'drizzle-orm';
import { createEntityId, type CutDeskDb } from '../db/client.js';
import { usageLedger } from '../db/schema/foundation.js';
import { shots, takes } from '../db/schema/production.js';
import { generateSyntheticMp4Clip, probeFfmpegCapabilities } from '../media/ffmpeg-runner.js';
import type { MediaIngestService } from '../media/ingest.js';
import { nextTakeVersionNo } from './asset-job-handlers.js';
import { markDownstreamShotsStale } from './commands/shot-commands.js';
import type { SseHub } from './sse-hub.js';

export { registerVideoGenerateJobHandler, resolveVideoChannel } from './video-job-handler.js';

export interface FinalizeShotVideoDeps {
  db: CutDeskDb;
  httpClient: SafeHttpClientPort;
  mediaIngest: MediaIngestService;
  sseHub: SseHub;
}

/** 持久化视频生成产物为不可变 Take，经 videoEpoch CAS 写回分镜、记录成本流水并标脏下游尾帧镜头 */
export async function finalizeShotVideoTake(params: {
  deps: FinalizeShotVideoDeps;
  projectId: string;
  shotId: string;
  expectedEpoch: number | null;
  providerConfigId: string;
  providerId: string;
  isLocalService: boolean;
  modelId: string;
  jobId: string;
  compiledPrompt: string;
  durationSec: number;
  costUsd: number;
  videoBase64?: string;
  videoUrl?: string;
  signal?: AbortSignal;
}): Promise<{ takeId: string; mediaFileId: string; casApplied: boolean; staleDownstreamIds: string[] }> {
  const { deps } = params;
  let videoBuffer: Buffer;
  let mimeType = 'video/mp4';

  if (params.videoBase64) {
    videoBuffer = Buffer.from(params.videoBase64, 'base64');
  } else if (params.videoUrl && !params.videoUrl.startsWith('https://mock.cutdesk.local/')) {
    const dl = await deps.httpClient.request({
      url: params.videoUrl,
      method: 'GET',
      allowLocalService: params.isLocalService,
      signal: params.signal,
    });
    if (!dl.ok || !dl.bodyBase64) {
      throw new ProviderError('PROVIDER_UPSTREAM_ERROR', `拉取远端视频产物失败（HTTP ${dl.status}）。`);
    }
    videoBuffer = Buffer.from(dl.bodyBase64, 'base64');
    mimeType = dl.headers['content-type'] ?? 'video/mp4';
  } else if (params.providerId === 'mock-studio') {
    const caps = await probeFfmpegCapabilities();
    if (!caps.available) {
      throw new ProviderError(
        'PROVIDER_UPSTREAM_ERROR',
        'mock-studio 演练视频需要宿主机安装 ffmpeg 以生成合法 MP4 样片，当前未检测到 ffmpeg。',
      );
    }
    const colorHex = `0x${crypto.createHash('sha256').update(params.shotId).digest('hex').slice(0, 6)}`;
    const tmpMp4 = path.join(os.tmpdir(), `cutdesk-mock-${params.shotId}-${Date.now()}.mp4`);
    try {
      await generateSyntheticMp4Clip({
        outputPath: tmpMp4,
        durationSec: Math.min(4, Math.max(1, params.durationSec)),
        colorHex,
        signal: params.signal,
      });
      videoBuffer = fs.readFileSync(tmpMp4);
    } finally {
      if (fs.existsSync(tmpMp4)) fs.unlinkSync(tmpMp4);
    }
  } else {
    throw new ProviderError(
      'PROVIDER_UPSTREAM_ERROR',
      `视频渠道 "${params.providerId}" 完成响应缺少有效 videoUrl 或 videoBase64 载荷，拒绝静默伪造视频。`,
    );
  }

  const mediaRef = await deps.mediaIngest.ingest({
    projectId: params.projectId,
    mediaKind: 'video',
    mimeType,
    buffer: videoBuffer,
    durationMs: Math.round(params.durationSec * 1000),
  });

  const now = new Date().toISOString();
  const takeId = createEntityId(ID_PREFIXES.take);
  const versionNo = nextTakeVersionNo(deps.db, 'shot', params.shotId, 'video');

  deps.db
    .insert(takes)
    .values({
      id: takeId,
      ownerType: 'shot',
      ownerId: params.shotId,
      modality: 'video',
      versionNo,
      mediaFileId: mediaRef.id,
      providerConfigId: params.providerConfigId,
      modelId: params.modelId,
      compiledPromptSnapshot: params.compiledPrompt,
      jobId: params.jobId,
      isStarred: false,
      createdAt: now,
    })
    .run();

  deps.db
    .insert(usageLedger)
    .values({
      id: createEntityId(ID_PREFIXES.usage),
      jobId: params.jobId,
      providerConfigId: params.providerConfigId,
      modality: 'video',
      modelId: params.modelId,
      unitType: 'video_sec',
      unitCount: params.durationSec,
      costUsd: params.costUsd,
      createdAt: now,
    })
    .run();

  const updateRes = deps.db
    .update(shots)
    .set({ activeVideoTakeId: takeId, updatedAt: now })
    .where(
      params.expectedEpoch !== null
        ? and(eq(shots.id, params.shotId), eq(shots.videoEpoch, params.expectedEpoch))
        : eq(shots.id, params.shotId),
    )
    .run();
  const casApplied = updateRes.changes > 0;

  const staleDownstreamIds = casApplied
    ? markDownstreamShotsStale(deps.db, params.shotId).map((d) => d.id)
    : [];

  deps.sseHub.publish(
    {
      type: 'entity.updated',
      projectId: params.projectId,
      entityType: 'shot',
      entityId: params.shotId,
      operation: 'patched',
      patch: { activeVideoTakeId: casApplied ? takeId : undefined, takeId, staleDownstreamIds },
    },
    params.projectId,
  );

  return { takeId, mediaFileId: mediaRef.id, casApplied, staleDownstreamIds };
}
