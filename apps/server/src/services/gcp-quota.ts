import {
  buildGcpCreditsPortalUrl,
  ProviderError,
  type SafeHttpClientPort,
} from '@cutdesk/providers';
import { BudgetCalibrationSchema, type BudgetCalibration, type Modality } from '@cutdesk/shared';
import { eq, inArray } from 'drizzle-orm';
import type { CutDeskDb } from '../db/client.js';
import { providerConfigs, usageLedger } from '../db/schema/foundation.js';
import {
  createGcpAuthProvider,
  resolveVertexEndpoint,
  summarizeGcpServiceAccountForPublic,
} from '../providers/gcp-vertex-auth.js';
import { decryptSecret } from '../security/crypto.js';
import {
  fetchGcpBillingAndMonitoring,
  type GcpBillingBudgetItem,
  type GcpRemoteBillingAndMonitoring,
} from './gcp-quota-api.js';

export type { GcpBillingBudgetItem };

export interface QueryGcpQuotaInput {
  db: CutDeskDb;
  masterKey: Buffer;
  httpClient: SafeHttpClientPort;
  providerConfigId: string;
  forceRefreshToken?: boolean;
}

export interface GcpModalityUsageStats {
  calls: number;
  costUsd: number;
}

export interface GcpQuotaStatusResult {
  providerConfigId: string;
  projectId: string;
  clientEmail: string | null;
  location: string;
  queriedAt: string;
  billing: GcpRemoteBillingAndMonitoring['billing'];
  monitoring: GcpRemoteBillingAndMonitoring['monitoring'];
  ledger: {
    sharedProviderConfigIds: string[];
    sharedProviderCount: number;
    totalLedgerUsd: number;
    incrementalLedgerUsd: number;
    modalities: Record<Modality, GcpModalityUsageStats>;
  };
  budget: {
    budgetUsd: number | null;
    calibratedSpentUsd: number | null;
    calibratedAt: string | null;
    totalSpentUsd: number;
    remainingUsd: number | null;
    usagePercent: number | null;
    source: 'calibration' | 'gcp_budget' | 'ledger_only';
  };
  creditsPortalUrl: string;
  warnings: string[];
}

export interface SaveGcpBudgetCalibrationInput {
  db: CutDeskDb;
  masterKey?: Buffer;
  providerConfigId: string;
  budgetUsd?: number;
  calibratedSpentUsd?: number;
  remainingUsd?: number;
  billingAccountId?: string | null;
  clear?: boolean;
}

export interface SaveGcpBudgetCalibrationResult {
  cleared: boolean;
  projectId: string | null;
  syncedProviderIds: string[];
  calibration: BudgetCalibration | null;
  remainingUsd: number | null;
  creditsPortalUrl: string | null;
}

const round6 = (v: number): number => Math.round(v * 1_000_000) / 1_000_000;
const round2 = (v: number): number => Math.round(v * 100) / 100;

/** 构造精准 GCP 赠金控制台地址（缺失 billingAccountId 时降级带 ?project=） */
function buildCreditsConsoleUrl(projectId: string, billingAccountId: string | null): string {
  return billingAccountId
    ? buildGcpCreditsPortalUrl(billingAccountId)!
    : `https://console.cloud.google.com/billing/credits?project=${encodeURIComponent(projectId)}`;
}

/** 推导单条 gemini-vertex 渠道归属的 GCP Project ID */
function inferRowGcpProjectId(
  row: typeof providerConfigs.$inferSelect,
  masterKey?: Buffer,
): string | null {
  const extra = JSON.parse(row.extraConfigJson) as Record<string, unknown>;
  const resolved = resolveVertexEndpoint({ baseUrl: row.baseUrl, extraConfig: extra });
  if (resolved.projectId) return resolved.projectId;
  if (!masterKey || !row.encryptedApiKey) return null;
  try {
    return summarizeGcpServiceAccountForPublic(decryptSecret(row.encryptedApiKey, masterKey))?.projectId ?? null;
  } catch (_err) {
    // 忽略单行异常密文，不阻塞其余同项目渠道归集
    return null;
  }
}

/** 扫描并归集同一 GCP Project 下所有共享的 gemini-vertex 渠道 */
function findSameProjectGeminiRows(
  db: CutDeskDb,
  targetRow: typeof providerConfigs.$inferSelect,
  targetProjectId: string | null,
  masterKey?: Buffer,
): Array<typeof providerConfigs.$inferSelect> {
  if (!targetProjectId) return [targetRow];
  const allGemini = db
    .select()
    .from(providerConfigs)
    .where(eq(providerConfigs.providerId, 'gemini-vertex'))
    .all();
  const matched = allGemini.filter(
    (item) => item.id === targetRow.id || inferRowGcpProjectId(item, masterKey) === targetProjectId,
  );
  return matched.length > 0 ? matched : [targetRow];
}

/** 0 扣费查询 GCP Cloud Billing / Budgets / Cloud Monitoring 并聚合库内同项目四模态用量 */
export async function queryGcpQuotaStatus(
  input: QueryGcpQuotaInput,
): Promise<GcpQuotaStatusResult> {
  const row = input.db
    .select()
    .from(providerConfigs)
    .where(eq(providerConfigs.id, input.providerConfigId))
    .get();
  if (!row) throw new ProviderError('PROVIDER_NOT_FOUND', `渠道配置 "${input.providerConfigId}" 不存在。`);
  if (row.providerId !== 'gemini-vertex') {
    throw new ProviderError('VALIDATION_ERROR', '仅 gemini-vertex 渠道支持 GCP 账单与额度追踪。');
  }
  if (!row.encryptedApiKey) {
    throw new ProviderError('PROVIDER_AUTH_FAILED', '当前渠道未配置 GCP Service Account 或 OAuth2 凭证。');
  }

  const rawKey = decryptSecret(row.encryptedApiKey, input.masterKey);
  const extraConfig = JSON.parse(row.extraConfigJson) as Record<string, unknown>;
  const gcpAuth = createGcpAuthProvider(input.httpClient);
  let accessToken: string;
  let saProjectId: string | null = null;
  let clientEmail: string | null = null;

  if (gcpAuth.isServiceAccountCredential(rawKey)) {
    const tokenRes = await gcpAuth.getAccessToken(rawKey, { forceRefresh: input.forceRefreshToken });
    accessToken = tokenRes.accessToken;
    saProjectId = tokenRes.projectId;
    clientEmail = tokenRes.clientEmail;
  } else if (rawKey.trim().startsWith('ya29.')) {
    accessToken = rawKey.trim();
  } else {
    throw new ProviderError(
      'PROVIDER_AUTH_FAILED',
      'GCP Cloud Billing 与 Monitoring 额度查询需要配置 Service Account JSON 或 ya29 OAuth2 Token。',
    );
  }

  const endpoint = resolveVertexEndpoint({ baseUrl: row.baseUrl, projectId: saProjectId, extraConfig });
  if (!endpoint.projectId) {
    throw new ProviderError('VALIDATION_ERROR', '无法识别 GCP Project ID，请补充 extraConfig.gcpProject。');
  }
  const projectId = endpoint.projectId;
  const sameProjectRows = findSameProjectGeminiRows(input.db, row, projectId, input.masterKey);

  let calibration: BudgetCalibration | null = null;
  for (const item of [row, ...sameProjectRows]) {
    if (!item.budgetJson) continue;
    const parsed = BudgetCalibrationSchema.safeParse(JSON.parse(item.budgetJson));
    if (parsed.success) {
      calibration = { ...parsed.data, calibratedAt: new Date(parsed.data.calibratedAt).toISOString() };
      break;
    }
  }

  const nowMs = Date.now();
  const remote = await fetchGcpBillingAndMonitoring({
    httpClient: input.httpClient,
    projectId,
    accessToken,
    fallbackBillingAccountId: calibration?.billingAccountId ?? null,
    nowMs,
  });

  const sharedProviderConfigIds = sameProjectRows.map((r) => r.id);
  const ledgerRows = input.db
    .select()
    .from(usageLedger)
    .where(inArray(usageLedger.providerConfigId, sharedProviderConfigIds))
    .all();

  const modalities: Record<Modality, GcpModalityUsageStats> = {
    text: { calls: 0, costUsd: 0 },
    image: { calls: 0, costUsd: 0 },
    video: { calls: 0, costUsd: 0 },
    tts: { calls: 0, costUsd: 0 },
  };
  let totalLedgerUsd = 0;
  let incrementalLedgerUsd = 0;
  const calibratedAtIso = calibration?.calibratedAt ?? null;

  for (const item of ledgerRows) {
    totalLedgerUsd += item.costUsd;
    if (!calibratedAtIso || item.createdAt >= calibratedAtIso) incrementalLedgerUsd += item.costUsd;
    const mod = item.modality as Modality;
    if (mod in modalities) {
      modalities[mod].calls += 1;
      modalities[mod].costUsd = round6(modalities[mod].costUsd + item.costUsd);
    }
  }
  totalLedgerUsd = round6(totalLedgerUsd);
  incrementalLedgerUsd = round6(incrementalLedgerUsd);

  const apiBudget = remote.billing.budgets.find(
    (b) => typeof b.amountUsd === 'number' && b.amountUsd > 0,
  )?.amountUsd;
  const budgetUsd = calibration ? calibration.budgetUsd : (apiBudget ?? null);
  const totalSpentUsd = calibration
    ? round6(calibration.calibratedSpentUsd + incrementalLedgerUsd)
    : totalLedgerUsd;
  const remainingUsd = budgetUsd !== null ? round6(Math.max(0, budgetUsd - totalSpentUsd)) : null;
  const usagePercent =
    budgetUsd !== null ? (budgetUsd > 0 ? round2(Math.min(100, (totalSpentUsd / budgetUsd) * 100)) : 0) : null;

  return {
    providerConfigId: row.id,
    projectId,
    clientEmail,
    location: endpoint.location,
    queriedAt: new Date(nowMs).toISOString(),
    billing: remote.billing,
    monitoring: remote.monitoring,
    ledger: {
      sharedProviderConfigIds,
      sharedProviderCount: sharedProviderConfigIds.length,
      totalLedgerUsd,
      incrementalLedgerUsd,
      modalities,
    },
    budget: {
      budgetUsd,
      calibratedSpentUsd: calibration?.calibratedSpentUsd ?? null,
      calibratedAt: calibratedAtIso,
      totalSpentUsd,
      remainingUsd,
      usagePercent,
      source: calibration ? 'calibration' : apiBudget ? 'gcp_budget' : 'ledger_only',
    },
    creditsPortalUrl: buildCreditsConsoleUrl(projectId, remote.billing.billingAccountId),
    warnings: remote.warnings,
  };
}

/** 保存或清除 GCP 赠金校准基准，并同步至同一 GCP Project 下全部 gemini-vertex 渠道 */
export function saveGcpBudgetCalibration(
  input: SaveGcpBudgetCalibrationInput,
): SaveGcpBudgetCalibrationResult {
  const row = input.db
    .select()
    .from(providerConfigs)
    .where(eq(providerConfigs.id, input.providerConfigId))
    .get();
  if (!row) throw new ProviderError('PROVIDER_NOT_FOUND', `渠道配置 "${input.providerConfigId}" 不存在。`);
  if (row.providerId !== 'gemini-vertex') {
    throw new ProviderError('VALIDATION_ERROR', '仅 gemini-vertex 渠道支持 GCP 赠金校准同步。');
  }

  const projectId = inferRowGcpProjectId(row, input.masterKey);
  const syncedProviderIds = findSameProjectGeminiRows(input.db, row, projectId, input.masterKey).map((r) => r.id);
  const now = new Date().toISOString();

  if (input.clear) {
    input.db
      .update(providerConfigs)
      .set({ budgetJson: null, updatedAt: now })
      .where(inArray(providerConfigs.id, syncedProviderIds))
      .run();
    return {
      cleared: true,
      projectId,
      syncedProviderIds,
      calibration: null,
      remainingUsd: null,
      creditsPortalUrl: projectId ? buildCreditsConsoleUrl(projectId, null) : null,
    };
  }

  const prev = row.budgetJson ? BudgetCalibrationSchema.safeParse(JSON.parse(row.budgetJson)) : null;
  const existing = prev?.success ? prev.data : null;
  let resolvedBudgetUsd = input.budgetUsd ?? existing?.budgetUsd;
  if (resolvedBudgetUsd === undefined && input.remainingUsd !== undefined && input.calibratedSpentUsd !== undefined) {
    resolvedBudgetUsd = input.remainingUsd + input.calibratedSpentUsd;
  }
  if (resolvedBudgetUsd === undefined || !Number.isFinite(resolvedBudgetUsd) || resolvedBudgetUsd < 0) {
    throw new ProviderError('VALIDATION_ERROR', '请提供有效的非负总额度 budgetUsd。');
  }

  const resolvedSpentUsd =
    input.calibratedSpentUsd !== undefined
      ? Math.max(0, input.calibratedSpentUsd)
      : input.remainingUsd !== undefined
        ? Math.max(0, resolvedBudgetUsd - input.remainingUsd)
        : (existing?.calibratedSpentUsd ?? 0);
  const resolvedBillingId =
    input.billingAccountId !== undefined
      ? input.billingAccountId?.trim() || undefined
      : existing?.billingAccountId;
  const portalUrl = resolvedBillingId ? (buildGcpCreditsPortalUrl(resolvedBillingId) ?? undefined) : undefined;
  const calibration: BudgetCalibration = {
    budgetUsd: round6(resolvedBudgetUsd),
    calibratedSpentUsd: round6(resolvedSpentUsd),
    calibratedAt: now,
    ...(resolvedBillingId ? { billingAccountId: resolvedBillingId } : {}),
    ...(portalUrl ? { creditsPortalUrl: portalUrl } : {}),
  };

  input.db
    .update(providerConfigs)
    .set({ budgetJson: JSON.stringify(calibration), updatedAt: now })
    .where(inArray(providerConfigs.id, syncedProviderIds))
    .run();

  return {
    cleared: false,
    projectId,
    syncedProviderIds,
    calibration,
    remainingUsd: round6(Math.max(0, calibration.budgetUsd - calibration.calibratedSpentUsd)),
    creditsPortalUrl: portalUrl ?? (projectId ? buildCreditsConsoleUrl(projectId, null) : null),
  };
}
