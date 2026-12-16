import {
  ID_PREFIXES,
  prefixedIdSchema,
  toCommandInputJsonSchema,
  ViralFormulaReportSchema,
  type ViralCutSegment,
  type ViralFormulaReport,
} from '@cutdesk/shared';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { EngineTool } from '../agent/pi-adapter/index.js';
import { createEntityId } from '../db/client.js';
import { mediaFiles, projects } from '../db/schema/foundation.js';
import { detectVideoSceneCuts } from '../media/shot-detector.js';
import { extractBoundedVideoFrames, pickRepresentativeCutTimestamps } from '../media/viral-frame-extractor.js';
import { importVideoFromUrl } from '../media/viral-url-importer.js';
import type { CutDeskAppDeps } from './types.js';

const ImportViralUrlBodySchema = z.object({
  url: z.string().trim().min(1).max(2000),
  sourceLabel: z.string().trim().max(120).optional(),
});

const AnalyzeViralBodySchema = z.object({
  projectId: z.string().min(1),
  mediaFileId: prefixedIdSchema(ID_PREFIXES.media),
  sourceLabel: z.string().trim().min(1).max(120).default('爆款参考视频'),
  threshold: z.number().min(0.1).max(0.8).default(0.32),
});

const ApplyRecipeBodySchema = z.object({
  episodeTitle: z.string().trim().min(1).max(120),
  newThemePrompt: z.string().trim().max(500).default(''),
  report: ViralFormulaReportSchema,
});

const ViralFormulaToolSchema = z.object({
  report: ViralFormulaReportSchema,
});

/** 爆款拉片工坊路由：受控视频入库 + FFmpeg 真实切点检测与关键帧视觉证据 + PiTaskRunner 结构化配方拆解 */
export function createViralRoutes(deps: CutDeskAppDeps): Hono {
  const router = new Hono();

  router.post('/projects/:projectId/upload', async (c) => {
    const projectId = c.req.param('projectId');
    const proj = deps.db.select().from(projects).where(eq(projects.id, projectId)).get();
    if (!proj) return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标剧目不存在。' } }, 404);

    const form = await c.req.formData();
    const file = form.get('file');
    if (!(file instanceof File)) {
      return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: '请上传参考视频文件（field=file）。' } }, 400);
    }
    const buf = Buffer.from(await file.arrayBuffer());
    const media = await deps.mediaIngest.ingest({
      projectId,
      mediaKind: 'video',
      mimeType: file.type || 'video/mp4',
      buffer: buf,
    });
    return c.json({ ok: true, data: { media, fileName: file.name } }, 201);
  });

  router.post('/projects/:projectId/import-url', async (c) => {
    const projectId = c.req.param('projectId');
    const proj = deps.db.select().from(projects).where(eq(projects.id, projectId)).get();
    if (!proj) return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标剧目不存在。' } }, 404);

    const parsed = ImportViralUrlBodySchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '请输入有效的视频链接。' } },
        400,
      );
    }

    try {
      const imported = await importVideoFromUrl({
        rawUrl: parsed.data.url,
        signal: c.req.raw.signal,
      });
      const media = await deps.mediaIngest.ingest({
        projectId,
        mediaKind: 'video',
        mimeType: imported.mimeType,
        buffer: imported.buffer,
      });
      return c.json(
        {
          ok: true,
          data: {
            media,
            fileName: imported.fileName,
            title: parsed.data.sourceLabel?.trim() || imported.title,
            sourceUrl: imported.sourceUrl,
            resolvedVia: imported.resolvedVia,
          },
        },
        201,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : '导入在线视频失败，请检查链接是否公开可访问。';
      return c.json({ ok: false, error: { code: 'PROVIDER_UPSTREAM_ERROR', message } }, 400);
    }
  });

  router.post('/analyze', async (c) => {
    const rawBody = (await c.req.json()) as Record<string, unknown>;
    if (!rawBody || typeof rawBody['mediaFileId'] !== 'string' || !rawBody['mediaFileId'].trim()) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: '请先上传参考视频再执行拉片拆解，系统拒绝生成无视频依据的伪造切点。' } },
        400,
      );
    }
    const parsed = AnalyzeViralBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '拉片参数非法' } }, 400);
    }
    const { projectId, mediaFileId, sourceLabel, threshold } = parsed.data;

    // 先校验默认文本渠道存在并可用，避免无渠道时白跑 FFmpeg
    const mediaRow = deps.db.select().from(mediaFiles).where(eq(mediaFiles.id, mediaFileId)).get();
    if (!mediaRow || mediaRow.projectId !== projectId || mediaRow.mediaKind !== 'video') {
      // 保留渠道前置检查顺序：缺失渠道仍优先报 400
      deps.taskRunner.resolveChannelRuntime({
        db: deps.db,
        masterKey: deps.masterKey,
        httpClient: deps.httpClient,
        subscriptionBridge: deps.subscriptionBridge,
        dataDir: deps.config.dataDir,
        mockToolStep: { toolName: 'emit_viral_formula', toolArgs: {}, finalSummary: '' },
      });
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标视频素材不存在或不属于当前剧目。' } }, 404);
    }
    const absPath = deps.mediaIngest.resolveMediaVariantPath(mediaFileId, 'original');
    if (!absPath) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '视频源文件缺失。' } }, 404);
    }

    const detected = await detectVideoSceneCuts(absPath.absPath, { threshold });
    const cuts = detected.cuts;
    const totalDurationSec = detected.totalDurationSec;
    const avgShotDurationSec =
      cuts.length > 0 ? Math.round((totalDurationSec / cuts.length) * 100) / 100 : 0;

    const timestamps = pickRepresentativeCutTimestamps(cuts, 6);
    const extracted = await extractBoundedVideoFrames({
      videoAbsPath: absPath.absPath,
      timestampsSec: timestamps,
      maxFrames: 6,
      maxDimensionPx: 640,
      maxBytes: 140 * 1024,
    });

    const shotSizes = ['close_up', 'medium', 'wide', 'extreme_close_up'] as const;
    const cameraMoves = ['push_in', 'pan_left', 'tracking', 'static'] as const;
    const defaultSegments: ViralCutSegment[] = cuts.map((cut, idx) => ({
      index: cut.index,
      startSec: cut.startSec,
      endSec: cut.endSec,
      durationSec: cut.durationSec,
      shotSize: shotSizes[idx % shotSizes.length]!,
      cameraMove: cameraMoves[idx % cameraMoves.length]!,
      pacingNote: idx === 0 ? '黄金 3 秒强钩子开场' : idx === cuts.length - 1 ? '反转悬念定格' : '快切冲突推进',
      visualTemplate: `第 ${cut.index} 镜（${cut.durationSec}s）：沿用参考片节奏，主体居于视觉中心，强光影对比。`,
      dialogueBeat: idx === 0 ? '开场核心矛盾金句' : '',
    }));

    const resolvedChannel = deps.taskRunner.resolveChannelRuntime({
      db: deps.db,
      masterKey: deps.masterKey,
      httpClient: deps.httpClient,
      subscriptionBridge: deps.subscriptionBridge,
      dataDir: deps.config.dataDir,
      mockToolStep: () => ({
        toolName: 'emit_viral_formula',
        toolArgs: {
          report: {
            sourceLabel,
            totalDurationSec,
            avgShotDurationSec,
            hookSummary: `前 ${Math.min(3, cuts[0]?.durationSec ?? 2.5)} 秒采用近景推进快速亮出冲突，随后以均镜 ${avgShotDurationSec}s 的紧节奏切镜维持完播率。`,
            rhythmPattern: `快开(${cuts[0]?.durationSec ?? 2.5}s) → 中段冲突递进 → 尾镜悬念钩子`,
            segments: defaultSegments,
          },
        },
        finalSummary: `已完成《${sourceLabel}》真实拉片拆解（共 ${cuts.length} 镜，均镜 ${avgShotDurationSec}s）。`,
      }),
    });

    let captured: ViralFormulaReport | null = null;
    const tool: EngineTool = {
      name: 'emit_viral_formula',
      label: '输出爆款拉片配方',
      description: '依据视频真实 FFmpeg 切点与关键帧画面产出逐镜结构化拉片复刻配方。',
      safetyClass: 'read_only',
      executionMode: 'sequential',
      parameters: toCommandInputJsonSchema(ViralFormulaToolSchema),
      execute: async (_id, args) => {
        captured = ViralFormulaToolSchema.parse(args).report;
        return { content: [{ type: 'text', text: `已拆解 ${captured.segments.length} 个镜头节拍配方。` }] };
      },
    };

    const canPassVision =
      !resolvedChannel.isMockStudio && Boolean(resolvedChannel.runtime.supportsVision) && extracted.frames.length > 0;
    const sampledFrameCount = canPassVision
      ? extracted.frames.length
      : resolvedChannel.isMockStudio
        ? extracted.frames.length
        : 0;
    const visualEvidenceUsed = canPassVision;
    const evidenceLevel = visualEvidenceUsed ? 'ffmpeg_frames_and_cuts' : 'ffmpeg_cuts_only';

    const visionNotice = visualEvidenceUsed
      ? `已附带 ${extracted.frames.length} 张真实抽取的视频关键帧（时间戳：${extracted.frames.map((f) => `${f.timestampSec}s`).join(', ')}），请严格结合亲眼看到的画面构图、景别、光影与切点节奏填写每个镜头。`
      : '注意：本次仅提供 FFmpeg 真实切点时间戳，未提供视频画面图像。请仅基于时长与节奏规律做节拍拆解，严禁虚构未看到的画面服饰、人脸或具体台词。';

    let digest;
    try {
      digest = await deps.taskRunner.runSkillTask({
        taskRunId: createEntityId(ID_PREFIXES.taskRun),
        skillId: 'viral-deconstruction',
        userInstruction: `视频《${sourceLabel}》总时长 ${totalDurationSec}s，FFmpeg 真实检测到 ${cuts.length} 个切点：${JSON.stringify(cuts)}。\n${visionNotice}\n必须调用 emit_viral_formula 工具输出结构化拉片配方。`,
        ...(canPassVision ? { userImages: extracted.frames.map((f) => f.image) } : {}),
        runtime: resolvedChannel.runtime,
        tools: [tool],
        signal: c.req.raw.signal,
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        return c.json({ ok: false, error: { code: 'REQUEST_ABORTED', message: '爆款拉片任务已取消。' } }, 400);
      }
      throw err;
    }

    if (!captured) {
      const errMsg = digest.status === 'failed'
        ? digest.summary
        : '文本模型未按工具契约返回拉片配方，请检查模型工具调用能力后重试。';
      return c.json({ ok: false, error: { code: 'PROVIDER_UPSTREAM_ERROR', message: errMsg } }, 400);
    }

    const capturedReport = captured as ViralFormulaReport;
    const enrichedReport: ViralFormulaReport = {
      ...capturedReport,
      meta: {
        ...(capturedReport.meta ?? {}),
        usedFfmpegDetection: true,
        cutCount: cuts.length,
        sourceMediaFileId: mediaFileId,
        evidenceLevel,
        visualEvidenceUsed,
        sampledFrameCount,
      },
    };

    return c.json({
      ok: true,
      data: {
        report: enrichedReport,
        usedFfmpegDetection: true,
        evidenceLevel,
        visualEvidenceUsed,
        sampledFrameCount,
        digest,
      },
    });
  });

  router.post('/projects/:projectId/apply-recipe', async (c) => {
    const projectId = c.req.param('projectId');
    const proj = deps.db.select().from(projects).where(eq(projects.id, projectId)).get();
    if (!proj) return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标剧目不存在。' } }, 404);

    const parsed = ApplyRecipeBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '配方参数非法' } }, 400);
    }
    const { episodeTitle, newThemePrompt, report } = parsed.data;

    const rawScript = report.segments
      .map(
        (seg) =>
          `镜头 ${seg.index}（${seg.durationSec}s · ${seg.shotSize}）：${newThemePrompt ? `[${newThemePrompt}] ` : ''}${seg.visualTemplate}${seg.dialogueBeat ? `\n台词节拍：${seg.dialogueBeat}` : ''}`,
      )
      .join('\n\n');

    const epRes = await deps.commandDispatcher.dispatch(
      'episode.create',
      { projectId, title: episodeTitle, rawScript },
      { actor: 'user', projectId, dirtyEntityIds: [] },
    );
    const episode = epRes.output as { id: string };

    const allowedSizes = new Set(['extreme_wide', 'wide', 'medium', 'close_up', 'extreme_close_up', 'over_shoulder']);
    const allowedMoves = new Set(['static', 'push_in', 'pull_out', 'pan_left', 'pan_right', 'tilt_up', 'tilt_down', 'orbit', 'tracking', 'handheld']);

    const breakdownRes = await deps.commandDispatcher.dispatch(
      'episode.apply_breakdown',
      {
        episodeId: episode.id,
        scenes: [
          {
            sceneNo: 1,
            title: `${report.sourceLabel} · 复刻节奏主场景`,
            sceneTag: '复刻主场景',
            timeOfDay: 'night',
            lightingMood: 'cinematic high contrast',
          },
        ],
        shots: report.segments.map((seg) => ({
          shotNo: seg.index,
          sceneNo: 1,
          durationSec: Math.min(15, Math.max(1, Math.round(seg.durationSec))),
          shotSize: allowedSizes.has(seg.shotSize) ? seg.shotSize : 'medium',
          cameraMove: allowedMoves.has(seg.cameraMove) ? seg.cameraMove : 'static',
          spatialBlocking: seg.pacingNote,
          visualPrompt: `${newThemePrompt ? `${newThemePrompt}，` : ''}${seg.visualTemplate}`.slice(0, 600),
          dialogueLines: seg.dialogueBeat
            ? [{ speakerName: '主角', text: seg.dialogueBeat, emotion: 'tense' }]
            : [],
          continuityMode: seg.index === 1 ? 'independent' : 'chain_prev_tail',
        })),
        characters: [],
        sceneAssets: [],
      },
      { actor: 'user', projectId, episodeId: episode.id, dirtyEntityIds: [] },
    );

    return c.json({ ok: true, data: { episodeId: episode.id, applied: breakdownRes.output } }, 201);
  });

  return router;
}
