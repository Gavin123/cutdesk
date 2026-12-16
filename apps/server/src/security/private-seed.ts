import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  BudgetCalibrationSchema, ID_PREFIXES, ModalitySchema, PricingSettingsSchema,
  S3StagingBucketInputSchema, VideoRelayChannelProfileSchema,
  type BudgetCalibration, type Modality, type PricingSettings,
  type S3StagingBucketInput, type VideoRelayChannelProfile,
} from '@cutdesk/shared';
import { and, eq } from 'drizzle-orm';
import { createEntityId, type CutDeskDb } from '../db/client.js';
import { modalityDefaults, providerConfigs, systemSettings } from '../db/schema/foundation.js';
import { encryptSecret } from './crypto.js';
import { resolveSafePath } from './path-guard.js';
import { normalizeColabSuiteFromSeed } from './private-seed-colab.js';
import { loadStoredS3Buckets, S3_BUCKETS_SETTING_KEY, type StoredS3StagingBucket } from './s3-signer.js';

export const PRIVATE_SEED_STATE_KEY = '_internal_private_seed_state';
export const COLAB_SUITE_SETTING_KEY = 'colab_suite_config';

export interface PrivateSeedLogger {
  info: (obj: Record<string, unknown>, msg: string) => void;
  warn: (obj: Record<string, unknown>, msg: string) => void;
}
export interface ApplyPrivateSeedParams {
  db: CutDeskDb; masterKey: Buffer; dataDir: string;
  explicitPath?: string; bundledSeedDir?: string; logger?: PrivateSeedLogger;
}
export interface PrivateSeedSummary {
  providersInserted: number; providersSkipped: number; defaultsSet: number; s3BucketsInserted: number;
  colabSuiteApplied: boolean; colabVaultFilesWritten: number; colabVaultFilesSkipped: number;
}
export interface ApplyPrivateSeedResult {
  applied: boolean; seedPath: string | null; seedSha256?: string; summary: PrivateSeedSummary;
}
interface ProviderSeedItem {
  providerId: string; name: string; modality: Modality; baseUrl: string | null;
  apiKey: string | null; isLocalService: boolean; defaultModel: string | null;
  enabled: boolean; concurrencyLimit: number; isDefault: boolean;
  relayProfile: VideoRelayChannelProfile | null; pricingSettings: PricingSettings | null;
  budget: BudgetCalibration | null; extraConfig: Record<string, unknown>;
}
interface ModalityHint { providerName?: string; modelId?: string; defaultParams?: Record<string, unknown>; }

const PROVIDER_ALIASES: Record<string, string> = {
  gcp_vertex: 'gemini-vertex', openai_compat: 'openai-compat',
  fish_audio: 'fish-audio', colab_bridge: 'colab-bridge', grok_build: 'grok-build',
};
const MODALITY_ALIASES: Record<string, Modality> = {
  text: 'text', llm: 'text', chat: 'text', image: 'image', img: 'image',
  video: 'video', vid: 'video', tts: 'tts', audio: 'tts', speech: 'tts',
};
const EXTRA_KEY_MAP: Record<string, string> = {
  gcp_project: 'gcpProject', gcp_location: 'gcpLocation', reasoning_effort: 'reasoningEffort', note: 'note',
};
const EXTRA_EXCLUDED = new Set([
  'api_key', 'apiKey', 'secret_key', 'secretKey', 'budget_usd', 'budgetUsd',
  'calibrated_spent_usd', 'calibratedSpentUsd', 'calibrated_at', 'calibratedAt',
  'billing_account_id', 'billingAccountId', 'credits_portal_url', 'creditsPortalUrl',
]);
const DEFAULT_VIDEO_RELAY: VideoRelayChannelProfile = {
  wireProfileId: 'newapi-video-generations',
  mediaTransport: { mode: 'inline-data-uri' },
};
const MODALITIES: readonly Modality[] = ['text', 'image', 'video', 'tts'];

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const toStr = (v: unknown): string | null => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : null);
const toBool = (v: unknown, def: boolean): boolean => (typeof v === 'boolean' ? v : typeof v === 'number' ? v !== 0 : def);
const toNonNeg = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
const toSecretStr = (raw: unknown): string | null =>
  typeof raw === 'string' ? toStr(raw) : isObj(raw) && Object.keys(raw).length > 0 ? JSON.stringify(raw) : null;
const pickFirst = <T>(objs: Record<string, unknown>[], keys: string[], map: (v: unknown) => T | null): T | null => {
  for (const obj of objs) for (const k of keys) { const val = map(obj[k]); if (val !== null) return val; }
  return null;
};
const mapModality = (raw: unknown): Modality | null => {
  const s = toStr(raw)?.toLowerCase();
  return s ? (MODALITY_ALIASES[s] ?? (ModalitySchema.safeParse(s).success ? (s as Modality) : null)) : null;
};

function upsertSetting(db: CutDeskDb, key: string, value: unknown, nowIso: string): void {
  const valueJson = JSON.stringify(value);
  db.insert(systemSettings).values({ key, valueJson, updatedAt: nowIso })
    .onConflictDoUpdate({ target: systemSettings.key, set: { valueJson, updatedAt: nowIso } }).run();
}

function extractBudget(item: Record<string, unknown>, settings: Record<string, unknown>, nowIso: string): BudgetCalibration | null {
  if (isObj(item['budget'])) {
    const p = BudgetCalibrationSchema.safeParse({ ...item['budget'], calibratedAt: toStr(item['budget']['calibratedAt']) ?? nowIso });
    if (p.success) return p.data;
  }
  const src = [item, settings];
  const budgetUsd = pickFirst(src, ['budget_usd', 'budgetUsd'], toNonNeg);
  const spentUsd = pickFirst(src, ['calibrated_spent_usd', 'calibratedSpentUsd'], toNonNeg);
  if (budgetUsd === null && spentUsd === null) return null;
  const rawAt = pickFirst(src, ['calibrated_at', 'calibratedAt'], toStr);
  const calibratedAt = rawAt && !Number.isNaN(Date.parse(rawAt)) ? new Date(rawAt).toISOString() : nowIso;
  const billingAccountId = pickFirst(src, ['billing_account_id', 'billingAccountId'], toStr);
  const creditsPortalUrl = pickFirst(src, ['credits_portal_url', 'creditsPortalUrl'], toStr);
  const parsed = BudgetCalibrationSchema.safeParse({
    budgetUsd: budgetUsd ?? 0, calibratedSpentUsd: spentUsd ?? 0, calibratedAt,
    ...(billingAccountId ? { billingAccountId } : {}), ...(creditsPortalUrl ? { creditsPortalUrl } : {}),
  });
  return parsed.success ? parsed.data : null;
}

function normalizeProvider(raw: unknown, nowIso: string, defProvider?: string, defModality?: Modality): ProviderSeedItem | null {
  if (!isObj(raw)) return null;
  const rawPid = toStr(raw['providerId'] ?? raw['provider_id'] ?? raw['provider'] ?? defProvider);
  const providerId = rawPid ? (PROVIDER_ALIASES[rawPid.toLowerCase()] ?? rawPid) : null;
  const modality = mapModality(raw['modality'] ?? raw['service_type'] ?? raw['type']) ?? defModality ?? null;
  const name = toStr(raw['name']);
  if (!providerId || !modality || !name) return null;

  const settings = isObj(raw['settings']) ? raw['settings'] : {};
  const parseModelList = (val: unknown): string[] => {
    if (Array.isArray(val)) return val.map(toStr).filter((m): m is string => m !== null);
    if (typeof val === 'string' && val.trim().startsWith('[')) {
      try {
        const arr: unknown = JSON.parse(val);
        if (Array.isArray(arr)) return arr.map(toStr).filter((m): m is string => m !== null);
      } catch (_err) {
        return [];
      }
    }
    return [];
  };
  const modelList = [...parseModelList(raw['models']), ...parseModelList(raw['model'])];
  const defaultModel =
    pickFirst([raw], ['defaultModel', 'default_model'], toStr) ??
    (typeof raw['model'] === 'string' && !raw['model'].trim().startsWith('[') ? toStr(raw['model']) : null) ??
    modelList[0] ??
    null;

  const rawRelay = raw['relayProfile'] ?? raw['relay_profile'];
  const relayParsed = rawRelay ? VideoRelayChannelProfileSchema.safeParse(rawRelay) : null;
  const relayProfile = relayParsed?.success ? relayParsed.data
    : modality === 'video' && providerId === 'openai-compat' ? { ...DEFAULT_VIDEO_RELAY } : null;

  const rawPricing = raw['pricingSettings'] ?? raw['pricing_settings'];
  const pricingParsed = rawPricing ? PricingSettingsSchema.safeParse(rawPricing) : null;
  const rawConc = raw['concurrencyLimit'] ?? raw['concurrency_limit'] ?? raw['concurrency'];
  const concurrencyLimit = typeof rawConc === 'number' && Number.isInteger(rawConc) && rawConc > 0 ? Math.min(32, rawConc) : 2;

  const extraConfig: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(settings)) {
    if (EXTRA_EXCLUDED.has(k) || v === undefined) continue;
    const mapped = EXTRA_KEY_MAP[k];
    if (mapped) extraConfig[mapped] = v;
    else if (k === 'poll_interval_ms') { extraConfig['poll_interval_ms'] = v; extraConfig['pollIntervalMs'] = v; }
    else extraConfig[k] = v;
  }
  if (isObj(raw['extraConfig'])) Object.assign(extraConfig, raw['extraConfig']);
  if (modelList.length > 0 && !Array.isArray(extraConfig['availableModels'])) {
    extraConfig['availableModels'] = Array.from(new Set(modelList));
  }

  return {
    providerId, name, modality, defaultModel, concurrencyLimit, relayProfile, extraConfig,
    baseUrl: pickFirst([raw], ['baseUrl', 'base_url', 'endpoint', 'url'], toStr),
    apiKey: toSecretStr(raw['apiKey'] ?? raw['api_key'] ?? raw['auth_token'] ?? raw['token']),
    isLocalService: toBool(raw['isLocalService'] ?? raw['is_local_service'] ?? raw['is_local'], false),
    enabled: toBool(raw['enabled'] ?? raw['is_active'], true),
    isDefault: toBool(raw['isDefault'] ?? raw['is_default'], false),
    pricingSettings: pricingParsed?.success ? pricingParsed.data : null,
    budget: extractBudget(raw, settings, nowIso),
  };
}

function parseVaultFiles(raw: unknown): Array<{ relPath: string; content: Buffer }> {
  const out: Array<{ relPath: string; content: Buffer }> = [];
  const encodeVal = (v: unknown, enc: BufferEncoding = 'utf8'): Buffer | null =>
    typeof v === 'string' ? Buffer.from(v, enc) : isObj(v) ? Buffer.from(`${JSON.stringify(v, null, 2)}\n`, 'utf8') : null;
  if (isObj(raw)) {
    for (const [relPath, val] of Object.entries(raw)) { const buf = encodeVal(val); if (buf) out.push({ relPath, content: buf }); }
  } else if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!isObj(item)) continue;
      const relPath = pickFirst([item], ['path', 'filename', 'name'], toStr);
      const buf = relPath ? encodeVal(item['content'], item['encoding'] === 'base64' ? 'base64' : 'utf8') : null;
      if (relPath && buf) out.push({ relPath, content: buf });
    }
  }
  return out;
}

function parseModalityHints(raw: unknown): Partial<Record<Modality, ModalityHint>> {
  const out: Partial<Record<Modality, ModalityHint>> = {};
  const entries = Array.isArray(raw) ? raw.filter(isObj).map((e) => [e['modality'], e] as const) : isObj(raw) ? Object.entries(raw) : [];
  for (const [k, v] of entries) {
    const m = mapModality(k);
    if (!m || !isObj(v)) continue;
    out[m] = {
      providerName: pickFirst([v], ['providerName', 'name'], toStr) ?? undefined,
      modelId: pickFirst([v], ['modelId', 'model'], toStr) ?? undefined,
      defaultParams: isObj(v['defaultParams']) ? v['defaultParams'] : undefined,
    };
  }
  return out;
}

/** 按优先级解析外部私有种子文件路径（禁用开关优先，绝不自动扫描仓库目录） */
export function resolvePrivateSeedPath(explicitPath?: string, bundledSeedDir?: string): string | null {
  if (process.env['CUTDESK_DISABLE_PRIVATE_SEED'] === '1') return null;
  const candidates = [
    toStr(explicitPath) ? path.resolve(explicitPath!.trim()) : null,
    toStr(process.env['CUTDESK_PRIVATE_SEED_FILE']) ? path.resolve(process.env['CUTDESK_PRIVATE_SEED_FILE']!.trim()) : null,
    toStr(bundledSeedDir) ? path.join(path.resolve(bundledSeedDir!.trim()), 'private-seed.json') : null,
  ].filter((p): p is string => p !== null);
  return candidates.find((p) => fs.existsSync(p) && fs.statSync(p).isFile()) ?? null;
}

/** 幂等加载外部私有种子配置并加密入库，永不覆盖用户已有修改 */
export function applyPrivateSeedIfNeeded(params: ApplyPrivateSeedParams): ApplyPrivateSeedResult {
  const summary: PrivateSeedSummary = {
    providersInserted: 0, providersSkipped: 0, defaultsSet: 0, s3BucketsInserted: 0,
    colabSuiteApplied: false, colabVaultFilesWritten: 0, colabVaultFilesSkipped: 0,
  };
  const seedPath = resolvePrivateSeedPath(params.explicitPath, params.bundledSeedDir);
  if (!seedPath) return { applied: false, seedPath: null, summary };

  const rawText = fs.readFileSync(seedPath, 'utf8');
  const seedSha256 = crypto.createHash('sha256').update(rawText, 'utf8').digest('hex');
  const prevRow = params.db.select().from(systemSettings).where(eq(systemSettings.key, PRIVATE_SEED_STATE_KEY)).get();
  if (prevRow && (JSON.parse(prevRow.valueJson) as { seedSha256?: string }).seedSha256 === seedSha256) {
    return { applied: false, seedPath, seedSha256, summary };
  }

  let doc: unknown;
  try { doc = JSON.parse(rawText); } catch (err) {
    params.logger?.warn({ error: err instanceof Error ? err.message : String(err) }, '私有种子 JSON 解析失败，已跳过');
    return { applied: false, seedPath, seedSha256, summary };
  }
  if (!isObj(doc)) {
    params.logger?.warn({}, '私有种子根节点必须为 JSON 对象，已跳过');
    return { applied: false, seedPath, seedSha256, summary };
  }

  const nowIso = new Date().toISOString();
  const appSettings = isObj(doc['app_settings']) ? doc['app_settings'] : {};
  const vaultRoot = path.join(params.dataDir, 'colab-vault');
  const vaultFiles = parseVaultFiles(doc['colabVaultFiles'] ?? doc['colab_vault_files']);
  // 预检全部 colab-vault 目标路径，发现路径穿越立即 Fail-Fast 阻断写入
  const vaultTargets = vaultFiles.map((f) => ({
    targetPath: resolveSafePath(vaultRoot, f.relPath),
    content: f.content,
  }));

  const primarySeeds: ProviderSeedItem[] = [
    ...(Array.isArray(doc['providers']) ? doc['providers'].map((x) => normalizeProvider(x, nowIso)) : []),
    ...(Array.isArray(doc['ai_service_configs']) ? doc['ai_service_configs'].map((x) => normalizeProvider(x, nowIso)) : []),
  ].filter((x): x is ProviderSeedItem => x !== null);
  const hasColabVideo = primarySeeds.some((s) => s.providerId === 'colab-bridge' && s.modality === 'video');
  const nodeSeeds: ProviderSeedItem[] = !hasColabVideo && Array.isArray(doc['compute_nodes'])
    ? doc['compute_nodes'].map((x) => normalizeProvider(x, nowIso, 'colab-bridge', 'video')).filter((x): x is ProviderSeedItem => x !== null)
    : [];
  const seeds: ProviderSeedItem[] = [...primarySeeds, ...nodeSeeds];

  const preferredDefaults = new Map<Modality, { id: string; modelId: string }>();
  const insertProvider = (item: ProviderSeedItem): void => {
    const existing = params.db.select({ id: providerConfigs.id, defaultModel: providerConfigs.defaultModel, enabled: providerConfigs.enabled })
      .from(providerConfigs).where(and(eq(providerConfigs.modality, item.modality), eq(providerConfigs.name, item.name))).get();
    if (existing) {
      summary.providersSkipped += 1;
      if (item.isDefault && existing.enabled && existing.defaultModel && !preferredDefaults.has(item.modality)) {
        preferredDefaults.set(item.modality, { id: existing.id, modelId: existing.defaultModel });
      }
      return;
    }
    const id = createEntityId(ID_PREFIXES.providerConfig);
    params.db.insert(providerConfigs).values({
      id, providerId: item.providerId, name: item.name, modality: item.modality, baseUrl: item.baseUrl,
      isLocalService: item.isLocalService, defaultModel: item.defaultModel, enabled: item.enabled,
      concurrencyLimit: item.concurrencyLimit, extraConfigJson: JSON.stringify(item.extraConfig),
      encryptedApiKey: item.apiKey ? encryptSecret(item.apiKey, params.masterKey) : null,
      relayProfileJson: item.relayProfile ? JSON.stringify(item.relayProfile) : null,
      pricingSettingsJson: item.pricingSettings ? JSON.stringify(item.pricingSettings) : null,
      budgetJson: item.budget ? JSON.stringify(item.budget) : null,
      createdAt: nowIso, updatedAt: nowIso,
    }).run();
    summary.providersInserted += 1;
    if (item.isDefault && item.enabled && item.defaultModel && !preferredDefaults.has(item.modality)) {
      preferredDefaults.set(item.modality, { id, modelId: item.defaultModel });
    }
  };
  for (const s of seeds) insertProvider(s);

  const fishCfg = isObj(appSettings['fish_tts_config']) ? appSettings['fish_tts_config'] : null;
  const fishKey = fishCfg ? toSecretStr(fishCfg['api_key'] ?? fishCfg['apiKey']) : null;
  if (fishCfg && fishKey && !params.db.select({ id: providerConfigs.id }).from(providerConfigs)
    .where(and(eq(providerConfigs.modality, 'tts'), eq(providerConfigs.providerId, 'fish-audio'))).get()) {
    const extra = Object.fromEntries(Object.entries(fishCfg).filter(([k, v]) => k !== 'api_key' && k !== 'apiKey' && v !== undefined));
    insertProvider({
      providerId: 'fish-audio', modality: 'tts', apiKey: fishKey, isLocalService: false, concurrencyLimit: 2,
      isDefault: true, relayProfile: null, pricingSettings: null, budget: null, extraConfig: extra,
      name: toStr(fishCfg['name']) ?? 'Fish Audio TTS',
      baseUrl: pickFirst([fishCfg], ['base_url', 'baseUrl'], toStr) ?? 'https://api.fish.audio',
      defaultModel: pickFirst([fishCfg], ['model', 'default_model', 'defaultModel'], toStr) ?? 'speech-1.6',
      enabled: toBool(fishCfg['enabled'] ?? fishCfg['is_active'], true),
    });
  }

  const hints = parseModalityHints(doc['modalityDefaults']);
  for (const modality of MODALITIES) {
    if (params.db.select({ m: modalityDefaults.modality }).from(modalityDefaults).where(eq(modalityDefaults.modality, modality)).get()) continue;
    const hint = hints[modality];
    let pick: { id: string; modelId: string } | null = null;
    if (hint?.providerName) {
      const row = params.db.select().from(providerConfigs)
        .where(and(eq(providerConfigs.modality, modality), eq(providerConfigs.name, hint.providerName), eq(providerConfigs.enabled, true))).get();
      const modelId = hint.modelId ?? row?.defaultModel ?? null;
      if (row && modelId) pick = { id: row.id, modelId };
    }
    pick ??= preferredDefaults.get(modality) ?? null;
    if (!pick) {
      const first = params.db.select().from(providerConfigs)
        .where(and(eq(providerConfigs.modality, modality), eq(providerConfigs.enabled, true))).all().find((r) => Boolean(r.defaultModel));
      if (first?.defaultModel) pick = { id: first.id, modelId: first.defaultModel };
    }
    if (pick) {
      params.db.insert(modalityDefaults).values({
        modality, providerConfigId: pick.id, modelId: pick.modelId,
        defaultParamsJson: JSON.stringify(hint?.defaultParams ?? {}), updatedAt: nowIso,
      }).run();
      summary.defaultsSet += 1;
    }
  }

  const validBuckets = (Array.isArray(doc['s3Buckets']) ? doc['s3Buckets'] : [])
    .map((b) => S3StagingBucketInputSchema.safeParse(b))
    .filter((r): r is { success: true; data: S3StagingBucketInput } => r.success).map((r) => r.data);
  if (validBuckets.length > 0) {
    const existing = loadStoredS3Buckets(params.db);
    const ids = new Set(existing.map((b) => b.id));
    const merged: StoredS3StagingBucket[] = [...existing];
    for (const b of validBuckets) {
      if (ids.has(b.id)) continue;
      merged.push({
        id: b.id, name: b.name, endpoint: b.endpoint, bucket: b.bucket, region: b.region,
        addressingStyle: b.addressingStyle, accessKeyId: b.accessKeyId, publicBaseUrl: b.publicBaseUrl,
        keyPrefix: b.keyPrefix, encryptedSecretAccessKey: encryptSecret(b.secretAccessKey, params.masterKey),
      });
      ids.add(b.id);
      summary.s3BucketsInserted += 1;
    }
    if (summary.s3BucketsInserted > 0) upsertSetting(params.db, S3_BUCKETS_SETTING_KEY, merged, nowIso);
  }

  const rawColabSuite = doc['colabSuiteConfig'] ?? appSettings['colab_suite_config'] ?? null;
  const normalizedColabSuite = normalizeColabSuiteFromSeed({
    rawColabSuite,
    vaultFiles,
    vaultRoot,
  });
  if (normalizedColabSuite && !params.db.select({ k: systemSettings.key }).from(systemSettings).where(eq(systemSettings.key, COLAB_SUITE_SETTING_KEY)).get()) {
    upsertSetting(params.db, COLAB_SUITE_SETTING_KEY, normalizedColabSuite, nowIso);
    summary.colabSuiteApplied = true;
  }

  for (const item of vaultTargets) {
    if (fs.existsSync(item.targetPath)) { summary.colabVaultFilesSkipped += 1; continue; }
    fs.mkdirSync(path.dirname(item.targetPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(item.targetPath, item.content, { mode: 0o600 });
    if (process.platform !== 'win32') fs.chmodSync(item.targetPath, 0o600);
    summary.colabVaultFilesWritten += 1;
  }

  upsertSetting(params.db, PRIVATE_SEED_STATE_KEY, { appliedAt: nowIso, seedSha256, summary }, nowIso);
  params.logger?.info({ seedSha256, summary }, '已幂等应用外部私有种子配置');
  return { applied: true, seedPath, seedSha256, summary };
}
