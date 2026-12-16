import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ProviderError,
  type LocalMediaDescriptor,
  type ProviderContext,
  type ProviderRuntimeConfig,
} from '@cutdesk/providers';
import type { DirectorRichMediaItem } from '@cutdesk/shared';
import { and, eq, inArray } from 'drizzle-orm';
import { mediaFiles } from '../db/schema/foundation.js';
import { resolveDiskMediaDescriptor } from '../engine/shot-video-builder.js';
import { generateSyntheticMp4Clip, probeFfmpegCapabilities } from '../media/ffmpeg-runner.js';
import {
  buildVideoContactSheetImage,
  loadMediaImageForLlm,
  type LlmVisionImageBlock,
} from '../media/vision-media-helper.js';
import { createGcpAuthProvider } from '../providers/gcp-vertex-auth.js';
import { createGrokAuthProvider } from '../providers/grok-build-auth.js';
import type { DirectorToolBuildDeps } from './director-tools.js';
import type { EngineContentBlock } from './pi-adapter/session-port.js';

type VisionImageBlock = Extract<EngineContentBlock, { type: 'image' }>;

/** 生成唯一占位媒体条目 ID */
export function makeDirectMediaId(prefix: string, suffix: string | number): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}_${suffix}`;
}

/** 可中断延时工具（用于视频异步任务轮询） */
export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new ProviderError('CANCELLED', '视频预览生成已被取消。'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ProviderError('CANCELLED', '视频预览生成已被取消。'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 构造调用模型插件所需的标准运行期上下文 */
export function buildDirectProviderContext(
  deps: DirectorToolBuildDeps,
  config: ProviderRuntimeConfig,
  signal?: AbortSignal,
): ProviderContext {
  return {
    config,
    httpClient: deps.httpClient,
    mediaProcessor: deps.mediaProcessor!,
    s3Staging: deps.s3Staging,
    gcpAuthProvider: createGcpAuthProvider(deps.httpClient),
    grokAuthProvider: createGrokAuthProvider(deps.mediaIngest!.dataDir, deps.httpClient),
    signal,
  };
}

/** 合并工具入参 referenceMediaIds 与本轮用户附件，解析为受控本地磁盘描述符（最多 4 张） */
export function resolveMergedReferenceDescriptors(
  deps: DirectorToolBuildDeps,
  explicitIds: unknown,
  excludeIds: ReadonlySet<string> = new Set(),
): LocalMediaDescriptor[] {
  if (!deps.mediaIngest) return [];
  const ordered: string[] = [];
  const seen = new Set<string>(excludeIds);
  const push = (id: unknown) => {
    if (typeof id !== 'string') return;
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    ordered.push(trimmed);
  };

  if (Array.isArray(explicitIds)) {
    for (const item of explicitIds) push(item);
  }
  for (const att of deps.getTurnAttachments?.() ?? []) {
    push(att.mediaFileId);
  }
  const targetIds = ordered.slice(0, 4);
  if (targetIds.length === 0) return [];

  const rows = deps.db
    .select()
    .from(mediaFiles)
    .where(and(eq(mediaFiles.projectId, deps.projectId), inArray(mediaFiles.id, targetIds)))
    .all();
  const rowMap = new Map(rows.map((r) => [r.id, r]));
  const result: LocalMediaDescriptor[] = [];
  for (const id of targetIds) {
    const desc = resolveDiskMediaDescriptor(rowMap, deps.mediaIngest, id);
    if (desc) result.push(desc);
  }
  return result;
}

/** 拉取或解码图像插件返回的二进制缓冲区 */
export async function resolveImagePayloadBuffer(params: {
  deps: DirectorToolBuildDeps;
  config: ProviderRuntimeConfig;
  imageBase64?: string;
  imageUrl?: string;
  defaultMimeType?: string;
  signal?: AbortSignal;
}): Promise<{ buffer: Buffer; mimeType: string }> {
  let mimeType = params.defaultMimeType || 'image/png';
  if (params.imageBase64) {
    return { buffer: Buffer.from(params.imageBase64, 'base64'), mimeType };
  }
  if (params.imageUrl) {
    const dl = await params.deps.httpClient.request({
      url: params.imageUrl,
      method: 'GET',
      allowLocalService: params.config.isLocalService,
      signal: params.signal,
    });
    if (!dl.ok || !dl.bodyBase64) {
      throw new ProviderError('PROVIDER_UPSTREAM_ERROR', `下载生成图像失败（HTTP ${dl.status}）。`);
    }
    mimeType = dl.headers['content-type'] ?? mimeType;
    return { buffer: Buffer.from(dl.bodyBase64, 'base64'), mimeType };
  }
  throw new ProviderError('PROVIDER_UPSTREAM_ERROR', '图像渠道未返回图片地址或 Base64 载荷。');
}

/** 拉取或生成视频载荷缓冲区（非 mock-studio 缺载荷严格 Fail-Fast） */
export async function resolveVideoPayloadBuffer(params: {
  deps: DirectorToolBuildDeps;
  config: ProviderRuntimeConfig;
  seed: string;
  durationSec: number;
  videoBase64?: string;
  videoUrl?: string;
  signal?: AbortSignal;
}): Promise<{ buffer: Buffer; mimeType: string }> {
  if (params.videoBase64) {
    return { buffer: Buffer.from(params.videoBase64, 'base64'), mimeType: 'video/mp4' };
  }
  if (params.videoUrl && !params.videoUrl.startsWith('https://mock.cutdesk.local/')) {
    const dl = await params.deps.httpClient.request({
      url: params.videoUrl,
      method: 'GET',
      allowLocalService: params.config.isLocalService,
      signal: params.signal,
    });
    if (!dl.ok || !dl.bodyBase64) {
      throw new ProviderError('PROVIDER_UPSTREAM_ERROR', `拉取远端视频失败（HTTP ${dl.status}）。`);
    }
    return {
      buffer: Buffer.from(dl.bodyBase64, 'base64'),
      mimeType: dl.headers['content-type'] ?? 'video/mp4',
    };
  }
  if (params.config.providerId === 'mock-studio') {
    const buffer = await buildMockStudioVideoBuffer(params.seed, params.durationSec, params.signal);
    return { buffer, mimeType: 'video/mp4' };
  }
  throw new ProviderError('PROVIDER_UPSTREAM_ERROR', `视频渠道「${params.config.name}」未返回有效视频载荷。`);
}

/** 生成 mock-studio 演练用轻量 MP4（优先 ffmpeg 合成，无 ffmpeg 时回退最小 ftyp 演练样本） */
async function buildMockStudioVideoBuffer(seed: string, durationSec: number, signal?: AbortSignal): Promise<Buffer> {
  const caps = await probeFfmpegCapabilities();
  if (caps.available) {
    const colorHex = `0x${crypto.createHash('sha256').update(seed).digest('hex').slice(0, 6)}`;
    const tmpMp4 = path.join(os.tmpdir(), `cutdesk-direct-mock-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.mp4`);
    try {
      await generateSyntheticMp4Clip({
        outputPath: tmpMp4,
        durationSec: Math.min(3, Math.max(1, durationSec)),
        colorHex,
        signal,
      });
      return fs.readFileSync(tmpMp4);
    } finally {
      if (fs.existsSync(tmpMp4)) fs.unlinkSync(tmpMp4);
    }
  }
  const ftyp = Buffer.from([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
    0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
  ]);
  const tag = Buffer.from(`cutdesk-mock-video:${seed}`);
  const free = Buffer.alloc(8 + tag.length);
  free.writeUInt32BE(free.length, 0);
  free.write('free', 4, 'ascii');
  tag.copy(free, 8);
  return Buffer.concat([ftyp, free]);
}

/** 为聊天直出概念图读取最多 4 张轻量 JPEG 图像块，供视觉模型自看自审 */
export async function buildPreviewImagesForVision(
  deps: DirectorToolBuildDeps,
  items: readonly DirectorRichMediaItem[],
): Promise<VisionImageBlock[]> {
  if (!deps.visionSupported || !deps.mediaIngest) return [];
  const targetIds = items
    .filter(
      (item): item is DirectorRichMediaItem & { mediaFileId: string } =>
        item.status === 'completed' && Boolean(item.mediaFileId),
    )
    .map((item) => item.mediaFileId)
    .slice(0, 4);
  if (targetIds.length === 0) return [];

  const loaded = await Promise.all(
    targetIds.map((mediaFileId) =>
      loadMediaImageForLlm({
        db: deps.db,
        mediaIngest: deps.mediaIngest!,
        projectId: deps.projectId,
        mediaFileId,
        maxDimensionPx: 768,
        maxBytes: 200 * 1024,
      }),
    ),
  );
  return loaded.filter((block): block is LlmVisionImageBlock => block !== null);
}

/** 为聊天直出视频抽取 3 帧拼接 JPEG 胶片条，供视觉模型自看自审 */
export async function buildVideoPreviewFrameForVision(
  deps: DirectorToolBuildDeps,
  mediaFileId: string,
  durationSec: number,
): Promise<VisionImageBlock | null> {
  if (!deps.visionSupported || !deps.mediaIngest) return null;
  const resolved = deps.mediaIngest.resolveMediaVariantPath(mediaFileId, 'original');
  if (!resolved || !fs.existsSync(resolved.absPath)) return null;
  const sheet = await buildVideoContactSheetImage(resolved.absPath, durationSec, 'jpeg');
  if (!sheet) return null;
  return {
    type: 'image',
    data: sheet.buffer.toString('base64'),
    mimeType: 'image/jpeg',
  };
}
