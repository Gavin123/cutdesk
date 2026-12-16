import { z } from 'zod';
import { ModalitySchema } from './modality.js';

/** CutDesk 统一支持的 LLM 订阅提供方标识（保留 openai-chatgpt 兼容历史配置） */
export const SUBSCRIPTION_PROVIDER_IDS = [
  'openai-codex',
  'openai-chatgpt',
  'grok-build',
  'claude-oauth',
] as const;

/** 设置中心默认对外展示的三家核心订阅模块（OpenAI 单一入口 / Grok / Claude） */
export const PUBLIC_SUBSCRIPTION_PROVIDER_IDS = [
  'openai-codex',
  'grok-build',
  'claude-oauth',
] as const;

export const SubscriptionProviderIdSchema = z.enum(SUBSCRIPTION_PROVIDER_IDS);
export type SubscriptionProviderId = z.infer<typeof SubscriptionProviderIdSchema>;

export function isSubscriptionProviderId(value: string): value is SubscriptionProviderId {
  return (SUBSCRIPTION_PROVIDER_IDS as readonly string[]).includes(value);
}

export const SubscriptionAuthStateSchema = z.enum([
  'unconfigured',
  'valid',
  'needs_refresh',
  'expired',
]);
export type SubscriptionAuthState = z.infer<typeof SubscriptionAuthStateSchema>;

export const SubscriptionLoginMethodSchema = z.enum([
  'browser',
  'device_code',
  'copy_code',
]);
export type SubscriptionLoginMethod = z.infer<typeof SubscriptionLoginMethodSchema>;

export const SubscriptionCredentialSourceSchema = z.enum([
  'sqlite_vault',
  'legacy_grok_vault',
  'local_cli',
  'custom_file',
  'inline_json',
]);
export type SubscriptionCredentialSource = z.infer<typeof SubscriptionCredentialSourceSchema>;

/** 单个订阅提供方的实时状态快照（全量脱敏，绝不回传 token 原文） */
export const SubscriptionStatusSchema = z.object({
  providerId: SubscriptionProviderIdSchema,
  vendor: z.enum(['openai', 'xai', 'anthropic']),
  label: z.string(),
  subtitle: z.string(),
  state: SubscriptionAuthStateSchema,
  configured: z.boolean(),
  email: z.string().nullable(),
  displayName: z.string().nullable(),
  source: SubscriptionCredentialSourceSchema.nullable(),
  expiresAt: z.string().nullable(),
  remainingSec: z.number().int().nullable(),
  canAutoRefresh: z.boolean(),
  localCliExists: z.boolean(),
  localCliPath: z.string().nullable(),
  modalities: z.array(ModalitySchema),
  supportedMethods: z.array(SubscriptionLoginMethodSchema),
  supportsJsonImport: z.boolean(),
  experimentalWarning: z.string().nullable(),
  lastError: z.string().nullable(),
  summary: z.string(),
});
export type SubscriptionStatus = z.infer<typeof SubscriptionStatusSchema>;

export const SubscriptionPromptSpecSchema = z.object({
  type: z.enum(['text', 'secret', 'select', 'manual_code']),
  message: z.string(),
  placeholder: z.string().optional(),
  options: z
    .array(
      z.object({
        id: z.string(),
        label: z.string(),
        description: z.string().optional(),
      }),
    )
    .optional(),
});
export type SubscriptionPromptSpec = z.infer<typeof SubscriptionPromptSpecSchema>;

export const SubscriptionLoginSessionStatusSchema = z.enum([
  'starting',
  'awaiting_browser',
  'awaiting_device_code',
  'awaiting_prompt',
  'authorized',
  'failed',
  'cancelled',
]);
export type SubscriptionLoginSessionStatus = z.infer<typeof SubscriptionLoginSessionStatusSchema>;

/** 通用 OAuth / Device-Code 浏览器交互会话快照（前后端唯一契约） */
export const SubscriptionLoginSessionSchema = z.object({
  sessionId: z.string(),
  providerId: SubscriptionProviderIdSchema,
  method: SubscriptionLoginMethodSchema.nullable(),
  status: SubscriptionLoginSessionStatusSchema,
  authUrl: z.string().nullable(),
  instructions: z.string().nullable(),
  userCode: z.string().nullable(),
  verificationUri: z.string().nullable(),
  expiresAt: z.string().nullable(),
  prompt: SubscriptionPromptSpecSchema.nullable(),
  progressMessage: z.string().nullable(),
  error: z.string().nullable(),
  subscriptionStatus: SubscriptionStatusSchema.nullable(),
  provisionSummary: z.string().nullable(),
});
export type SubscriptionLoginSession = z.infer<typeof SubscriptionLoginSessionSchema>;

export const SubscriptionLoginStartInputSchema = z.object({
  method: SubscriptionLoginMethodSchema.optional(),
});

export const SubscriptionLoginSubmitInputSchema = z.object({
  value: z.string().trim().min(1, '请输入回调链接或授权码。'),
});

export const SubscriptionImportLocalInputSchema = z.object({
  filePath: z.string().trim().min(1).optional(),
  verifyAndRefresh: z.boolean().optional(),
});
