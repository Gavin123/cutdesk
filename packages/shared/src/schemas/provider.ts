import { z } from 'zod';
import {
  ConcretePromptDialectSchema,
  ModalitySchema,
  PromptDialectSchema,
  VideoModelCapabilitiesSchema,
} from './modality.js';
import {
  HttpUrlSchema,
  ID_PREFIXES,
  IsoDateTimeSchema,
  JsonObjectSchema,
  NonEmptyStringSchema,
  prefixedIdSchema,
} from './primitives.js';

/** L4 网关报文协议规范枚举 */
export const VideoWireProfileIdSchema = z.enum([
  'openai-videos-v1',
  'newapi-video-generations',
  'volcengine-ark-tasks',
  'dashscope-video-synthesis',
  'custom-json-template',
]);
export type VideoWireProfileId = z.infer<typeof VideoWireProfileIdSchema>;

/** 可选路径与报文模板覆盖 */
export const VideoEndpointOverridesSchema = z.object({
  submitPath: z.string().min(1).optional(),
  pollPathTemplate: z.string().min(1).optional(),
  cancelPathTemplate: z.string().min(1).optional(),
  extraHeaders: z.record(z.string(), z.string()).optional(),
  customBodyTemplate: JsonObjectSchema.optional(),
});
export type VideoEndpointOverrides = z.infer<typeof VideoEndpointOverridesSchema>;

/** L3 本地素材投递模式标识 */
export const MediaTransportModeSchema = z.enum([
  'inline-data-uri',
  'presigned-put',
  'openai-files-api',
  's3-compatible-staging',
]);
export type MediaTransportMode = z.infer<typeof MediaTransportModeSchema>;

/** L3 本地素材投递策略（4 种可插拔正交策略，零商家域名硬编码） */
export const MediaTransportStrategySchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('inline-data-uri'),
    maxImagePx: z.number().int().positive().optional(),
    maxVideoBytes: z.number().int().positive().optional(),
  }),
  z.object({
    mode: z.literal('presigned-put'),
    signUrlTemplate: HttpUrlSchema,
    authHeader: z.string().min(1).optional(),
    uploadUrlField: z.string().min(1).optional(),
    viewUrlField: z.string().min(1).optional(),
    maxUploadBytes: z.number().int().positive().optional(),
  }),
  z.object({
    mode: z.literal('openai-files-api'),
    filesPath: z.string().min(1).optional(),
  }),
  z.object({
    mode: z.literal('s3-compatible-staging'),
    bucketProfileId: z.string().min(1),
  }),
]);
export type MediaTransportStrategy = z.infer<typeof MediaTransportStrategySchema>;

/** 5 层全解耦视频中转渠道配置（无商家硬编码） */
export const VideoRelayChannelProfileSchema = z.object({
  wireProfileId: VideoWireProfileIdSchema,
  endpointOverrides: VideoEndpointOverridesSchema.optional(),
  mediaTransport: MediaTransportStrategySchema,
  promptDialectOverride: PromptDialectSchema.optional(),
  /** L1 三层优先级最高层：渠道手动覆写模型能力参数 */
  capabilityOverrides: VideoModelCapabilitiesSchema.partial().optional(),
});
export type VideoRelayChannelProfile = z.infer<typeof VideoRelayChannelProfileSchema>;

/** 计价单位 */
export const PricingUnitTypeSchema = z.enum([
  'token_1m',
  'image',
  'video_second',
  'video_task',
  'tts_1k_chars',
  'flat',
]);
export type PricingUnitType = z.infer<typeof PricingUnitTypeSchema>;

/** 单模型计价规则 */
export const ModelPricingEntrySchema = z.object({
  unitType: PricingUnitTypeSchema,
  unitPrice: z.number().nonnegative().optional(),
  inputPricePerUnit: z.number().nonnegative().optional(),
  outputPricePerUnit: z.number().nonnegative().optional(),
});
export type ModelPricingEntry = z.infer<typeof ModelPricingEntrySchema>;

/** 渠道计价配置（支持任意 NewAPI/OneAPI 中转站灵活端点、汇率折算与倍率折扣） */
export const PricingSettingsSchema = z.object({
  currency: z.enum(['USD', 'CNY']).default('USD'),
  pricingUrl: HttpUrlSchema.optional(),
  usdToCnyRate: z.number().positive().default(7.2),
  priceMultiplier: z.number().positive().default(1),
  defaultRule: ModelPricingEntrySchema.optional(),
  modelOverrides: z.record(z.string(), ModelPricingEntrySchema).default({}),
  syncedAt: IsoDateTimeSchema.optional(),
});
export type PricingSettings = z.infer<typeof PricingSettingsSchema>;

/** 云厂商赠金实测校准配置（含 GCP Vertex 结算直达） */
export const BudgetCalibrationSchema = z.object({
  budgetUsd: z.number().nonnegative(),
  calibratedSpentUsd: z.number().nonnegative(),
  calibratedAt: IsoDateTimeSchema,
  billingAccountId: z.string().min(1).optional(),
  creditsPortalUrl: HttpUrlSchema.optional(),
});
export type BudgetCalibration = z.infer<typeof BudgetCalibrationSchema>;

/** 对外返回的脱敏渠道配置（严禁暴露明文 API Key） */
export const ProviderConfigPublicSchema = z.object({
  id: prefixedIdSchema(ID_PREFIXES.providerConfig),
  providerId: NonEmptyStringSchema,
  name: NonEmptyStringSchema,
  modality: ModalitySchema,
  baseUrl: HttpUrlSchema.nullable(),
  hasApiKey: z.boolean(),
  maskedApiKey: z.string().nullable(),
  isLocalService: z.boolean().default(false),
  defaultModel: z.string().min(1).nullable(),
  enabled: z.boolean(),
  concurrencyLimit: z.number().int().positive(),
  relayProfile: VideoRelayChannelProfileSchema.nullable(),
  pricingSettings: PricingSettingsSchema.nullable(),
  budget: BudgetCalibrationSchema.nullable(),
  extraConfig: JsonObjectSchema.default({}),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type ProviderConfigPublic = z.infer<typeof ProviderConfigPublicSchema>;

/** 创建或更新渠道配置的输入契约（apiKey 入库前由服务端 AES-256-GCM 加密） */
export const ProviderConfigInputSchema = z.object({
  providerId: NonEmptyStringSchema,
  name: NonEmptyStringSchema,
  modality: ModalitySchema,
  baseUrl: HttpUrlSchema.nullable().optional(),
  apiKey: z.string().min(1).optional(),
  isLocalService: z.boolean().default(false),
  defaultModel: z.string().min(1).nullable().optional(),
  enabled: z.boolean().default(true),
  concurrencyLimit: z.number().int().positive().max(32).default(2),
  relayProfile: VideoRelayChannelProfileSchema.nullable().optional(),
  pricingSettings: PricingSettingsSchema.nullable().optional(),
  budget: BudgetCalibrationSchema.nullable().optional(),
  extraConfig: JsonObjectSchema.default({}),
});
export type ProviderConfigInput = z.infer<typeof ProviderConfigInputSchema>;

/** 2×2 四模态默认路由绑定 */
export const ModalityDefaultSchema = z.object({
  modality: ModalitySchema,
  providerConfigId: prefixedIdSchema(ID_PREFIXES.providerConfig),
  modelId: NonEmptyStringSchema,
  defaultParams: JsonObjectSchema.default({}),
  updatedAt: IsoDateTimeSchema,
});
export type ModalityDefault = z.infer<typeof ModalityDefaultSchema>;

/** 透明开源「模型与算力市场」伙伴条目 */
export const MarketPartnerItemSchema = z.object({
  id: NonEmptyStringSchema,
  name: NonEmptyStringSchema,
  tagline: z.string().min(1).max(200),
  websiteUrl: HttpUrlSchema,
  registerUrl: HttpUrlSchema.optional(),
  supportedModalities: z.array(ModalitySchema).min(1),
  highlightModels: z.array(z.string().min(1)).default([]),
  referencePricing: z.string().min(1).optional(),
  concurrencyNote: z.string().min(1).optional(),
  presetProviderId: NonEmptyStringSchema,
  presetBaseUrl: HttpUrlSchema,
  presetRelayProfile: VideoRelayChannelProfileSchema.optional(),
});
export type MarketPartnerItem = z.infer<typeof MarketPartnerItemSchema>;

/** 远端可热更新「模型与算力市场」目录 JSON 契约 */
export const MarketPartnerCatalogSchema = z.object({
  schemaVersion: z.literal(1),
  updatedAt: IsoDateTimeSchema,
  partners: z.array(MarketPartnerItemSchema),
});
export type MarketPartnerCatalog = z.infer<typeof MarketPartnerCatalogSchema>;

/** 用量与费用流水记录（usage_ledger 表，与 BudgetCalibration 联动累计增量消耗） */
export const UsageLedgerRecordSchema = z.object({
  id: NonEmptyStringSchema,
  jobId: prefixedIdSchema(ID_PREFIXES.job).nullable(),
  providerConfigId: prefixedIdSchema(ID_PREFIXES.providerConfig),
  modality: ModalitySchema,
  modelId: NonEmptyStringSchema,
  unitType: PricingUnitTypeSchema,
  unitCount: z.number().nonnegative(),
  costUsd: z.number().nonnegative(),
  createdAt: IsoDateTimeSchema,
});
export type UsageLedgerRecord = z.infer<typeof UsageLedgerRecordSchema>;

/** S3 兼容存储寻址模式：path 适配 R2/MinIO，virtual-hosted 适配阿里云 OSS/腾讯云 COS */
export const S3AddressingStyleSchema = z.enum(['path', 'virtual-hosted']);
export type S3AddressingStyle = z.infer<typeof S3AddressingStyleSchema>;

/** 通用 S3 / R2 / OSS / COS 临时中转桶输入契约（secretAccessKey 入库加密） */
export const S3StagingBucketInputSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{1,48}$/),
  name: NonEmptyStringSchema.max(80),
  endpoint: HttpUrlSchema,
  bucket: NonEmptyStringSchema.max(120),
  region: NonEmptyStringSchema.max(40).default('auto'),
  addressingStyle: S3AddressingStyleSchema.default('path'),
  accessKeyId: NonEmptyStringSchema,
  secretAccessKey: NonEmptyStringSchema,
  publicBaseUrl: HttpUrlSchema,
  keyPrefix: z.string().max(80).default('cutdesk-staging'),
});
export type S3StagingBucketInput = z.infer<typeof S3StagingBucketInputSchema>;

/** 脱敏 S3 临时中转桶前端展示契约（绝不返明文 secretAccessKey） */
export const S3StagingBucketPublicSchema = z.object({
  id: S3StagingBucketInputSchema.shape.id,
  name: NonEmptyStringSchema,
  endpoint: HttpUrlSchema,
  bucket: NonEmptyStringSchema,
  region: NonEmptyStringSchema,
  addressingStyle: S3AddressingStyleSchema.default('path'),
  maskedAccessKeyId: z.string(),
  hasSecretAccessKey: z.boolean(),
  publicBaseUrl: HttpUrlSchema,
  keyPrefix: z.string(),
});
export type S3StagingBucketPublic = z.infer<typeof S3StagingBucketPublicSchema>;

/** L5 不扣费 Dry-Run 协议干跑预检输出 */
export const DryRunPreviewSchema = z.object({
  wireProfileId: VideoWireProfileIdSchema,
  dialect: ConcretePromptDialectSchema,
  mediaTransportMode: MediaTransportModeSchema,
  method: z.enum(['POST', 'PUT']),
  submitUrl: HttpUrlSchema,
  pollUrlTemplate: z.string().min(1),
  sanitizedHeaders: z.record(z.string(), z.string()),
  body: JsonObjectSchema,
  warnings: z.array(z.string()).default([]),
});
export type DryRunPreview = z.infer<typeof DryRunPreviewSchema>;
