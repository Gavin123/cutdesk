import { z } from 'zod';
import { CommandSafetyClassSchema } from './command.js';

/** 技能执行模式：交互统筹 / 无头流水线任务 / 双模同源复用 */
export const SkillModeSchema = z.enum(['interactive', 'task', 'hybrid']);
export type SkillMode = z.infer<typeof SkillModeSchema>;

/** 技能覆盖来源层级（解析优先级：project > user > builtin） */
export const SkillSourceTierSchema = z.enum(['builtin', 'user', 'project']);
export type SkillSourceTier = z.infer<typeof SkillSourceTierSchema>;

/** 技能触发条件元数据 */
export const SkillTriggerSchema = z.object({
  surfaces: z.array(z.string().min(1)).default([]),
  stages: z.array(z.string().min(1)).default([]),
  keywords: z.array(z.string().min(1)).default([]),
});
export type SkillTrigger = z.infer<typeof SkillTriggerSchema>;

/** 相对技能目录的虚拟安全参考文件路径（严禁 ./.. 路径段穿越、空段 // 或前导/末尾斜杠） */
export const SkillReferencePathSchema = z
  .string()
  .min(1)
  .regex(
    /^(?!\/)(?!.*\/$)(?!.*\/\/)(?!(?:.*\/)?\.\.?(?:\/|$))[A-Za-z0-9._/-]+$/,
    '技能参考路径必须为不含 "." / ".." 路径段的相对安全路径',
  );

/** L3 条件挂载参考切片定义（如按当前激活视频模型家族动态单选方言手册） */
export const SkillReferenceSchema = z.object({
  file: SkillReferencePathSchema,
  whenModelFamilies: z.array(z.string().min(1)).optional(),
  whenTag: z.string().min(1).optional(),
});
export type SkillReference = z.infer<typeof SkillReferenceSchema>;

/** @cutdesk/skills SKILL.md 强类型 Frontmatter 契约 */
export const SkillFrontmatterSchema = z.object({
  id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  name: z.string().min(1).max(60),
  version: z.string().default('1.0.0'),
  mode: SkillModeSchema,
  /** L1 常驻目录索引一句话摘要（约 30 tokens） */
  summary: z.string().min(10).max(200),
  triggers: SkillTriggerSchema.default({ surfaces: [], stages: [], keywords: [] }),
  toolsets: z.array(z.string().min(1)).default([]),
  references: z.array(SkillReferenceSchema).default([]),
  safetyClass: CommandSafetyClassSchema.default('reversible_mutation'),
});
export type SkillFrontmatter = z.infer<typeof SkillFrontmatterSchema>;

/** L1 常驻精简技能索引项 */
export const SkillCatalogIndexItemSchema = z.object({
  id: SkillFrontmatterSchema.shape.id,
  name: SkillFrontmatterSchema.shape.name,
  mode: SkillModeSchema,
  summary: SkillFrontmatterSchema.shape.summary,
  toolsets: z.array(z.string().min(1)),
  sourceTier: SkillSourceTierSchema,
});
export type SkillCatalogIndexItem = z.infer<typeof SkillCatalogIndexItemSchema>;

/** 经三层无损热覆盖解析后的技能完整描述符 */
export const ResolvedSkillDescriptorSchema = z.object({
  frontmatter: SkillFrontmatterSchema,
  sourceTier: SkillSourceTierSchema,
  bodyMarkdown: z.string(),
  activeReferences: z.array(
    z.object({
      file: SkillReferencePathSchema,
      contentMarkdown: z.string(),
    }),
  ).default([]),
});
export type ResolvedSkillDescriptor = z.infer<typeof ResolvedSkillDescriptorSchema>;
