import {
  ProviderError,
  type CanonicalVideoRequest,
  type ProviderContext,
  type ProviderRuntimeConfig,
} from '@cutdesk/providers';
import { ID_PREFIXES, ModalitySchema, ProviderConfigInputSchema } from '@cutdesk/shared';
import { desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { createEntityId } from '../db/client.js';
import { modalityDefaults, providerConfigs } from '../db/schema/foundation.js';
import { createGcpAuthProvider } from '../providers/gcp-vertex-auth.js';
import { createGrokAuthProvider } from '../providers/grok-build-auth.js';
import { encryptSecret } from '../security/crypto.js';
import { queryGcpQuotaStatus, saveGcpBudgetCalibration } from '../services/gcp-quota.js';
import { upsertModalityDefault } from '../services/modality-defaults.js';
import {
  DryRunBodySchema,
  GcpCalibrationBodySchema,
  GcpQuotaBodySchema,
  ModalityDefaultUpsertSchema,
  toPublicProviderConfig,
  toRuntimeProviderConfig,
} from './provider-mapper.js';
import type { CutDeskAppDeps } from './types.js';

/** 创建四模态模型渠道配置、连通探针与不扣费 Dry-Run 报文预检路由 */
export function createProvidersRoutes(deps: CutDeskAppDeps): Hono {
  const router = new Hono();
  const gcpAuthProvider = createGcpAuthProvider(deps.httpClient);
  const grokAuthProvider = createGrokAuthProvider(deps.config.dataDir, deps.httpClient);
  const subscriptionAuth = deps.subscriptionService?.createProviderAuthPort();
  const errJson = (code: string, message: string) => ({ ok: false as const, error: { code, message } });
  const findProvider = (id: string) =>
    deps.db.select().from(providerConfigs).where(eq(providerConfigs.id, id)).get();
  const findBoundDefault = (id: string) =>
    deps.db.select().from(modalityDefaults).where(eq(modalityDefaults.providerConfigId, id)).get();
  const buildCtx = (config: ProviderRuntimeConfig): ProviderContext => ({
    config,
    httpClient: deps.httpClient,
    mediaProcessor: deps.mediaProcessor,
    s3Staging: deps.s3Staging,
    gcpAuthProvider,
    grokAuthProvider,
    subscriptionAuth,
  });

  router.get('/', (c) => {
    const rows = deps.db
      .select()
      .from(providerConfigs)
      .orderBy(desc(providerConfigs.createdAt))
      .all();
    return c.json({
      ok: true,
      data: rows.map((row) => toPublicProviderConfig(row, deps.masterKey)),
    });
  });

  router.get('/plugins', (c) => {
    return c.json({
      ok: true,
      data: deps.providerRegistry.list().map((p) => ({
        id: p.id,
        displayName: p.displayName,
        supportedModalities: p.supportedModalities,
        authSchema: p.authSchema,
      })),
    });
  });

  router.get('/defaults', (c) => {
    const rows = deps.db.select().from(modalityDefaults).all();
    return c.json({
      ok: true,
      data: rows.map((r) => ({
        modality: r.modality,
        providerConfigId: r.providerConfigId,
        modelId: r.modelId,
        defaultParams: JSON.parse(r.defaultParamsJson),
        updatedAt: r.updatedAt,
      })),
    });
  });

  router.put('/defaults/:modality', async (c) => {
    const modCheck = ModalitySchema.safeParse(c.req.param('modality'));
    if (!modCheck.success) return c.json(errJson('VALIDATION_ERROR', '非法模态参数。'), 400);

    const parsed = ModalityDefaultUpsertSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(errJson('VALIDATION_ERROR', parsed.error.issues[0]?.message ?? '参数非法'), 400);
    }

    try {
      const saved = upsertModalityDefault(
        {
          db: deps.db,
          sseHub: deps.sseHub,
          onInvalidateIdleActors: () => deps.directorRegistry.invalidateIdleActors(),
        },
        {
          modality: modCheck.data,
          providerConfigId: parsed.data.providerConfigId,
          modelId: parsed.data.modelId,
          defaultParams: parsed.data.defaultParams,
        },
      );
      return c.json({
        ok: true,
        data: {
          modality: saved.modality,
          providerConfigId: saved.providerConfigId,
          modelId: saved.modelId,
          defaultParams: saved.defaultParams,
          updatedAt: saved.updatedAt,
        },
      });
    } catch (err) {
      if (err instanceof ProviderError) {
        const status = err.code === 'PROVIDER_NOT_FOUND' ? 404 : 400;
        return c.json(errJson(err.code, err.message), status);
      }
      throw err;
    }
  });

  router.post('/', async (c) => {
    const raw = await c.req.json();
    const parsed = ProviderConfigInputSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        {
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: parsed.error.issues[0]?.message ?? '渠道配置校验失败',
          },
        },
        400,
      );
    }

    // 校验插件存在且支持所选模态（Fail-Fast）
    try {
      deps.providerRegistry.getForModality(parsed.data.providerId, parsed.data.modality);
    } catch (err) {
      if (err instanceof ProviderError) {
        return c.json({ ok: false, error: { code: err.code, message: err.message } }, 400);
      }
      throw err;
    }

    const now = new Date().toISOString();
    const id = createEntityId(ID_PREFIXES.providerConfig);
    const encryptedApiKey = parsed.data.apiKey
      ? encryptSecret(parsed.data.apiKey, deps.masterKey)
      : null;

    deps.db
      .insert(providerConfigs)
      .values({
        id,
        providerId: parsed.data.providerId,
        name: parsed.data.name,
        modality: parsed.data.modality,
        baseUrl: parsed.data.baseUrl ?? null,
        encryptedApiKey,
        isLocalService: parsed.data.isLocalService,
        defaultModel: parsed.data.defaultModel ?? null,
        enabled: parsed.data.enabled,
        concurrencyLimit: parsed.data.concurrencyLimit,
        relayProfileJson: parsed.data.relayProfile ? JSON.stringify(parsed.data.relayProfile) : null,
        pricingSettingsJson: parsed.data.pricingSettings
          ? JSON.stringify(parsed.data.pricingSettings)
          : null,
        budgetJson: parsed.data.budget
          ? JSON.stringify({
              ...parsed.data.budget,
              calibratedAt: new Date(parsed.data.budget.calibratedAt).toISOString(),
            })
          : null,
        extraConfigJson: JSON.stringify(parsed.data.extraConfig),
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const created = deps.db.select().from(providerConfigs).where(eq(providerConfigs.id, id)).get()!;
    return c.json({ ok: true, data: toPublicProviderConfig(created, deps.masterKey) }, 201);
  });

  router.patch('/:id', async (c) => {
    const id = c.req.param('id');
    const existing = findProvider(id);
    if (!existing) return c.json(errJson('PROVIDER_NOT_FOUND', '目标渠道配置不存在。'), 404);

    const parsed = ProviderConfigInputSchema.partial().safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(errJson('VALIDATION_ERROR', parsed.error.issues[0]?.message ?? '渠道更新参数非法'), 400);
    }

    const d = parsed.data;
    if (d.enabled === false) {
      const boundDefault = findBoundDefault(id);
      if (boundDefault) {
        return c.json(
          errJson('CONFLICT', `该渠道正被设为 ${boundDefault.modality} 模态默认路由，请先切换默认渠道后再停用。`),
          409,
        );
      }
    }
    deps.db
      .update(providerConfigs)
      .set({
        ...(d.name !== undefined ? { name: d.name } : {}),
        ...(d.baseUrl !== undefined ? { baseUrl: d.baseUrl } : {}),
        ...(d.apiKey !== undefined ? { encryptedApiKey: encryptSecret(d.apiKey, deps.masterKey) } : {}),
        ...(d.isLocalService !== undefined ? { isLocalService: d.isLocalService } : {}),
        ...(d.defaultModel !== undefined ? { defaultModel: d.defaultModel } : {}),
        ...(d.enabled !== undefined ? { enabled: d.enabled } : {}),
        ...(d.concurrencyLimit !== undefined ? { concurrencyLimit: d.concurrencyLimit } : {}),
        ...(d.relayProfile !== undefined
          ? { relayProfileJson: d.relayProfile ? JSON.stringify(d.relayProfile) : null }
          : {}),
        ...(d.pricingSettings !== undefined
          ? { pricingSettingsJson: d.pricingSettings ? JSON.stringify(d.pricingSettings) : null }
          : {}),
        ...(d.budget !== undefined
          ? {
              budgetJson: d.budget
                ? JSON.stringify({
                    ...d.budget,
                    calibratedAt: new Date(d.budget.calibratedAt).toISOString(),
                  })
                : null,
            }
          : {}),
        ...(d.extraConfig !== undefined ? { extraConfigJson: JSON.stringify(d.extraConfig) } : {}),
        updatedAt: new Date().toISOString(),
      })
      .where(eq(providerConfigs.id, id))
      .run();

    const updated = deps.db.select().from(providerConfigs).where(eq(providerConfigs.id, id)).get()!;
    deps.directorRegistry.invalidateProviderRuntimeCache(id, updated.modality === 'text');
    return c.json({ ok: true, data: toPublicProviderConfig(updated, deps.masterKey) });
  });

  router.delete('/:id', (c) => {
    const id = c.req.param('id');
    if (!findProvider(id)) return c.json(errJson('PROVIDER_NOT_FOUND', '目标渠道配置不存在。'), 404);

    const boundDefault = findBoundDefault(id);
    if (boundDefault) {
      return c.json(
        errJson('CONFLICT', `该渠道正被设为 ${boundDefault.modality} 模态默认路由，请先切换默认渠道后再删除。`),
        409,
      );
    }

    deps.db.delete(providerConfigs).where(eq(providerConfigs.id, id)).run();
    deps.directorRegistry.invalidateProviderRuntimeCache(id, false);
    return c.json({ ok: true, data: { id, deleted: true } });
  });

  router.post('/:id/probe', async (c) => {
    const row = findProvider(c.req.param('id'));
    if (!row) return c.json(errJson('PROVIDER_NOT_FOUND', '目标渠道配置不存在。'), 404);

    const plugin = deps.providerRegistry.get(row.providerId);
    try {
      const probe = await plugin.probeConnection(buildCtx(toRuntimeProviderConfig(row, deps.masterKey)));
      deps.sseHub.publish({
        type: 'provider.status_changed',
        providerConfigId: row.id,
        healthy: probe.ok,
        message: probe.message,
      });
      return c.json({ ok: true, data: probe });
    } catch (err) {
      if (err instanceof ProviderError) {
        return c.json(errJson(err.code, err.message), 400);
      }
      throw err;
    }
  });

  router.get('/:id/models', async (c) => {
    const row = findProvider(c.req.param('id'));
    if (!row) return c.json(errJson('PROVIDER_NOT_FOUND', '目标渠道配置不存在。'), 404);

    const plugin = deps.providerRegistry.get(row.providerId);
    if (!plugin.discoverModels) return c.json({ ok: true, data: [] });
    const models = await plugin.discoverModels(buildCtx(toRuntimeProviderConfig(row, deps.masterKey)));
    return c.json({ ok: true, data: models });
  });

  router.post('/:id/dry-run', async (c) => {
    const row = findProvider(c.req.param('id'));
    if (!row) return c.json(errJson('PROVIDER_NOT_FOUND', '目标渠道配置不存在。'), 404);

    const parsed = DryRunBodySchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json(errJson('VALIDATION_ERROR', parsed.error.issues[0]?.message ?? '参数非法'), 400);
    }

    const plugin = deps.providerRegistry.get(row.providerId);
    if (!plugin.video) {
      return c.json(
        errJson('PROVIDER_MODALITY_MISMATCH', `渠道插件「${plugin.displayName}」不支持视频干跑预检。`),
        400,
      );
    }

    const runtimeCfg = toRuntimeProviderConfig(row, deps.masterKey);
    const effectiveCfg: ProviderRuntimeConfig = parsed.data.relayProfileOverride
      ? { ...runtimeCfg, relayProfile: parsed.data.relayProfileOverride }
      : runtimeCfg;

    const req: CanonicalVideoRequest = {
      modelId: parsed.data.modelId ?? row.defaultModel ?? 'seedance-2.5',
      semanticPrompt: parsed.data.semanticPrompt,
      aspectRatio: parsed.data.aspectRatio,
      durationSec: parsed.data.durationSec,
      resolution: parsed.data.resolution,
      visualStylePreset: parsed.data.visualStylePreset,
      references: [],
    };

    try {
      const preview = await plugin.video.dryRunRequest(req, buildCtx(effectiveCfg));
      return c.json({ ok: true, data: preview });
    } catch (err) {
      if (err instanceof ProviderError) {
        return c.json(errJson(err.code, err.message), 400);
      }
      throw err;
    }
  });

  router.post('/:id/gcp-quota', async (c) => {
    const parsed = GcpQuotaBodySchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json(errJson('VALIDATION_ERROR', parsed.error.issues[0]?.message ?? '参数非法'), 400);
    }
    try {
      const data = await queryGcpQuotaStatus({
        db: deps.db,
        masterKey: deps.masterKey,
        httpClient: deps.httpClient,
        providerConfigId: c.req.param('id'),
        forceRefreshToken: parsed.data.forceRefreshToken,
      });
      return c.json({ ok: true, data });
    } catch (err) {
      if (err instanceof ProviderError) {
        return c.json(errJson(err.code, err.message), err.code === 'PROVIDER_NOT_FOUND' ? 404 : 400);
      }
      throw err;
    }
  });

  router.put('/:id/gcp-calibration', async (c) => {
    const parsed = GcpCalibrationBodySchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json(errJson('VALIDATION_ERROR', parsed.error.issues[0]?.message ?? '校准参数非法'), 400);
    }
    try {
      const data = saveGcpBudgetCalibration({
        db: deps.db,
        masterKey: deps.masterKey,
        providerConfigId: c.req.param('id'),
        ...parsed.data,
      });
      return c.json({ ok: true, data });
    } catch (err) {
      if (err instanceof ProviderError) {
        return c.json(errJson(err.code, err.message), err.code === 'PROVIDER_NOT_FOUND' ? 404 : 400);
      }
      throw err;
    }
  });

  return router;
}
