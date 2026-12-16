import { ProviderError } from '@cutdesk/providers';
import {
  DirectorChoreographyEventSchema,
  type DirectorRichMediaItem,
} from '@cutdesk/shared';
import { and, eq, inArray } from 'drizzle-orm';
import { mediaFiles } from '../db/schema/foundation.js';
import { assets, episodes, shots, takes } from '../db/schema/production.js';
import {
  CANVAS_SYNC_PROJECTIONS_COMMAND,
  type SyncCanvasProjectionsOutput,
} from '../engine/commands/canvas-sync-command.js';
import { buildEpisodeTimelineModel } from '../media/export-formats.js';
import { probeFfmpegCapabilities } from '../media/ffmpeg-runner.js';
import { resolveDirectorEpisodeId } from './director-read-tools.js';
import type { DirectorToolBuildDeps } from './director-tools.js';
import type { EngineTool } from './pi-adapter/session-port.js';
import {
  collectAssetRichMedia,
  collectShotRichMedia,
  dedupeRichMediaItems,
  mediaRowToRichMediaItem,
} from './rich-media-helper.js';
import { isTakeInProject } from './scope-guard.js';

/** 构建导出就绪预检、无限画布实体投影同步与聊天流富媒体展示工具集 */
export function buildDirectorMediaAndCanvasTools(deps: DirectorToolBuildDeps): EngineTool[] {
  const inspectExportReadiness: EngineTool = {
    name: 'inspect_export_readiness',
    label: '检查成片导出就绪度',
    description:
      '汇总当前剧集可导出成片时长、就绪镜数、缺失视频镜号、宿主机 FFmpeg 能力与支持导出格式（MP4 / FCPXML / SRT / ASS / 剪映）。',
    safetyClass: 'read_only',
    executionMode: 'parallel',
    defaultActive: false,
    toolset: 'export-qa',
    promptGuidelines: ['回答导出可行性或成片缺口前先调 inspect_export_readiness 核实就绪镜数与宿主机 FFmpeg 能力。'],
    parameters: {
      type: 'object',
      properties: {
        episodeId: { type: 'string', description: '可选剧集 ID' },
        resolution: { type: 'string', enum: ['720p', '1080p'] },
      },
    },
    execute: async (_callId, params) => {
      const epId = resolveDirectorEpisodeId(deps, params['episodeId']);
      if (!epId) return { content: [{ type: 'text', text: '当前剧目尚未创建剧集，无法检查导出就绪度。' }] };
      if (!deps.mediaIngest) {
        throw new ProviderError('INTERNAL_ERROR', '当前服务未注入 mediaIngest，无法构建导出时间轴。');
      }
      const resolution = params['resolution'] === '1080p' ? '1080p' : '720p';
      const timeline = buildEpisodeTimelineModel(deps.db, deps.mediaIngest, epId, { resolution });
      if (!timeline) return { content: [{ type: 'text', text: `剧集 ${epId} 不存在。` }] };
      const ffmpeg = await probeFfmpegCapabilities();
      const readyVideoSegments = timeline.segments.filter((s) => Boolean(s.videoMediaId));
      const readyAudioSegments = timeline.segments.filter((s) => Boolean(s.audioMediaId));
      const missingVideoShotNos = timeline.segments.filter((s) => !s.videoMediaId).map((s) => s.shotNo);
      const payload = {
        episodeId: timeline.episodeId,
        episodeTitle: timeline.episodeTitle,
        aspectRatio: timeline.aspectRatio,
        width: timeline.width,
        height: timeline.height,
        fps: timeline.fps,
        totalDurationSec: timeline.totalDurationSec,
        totalShotCount: timeline.segments.length,
        readyVideoShotCount: readyVideoSegments.length,
        readyAudioShotCount: readyAudioSegments.length,
        missingVideoShotNos,
        canExportMp4: ffmpeg.available && readyVideoSegments.length > 0,
        ffmpeg: { available: ffmpeg.available, version: ffmpeg.version ?? null },
        supportedFormats: ['mp4', 'fcpxml', 'srt', 'ass', 'jianying'],
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        compactSummary: `[导出体检] ${timeline.episodeTitle} 总时长 ${timeline.totalDurationSec}s，视频就绪 ${readyVideoSegments.length}/${timeline.segments.length} 镜，FFmpeg=${ffmpeg.available}。`,
      };
    },
  };

  const syncAndManageCanvas: EngineTool = {
    name: 'sync_and_manage_canvas',
    label: '同步实体投影至无限画布',
    description: '将项目资产与当前剧集分镜补建为无限画布实体投影节点，并派发 refresh_view 协同指令刷新画布。',
    safetyClass: 'reversible_mutation',
    executionMode: 'sequential',
    defaultActive: false,
    toolset: 'studio-canvas',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['sync_projections'] },
        episodeId: { type: 'string', description: '可选剧集 ID' },
      },
      required: ['action'],
    },
    execute: async (_callId, params) => {
      const explicitEpId = typeof params['episodeId'] === 'string' && params['episodeId'].trim()
        ? params['episodeId'].trim()
        : undefined;
      const epId = explicitEpId ?? resolveDirectorEpisodeId(deps);
      const { receipt, output } = deps.commandDispatcher.dispatchInternalSync<SyncCanvasProjectionsOutput>(
        CANVAS_SYNC_PROJECTIONS_COMMAND,
        { projectId: deps.projectId, episodeId: epId },
        {
          actor: 'director',
          projectId: deps.projectId,
          ...(epId ? { episodeId: epId } : {}),
          directorSessionId: deps.sessionId,
          dirtyEntityIds: [],
        },
      );
      const choreography = DirectorChoreographyEventSchema.parse({
        action: 'refresh_view',
        surface: 'canvas',
        projectId: deps.projectId,
        ...(epId ? { episodeId: epId } : {}),
        autoRefresh: true,
        label: '刷新无限画布实体投影',
        respectUserActivityLock: true,
      });
      deps.sseHub.publish({ type: 'director.choreography', sessionId: deps.sessionId, choreography }, deps.projectId);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ action: 'sync_projections', createdCount: output.createdCount, episodeId: output.episodeId }),
          },
        ],
        details: { receipt, createdCount: output.createdCount },
        compactSummary: `[画布同步] 已补建 ${output.createdCount} 个实体投影节点并推送刷新。`,
      };
    },
  };

  const showMediaInChat: EngineTool = {
    name: 'show_media_in_chat',
    label: '聊天流富媒体展示',
    description:
      '按资产 ID、分镜 ID、Take ID 或媒体文件 ID 精准拉取对应图片、视频或音频，直接在聊天区以富媒体画廊/播放器展示给用户。',
    safetyClass: 'read_only',
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      properties: {
        assetIds: { type: 'array', items: { type: 'string' }, description: '要展示的资产 ID 列表' },
        shotIds: { type: 'array', items: { type: 'string' }, description: '要展示的分镜 ID 列表' },
        takeIds: { type: 'array', items: { type: 'string' }, description: '要展示的 Take ID 列表' },
        mediaFileIds: { type: 'array', items: { type: 'string' }, description: '要展示的媒体文件 ID 列表' },
        title: { type: 'string', description: '可选展示分组标题' },
      },
    },
    execute: async (_callId, params) => {
      const collected: DirectorRichMediaItem[] = [];
      const toStrIds = (val: unknown): string[] =>
        Array.isArray(val) ? val.map(String).map((s) => s.trim()).filter(Boolean) : [];
      const assetIds = toStrIds(params['assetIds']);
      const shotIds = toStrIds(params['shotIds']);
      const takeIds = toStrIds(params['takeIds']);
      const mediaFileIds = toStrIds(params['mediaFileIds']);

      if (assetIds.length > 0) {
        const rows = deps.db
          .select()
          .from(assets)
          .where(and(inArray(assets.id, assetIds), eq(assets.projectId, deps.projectId)))
          .all();
        for (const a of rows) collected.push(...collectAssetRichMedia(deps.db, a));
      }
      if (shotIds.length > 0) {
        const rows = deps.db
          .select({ shot: shots })
          .from(shots)
          .innerJoin(episodes, eq(shots.episodeId, episodes.id))
          .where(and(inArray(shots.id, shotIds), eq(episodes.projectId, deps.projectId)))
          .all();
        for (const r of rows) collected.push(...collectShotRichMedia(deps.db, r.shot));
      }
      if (takeIds.length > 0) {
        const takeRows = deps.db
          .select()
          .from(takes)
          .where(inArray(takes.id, takeIds))
          .all()
          .filter((t) => isTakeInProject(deps.db, deps.projectId, t));
        const mIds = Array.from(new Set(takeRows.map((t) => t.mediaFileId)));
        const mMap = new Map(
          (mIds.length > 0
            ? deps.db
                .select()
                .from(mediaFiles)
                .where(and(inArray(mediaFiles.id, mIds), eq(mediaFiles.projectId, deps.projectId)))
                .all()
            : []
          ).map((m) => [m.id, m]),
        );
        for (const t of takeRows) {
          const media = mMap.get(t.mediaFileId);
          if (!media) continue;
          collected.push(
            mediaRowToRichMediaItem(media, {
              id: `rm_take_${t.id}`,
              label: `版本 v${t.versionNo} (${t.modality})`,
              prompt: t.compiledPromptSnapshot || undefined,
              model: t.modelId ?? undefined,
              entityType: 'take',
              entityId: t.id,
            }),
          );
        }
      }
      if (mediaFileIds.length > 0) {
        const rows = deps.db
          .select()
          .from(mediaFiles)
          .where(and(inArray(mediaFiles.id, mediaFileIds), eq(mediaFiles.projectId, deps.projectId)))
          .all();
        for (const m of rows) {
          collected.push(mediaRowToRichMediaItem(m, { label: `媒体 ${m.id}` }));
        }
      }

      const richMedia = dedupeRichMediaItems(collected);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              title: typeof params['title'] === 'string' ? params['title'] : undefined,
              count: richMedia.length,
              richMedia,
            }),
          },
        ],
        richMedia,
        compactSummary: `[富媒体展示] 已向聊天区回显 ${richMedia.length} 项媒体。`,
      };
    },
  };

  return [inspectExportReadiness, syncAndManageCanvas, showMediaInChat];
}
