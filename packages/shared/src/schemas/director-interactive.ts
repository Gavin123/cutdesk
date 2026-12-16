import { z } from 'zod';

/** 用户随消息上传/粘贴或从画布/资产拖入的参考图附件引用 */
export const DirectorAttachmentRefSchema = z.object({
  id: z.string().min(1),
  mediaFileId: z.string().min(1).nullable().optional(),
  url: z.string().min(1),
  thumbUrl: z.string().min(1).nullable().optional(),
  label: z.string().min(1),
  mimeType: z.string().optional(),
  source: z.enum(['upload', 'paste', 'asset', 'shot', 'chat']).default('upload'),
});
export type DirectorAttachmentRef = z.infer<typeof DirectorAttachmentRefSchema>;

/** 总导演交互决策卡片单个快捷选项 */
export const DirectorQuestionOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  value: z.string().min(1),
  description: z.string().optional(),
});
export type DirectorQuestionOption = z.infer<typeof DirectorQuestionOptionSchema>;

/** 总导演交互决策卡片结构化表单字段 */
export const DirectorQuestionFieldSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  kind: z.enum(['radio', 'select', 'input', 'switch']),
  options: z.array(DirectorQuestionOptionSchema).optional(),
  defaultValue: z.union([z.string(), z.boolean()]).optional(),
  placeholder: z.string().optional(),
});
export type DirectorQuestionField = z.infer<typeof DirectorQuestionFieldSchema>;

/** 总导演自主发起的结构化确认选项卡片（挂起等待用户轻点确认） */
export const DirectorQuestionCardSchema = z.object({
  questionId: z.string().min(1),
  title: z.string().min(1),
  question: z.string().min(1),
  options: z.array(DirectorQuestionOptionSchema).optional(),
  fields: z.array(DirectorQuestionFieldSchema).optional(),
  allowCustomInput: z.boolean().default(true),
});
export type DirectorQuestionCard = z.infer<typeof DirectorQuestionCardSchema>;

/** 总导演在重要回复末尾动态推荐的下一步行动胶囊 */
export const DirectorNextActionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  prompt: z.string().min(1),
  kind: z.enum(['create', 'navigate', 'audit', 'media']).default('create'),
});
export type DirectorNextAction = z.infer<typeof DirectorNextActionSchema>;
