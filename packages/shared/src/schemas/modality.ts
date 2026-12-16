import { z } from 'zod';

/** 全站四模态枚举（2×2 模型路由中枢） */
export const ModalitySchema = z.enum(['text', 'image', 'video', 'tts']);
export type Modality = z.infer<typeof ModalitySchema>;

/** 剧目与生成画幅枚举 */
export const AspectRatioSchema = z.enum(['16:9', '9:16', '1:1', '4:3', '3:4', '21:9']);
export type AspectRatio = z.infer<typeof AspectRatioSchema>;

/** 视频模型多模态生成模式 */
export const VideoGenerationModeSchema = z.enum(['omni_reference', 'frame_i2v', 't2v_only']);
export type VideoGenerationMode = z.infer<typeof VideoGenerationModeSchema>;

/** 提示词方言标识 */
export const PromptDialectSchema = z.enum([
  'auto',
  'seedance-native',
  'wan-native',
  'indexed-en',
  'pure-frame-i2v',
]);
export type PromptDialect = z.infer<typeof PromptDialectSchema>;

/** 具体落地编译方言（不含 auto） */
export const ConcretePromptDialectSchema = z.enum([
  'seedance-native',
  'wan-native',
  'indexed-en',
  'pure-frame-i2v',
]);
export type ConcretePromptDialect = z.infer<typeof ConcretePromptDialectSchema>;

/** 视频模型合法时长约束：连续区间（如 Seedance 4-15s）或离散集合（如 Veo 4/6/8s） */
export const VideoDurationConstraintSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('range'),
      minSec: z.number().int().positive(),
      maxSec: z.number().int().positive(),
      defaultSec: z.number().int().positive().optional(),
    })
    .refine((v) => v.maxSec >= v.minSec, '视频时长区间 maxSec 必须大于等于 minSec')
    .refine(
      (v) => v.defaultSec === undefined || (v.defaultSec >= v.minSec && v.defaultSec <= v.maxSec),
      '默认时长 defaultSec 必须落在 [minSec, maxSec] 区间内',
    ),
  z
    .object({
      kind: z.literal('discrete'),
      valuesSec: z.array(z.number().int().positive()).min(1),
      defaultSec: z.number().int().positive().optional(),
    })
    .refine(
      (v) => v.defaultSec === undefined || v.valuesSec.includes(v.defaultSec),
      '默认时长 defaultSec 必须属于离散可选值列表 valuesSec',
    ),
]);
export type VideoDurationConstraint = z.infer<typeof VideoDurationConstraintSchema>;

/** 视频模型硬能力矩阵（同时驱动 L1 能力收敛与总导演全态感知雷达） */
export const VideoModelCapabilitiesSchema = z.object({
  family: z.string().min(1),
  mode: VideoGenerationModeSchema,
  duration: VideoDurationConstraintSchema,
  resolutions: z.array(z.string().min(1)).default(['720p', '1080p']),
  aspectRatios: z.array(AspectRatioSchema).default(['16:9', '9:16']),
  maxRefImages: z.number().int().nonnegative(),
  supportsFirstFrame: z.boolean(),
  supportsLastFrame: z.boolean(),
  /** 参考多图模式下若上游禁止混传 first_frame，编译层自动并入参考图末尾去重并重排索引 */
  disallowFirstFrameWithRefImages: z.boolean().default(false),
  supportsRefAudio: z.boolean().default(false),
  supportsRefVideo: z.boolean().default(false),
  /** 输出侧：模型是否支持原生音画同出（如 Veo 3 / Seedance 2.0 / Sora 2） */
  supportsNativeAudio: z.boolean().default(false),
  defaultDialect: ConcretePromptDialectSchema,
  maxPromptChars: z.number().int().positive().default(1000),
});
export type VideoModelCapabilities = z.infer<typeof VideoModelCapabilitiesSchema>;

/** 文本模型能力描述 */
export const TextModelCapabilitiesSchema = z.object({
  contextWindow: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
  supportsVision: z.boolean().default(false),
  supportsTools: z.boolean().default(true),
  supportsReasoning: z.boolean().default(false),
});
export type TextModelCapabilities = z.infer<typeof TextModelCapabilitiesSchema>;

/** 图像模型能力描述 */
export const ImageModelCapabilitiesSchema = z.object({
  maxRefImages: z.number().int().nonnegative().default(0),
  supportedAspectRatios: z.array(AspectRatioSchema).default(['16:9', '9:16', '1:1']),
  supportedSizes: z.array(z.string().min(1)).default([]),
});
export type ImageModelCapabilities = z.infer<typeof ImageModelCapabilitiesSchema>;

/** 语音合成模型能力描述 */
export const TtsModelCapabilitiesSchema = z.object({
  supportsVoiceCloning: z.boolean().default(false),
  supportsSpeedControl: z.boolean().default(true),
  maxTextChars: z.number().int().positive().default(2000),
});
export type TtsModelCapabilities = z.infer<typeof TtsModelCapabilitiesSchema>;

/** 统一模型能力条目 */
export const ModelCapabilitiesSchema = z.object({
  modality: ModalitySchema,
  modelId: z.string().min(1),
  displayName: z.string().min(1),
  text: TextModelCapabilitiesSchema.optional(),
  image: ImageModelCapabilitiesSchema.optional(),
  video: VideoModelCapabilitiesSchema.optional(),
  tts: TtsModelCapabilitiesSchema.optional(),
});
export type ModelCapabilities = z.infer<typeof ModelCapabilitiesSchema>;
