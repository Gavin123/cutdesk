import { toCommandInputJsonSchema, VoiceBindingSchema, type MutationReceipt } from '@cutdesk/shared';
import { asc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { EngineTool } from '../agent/pi-adapter/index.js';
import { projects } from '../db/schema/foundation.js';
import { assetRelations, assets, assetWardrobes, episodes } from '../db/schema/production.js';
import { BatchUpsertAssetsCommandInputSchema } from '../engine/commands/asset-commands.js';
import { buildDeterministicBreakdown } from '../engine/commands/script-breakdown-helper.js';
import {
  autoAssignProjectCharacterVoices,
  tryAutoAssignSingleCharacterVoice,
} from '../engine/voice-matcher.js';
import { toAssetRecord, toRelationRecord, toWardrobeRecord } from './studio-graph.js';
import { createStudioTtsRoutes } from './studio-tts.js';
import type { CutDeskAppDeps } from './types.js';

const GenerateAssetImageSchema = z.object({
  slot: z.enum(['asset_portrait', 'wardrobe']),
  wardrobeId: z.string().min(1).optional(),
  promptOverride: z.string().max(1000).optional(),
  providerConfigId: z.string().min(1).optional(),
  modelId: z.string().min(1).optional(),
});

const ExtractAssetsSchema = z.object({
  providerConfigId: z.string().min(1).optional(),
  modelId: z.string().min(1).optional(),
});

/** M1.3 四维一致性资产工坊、单人白底出图派发、Pi 同源资产提炼与动态 TTS 试听路由 */
export function createStudioAssetRoutes(deps: CutDeskAppDeps): Hono {
  const router = new Hono();

  router.post('/projects/:projectId/assets', async (c) => {
    const projectId = c.req.param('projectId');
    const body = (await c.req.json()) as Record<string, unknown>;
    const { receipt, output } = await deps.commandDispatcher.dispatch(
      'asset.create',
      { ...body, projectId },
      { actor: 'user', projectId, dirtyEntityIds: [] },
    );
    let createdRow = output as typeof assets.$inferSelect;
    if (createdRow.assetType === 'character' && body['voiceBinding'] === undefined && !createdRow.voiceBindingJson) {
      const updated = await tryAutoAssignSingleCharacterVoice(deps, createdRow.id);
      if (updated) createdRow = updated;
    }
    return c.json({ ok: true, data: { receipt, asset: toAssetRecord(createdRow) } }, 201);
  });

  router.patch('/assets/:assetId', async (c) => {
    const assetId = c.req.param('assetId');
    const existing = deps.db.select().from(assets).where(eq(assets.id, assetId)).get();
    if (!existing) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标资产不存在。' } }, 404);
    }
    const body = (await c.req.json()) as Record<string, unknown>;
    const { receipt, output } = await deps.commandDispatcher.dispatch(
      'asset.update',
      { ...body, assetId },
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
      data: { receipt, asset: output ? toAssetRecord(output as typeof assets.$inferSelect) : null },
    });
  });

  router.delete('/assets/:assetId', async (c) => {
    const assetId = c.req.param('assetId');
    const existing = deps.db.select().from(assets).where(eq(assets.id, assetId)).get();
    if (!existing) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标资产不存在。' } }, 404);
    }
    const { receipt } = await deps.commandDispatcher.dispatch(
      'asset.delete',
      { assetId },
      { actor: 'user', projectId: existing.projectId, dirtyEntityIds: [] },
    );
    return c.json({ ok: true, data: { receipt, id: assetId, deleted: true } });
  });

  router.post('/assets/:assetId/wardrobes', async (c) => {
    const assetId = c.req.param('assetId');
    const owner = deps.db.select().from(assets).where(eq(assets.id, assetId)).get();
    if (!owner) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标角色资产不存在。' } }, 404);
    }
    const body = (await c.req.json()) as Record<string, unknown>;
    const { receipt, output } = await deps.commandDispatcher.dispatch(
      'asset.wardrobe_upsert',
      { ...body, assetId },
      { actor: 'user', projectId: owner.projectId, dirtyEntityIds: [] },
    );
    return c.json(
      {
        ok: true,
        data: { receipt, wardrobe: toWardrobeRecord(output as typeof assetWardrobes.$inferSelect) },
      },
      201,
    );
  });

  router.delete('/wardrobes/:wardrobeId', async (c) => {
    const wardrobeId = c.req.param('wardrobeId');
    const w = deps.db.select().from(assetWardrobes).where(eq(assetWardrobes.id, wardrobeId)).get();
    if (!w) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标造型卡不存在。' } }, 404);
    }
    const owner = deps.db.select().from(assets).where(eq(assets.id, w.assetId)).get();
    if (!owner) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '造型卡归属角色不存在。' } }, 404);
    }
    const { receipt } = await deps.commandDispatcher.dispatch(
      'asset.wardrobe_delete',
      { wardrobeId },
      { actor: 'user', projectId: owner.projectId, dirtyEntityIds: [] },
    );
    return c.json({ ok: true, data: { receipt, id: wardrobeId, deleted: true } });
  });

  router.put('/assets/:assetId/voice-binding', async (c) => {
    const assetId = c.req.param('assetId');
    const existing = deps.db.select().from(assets).where(eq(assets.id, assetId)).get();
    if (!existing) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标角色资产不存在。' } }, 404);
    }
    const raw = (await c.req.json()) as { voiceBinding: unknown };
    const binding = raw.voiceBinding === null ? null : VoiceBindingSchema.parse(raw.voiceBinding);
    const { receipt, output } = await deps.commandDispatcher.dispatch(
      'asset.bind_voice',
      { assetId, voiceBinding: binding },
      { actor: 'user', projectId: existing.projectId, dirtyEntityIds: [] },
    );
    return c.json({
      ok: true,
      data: { receipt, asset: toAssetRecord(output as typeof assets.$inferSelect) },
    });
  });

  router.post('/projects/:projectId/relations', async (c) => {
    const projectId = c.req.param('projectId');
    const body = (await c.req.json()) as Record<string, unknown>;
    const { receipt, output } = await deps.commandDispatcher.dispatch(
      'asset.relation_upsert',
      { ...body, projectId },
      { actor: 'user', projectId, dirtyEntityIds: [] },
    );
    return c.json({ ok: true, data: { receipt, relation: toRelationRecord(output as never) } }, 201);
  });

  router.delete('/relations/:relationId', async (c) => {
    const relationId = c.req.param('relationId');
    const rel = deps.db.select().from(assetRelations).where(eq(assetRelations.id, relationId)).get();
    if (!rel) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标人物关系不存在。' } }, 404);
    }
    const { receipt } = await deps.commandDispatcher.dispatch(
      'asset.relation_delete',
      { relationId },
      { actor: 'user', projectId: rel.projectId, dirtyEntityIds: [] },
    );
    return c.json({ ok: true, data: { receipt, id: relationId, deleted: true } });
  });

  /** 经 PiTaskRunner + character-and-asset-design 技能从全剧剧本一键提炼角色/场景/道具资产 */
  router.post('/projects/:projectId/assets/extract', async (c) => {
    const projectId = c.req.param('projectId');
    const prj = deps.db.select().from(projects).where(eq(projects.id, projectId)).get();
    if (!prj) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标剧目不存在。' } }, 404);
    }
    const epList = deps.db
      .select()
      .from(episodes)
      .where(eq(episodes.projectId, projectId))
      .orderBy(asc(episodes.episodeNo))
      .all();
    const combinedScript = epList.map((e) => `【${e.title}】\n${e.rawScript}`).join('\n\n').trim();
    if (!combinedScript) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: '当前剧目尚无剧本文本可供提炼资产。' } },
        400,
      );
    }

    const parsed = ExtractAssetsSchema.parse(await c.req.json().catch(() => ({})));
    let capturedReceipt: MutationReceipt | null = null;
    let capturedOutput: unknown = null;

    const upsertTool: EngineTool = {
      name: 'batch_upsert_extracted_assets',
      label: '批量入库提炼资产',
      description: '将从剧本提炼的角色主定妆卡提示词、无人空镜场景与核心道具批量写入资产库。',
      parameters: toCommandInputJsonSchema(BatchUpsertAssetsCommandInputSchema),
      safetyClass: 'reversible_mutation',
      executionMode: 'sequential',
      execute: async (_tcId, args) => {
        const res = await deps.commandDispatcher.dispatch(
          'asset.batch_upsert_extracted',
          { ...args, projectId },
          { actor: 'director', projectId, dirtyEntityIds: [] },
        );
        capturedReceipt = res.receipt;
        capturedOutput = res.output;
        return { content: [{ type: 'text', text: `资产提炼落库完成：${JSON.stringify(res.output)}` }] };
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
        providerConfigId: parsed.providerConfigId,
        modelId: parsed.modelId,
        skillId: 'character-and-asset-design',
        tools: [upsertTool],
        signal: c.req.raw.signal,
        mockToolStep: () => {
        const bd = buildDeterministicBreakdown(combinedScript);
        const mockItems = [
          ...bd.characters.map((ch) => ({
            assetType: 'character' as const,
            name: ch.name,
            semanticTag: ch.semanticTag,
            portraitGenPrompt: `单人正面全身纯净白底照，${ch.name}，影视主角造型，柔和影棚白光，无文字无分格`,
            continuityBrief: ch.brief,
          })),
          ...bd.sceneAssets.map((sc) => ({
            assetType: 'scene' as const,
            name: sc.name,
            semanticTag: sc.semanticTag,
            portraitGenPrompt: `${sc.name}无人空镜，${sc.lightingHint}，严禁出现任何人物`,
            continuityBrief: sc.name,
          })),
        ];
        return {
          toolName: 'batch_upsert_extracted_assets',
          toolArgs: { projectId, items: mockItems },
          finalSummary: `已从《${prj.title}》剧本提炼并精修 ${mockItems.length} 项四维一致性资产（主定妆卡白底规范与无人空镜已就绪）。`,
        };
      },
      userInstruction: `请按「四维一致性角色与资产定妆设计」技能规范，从以下剧本提炼核心角色、无人空镜场景与道具，并调用 batch_upsert_extracted_assets 写入：\n${combinedScript}`,
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        return c.json({ ok: false, error: { code: 'REQUEST_ABORTED', message: '资产提炼任务已取消。' } }, 400);
      }
      throw err;
    }

    if (!capturedReceipt) {
      const errMsg = digest.status === 'failed' ? digest.summary : '模型未调用资产落库工具，请重试。';
      return c.json({ ok: false, error: { code: 'PROVIDER_UPSTREAM_ERROR', message: errMsg } }, 400);
    }

    let voiceAutoAssign: { assignedCount: number; skippedCount: number } | null = null;
    try {
      const assigned = await autoAssignProjectCharacterVoices(deps, { projectId, overwriteExisting: false });
      voiceAutoAssign = { assignedCount: assigned.assignedCount, skippedCount: assigned.skippedCount };
    } catch (err) {
      deps.logger.warn({ err, projectId }, '资产提炼后自动分配角色默认音色跳过');
    }

    return c.json({ ok: true, data: { digest, receipt: capturedReceipt, result: capturedOutput, voiceAutoAssign } });
  });

  /** 派发资产异步生图任务（主定妆单人白底卡 / 造型与视角独立单图卡，自动递增 CAS epoch） */
  router.post('/assets/:assetId/generate-image', async (c) => {
    const assetId = c.req.param('assetId');
    const assetRow = deps.db.select().from(assets).where(eq(assets.id, assetId)).get();
    if (!assetRow) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标资产不存在。' } }, 404);
    }
    const parsed = GenerateAssetImageSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '参数非法' } },
        400,
      );
    }

    const { slot, wardrobeId, promptOverride, providerConfigId, modelId } = parsed.data;
    let targetEntityType: 'asset' | 'wardrobe' = 'asset';
    let targetEntityId = assetRow.id;
    let expectedEpoch: number | null = null;
    let prompt = promptOverride?.trim() || assetRow.portraitGenPrompt || assetRow.name;

    if (slot === 'asset_portrait') {
      const nextEpoch = assetRow.portraitEpoch + 1;
      deps.db
        .update(assets)
        .set({ portraitEpoch: nextEpoch, updatedAt: new Date().toISOString() })
        .where(eq(assets.id, assetRow.id))
        .run();
      expectedEpoch = nextEpoch;
    } else if (slot === 'wardrobe') {
      if (!wardrobeId) {
        return c.json(
          { ok: false, error: { code: 'VALIDATION_ERROR', message: '生成造型卡时必须指定 wardrobeId。' } },
          400,
        );
      }
      const wRow = deps.db.select().from(assetWardrobes).where(eq(assetWardrobes.id, wardrobeId)).get();
      if (!wRow || wRow.assetId !== assetRow.id) {
        return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标造型卡不存在或不属于该角色。' } }, 404);
      }
      const nextEpoch = wRow.epoch + 1;
      deps.db
        .update(assetWardrobes)
        .set({ epoch: nextEpoch, updatedAt: new Date().toISOString() })
        .where(eq(assetWardrobes.id, wRow.id))
        .run();
      targetEntityType = 'wardrobe';
      targetEntityId = wRow.id;
      expectedEpoch = nextEpoch;
      prompt = promptOverride?.trim() || wRow.promptText || `${assetRow.name} ${wRow.name}`;
    }

    const job = deps.jobEngine.enqueue({
      projectId: assetRow.projectId,
      jobType: 'image_generate',
      initiator: 'user',
      targetEntityType,
      targetEntityId,
      expectedEpoch,
      providerConfigId: providerConfigId ?? null,
      modelId: modelId ?? null,
      payload: { slot, prompt, assetId: assetRow.id, ...(wardrobeId ? { wardrobeId } : {}) },
    });

    return c.json({ ok: true, data: { job } }, 202);
  });

  router.route('/', createStudioTtsRoutes(deps));
  return router;
}
