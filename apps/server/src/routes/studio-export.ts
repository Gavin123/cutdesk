import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { episodes } from '../db/schema/production.js';
import {
  buildAssSubtitles,
  buildEpisodeTimelineModel,
  buildFcpxmlDocument,
  buildSrtSubtitles,
  type TimelineExporterPlugin,
} from '../media/export-formats.js';
import { jianyingDraftExporterPlugin } from '../media/exporters/jianying-draft-exporter.js';
import { probeFfmpegCapabilities } from '../media/ffmpeg-runner.js';
import type { CutDeskAppDeps } from './types.js';

const ExportMp4BodySchema = z.object({
  resolution: z.enum(['720p', '1080p']).default('720p'),
  fps: z.union([z.literal(24), z.literal(30)]).default(24),
  normalizeLoudness: z.boolean().default(true),
  burnSubtitles: z.boolean().default(false),
  bgmDucking: z.boolean().default(false),
  bgmMediaId: z.string().min(1).nullable().optional(),
});

/** 可插拔外部工程导出插件注册表（与主线工业标准 MP4/FCPXML/SRT 彻底解耦） */
const OPTIONAL_TIMELINE_EXPORTERS: ReadonlyArray<TimelineExporterPlugin> = [
  jianyingDraftExporterPlugin,
];

/** M1.5 LGPL 硬件加速成片合成与多格式工业交付路由 */
export function createStudioExportRoutes(deps: CutDeskAppDeps): Hono {
  const router = new Hono();

  router.get('/export/capabilities', async (c) => {
    const ffmpeg = await probeFfmpegCapabilities();
    return c.json({
      ok: true,
      data: {
        ffmpeg,
        optionalPlugins: OPTIONAL_TIMELINE_EXPORTERS.map((p) => ({
          id: p.id,
          displayName: p.displayName,
          fileExtension: p.fileExtension,
          experimentalNote: p.experimentalNote,
        })),
      },
    });
  });

  router.get('/episodes/:episodeId/export/srt', (c) => {
    const timeline = buildEpisodeTimelineModel(deps.db, deps.mediaIngest, c.req.param('episodeId'));
    if (!timeline) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标剧集不存在。' } }, 404);
    }
    const content = buildSrtSubtitles(timeline);
    return new Response(content, {
      status: 200,
      headers: {
        'Content-Type': 'application/x-subrip; charset=utf-8',
        'Content-Disposition': `attachment; filename="${timeline.episodeId}.srt"`,
      },
    });
  });

  router.get('/episodes/:episodeId/export/ass', (c) => {
    const timeline = buildEpisodeTimelineModel(deps.db, deps.mediaIngest, c.req.param('episodeId'));
    if (!timeline) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标剧集不存在。' } }, 404);
    }
    const content = buildAssSubtitles(timeline);
    return new Response(content, {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': `attachment; filename="${timeline.episodeId}.ass"`,
      },
    });
  });

  router.get('/episodes/:episodeId/export/fcpxml', (c) => {
    const timeline = buildEpisodeTimelineModel(deps.db, deps.mediaIngest, c.req.param('episodeId'));
    if (!timeline) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标剧集不存在。' } }, 404);
    }
    const content = buildFcpxmlDocument(timeline);
    return new Response(content, {
      status: 200,
      headers: {
        'Content-Type': 'application/xml; charset=utf-8',
        'Content-Disposition': `attachment; filename="${timeline.episodeId}.fcpxml"`,
      },
    });
  });

  router.get('/episodes/:episodeId/export/plugin/:pluginId', (c) => {
    const pluginId = c.req.param('pluginId');
    const plugin = OPTIONAL_TIMELINE_EXPORTERS.find((p) => p.id === pluginId);
    if (!plugin) {
      return c.json(
        { ok: false, error: { code: 'NOT_FOUND', message: `未安装扩展导出插件 "${pluginId}"。` } },
        404,
      );
    }
    const timeline = buildEpisodeTimelineModel(deps.db, deps.mediaIngest, c.req.param('episodeId'));
    if (!timeline) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标剧集不存在。' } }, 404);
    }
    const exported = plugin.exportTimeline(timeline);
    return new Response(exported.content, {
      status: 200,
      headers: {
        'Content-Type': plugin.contentType,
        'Content-Disposition': `attachment; filename="${exported.filename}"`,
      },
    });
  });

  router.post('/episodes/:episodeId/export/mp4', async (c) => {
    const episodeId = c.req.param('episodeId');
    const ep = deps.db.select().from(episodes).where(eq(episodes.id, episodeId)).get();
    if (!ep) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标剧集不存在。' } }, 404);
    }
    const parsed = ExportMp4BodySchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '导出参数非法' } },
        400,
      );
    }

    const job = deps.jobEngine.enqueue({
      projectId: ep.projectId,
      episodeId: ep.id,
      jobType: 'video_export',
      initiator: 'user',
      targetEntityType: 'episode',
      targetEntityId: ep.id,
      payload: parsed.data,
    });
    return c.json({ ok: true, data: { job } }, 202);
  });

  return router;
}
