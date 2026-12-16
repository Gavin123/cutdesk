import { z } from 'zod';

/** 影视画风预设一级分类 */
export const StylePresetCategorySchema = z.enum(['live_action', 'animation', 'stylized', 'custom']);
export type StylePresetCategory = z.infer<typeof StylePresetCategorySchema>;

/** 6 位标准 HEX 颜色字符串（用于 3 色电影渐变色板） */
export const HexColorSchema = z
  .string()
  .regex(/^#[0-9A-Fa-f]{6}$/, '色板色值必须为 6 位 HEX 颜色（如 #1E293B）');

/** 画风预设唯一英文标识 slug */
export const StylePresetSlugSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{1,63}$/, 'slug 仅允许小写字母、数字、连字符或下划线，长度 2~64 位');

/** 单条影视画风双轨预设完整契约（同时驱动生图、角色定妆棚拍与视频防漂移通道） */
export const StylePresetSchema = z.object({
  id: z.string().min(1).max(80),
  slug: StylePresetSlugSchema,
  name: z.string().trim().min(1).max(60),
  category: StylePresetCategorySchema,
  isLiveAction: z.boolean(),
  imagePrompt: z.string().trim().min(1).max(2000),
  negativePrompt: z.string().max(1000).default(''),
  videoStylePhrase: z.string().trim().min(8).max(40),
  characterStudioPrefix: z.string().max(1000).default(''),
  paletteColors: z.array(HexColorSchema).min(2).max(4),
  description: z.string().trim().max(300),
  sortOrder: z.number().int(),
  isBuiltin: z.boolean(),
  isActive: z.boolean(),
  updatedAt: z.string(),
});
export type StylePreset = z.infer<typeof StylePresetSchema>;

/** 新建自定义影视画风入参契约 */
export const CreateStylePresetInputSchema = z.object({
  slug: StylePresetSlugSchema.optional(),
  name: z.string().trim().min(1, '请填写画风名称').max(60),
  category: StylePresetCategorySchema.default('custom'),
  isLiveAction: z.boolean().default(false),
  imagePrompt: z.string().trim().min(1, '请填写生图精控提示词').max(2000),
  negativePrompt: z.string().max(1000).default(''),
  videoStylePhrase: z.string().trim().min(8, '视频光影短语至少 8 字').max(40, '视频光影短语不超过 40 字'),
  characterStudioPrefix: z.string().max(1000).default(''),
  paletteColors: z.array(HexColorSchema).min(2).max(4).default(['#0F172A', '#6366F1', '#E2E8F0']),
  description: z.string().trim().max(300).default(''),
  sortOrder: z.number().int().optional(),
  isActive: z.boolean().default(true),
});
export type CreateStylePresetInput = z.infer<typeof CreateStylePresetInputSchema>;

/** 修改影视画风预设局部补丁契约 */
export const UpdateStylePresetInputSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  category: StylePresetCategorySchema.optional(),
  isLiveAction: z.boolean().optional(),
  imagePrompt: z.string().trim().min(1).max(2000).optional(),
  negativePrompt: z.string().max(1000).optional(),
  videoStylePhrase: z.string().trim().min(8).max(40).optional(),
  characterStudioPrefix: z.string().max(1000).optional(),
  paletteColors: z.array(HexColorSchema).min(2).max(4).optional(),
  description: z.string().trim().max(300).optional(),
  sortOrder: z.number().int().optional(),
  isActive: z.boolean().optional(),
});
export type UpdateStylePresetInput = z.infer<typeof UpdateStylePresetInputSchema>;

/** 双通道编译预览接口入参（支持已存预设、自由画风文本或编辑中草稿即时预览） */
export const StylePresetCompilePreviewInputSchema = z.object({
  styleIdOrSlug: z.string().optional(),
  visualStylePreset: z.string().optional(),
  samplePrompt: z.string().max(1000).optional(),
  assetType: z.enum(['character', 'scene', 'prop', 'shot']).optional(),
  assetName: z.string().max(80).optional(),
  continuityBrief: z.string().max(300).optional(),
  draftPreset: z
    .object({
      slug: z.string().optional(),
      name: z.string().optional(),
      isLiveAction: z.boolean().optional(),
      imagePrompt: z.string().optional(),
      negativePrompt: z.string().optional(),
      videoStylePhrase: z.string().optional(),
      characterStudioPrefix: z.string().optional(),
    })
    .optional(),
});
export type StylePresetCompilePreviewInput = z.infer<typeof StylePresetCompilePreviewInputSchema>;

/** 角色定妆棚拍三轨分流标识 */
export const CharacterStudioTrackSchema = z.enum(['live_human', 'live_nonhuman', 'stylized']);
export type CharacterStudioTrack = z.infer<typeof CharacterStudioTrackSchema>;

/** 双通道编译预览输出契约 */
export const StylePresetCompilePreviewResultSchema = z.object({
  imagePrompt: z.string(),
  negativePrompt: z.string(),
  characterStudioPrompt: z.string(),
  characterStudioNegativePrompt: z.string(),
  characterStudioTrack: CharacterStudioTrackSchema,
  videoStylePhrase: z.string(),
  matchedPreset: StylePresetSchema.nullable(),
});
export type StylePresetCompilePreviewResult = z.infer<typeof StylePresetCompilePreviewResultSchema>;
