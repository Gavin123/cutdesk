import { ProviderError } from '@cutdesk/providers';
import { isSubscriptionProviderId, type Modality } from '@cutdesk/shared';
import { eq } from 'drizzle-orm';
import type { CutDeskDb } from '../db/client.js';
import { modalityDefaults, providerConfigs } from '../db/schema/foundation.js';
import type { SseHub } from '../engine/sse-hub.js';

export interface ModalityDefaultServiceDeps {
  db: CutDeskDb;
  sseHub: SseHub;
  onInvalidateIdleActors?: () => void;
}

export interface UpsertModalityDefaultInput {
  modality: Modality;
  providerConfigId: string;
  modelId: string;
  defaultParams: Record<string, unknown>;
  /** 是否推送 provider.status_changed 刷新前端订阅（保持既有事件消费，不把换配置伪造为探活成功） */
  notifyStatusMessage?: string;
}

export interface UpsertModalityDefaultResult {
  modality: Modality;
  providerConfigId: string;
  channelName: string;
  modelId: string;
  defaultParams: Record<string, unknown>;
  updatedAt: string;
}

function isChannelCredentialReady(row: typeof providerConfigs.$inferSelect): boolean {
  if (!row.enabled) return false;
  if (
    row.isLocalService
    || row.providerId === 'mock-studio'
    || row.providerId === 'colab-bridge'
    || isSubscriptionProviderId(row.providerId)
  ) {
    return true;
  }
  return Boolean(row.encryptedApiKey);
}

/** 统一校验并更新工作区四模态默认路由（REST 与总导演工具同源，单次写入 + 单次空闲会话失效） */
export function upsertModalityDefault(
  deps: ModalityDefaultServiceDeps,
  input: UpsertModalityDefaultInput,
): UpsertModalityDefaultResult {
  const providerConfigId = input.providerConfigId.trim();
  const modelId = input.modelId.trim();
  if (!providerConfigId) {
    throw new ProviderError('VALIDATION_ERROR', `缺少目标渠道 providerConfigId，无法设置 ${input.modality} 默认路由。`);
  }
  if (!modelId) {
    throw new ProviderError('VALIDATION_ERROR', `缺少目标模型 ID，无法设置 ${input.modality} 默认路由。`);
  }

  const cfg = deps.db.select().from(providerConfigs).where(eq(providerConfigs.id, providerConfigId)).get();
  if (!cfg) {
    throw new ProviderError('PROVIDER_NOT_FOUND', `目标渠道配置不存在（${providerConfigId}）。`);
  }
  if (!cfg.enabled) {
    throw new ProviderError('PROVIDER_DISABLED', `目标渠道「${cfg.name}」已停用，禁止设为默认路由。`);
  }
  if (cfg.modality !== input.modality) {
    throw new ProviderError(
      'PROVIDER_MODALITY_MISMATCH',
      `渠道模态 (${cfg.modality}) 与目标路由模态 (${input.modality}) 不一致，拒绝切换。`,
    );
  }

  const now = new Date().toISOString();
  const normalizedParams = { ...input.defaultParams };
  deps.db
    .insert(modalityDefaults)
    .values({
      modality: input.modality,
      providerConfigId: cfg.id,
      modelId,
      defaultParamsJson: JSON.stringify(normalizedParams),
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: modalityDefaults.modality,
      set: {
        providerConfigId: cfg.id,
        modelId,
        defaultParamsJson: JSON.stringify(normalizedParams),
        updatedAt: now,
      },
    })
    .run();

  if (input.modality === 'text') {
    deps.onInvalidateIdleActors?.();
  }

  if (input.notifyStatusMessage) {
    deps.sseHub.publish({
      type: 'provider.status_changed',
      providerConfigId: cfg.id,
      healthy: isChannelCredentialReady(cfg),
      message: input.notifyStatusMessage,
    });
  }

  return {
    modality: input.modality,
    providerConfigId: cfg.id,
    channelName: cfg.name,
    modelId,
    defaultParams: normalizedParams,
    updatedAt: now,
  };
}
