import type { ProviderRuntimeConfig } from '@cutdesk/providers';
import { toCommandInputJsonSchema, type MutationReceipt } from '@cutdesk/shared';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { EngineTool, ReasoningEffortLevel } from '../agent/pi-adapter/index.js';
import { resolveTextChannelConfig } from '../agent/task-runner.js';
import type { CutDeskDb } from '../db/client.js';
import { episodes } from '../db/schema/production.js';
import { buildDeterministicBreakdown } from '../engine/commands/script-breakdown-helper.js';
import { ApplyEpisodeBreakdownCommandInputSchema } from '../engine/commands/script-commands.js';
import { loadProjectGraph, toEpisodeRecord } from './studio-graph.js';
import type { CutDeskAppDeps } from './types.js';

const BreakdownRequestSchema = z.object({
  providerConfigId: z.string().min(1).optional(),
  modelId: z.string().min(1).optional(),
  maxShotDurationSec: z.number().int().min(4).max(30).default(10),
  activeVideoModelFamily: z.string().min(1).optional(),
});

/** 解析文本推理渠道（委托 PiTaskRunner 统一解析，严格按精确 providerConfigId 或 text 默认路由 Fail-Fast） */
export function resolveTextChannel(
  db: CutDeskDb,
  masterKey: Buffer,
  providerConfigId?: string,
): { config: ProviderRuntimeConfig; modelId: string | null; reasoningEffort: ReasoningEffortLevel } {
  const resolved = resolveTextChannelConfig({ db, masterKey, providerConfigId });
  return {
    config: resolved.config,
    modelId: resolved.modelId,
    reasoningEffort: resolved.reasoningEffort,
  };
}

/** M1.2 生产图谱查询、剧集剧本编辑与 PiTaskRunner 同源拆场拆镜路由 */
export function createStudioScriptRoutes(deps: CutDeskAppDeps): Hono {
  const router = new Hono();

  router.get('/projects/:projectId/graph', (c) => {
    const graph = loadProjectGraph(deps.db, c.req.param('projectId'));
    if (!graph) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标剧目不存在。' } }, 404);
    }
    return c.json({ ok: true, data: graph });
  });

  router.post('/projects/:projectId/episodes', async (c) => {
    const projectId = c.req.param('projectId');
    const body = (await c.req.json()) as Record<string, unknown>;
    const { receipt, output } = await deps.commandDispatcher.dispatch(
      'episode.create',
      { ...body, projectId },
      { actor: 'user', projectId, dirtyEntityIds: [] },
    );
    const createdRow = output as typeof episodes.$inferSelect;
    return c.json({ ok: true, data: { receipt, episode: toEpisodeRecord(createdRow) } }, 201);
  });

  router.patch('/episodes/:episodeId/script', async (c) => {
    const episodeId = c.req.param('episodeId');
    const existing = deps.db.select().from(episodes).where(eq(episodes.id, episodeId)).get();
    if (!existing) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标剧集不存在。' } }, 404);
    }
    const body = (await c.req.json()) as Record<string, unknown>;
    const { receipt, output } = await deps.commandDispatcher.dispatch(
      'episode.update_script',
      { ...body, episodeId },
      {
        actor: 'user',
        projectId: existing.projectId,
        expectedRevision:
          typeof body['expectedRevision'] === 'number' ? body['expectedRevision'] : undefined,
        dirtyEntityIds: Array.isArray(body['dirtyEntityIds'])
          ? (body['dirtyEntityIds'] as string[])
          : [],
      },
    );
    return c.json({
      ok: true,
      data: {
        receipt,
        episode: output ? toEpisodeRecord(output as typeof episodes.$inferSelect) : null,
      },
    });
  });

  /** 一键智能拆场拆镜：严格经 PiTaskRunner + @cutdesk/skills/storyboard-cinematography + CommandDispatcher 同源执行 */
  router.post('/episodes/:episodeId/breakdown', async (c) => {
    const episodeId = c.req.param('episodeId');
    const ep = deps.db.select().from(episodes).where(eq(episodes.id, episodeId)).get();
    if (!ep) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标剧集不存在。' } }, 404);
    }
    if (!ep.rawScript.trim()) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: '请先输入剧本正文再执行拆场拆镜。' } },
        400,
      );
    }

    const rawBody = await c.req.json().catch(() => ({}));
    const parsed = BreakdownRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          ok: false,
          error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '拆镜参数非法' },
        },
        400,
      );
    }

    let capturedReceipt: MutationReceipt | null = null;
    let capturedOutput: unknown = null;

    const applyTool: EngineTool = {
      name: 'apply_episode_breakdown',
      label: '写入拆场与分镜结构',
      description: '将拆好的场次、分镜、台词与纯净 @角色/#场景 标签原子写入数据库并记入撤销栈。',
      parameters: toCommandInputJsonSchema(ApplyEpisodeBreakdownCommandInputSchema),
      safetyClass: 'reversible_mutation',
      executionMode: 'sequential',
      execute: async (_toolCallId, args) => {
        const dispatched = await deps.commandDispatcher.dispatch(
          'episode.apply_breakdown',
          { ...args, episodeId: ep.id },
          { actor: 'director', projectId: ep.projectId, dirtyEntityIds: [] },
        );
        capturedReceipt = dispatched.receipt;
        capturedOutput = dispatched.output;
        const summary = JSON.stringify(dispatched.output ?? {});
        return {
          content: [{ type: 'text', text: `已成功原子写入拆场拆镜结果：${summary}` }],
          details: { commandId: dispatched.receipt.commandId },
        };
      },
    };

    let digest;
    try {
      digest = await deps.taskRunner.runSkillTaskWithChannel({
        db: deps.db,
        masterKey: deps.masterKey,
        httpClient: deps.httpClient,
        subscriptionBridge: deps.subscriptionBridge,
        dataDir: deps.config.dataDir,
        providerConfigId: parsed.data.providerConfigId,
        modelId: parsed.data.modelId,
        skillId: 'storyboard-cinematography',
        activeVideoModelFamily: parsed.data.activeVideoModelFamily,
        tools: [applyTool],
        signal: c.req.raw.signal,
        mockToolStep: () => {
          const mockPlan = buildDeterministicBreakdown(ep.rawScript, {
            maxShotDurationSec: parsed.data.maxShotDurationSec,
          });
          return {
            toolName: 'apply_episode_breakdown',
            toolArgs: { episodeId: ep.id, ...mockPlan },
            finalSummary: `已完成《${ep.title}》自然语义拆场拆镜：共 ${mockPlan.scenes.length} 场、${mockPlan.shots.length} 镜，识别 ${mockPlan.characters.length} 位角色与 ${mockPlan.sceneAssets.length} 处场景，支持一键 ⌘Z 撤销。`,
          };
        },
        userInstruction: [
          `请严格遵循「拆场拆镜与镜头摄影指导」规范，对剧集「${ep.title}」(episodeId=${ep.id}) 执行自然语义拆场与拆镜，并必须调用工具 apply_episode_breakdown 落盘。`,
          `约束：单镜时长不超过 ${parsed.data.maxShotDurationSec} 秒，视觉描述精炼在 380 字以内，只使用纯净 @角色名 与 #场景名（禁止输出 @图片N），2 人以上同框必须给出 spatialBlocking 左右/前后站位。`,
          '--- 剧本正文 ---',
          ep.rawScript,
        ].join('\n'),
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        return c.json({ ok: false, error: { code: 'REQUEST_ABORTED', message: '拆场拆镜任务已取消。' } }, 400);
      }
      throw err;
    }

    if (!capturedReceipt) {
      const errMsg =
        digest.status === 'failed'
          ? digest.summary
          : '模型完成了回复但未调用 apply_episode_breakdown 工具落盘，请重试或切换支持 Function Calling 的文本模型。';
      return c.json({ ok: false, error: { code: 'PROVIDER_UPSTREAM_ERROR', message: errMsg } }, 400);
    }

    const receipt: MutationReceipt = capturedReceipt;
    return c.json({
      ok: true,
      data: {
        digest: { ...digest, commandId: receipt.commandId ?? undefined },
        receipt,
        breakdown: capturedOutput,
      },
    });
  });

  return router;
}
