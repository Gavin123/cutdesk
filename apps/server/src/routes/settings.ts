import { clearS3StagingCache, computeCalibratedBudget } from '@cutdesk/providers';
import {
  BudgetCalibrationSchema,
  S3StagingBucketInputSchema,
  VideoRelayChannelProfileSchema,
  type S3StagingBucketPublic,
} from '@cutdesk/shared';
import { and, eq, gte } from 'drizzle-orm';
import { Hono } from 'hono';
import { providerConfigs, systemSettings, usageLedger } from '../db/schema/foundation.js';
import { encryptSecret, maskApiKey } from '../security/crypto.js';
import {
  loadStoredS3Buckets,
  S3_BUCKETS_SETTING_KEY,
  type StoredS3StagingBucket,
} from '../security/s3-signer.js';
import type { CutDeskAppDeps } from './types.js';

const ALLOWED_GENERIC_SETTING_KEYS = new Set([
  'onboarding_state',
  'vision_qa_model',
  'ffmpeg_prefs',
  'ui_preferences',
]);

function toPublicS3Bucket(bucket: StoredS3StagingBucket): S3StagingBucketPublic {
  return {
    id: bucket.id,
    name: bucket.name,
    endpoint: bucket.endpoint,
    bucket: bucket.bucket,
    region: bucket.region,
    addressingStyle: bucket.addressingStyle ?? 'path',
    maskedAccessKeyId: maskApiKey(bucket.accessKeyId) ?? '****',
    hasSecretAccessKey: Boolean(bucket.encryptedSecretAccessKey),
    publicBaseUrl: bucket.publicBaseUrl,
    keyPrefix: bucket.keyPrefix,
  };
}

/** 全局系统设置、S3/R2/OSS 临时桶加密管理与云赠金实测校准路由 */
export function createSettingsRoutes(deps: CutDeskAppDeps): Hono {
  const router = new Hono();

  router.get('/', (c) => {
    const rows = deps.db.select().from(systemSettings).all();
    const out: Record<string, unknown> = {};
    for (const row of rows) {
      if (row.key.startsWith('_internal_')) continue;
      if (row.key === S3_BUCKETS_SETTING_KEY) {
        out[row.key] = loadStoredS3Buckets(deps.db).map(toPublicS3Bucket);
      } else {
        out[row.key] = JSON.parse(row.valueJson);
      }
    }
    return c.json({ ok: true, data: out });
  });

  router.put('/:key', async (c) => {
    const key = c.req.param('key');
    if (!ALLOWED_GENERIC_SETTING_KEYS.has(key)) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: `不支持直接修改设置项 "${key}"。` } },
        400,
      );
    }
    const value: unknown = await c.req.json();
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: '设置项值必须为 JSON 对象。' } },
        400,
      );
    }
    const now = new Date().toISOString();
    deps.db
      .insert(systemSettings)
      .values({ key, valueJson: JSON.stringify(value), updatedAt: now })
      .onConflictDoUpdate({
        target: systemSettings.key,
        set: { valueJson: JSON.stringify(value), updatedAt: now },
      })
      .run();
    return c.json({ ok: true, data: { key, value, updatedAt: now } });
  });

  router.get('/s3-buckets', (c) => {
    const buckets = loadStoredS3Buckets(deps.db).map(toPublicS3Bucket);
    return c.json({ ok: true, data: buckets });
  });

  router.post('/s3-buckets', async (c) => {
    const parsed = S3StagingBucketInputSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(
        {
          ok: false,
          error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? 'S3 桶参数非法' },
        },
        400,
      );
    }

    const d = parsed.data;
    const stored: StoredS3StagingBucket = {
      id: d.id,
      name: d.name,
      endpoint: d.endpoint,
      bucket: d.bucket,
      region: d.region,
      addressingStyle: d.addressingStyle,
      accessKeyId: d.accessKeyId,
      encryptedSecretAccessKey: encryptSecret(d.secretAccessKey, deps.masterKey),
      publicBaseUrl: d.publicBaseUrl,
      keyPrefix: d.keyPrefix,
    };

    const existing = loadStoredS3Buckets(deps.db).filter((b) => b.id !== d.id);
    existing.push(stored);
    const now = new Date().toISOString();

    deps.db
      .insert(systemSettings)
      .values({
        key: S3_BUCKETS_SETTING_KEY,
        valueJson: JSON.stringify(existing),
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: systemSettings.key,
        set: { valueJson: JSON.stringify(existing), updatedAt: now },
      })
      .run();

    // 配置覆盖后立即失效该桶内存上传缓存，避免沿用旧桶域名或前缀
    clearS3StagingCache(d.id);

    return c.json({ ok: true, data: toPublicS3Bucket(stored) }, 201);
  });

  router.delete('/s3-buckets/:id', (c) => {
    const targetId = c.req.param('id');
    const existing = loadStoredS3Buckets(deps.db);
    const next = existing.filter((b) => b.id !== targetId);
    if (next.length === existing.length) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标 S3 临时桶配置不存在。' } }, 404);
    }

    // 拦截仍被视频渠道引用的临时桶，防止运行时投递直接失败
    const referencingChannels: string[] = [];
    for (const cfg of deps.db.select().from(providerConfigs).all()) {
      if (!cfg.relayProfileJson) continue;
      const relayParsed = VideoRelayChannelProfileSchema.safeParse(JSON.parse(cfg.relayProfileJson));
      if (
        relayParsed.success &&
        relayParsed.data.mediaTransport.mode === 's3-compatible-staging' &&
        relayParsed.data.mediaTransport.bucketProfileId === targetId
      ) {
        referencingChannels.push(cfg.name);
      }
    }
    if (referencingChannels.length > 0) {
      return c.json(
        {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: `该 S3 临时桶正被视频渠道「${referencingChannels.join('、')}」使用，请先切换投递策略后再删除。`,
          },
        },
        409,
      );
    }

    const now = new Date().toISOString();
    deps.db
      .insert(systemSettings)
      .values({
        key: S3_BUCKETS_SETTING_KEY,
        valueJson: JSON.stringify(next),
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: systemSettings.key,
        set: { valueJson: JSON.stringify(next), updatedAt: now },
      })
      .run();
    clearS3StagingCache(targetId);
    return c.json({ ok: true, data: { id: targetId, deleted: true } });
  });

  /** 获取指定渠道的云赠金实测校准快照（叠加校准时刻后的 usage_ledger 增量消耗） */
  router.get('/budget/:providerConfigId', (c) => {
    const cfgId = c.req.param('providerConfigId');
    const row = deps.db.select().from(providerConfigs).where(eq(providerConfigs.id, cfgId)).get();
    if (!row) {
      return c.json({ ok: false, error: { code: 'PROVIDER_NOT_FOUND', message: '渠道配置不存在。' } }, 404);
    }
    if (!row.budgetJson) {
      return c.json({ ok: true, data: null });
    }

    const rawCalibration = BudgetCalibrationSchema.parse(JSON.parse(row.budgetJson));
    // 归一化为 UTC ISO 字符串，防止非 UTC 时区偏移（如 +08:00）与库内 UTC 字符串字典序错乱
    const normalizedCalibratedAt = new Date(rawCalibration.calibratedAt).toISOString();
    const calibration = { ...rawCalibration, calibratedAt: normalizedCalibratedAt };
    const ledgerRows = deps.db
      .select({ costUsd: usageLedger.costUsd })
      .from(usageLedger)
      .where(
        and(
          eq(usageLedger.providerConfigId, cfgId),
          gte(usageLedger.createdAt, normalizedCalibratedAt),
        ),
      )
      .all();
    const incrementalUsd = ledgerRows.reduce((sum, item) => sum + item.costUsd, 0);
    const snapshot = computeCalibratedBudget(calibration, incrementalUsd);

    return c.json({
      ok: true,
      data: {
        calibration,
        incrementalLedgerUsd: incrementalUsd,
        snapshot,
      },
    });
  });

  return router;
}
