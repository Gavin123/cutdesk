import { ProviderError } from '@cutdesk/providers';
import {
  DirectorNextActionSchema,
  DirectorQuestionCardSchema,
  DirectorQuestionFieldSchema,
  DirectorQuestionOptionSchema,
  type DirectorNextAction,
  type DirectorQuestionCard,
  type DirectorQuestionField,
  type DirectorQuestionOption,
} from '@cutdesk/shared';
import type { DirectorToolBuildDeps } from './director-tools.js';
import type { EngineTool } from './pi-adapter/session-port.js';

/** 归一化候选选项数组，自动补齐稳定 id 与 value */
function normalizeQuestionOptions(raw: unknown): DirectorQuestionOption[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const result: DirectorQuestionOption[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const label = typeof obj['label'] === 'string' ? obj['label'].trim() : '';
    const value = typeof obj['value'] === 'string' && obj['value'].trim() ? obj['value'].trim() : label;
    if (!label || !value) continue;
    const id = typeof obj['id'] === 'string' && obj['id'].trim() ? obj['id'].trim() : `opt_${i + 1}`;
    const description =
      typeof obj['description'] === 'string' && obj['description'].trim()
        ? obj['description'].trim()
        : undefined;
    const parsed = DirectorQuestionOptionSchema.safeParse({
      id,
      label,
      value,
      ...(description ? { description } : {}),
    });
    if (parsed.success) result.push(parsed.data);
  }
  return result.length > 0 ? result : undefined;
}

/** 归一化结构化表单字段数组 */
function normalizeQuestionFields(raw: unknown): DirectorQuestionField[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const result: DirectorQuestionField[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const options = normalizeQuestionOptions(obj['options']);
    const parsed = DirectorQuestionFieldSchema.safeParse({
      key: typeof obj['key'] === 'string' && obj['key'].trim() ? obj['key'].trim() : `field_${i + 1}`,
      label: typeof obj['label'] === 'string' ? obj['label'].trim() : '',
      kind: obj['kind'],
      ...(options ? { options } : {}),
      ...(obj['defaultValue'] !== undefined ? { defaultValue: obj['defaultValue'] } : {}),
      ...(typeof obj['placeholder'] === 'string' && obj['placeholder'].trim()
        ? { placeholder: obj['placeholder'].trim() }
        : {}),
    });
    if (parsed.success) result.push(parsed.data);
  }
  return result.length > 0 ? result : undefined;
}

export type InteractiveToolDeps = Pick<DirectorToolBuildDeps, 'sessionId' | 'sseHub' | 'getCurrentTurnId'> & {
  projectId: string | null;
};

/** 构建总导演自主决策选项卡（ask_user_options）与跟进建议（suggest_next_actions）工具（全局与项目共用） */
export function buildDirectorInteractiveTools(deps: InteractiveToolDeps): EngineTool[] {
  const askUserOptions: EngineTool = {
    name: 'ask_user_options',
    label: '向您确认创作选项',
    description:
      '当用户需求开放、风格/题材/规格待确认或存在关键分支时，向前端推送可轻点选择的交互卡片并立即挂起当前回合等待用户确认（零多余 LLM 轮次）。',
    safetyClass: 'read_only',
    executionMode: 'sequential',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', maxLength: 80, description: '选项卡片标题' },
        question: { type: 'string', maxLength: 300, description: '清晰简短的引导提问' },
        options: {
          type: 'array',
          description: '快捷单选按钮列表',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              label: { type: 'string' },
              value: { type: 'string' },
              description: { type: 'string' },
            },
            required: ['label', 'value'],
          },
        },
        fields: {
          type: 'array',
          description: '可选结构化表单项（radio / select / input / switch）',
          items: {
            type: 'object',
            properties: {
              key: { type: 'string' },
              label: { type: 'string' },
              kind: { type: 'string', enum: ['radio', 'select', 'input', 'switch'] },
              options: { type: 'array', items: { type: 'object' } },
              defaultValue: { anyOf: [{ type: 'string' }, { type: 'boolean' }] },
              placeholder: { type: 'string' },
            },
            required: ['key', 'label', 'kind'],
          },
        },
        allowCustomInput: { type: 'boolean', description: '是否允许用户在卡片底部补充自定义说明，默认 true' },
      },
      required: ['title', 'question'],
    },
    execute: async (_callId, params) => {
      const title = typeof params['title'] === 'string' ? params['title'].trim().slice(0, 80) : '';
      const question = typeof params['question'] === 'string' ? params['question'].trim().slice(0, 300) : '';
      if (!title || !question) {
        throw new ProviderError('VALIDATION_ERROR', 'ask_user_options 必须提供非空的 title 与 question。');
      }

      const options = normalizeQuestionOptions(params['options']);
      const fields = normalizeQuestionFields(params['fields']);
      const card: DirectorQuestionCard = DirectorQuestionCardSchema.parse({
        questionId: `qst_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        title,
        question,
        ...(options ? { options } : {}),
        ...(fields ? { fields } : {}),
        allowCustomInput: params['allowCustomInput'] !== false,
      });

      const turnId = deps.getCurrentTurnId?.() ?? `trn_${Date.now()}`;
      deps.sseHub.publish(
        {
          type: 'director.question',
          sessionId: deps.sessionId,
          turnId,
          card,
        },
        deps.projectId ?? undefined,
        { sessionScope: deps.projectId ? 'project' : 'global' },
      );

      return {
        content: [
          {
            type: 'text',
            text: `已向用户推送确认选项卡「${card.title}」，当前回合已挂起等待用户选择。`,
          },
        ],
        questionCard: card,
        haltTurn: true,
        compactSummary: `[确认选项卡] 已向用户询问「${card.title}」，等待确认。`,
        details: { questionCard: card, haltTurn: true },
      };
    },
  };

  const suggestNextActions: EngineTool = {
    name: 'suggest_next_actions',
    label: '整理下一步建议',
    description: '在回复末尾推送 1~4 个高价值一键跟进建议胶囊，方便创作者直接点击触发下一步创作动作。',
    safetyClass: 'read_only',
    executionMode: 'sequential',
    parameters: {
      type: 'object',
      properties: {
        actions: {
          type: 'array',
          minItems: 1,
          maxItems: 4,
          items: {
            type: 'object',
            properties: {
              label: { type: 'string', maxLength: 40, description: '胶囊按钮文案' },
              prompt: { type: 'string', maxLength: 240, description: '用户点击后自动发送的指令正文' },
              kind: { type: 'string', enum: ['create', 'navigate', 'audit', 'media'] },
            },
            required: ['label', 'prompt'],
          },
        },
      },
      required: ['actions'],
    },
    execute: async (_callId, params) => {
      const rawActions = Array.isArray(params['actions']) ? params['actions'] : [];
      const actions: DirectorNextAction[] = [];
      for (let i = 0; i < rawActions.length && actions.length < 4; i += 1) {
        const item = rawActions[i];
        if (!item || typeof item !== 'object') continue;
        const obj = item as Record<string, unknown>;
        const label = typeof obj['label'] === 'string' ? obj['label'].trim().slice(0, 40) : '';
        const prompt = typeof obj['prompt'] === 'string' ? obj['prompt'].trim().slice(0, 240) : '';
        if (!label || !prompt) continue;
        const parsed = DirectorNextActionSchema.safeParse({
          id: `act_${Date.now()}_${i}`,
          label,
          prompt,
          kind: obj['kind'] ?? 'create',
        });
        if (parsed.success) actions.push(parsed.data);
      }

      if (actions.length === 0) {
        throw new ProviderError('VALIDATION_ERROR', 'suggest_next_actions 至少需要 1 条有效建议动作。');
      }

      const turnId = deps.getCurrentTurnId?.() ?? `trn_${Date.now()}`;
      deps.sseHub.publish(
        {
          type: 'director.next_actions',
          sessionId: deps.sessionId,
          turnId,
          actions,
        },
        deps.projectId ?? undefined,
        { sessionScope: deps.projectId ? 'project' : 'global' },
      );

      return {
        content: [
          {
            type: 'text',
            text: `已整理 ${actions.length} 条下一步行动建议：${actions.map((a) => `「${a.label}」`).join('、')}。`,
          },
        ],
        nextActions: actions,
        compactSummary: `[下一步建议] 已提供 ${actions.length} 项快捷跟进动作。`,
        details: { nextActions: actions },
      };
    },
  };

  return [askUserOptions, suggestNextActions];
}
