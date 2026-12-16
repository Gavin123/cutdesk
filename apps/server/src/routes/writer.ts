import {
  ID_PREFIXES,
  toCommandInputJsonSchema,
  WriterEpisodeOutlineSchema,
  WriterSparkOptionSchema,
  WriterStoryBibleSchema,
  type WriterEpisodeOutline,
  type WriterSparkOption,
  type WriterStoryBible,
} from '@cutdesk/shared';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { publishProjectMemoriesUpdated } from '../agent/memory-diff.js';
import type { EngineTool } from '../agent/pi-adapter/index.js';
import { runFullScriptDiagnosis } from '../agent/writer-long-text.js';
import { createEntityId } from '../db/client.js';
import { directorMemories } from '../db/schema/agent.js';
import { projects } from '../db/schema/foundation.js';
import type { CutDeskAppDeps } from './types.js';
import {
  buildMockDirectableScript,
  buildMockDoctorReport,
  buildMockEpisodeOutlines,
  buildMockStoryBible,
  buildMockWriterSparks,
} from './writer-templates.js';

const SparksBodySchema = z.object({
  idea: z.string().trim().min(2).max(2000),
  genre: z.string().max(60).default('古风奇幻短剧'),
});
const BibleBodySchema = z.object({
  spark: WriterSparkOptionSchema,
  episodeCount: z.number().int().min(1).max(30).default(3),
});
const OutlinesBodySchema = z.object({ bible: WriterStoryBibleSchema });
const ScriptBodySchema = z.object({ bible: WriterStoryBibleSchema, outline: WriterEpisodeOutlineSchema });
const DiagnoseBodySchema = z.object({
  scriptText: z.string().trim().min(10).max(20_000),
  bible: WriterStoryBibleSchema.optional(),
});
const CommitWriterBodySchema = z.object({
  bible: WriterStoryBibleSchema,
  episodeTitle: z.string().trim().min(1).max(120),
  rawScript: z.string().trim().min(1).max(40_000),
  syncToMemories: z.boolean().default(true),
});

const SparksToolSchema = z.object({ options: z.array(WriterSparkOptionSchema).min(1) });
const BibleToolSchema = z.object({ bible: WriterStoryBibleSchema });
const OutlinesToolSchema = z.object({ outlines: z.array(WriterEpisodeOutlineSchema).min(1) });
const ScriptToolSchema = z.object({ scriptText: z.string().trim().min(10) });

/** 独立 AI 剧本工坊路由（统一经 PiTaskRunner.runSkillTaskWithChannel 执行，严格 Fail-Fast） */
export function createWriterRoutes(deps: CutDeskAppDeps): Hono {
  const router = new Hono();
  const baseChannel = {
    db: deps.db,
    masterKey: deps.masterKey,
    httpClient: deps.httpClient,
    subscriptionBridge: deps.subscriptionBridge,
    dataDir: deps.config.dataDir,
  };

  router.post('/sparks', async (c) => {
    const parsed = SparksBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '创意输入不合法' } }, 400);
    }
    const { idea, genre } = parsed.data;
    let captured: WriterSparkOption[] | null = null;
    const tool: EngineTool = {
      name: 'emit_writer_sparks',
      label: '输出灵感选项',
      description: '产出 3 套差异化短剧/影视灵感方案。',
      safetyClass: 'read_only',
      executionMode: 'sequential',
      parameters: toCommandInputJsonSchema(SparksToolSchema),
      execute: async (_id, args) => {
        captured = SparksToolSchema.parse(args).options;
        return { content: [{ type: 'text', text: `已生成 ${captured.length} 套灵感方案。` }] };
      },
    };
    let digest;
    try {
      digest = await deps.taskRunner.runSkillTaskWithChannel({
        ...baseChannel,
        skillId: 'script-ideation',
        userInstruction: `请针对题材「${genre}」与核心创意「${idea}」，必须调用 emit_writer_sparks 工具输出 3 套强钩子影视灵感方案。`,
        tools: [tool],
        signal: c.req.raw.signal,
        mockToolStep: () => ({
          toolName: 'emit_writer_sparks',
          toolArgs: { options: buildMockWriterSparks(idea, genre) },
          finalSummary: '已基于核心创意生成 3 套灵感方案。',
        }),
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        return c.json({ ok: false, error: { code: 'REQUEST_ABORTED', message: '灵感生成任务已取消。' } }, 400);
      }
      throw err;
    }
    if (!captured) {
      const errMsg = digest.status === 'failed' ? digest.summary : '文本模型未按工具契约返回灵感方案，请检查模型工具调用能力后重试。';
      return c.json({ ok: false, error: { code: 'PROVIDER_UPSTREAM_ERROR', message: errMsg } }, 400);
    }
    return c.json({ ok: true, data: { options: captured, digest } });
  });

  router.post('/story-bible', async (c) => {
    const parsed = BibleBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '参数不合法' } }, 400);
    }
    const { spark, episodeCount } = parsed.data;
    let captured: WriterStoryBible | null = null;
    const tool: EngineTool = {
      name: 'emit_story_bible',
      label: '输出故事圣经',
      description: '产出结构化世界观、人物小传与视觉锚点圣经。',
      safetyClass: 'read_only',
      executionMode: 'sequential',
      parameters: toCommandInputJsonSchema(BibleToolSchema),
      execute: async (_id, args) => {
        captured = BibleToolSchema.parse(args).bible;
        return { content: [{ type: 'text', text: `故事圣经「${captured.title}」构建完成。` }] };
      },
    };
    let digest;
    try {
      digest = await deps.taskRunner.runSkillTaskWithChannel({
        ...baseChannel,
        skillId: 'script-ideation',
        userInstruction: `基于灵感「${spark.title}：${spark.logline}」，规划 ${episodeCount} 集剧目，必须调用 emit_story_bible 输出完整故事圣经。`,
        tools: [tool],
        signal: c.req.raw.signal,
        mockToolStep: () => ({
          toolName: 'emit_story_bible',
          toolArgs: { bible: buildMockStoryBible(spark, episodeCount) },
          finalSummary: `已完成 ${episodeCount} 集故事圣经。`,
        }),
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        return c.json({ ok: false, error: { code: 'REQUEST_ABORTED', message: '故事圣经构建已取消。' } }, 400);
      }
      throw err;
    }
    if (!captured) {
      const errMsg = digest.status === 'failed' ? digest.summary : '文本模型未按工具契约返回故事圣经，请检查模型配置后重试。';
      return c.json({ ok: false, error: { code: 'PROVIDER_UPSTREAM_ERROR', message: errMsg } }, 400);
    }
    return c.json({ ok: true, data: { bible: captured, digest } });
  });

  router.post('/outlines', async (c) => {
    const parsed = OutlinesBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '故事圣经不合法' } }, 400);
    }
    const { bible } = parsed.data;
    let captured: WriterEpisodeOutline[] | null = null;
    const tool: EngineTool = {
      name: 'emit_episode_outlines',
      label: '输出分集大纲',
      description: '产出每集开场钩子、节拍与结尾悬念。',
      safetyClass: 'read_only',
      executionMode: 'sequential',
      parameters: toCommandInputJsonSchema(OutlinesToolSchema),
      execute: async (_id, args) => {
        captured = OutlinesToolSchema.parse(args).outlines;
        return { content: [{ type: 'text', text: `已生成 ${captured.length} 集分集大纲。` }] };
      },
    };
    let digest;
    try {
      digest = await deps.taskRunner.runSkillTaskWithChannel({
        ...baseChannel,
        skillId: 'script-ideation',
        userInstruction: `基于故事圣经「${bible.title}」共 ${bible.episodeCount} 集，必须调用 emit_episode_outlines 输出分集大纲。`,
        tools: [tool],
        signal: c.req.raw.signal,
        mockToolStep: () => ({
          toolName: 'emit_episode_outlines',
          toolArgs: { outlines: buildMockEpisodeOutlines(bible) },
          finalSummary: `已输出 ${bible.episodeCount} 集分集大纲。`,
        }),
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        return c.json({ ok: false, error: { code: 'REQUEST_ABORTED', message: '分集大纲生成已取消。' } }, 400);
      }
      throw err;
    }
    if (!captured) {
      const errMsg = digest.status === 'failed' ? digest.summary : '文本模型未按工具契约返回分集大纲。';
      return c.json({ ok: false, error: { code: 'PROVIDER_UPSTREAM_ERROR', message: errMsg } }, 400);
    }
    return c.json({ ok: true, data: { outlines: captured, digest } });
  });

  router.post('/script', async (c) => {
    const parsed = ScriptBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '参数不合法' } }, 400);
    }
    const { bible, outline } = parsed.data;
    let capturedScript: string | null = null;
    const tool: EngineTool = {
      name: 'emit_directable_script',
      label: '输出直拍标准剧本',
      description: '产出可直接送入四步制片台拆镜的标准分场剧本。',
      safetyClass: 'read_only',
      executionMode: 'sequential',
      parameters: toCommandInputJsonSchema(ScriptToolSchema),
      execute: async (_id, args) => {
        capturedScript = ScriptToolSchema.parse(args).scriptText;
        return { content: [{ type: 'text', text: `直拍剧本已生成（${capturedScript.length} 字）。` }] };
      },
    };
    let digest;
    try {
      digest = await deps.taskRunner.runSkillTaskWithChannel({
        ...baseChannel,
        skillId: 'script-ideation',
        userInstruction: `按大纲「${outline.title}」与人物设定，必须调用 emit_directable_script 输出带场次/画面/台词的标准直拍剧本。`,
        tools: [tool],
        signal: c.req.raw.signal,
        mockToolStep: () => ({
          toolName: 'emit_directable_script',
          toolArgs: { scriptText: buildMockDirectableScript(bible, outline) },
          finalSummary: `已生成《${outline.title}》标准直拍剧本。`,
        }),
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        return c.json({ ok: false, error: { code: 'REQUEST_ABORTED', message: '直拍剧本生成已取消。' } }, 400);
      }
      throw err;
    }
    if (!capturedScript) {
      const errMsg = digest.status === 'failed' ? digest.summary : '文本模型未按工具契约返回直拍剧本。';
      return c.json({ ok: false, error: { code: 'PROVIDER_UPSTREAM_ERROR', message: errMsg } }, 400);
    }
    return c.json({ ok: true, data: { scriptText: capturedScript, digest } });
  });

  router.post('/diagnose', async (c) => {
    const parsed = DiagnoseBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '待审剧本过短' } }, 400);
    }
    const mockReport = buildMockDoctorReport();
    try {
      const { report, coverage, digest } = await runFullScriptDiagnosis({
        scriptText: parsed.data.scriptText,
        bible: parsed.data.bible ?? null,
        taskRunner: deps.taskRunner,
        channel: {
          ...baseChannel,
          mockToolStep: {
            toolName: 'emit_script_diagnosis',
            toolArgs: { report: mockReport },
            finalSummary: '剧本医生诊断完成。',
          },
        },
        mockReport,
        signal: c.req.raw.signal,
      });
      return c.json({ ok: true, data: { report, coverage, digest } });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        return c.json({ ok: false, error: { code: 'REQUEST_ABORTED', message: '剧本诊断任务已取消。' } }, 400);
      }
      return c.json(
        { ok: false, error: { code: 'PROVIDER_UPSTREAM_ERROR', message: err instanceof Error ? err.message : '文本模型未按工具契约返回剧本诊断报告。' } },
        400,
      );
    }
  });

  router.post('/projects/:projectId/commit', async (c) => {
    const projectId = c.req.param('projectId');
    const project = deps.db.select().from(projects).where(eq(projects.id, projectId)).get();
    if (!project) return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标剧目不存在。' } }, 404);

    const parsed = CommitWriterBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '提交参数非法' } }, 400);
    }
    const { bible, episodeTitle, rawScript, syncToMemories } = parsed.data;
    const now = new Date().toISOString();

    deps.db
      .update(projects)
      .set({ storyBibleJson: JSON.stringify(bible), revision: project.revision + 1, updatedAt: now })
      .where(eq(projects.id, projectId))
      .run();

    const epRes = await deps.commandDispatcher.dispatch(
      'episode.create',
      { projectId, title: episodeTitle, rawScript },
      { actor: 'user', projectId, dirtyEntityIds: [] },
    );

    let memoriesAdded = 0;
    if (syncToMemories) {
      const existing = new Set(
        deps.db
          .select()
          .from(directorMemories)
          .where(eq(directorMemories.projectId, projectId))
          .all()
          .map((m) => m.content.trim()),
      );
      const toAdd: Array<{ category: 'world_rule' | 'style_decree' | 'character_arc'; content: string }> = [
        ...bible.worldRules.map((r) => ({ category: 'world_rule' as const, content: r.trim() })),
        ...(bible.styleTone ? [{ category: 'style_decree' as const, content: `全剧基调：${bible.styleTone}` }] : []),
        ...bible.characters.map((ch) => ({
          category: 'character_arc' as const,
          content: `角色「${ch.name}」(${ch.role})：${ch.arc}；视觉锚点：${ch.visualAnchor}`,
        })),
      ];
      for (const item of toAdd) {
        if (!item.content || existing.has(item.content)) continue;
        deps.db
          .insert(directorMemories)
          .values({
            id: createEntityId(ID_PREFIXES.directorMemory),
            projectId,
            category: item.category,
            content: item.content.slice(0, 600),
            source: 'auto_extracted',
            enabled: true,
            createdAt: now,
            updatedAt: now,
          })
          .run();
        existing.add(item.content);
        memoriesAdded += 1;
      }
      if (memoriesAdded > 0) {
        publishProjectMemoriesUpdated(deps.db, deps.sseHub, projectId);
      }
    }

    return c.json({ ok: true, data: { episode: epRes.output, memoriesAdded } }, 201);
  });

  return router;
}
