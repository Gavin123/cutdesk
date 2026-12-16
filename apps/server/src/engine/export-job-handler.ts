import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProviderError } from '@cutdesk/providers';
import { ID_PREFIXES } from '@cutdesk/shared';
import { eq } from 'drizzle-orm';
import { createEntityId, type CutDeskDb } from '../db/client.js';
import { mediaFiles } from '../db/schema/foundation.js';
import { takes } from '../db/schema/production.js';
import {
  buildAssSubtitles,
  buildEpisodeTimelineModel,
  rebuildTimelineForSegments,
  type TimelineShotSegment,
} from '../media/export-formats.js';
import {
  normalizeShotClipWithCache,
  probeFfmpegCapabilities,
  runFfmpeg,
} from '../media/ffmpeg-runner.js';
import type { MediaIngestService } from '../media/ingest.js';
import { resolveSafePath } from '../security/path-guard.js';
import { nextTakeVersionNo } from './asset-job-handlers.js';
import type { DurableJobEngine } from './job-engine.js';
import type { SseHub } from './sse-hub.js';

export interface ExportJobHandlerDeps {
  db: CutDeskDb;
  dataDir: string;
  mediaIngest: MediaIngestService;
  sseHub: SseHub;
  jobEngine: DurableJobEngine;
}

/** 构造用于 FFmpeg concat demuxer 的安全单引号转义文件列表 */
function formatConcatFileList(clipPaths: string[]): string {
  return clipPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n');
}

/** 根据受控 bgmMediaId 校验归属剧目与音频类型并解析安全路径（彻底封死路径注入、跨剧目引用与非音频误传） */
function resolveControlledBgmPath(
  db: CutDeskDb,
  mediaIngest: MediaIngestService,
  dataDir: string,
  projectId: string,
  bgmMediaId: string | null,
): string | null {
  if (!bgmMediaId) return null;
  const mediaRow = db.select().from(mediaFiles).where(eq(mediaFiles.id, bgmMediaId)).get();
  if (!mediaRow || mediaRow.projectId !== projectId) {
    throw new ProviderError('NOT_FOUND', `指定的背景音乐媒体 "${bgmMediaId}" 不存在或不属于当前剧目。`);
  }
  if (mediaRow.mediaKind !== 'audio') {
    throw new ProviderError(
      'VALIDATION_ERROR',
      `背景音乐媒体 "${bgmMediaId}" 类型为 ${mediaRow.mediaKind}，仅允许 audio 音频文件。`,
    );
  }
  const resolved = mediaIngest.resolveMediaVariantPath(bgmMediaId, 'original');
  if (!resolved) {
    throw new ProviderError('NOT_FOUND', `指定的背景音乐媒体 "${bgmMediaId}" 路径解析失败。`);
  }
  const relPath = path.relative(dataDir, resolved.absPath);
  const safePath = resolveSafePath(dataDir, relPath);
  if (!fs.existsSync(safePath)) {
    throw new ProviderError('NOT_FOUND', `背景音乐物理文件缺失（${bgmMediaId}）。`);
  }
  return safePath;
}

/** 构造总线后期音频参数（复用至正常路径与无 libass 降级路径，确保不丢 BGM 闪避与响度开关） */
function buildPostAudioArgs(params: {
  bgmPath: string | null;
  normalizeLoudness: boolean;
}): { inputArgs: string[]; filterArgs: string[]; needsAudioReencode: boolean } {
  if (params.bgmPath) {
    const loudFilter = params.normalizeLoudness ? ',loudnorm=I=-14:TP=-1.5:LRA=11' : '';
    return {
      inputArgs: ['-stream_loop', '-1', '-i', params.bgmPath],
      filterArgs: [
        '-filter_complex',
        `[1:a]volume=0.25[bgm];[bgm][0:a]sidechaincompress=threshold=0.05:ratio=6:attack=25:release=300[ducked];[0:a][ducked]amix=inputs=2:duration=first${loudFilter}[aout]`,
        '-map',
        '0:v:0',
        '-map',
        '[aout]',
      ],
      needsAudioReencode: true,
    };
  }
  if (params.normalizeLoudness) {
    return {
      inputArgs: [],
      filterArgs: ['-af', 'loudnorm=I=-14:TP=-1.5:LRA=11'],
      needsAudioReencode: true,
    };
  }
  return { inputArgs: [], filterArgs: [], needsAudioReencode: false };
}

/** 注册 M1.5 LGPL 合规硬件加速成片合成（video_export）处理器：按真实画幅合成 + 原子切片缓存 + -14 LUFS + BGM 闪避 + 不可变成片归档 */
export function registerExportJobHandler(deps: ExportJobHandlerDeps): void {
  const { db, dataDir, mediaIngest, sseHub, jobEngine } = deps;

  jobEngine.registerHandler('video_export', {
    async execute(ctx) {
      const episodeId = ctx.job.episodeId ?? ctx.job.targetEntityId;
      if (!episodeId) {
        throw new ProviderError('VALIDATION_ERROR', '成片合成任务缺少 episodeId。');
      }

      const payload = ctx.job.payload;
      if ('bgmAbsPath' in payload) {
        throw new ProviderError(
          'VALIDATION_ERROR',
          '安全策略禁止传入原始本地路径 bgmAbsPath，请上传音频后传入受控 bgmMediaId。',
        );
      }

      const caps = await probeFfmpegCapabilities();
      if (!caps.available) {
        throw new ProviderError(
          'VALIDATION_ERROR',
          '当前宿主机未检测到 ffmpeg，无法执行硬件加速成片合成，请先安装 FFmpeg 或配置 CUTDESK_FFMPEG_PATH。',
        );
      }

      const resolution = String(payload['resolution'] ?? '720p') === '1080p' ? '1080p' : '720p';
      const fps = Number(payload['fps'] ?? 24) === 30 ? 30 : 24;
      const normalizeLoudness = payload['normalizeLoudness'] !== false;
      const burnSubtitles = payload['burnSubtitles'] === true;
      const bgmDucking = payload['bgmDucking'] === true;
      const bgmMediaId =
        typeof payload['bgmMediaId'] === 'string' && payload['bgmMediaId'].trim().length > 0
          ? payload['bgmMediaId'].trim()
          : null;

      // 严格按剧目真实 aspectRatio 计算输出宽高（保护 9:16 竖屏、1:1 等画幅）
      const timeline = buildEpisodeTimelineModel(db, mediaIngest, episodeId, { resolution, fps });
      if (!timeline) {
        throw new ProviderError('NOT_FOUND', `目标剧集 "${episodeId}" 不存在。`);
      }

      const bgmPath = bgmDucking
        ? resolveControlledBgmPath(db, mediaIngest, dataDir, timeline.projectId, bgmMediaId)
        : null;

      const readySegments = timeline.segments.filter(
        (seg) => Boolean(seg.videoAbsPath && seg.videoSha256 && fs.existsSync(seg.videoAbsPath)),
      );
      if (readySegments.length === 0) {
        throw new ProviderError(
          'VALIDATION_ERROR',
          '当前剧集尚无已生成的镜头视频文件，请先在 Step 3 至少生成 1 个镜头视频后再合成成片。',
        );
      }

      const cacheDir = path.join(dataDir, 'export-cache');
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-export-'));
      const warnings: string[] = [];

      try {
        const normalizedClips: string[] = [];
        const renderedSegments: Array<{ segment: TimelineShotSegment; actualDurationSec: number }> = [];
        let cacheHits = 0;
        let cacheMisses = 0;

        for (let i = 0; i < readySegments.length; i += 1) {
          const seg = readySegments[i]!;
          const stepPct = Math.round(((i + 0.5) / (readySegments.length + 1)) * 65);
          ctx.reportProgress(
            stepPct,
            `正在归一化第 ${seg.shotNo} 镜切片 (${i + 1}/${readySegments.length})...`,
          );

          const norm = await normalizeShotClipWithCache({
            cacheDir,
            sourceVideoPath: seg.videoAbsPath!,
            sourceVideoSha256: seg.videoSha256!,
            audioPath: seg.audioAbsPath,
            audioSha256: seg.audioSha256,
            width: timeline.width,
            height: timeline.height,
            fps,
            durationSec: seg.durationSec,
            signal: ctx.signal,
          });
          normalizedClips.push(norm.clipPath);
          renderedSegments.push({ segment: seg, actualDurationSec: norm.actualDurationSec });
          if (norm.cacheHit) cacheHits += 1;
          else cacheMisses += 1;
        }

        // 基于实际拼接的片段与真实切片时长重建对齐后的成片时间轴（供 ASS 烧录与总时长统计）
        const effectiveTimeline = rebuildTimelineForSegments(timeline, renderedSegments);

        ctx.reportProgress(70, `正在拼接 ${normalizedClips.length} 段归一化镜头（命中缓存 ${cacheHits} 段）...`);
        const listPath = path.join(workDir, 'concat.txt');
        const mergedPath = path.join(workDir, 'merged.mp4');
        fs.writeFileSync(listPath, formatConcatFileList(normalizedClips), 'utf8');

        await runFfmpeg({
          args: ['-y', '-f', 'concat', '-safe', '0', '-i', listPath, '-c', 'copy', '-movflags', '+faststart', mergedPath],
          signal: ctx.signal,
          totalDurationSec: effectiveTimeline.totalDurationSec,
        });

        let finalPath = mergedPath;
        const audioPlan = buildPostAudioArgs({ bgmPath, normalizeLoudness });
        const needsPostPass = audioPlan.needsAudioReencode || burnSubtitles;

        if (needsPostPass) {
          ctx.reportProgress(82, '正在执行总线后期处理与成片封装...');
          const postOutPath = path.join(workDir, 'master.mp4');
          const baseArgs: string[] = [
            '-y',
            '-i',
            mergedPath,
            ...audioPlan.inputArgs,
            ...audioPlan.filterArgs,
          ];

          const fullArgs = [...baseArgs];
          let appliedSubtitles = false;
          if (burnSubtitles) {
            const assPath = path.join(workDir, 'subtitles.ass');
            fs.writeFileSync(assPath, buildAssSubtitles(effectiveTimeline), 'utf8');
            const escapedAss = assPath.replace(/\\/g, '/').replace(/:/g, '\\:');
            fullArgs.push('-vf', `ass='${escapedAss}'`);
            appliedSubtitles = true;
          }

          if (appliedSubtitles) {
            fullArgs.push('-c:v', caps.selectedVideoEncoder, '-b:v', '5M', '-pix_fmt', 'yuv420p');
          } else {
            fullArgs.push('-c:v', 'copy');
          }

          if (audioPlan.needsAudioReencode) {
            fullArgs.push('-c:a', 'aac', '-ar', '44100', '-ac', '2');
          } else {
            fullArgs.push('-c:a', 'copy');
          }
          fullArgs.push('-movflags', '+faststart', postOutPath);

          try {
            await runFfmpeg({
              args: fullArgs,
              signal: ctx.signal,
              totalDurationSec: effectiveTimeline.totalDurationSec,
            });
            finalPath = postOutPath;
          } catch (err) {
            if (ctx.signal.aborted || !appliedSubtitles) {
              throw err;
            }
            warnings.push(
              `当前 FFmpeg 未启用 libass 字幕滤镜，已自动降级为无烧录成片（保留既定音轨与响度设置，可单独下载 .ass/.srt 字幕）：${err instanceof Error ? err.message.slice(0, 120) : ''}`,
            );
            if (audioPlan.needsAudioReencode) {
              const fallbackPath = path.join(workDir, 'master-nosub.mp4');
              await runFfmpeg({
                args: [
                  ...baseArgs,
                  '-c:v',
                  'copy',
                  '-c:a',
                  'aac',
                  '-ar',
                  '44100',
                  '-ac',
                  '2',
                  '-movflags',
                  '+faststart',
                  fallbackPath,
                ],
                signal: ctx.signal,
                totalDurationSec: effectiveTimeline.totalDurationSec,
              });
              finalPath = fallbackPath;
            }
          }
        }

        ctx.reportProgress(95, '正在将最终 MP4 成片入库归档并锁定引用...');
        const masterBuffer = fs.readFileSync(finalPath);
        const mediaRef = await mediaIngest.ingest({
          projectId: effectiveTimeline.projectId,
          mediaKind: 'video',
          mimeType: 'video/mp4',
          buffer: masterBuffer,
          durationMs: Math.round(effectiveTimeline.totalDurationSec * 1000),
        });

        // 写入不可变 episode 成片 Take 记录：同时保证 MediaGcGuard 引用计数 >= 1 且刷新页面后可追踪全部历史成片
        const now = new Date().toISOString();
        const takeId = createEntityId(ID_PREFIXES.take);
        const versionNo = nextTakeVersionNo(db, 'episode', effectiveTimeline.episodeId, 'video');
        db.insert(takes)
          .values({
            id: takeId,
            ownerType: 'episode',
            ownerId: effectiveTimeline.episodeId,
            modality: 'video',
            versionNo,
            mediaFileId: mediaRef.id,
            providerConfigId: null,
            modelId: caps.selectedVideoEncoder,
            compiledPromptSnapshot: `${effectiveTimeline.width}x${effectiveTimeline.height} @${fps}fps (${readySegments.length}镜)`,
            jobId: ctx.job.id,
            isStarred: false,
            createdAt: now,
          })
          .run();

        sseHub.publish(
          {
            type: 'entity.updated',
            projectId: effectiveTimeline.projectId,
            entityType: 'episode',
            entityId: effectiveTimeline.episodeId,
            operation: 'patched',
            patch: { takeId, exportedMediaId: mediaRef.id, exportedVideoUrl: mediaRef.originalUrl },
          },
          effectiveTimeline.projectId,
        );

        ctx.reportProgress(
          100,
          `成片合成完成（${effectiveTimeline.width}×${effectiveTimeline.height} · ${caps.selectedVideoEncoder} · 缓存命中 ${cacheHits}/${readySegments.length}）`,
        );
        return {
          kind: 'succeeded',
          result: {
            takeId,
            mediaFileId: mediaRef.id,
            videoUrl: mediaRef.originalUrl,
            byteSize: mediaRef.byteSize,
            width: effectiveTimeline.width,
            height: effectiveTimeline.height,
            durationSec: effectiveTimeline.totalDurationSec,
            segmentCount: readySegments.length,
            encoder: caps.selectedVideoEncoder,
            cacheHits,
            cacheMisses,
            warnings,
          },
        };
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    },
  });
}
