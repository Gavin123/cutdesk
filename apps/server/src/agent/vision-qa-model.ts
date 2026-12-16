import type { SafeHttpClientPort } from '@cutdesk/providers';
import { ID_PREFIXES, toCommandInputJsonSchema } from '@cutdesk/shared';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { createEntityId, type CutDeskDb } from '../db/client.js';
import { modalityDefaults, providerConfigs } from '../db/schema/foundation.js';
import type { EngineContentBlock, EngineTool, SubscriptionPiBridge } from './pi-adapter/index.js';
import { resolveTaskChannelRuntime, type PiTaskRunner } from './task-runner.js';

export type EngineImageBlock = Extract<EngineContentBlock, { type: 'image' }>;

export interface VisionMultimodalDeps {
  masterKey: Buffer;
  httpClient: SafeHttpClientPort;
  taskRunner: PiTaskRunner;
  subscriptionBridge?: SubscriptionPiBridge;
}

const VisionModelVerdictInputSchema = z.object({
  score: z.number().min(0).max(100).describe('0-100 画面一致性与成片质量综合打分'),
  verdict: z.enum(['pass', 'warn', 'fail']).describe('pass>=85，warn 65-84，fail<65 或存在明显穿帮/黑屏/畸变'),
  issues: z.array(z.string().trim().min(1).max(200)).max(8).describe('发现的画面穿帮、换脸、换装、黑屏或畸变清单'),
  suggestedPromptFix: z
    .string()
    .trim()
    .max(600)
    .optional()
    .describe('仅当 warn/fail 时给出修订后的完整分镜提示词建议'),
});

export type VisionModelVerdictResult =
  | { kind: 'skipped' }
  | { kind: 'evaluated'; data: z.infer<typeof VisionModelVerdictInputSchema> }
  | { kind: 'error'; reason: string };

/** 对真实非 Mock 多模态文本渠道执行 Anchor-Diff 视觉模型审片（显式禁用剥图降级防盲判） */
export async function evaluateShotWithMultimodalModel(params: {
  db: CutDeskDb;
  deps: VisionMultimodalDeps;
  shotNo: number;
  visualPrompt: string;
  anchorCount: number;
  images: EngineImageBlock[];
}): Promise<VisionModelVerdictResult> {
  if (params.images.length === 0) return { kind: 'skipped' };

  const def = params.db.select().from(modalityDefaults).where(eq(modalityDefaults.modality, 'text')).get();
  if (!def) return { kind: 'skipped' };

  const cfgRow = params.db.select().from(providerConfigs).where(eq(providerConfigs.id, def.providerConfigId)).get();
  if (!cfgRow || !cfgRow.enabled || cfgRow.providerId === 'mock-studio') return { kind: 'skipped' };

  let runtime;
  try {
    const resolved = resolveTaskChannelRuntime({
      db: params.db,
      masterKey: params.deps.masterKey,
      httpClient: params.deps.httpClient,
      subscriptionBridge: params.deps.subscriptionBridge,
      allowVisionDowngrade: false,
    });
    runtime = resolved.runtime;
  } catch {
    return { kind: 'skipped' };
  }
  if (!runtime.supportsVision || runtime.isMock) return { kind: 'skipped' };

  let captured: z.infer<typeof VisionModelVerdictInputSchema> | null = null;
  const emitVerdictTool: EngineTool = {
    name: 'emit_vision_verdict',
    label: '提交视觉审片结论',
    description: '基于对照图提交该镜头的一致性打分、穿帮问题清单与修订建议。',
    safetyClass: 'read_only',
    executionMode: 'sequential',
    parameters: toCommandInputJsonSchema(VisionModelVerdictInputSchema),
    execute: async (_callId, rawArgs) => {
      captured = VisionModelVerdictInputSchema.parse(rawArgs);
      return { content: [{ type: 'text', text: '视觉审片结论已收录。' }] };
    },
  };

  let digest;
  try {
    digest = await params.deps.taskRunner.runSkillTask({
      taskRunId: createEntityId(ID_PREFIXES.taskRun),
      skillId: 'continuity-and-export-qa',
      userInstruction: [
        `请审阅镜头 #${params.shotNo} 的 Anchor-Diff 对照图（左侧为 ${params.anchorCount} 张角色/造型/空镜锚点图，右侧为待审成片或视频三帧胶片条）。`,
        `目标画面提示词：${params.visualPrompt || '（无）'}`,
        '请重点检查：人物面部身份一致、服装与造型一致、是否黑屏/花屏/肢体畸变/违和文字。完成后必须调用 emit_vision_verdict 工具提交结构化审片结果。',
      ].join('\n'),
      userImages: params.images,
      runtime,
      tools: [emitVerdictTool],
    });
  } catch (err) {
    return {
      kind: 'error',
      reason: err instanceof Error ? err.message : '多模态视觉审片模型调用失败',
    };
  }

  if (!captured) {
    if (digest.status === 'failed') {
      return { kind: 'error', reason: digest.summary || '多模态视觉审片模型执行失败。' };
    }
    return { kind: 'error', reason: '多模态视觉审片模型未按契约调用 emit_vision_verdict 工具。' };
  }
  return { kind: 'evaluated', data: captured };
}
