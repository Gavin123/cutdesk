import type { ProviderRuntimeConfig } from '@cutdesk/providers';
import {
  AspectRatioSchema,
  VideoRelayChannelProfileSchema,
  type Modality,
  type ProviderConfigPublic,
} from '@cutdesk/shared';
import { z } from 'zod';
import type { providerConfigs } from '../db/schema/foundation.js';
import { summarizeGcpServiceAccountForPublic } from '../providers/gcp-vertex-auth.js';
import { decryptSecret, maskApiKey } from '../security/crypto.js';

export const ModalityDefaultUpsertSchema = z.object({
  providerConfigId: z.string().min(1),
  modelId: z.string().min(1),
  defaultParams: z.record(z.string(), z.unknown()).default({}),
});

export const DryRunBodySchema = z.object({
  modelId: z.string().min(1).optional(),
  semanticPrompt: z.string().min(1).default('@陆小凡 在 #青云大殿 门前持剑迎风而立'),
  aspectRatio: AspectRatioSchema.default('16:9'),
  durationSec: z.number().positive().max(60).default(8),
  resolution: z.string().min(1).optional(),
  visualStylePreset: z.string().optional(),
  relayProfileOverride: VideoRelayChannelProfileSchema.optional(),
});

export const GcpQuotaBodySchema = z.object({
  forceRefreshToken: z.boolean().optional(),
});

export const GcpCalibrationBodySchema = z.object({
  budgetUsd: z.number().nonnegative().optional(),
  calibratedSpentUsd: z.number().nonnegative().optional(),
  remainingUsd: z.number().nonnegative().optional(),
  billingAccountId: z.string().trim().nullable().optional(),
  clear: z.boolean().optional(),
});

/** 将数据库渠道行转为前端脱敏视图（绝不暴露明文 API Key 或 GCP Service Account 私钥片段） */
export function toPublicProviderConfig(
  row: typeof providerConfigs.$inferSelect,
  masterKey: Buffer,
): ProviderConfigPublic {
  const plaintextKey = row.encryptedApiKey ? decryptSecret(row.encryptedApiKey, masterKey) : null;
  const saSummary = summarizeGcpServiceAccountForPublic(plaintextKey);
  const rawExtra = JSON.parse(row.extraConfigJson) as Record<string, unknown>;
  const extraConfig = saSummary
    ? {
        ...rawExtra,
        gcpAuthMode: 'service_account',
        gcpClientEmail: saSummary.clientEmail,
        gcpProjectId: saSummary.projectId,
      }
    : rawExtra;

  return {
    id: row.id,
    providerId: row.providerId,
    name: row.name,
    modality: row.modality as Modality,
    baseUrl: row.baseUrl,
    hasApiKey: Boolean(plaintextKey),
    maskedApiKey: saSummary ? saSummary.maskedApiKey : maskApiKey(plaintextKey),
    isLocalService: row.isLocalService,
    defaultModel: row.defaultModel,
    enabled: row.enabled,
    concurrencyLimit: row.concurrencyLimit,
    relayProfile: row.relayProfileJson
      ? (JSON.parse(row.relayProfileJson) as ProviderConfigPublic['relayProfile'])
      : null,
    pricingSettings: row.pricingSettingsJson
      ? (JSON.parse(row.pricingSettingsJson) as ProviderConfigPublic['pricingSettings'])
      : null,
    budget: row.budgetJson ? (JSON.parse(row.budgetJson) as ProviderConfigPublic['budget']) : null,
    extraConfig,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** 构造仅供服务端内部调用插件的运行期渠道配置（含内存中解密的 API Key） */
export function toRuntimeProviderConfig(
  row: typeof providerConfigs.$inferSelect,
  masterKey: Buffer,
): ProviderRuntimeConfig {
  return {
    id: row.id,
    providerId: row.providerId,
    name: row.name,
    modality: row.modality as Modality,
    baseUrl: row.baseUrl,
    apiKey: row.encryptedApiKey ? decryptSecret(row.encryptedApiKey, masterKey) : undefined,
    isLocalService: row.isLocalService,
    defaultModel: row.defaultModel,
    relayProfile: row.relayProfileJson ? JSON.parse(row.relayProfileJson) : null,
    pricingSettings: row.pricingSettingsJson ? JSON.parse(row.pricingSettingsJson) : null,
    budget: row.budgetJson ? JSON.parse(row.budgetJson) : null,
    extraConfig: JSON.parse(row.extraConfigJson) as Record<string, unknown>,
  };
}
