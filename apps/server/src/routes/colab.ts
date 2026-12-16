import { Hono, type Context } from 'hono';
import { z } from 'zod';
import {
  cancelColabGpuBoot, clearColabLogs, ensureColabChannelsProvisioned, getColabSuiteStatus, isColabPlanLocked,
  setColabKeepAliveHold, startColabAutoAcquire, startColabGpuSessionAsync, stopColabAutoAcquire, stopColabGpuSession,
} from '../colab/colab-bridge.js';
import { getColabCatalogSnapshot } from '../colab/colab-catalog.js';
import { scanColabDriveModels, syncColabDriveCustomWorkflows } from '../colab/colab-drive.js';
import { initColabDriveLayout, inspectColabDriveLayout } from '../colab/colab-drive-layout.js';
import {
  cancelColabOAuthSession, detectLocalColabCredentials, getColabOAuthSessionStatus,
  hasEnvColabOAuthClient, importLocalColabCredential, startColabOAuthSession,
} from '../colab/colab-oauth.js';
import { ColabAccountAliasSchema, ColabGpuTierSchema, ColabSuiteConfigPatchSchema } from '../colab/colab-types.js';
import {
  applyColabBundle, deleteColabAccount, getColabSuiteConfig, parseColabBundle,
  saveColabRcloneConf, saveColabSuiteConfig, switchColabAccount, upsertColabAccount,
} from '../colab/colab-vault.js';
import {
  ColabWorkflowNotFoundError, deleteCustomColabWorkflow, getCustomWorkflowSpecGuide,
  listMergedColabWorkflows, saveCustomColabWorkflow,
} from '../colab/colab-workflows.js';
import { PathTraversalError } from '../security/path-guard.js';
import type { CutDeskAppDeps } from './types.js';

const OAuthStartSchema = z.object({
  alias: z.string().trim().optional(),
  tier: z.string().trim().optional(),
  credentialsJson: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
  clientId: z.string().trim().optional(),
  clientSecret: z.string().trim().optional(),
});
const ImportLocalSchema = z.object({
  candidateId: z.string().trim().optional(), alias: z.string().trim().optional(), tier: z.string().trim().optional(),
});
const AccountUpsertSchema = z.object({
  alias: ColabAccountAliasSchema, email: z.string().trim().optional(), tier: z.string().trim().optional(),
  priority: z.number().int().min(1).max(999).optional(), enabled: z.boolean().optional(),
  notes: z.string().trim().max(240).optional(), tokenJson: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
});
const AccountSwitchSchema = z.object({ alias: ColabAccountAliasSchema });
const RcloneSchema = z.object({ content: z.string().min(1) });
const GpuStartSchema = z.object({
  gpu: ColabGpuTierSchema.optional(),
  selectedModes: z.array(z.string().trim().min(1)).min(1).max(24).optional(),
  accountAlias: ColabAccountAliasSchema.optional(),
});
const GpuStopSchema = z.object({ endpoint: z.string().trim().optional() });
const KeepAliveSchema = z.object({ enabled: z.boolean() });
const AutoAcquireStartSchema = z.object({
  gpuPriority: z.array(ColabGpuTierSchema).min(1).optional(),
  intervalSec: z.number().int().min(20).max(300).optional(),
  maxAttempts: z.number().int().min(1).max(60).optional(),
  maxDurationMin: z.number().int().min(2).max(120).optional(),
  autoWarmup: z.boolean().optional(),
  keepAliveHold: z.boolean().optional(),
});
const CustomWorkflowSaveSchema = z.object({
  meta: z.union([z.string().min(2), z.record(z.string(), z.unknown())]),
  workflowJson: z.union([z.string().min(2), z.record(z.string(), z.unknown())]),
});

function errJson(c: Context, status: 400 | 404 | 409, code: string, message: string) {
  return c.json({ ok: false as const, error: { code, message } }, status);
}

function planLockedResponse(c: Context) {
  return errJson(c, 409, 'CONFLICT', '当前任务已锁定预热配置，请等待完成或取消。');
}

function messageOf(err: unknown): string {
  if (err instanceof z.ZodError) return err.issues[0]?.message ?? '请求参数校验失败。';
  return err instanceof Error ? err.message : '操作处理失败。';
}

async function readJsonSafe(c: Context, optional = false): Promise<unknown> {
  if (!optional) return c.req.json();
  try {
    return await c.req.json();
  } catch (err) {
    return err instanceof Error ? {} : {};
  }
}

/** 创建 Google Colab 开源 OAuth、自定义工作流与直连 GPU 算力桥完整 REST 路由 */
export function createColabRoutes(deps: CutDeskAppDeps): Hono {
  const router = new Hono();
  const dataDir = deps.config.dataDir;

  const syncChannelsIfReady = (config = getColabSuiteConfig(deps.db, dataDir)) => {
    if (config.accounts.some((acc) => acc.hasToken)) {
      ensureColabChannelsProvisioned(deps.db, deps.masterKey, config, undefined, dataDir);
    }
  };

  router.get('/config', (c) =>
    c.json({
      ok: true,
      data: {
        config: getColabSuiteConfig(deps.db, dataDir),
        catalog: { ...getColabCatalogSnapshot(), models: listMergedColabWorkflows(dataDir) },
        customSpecGuide: getCustomWorkflowSpecGuide(),
        hasEnvOAuthClient: hasEnvColabOAuthClient(),
      },
    }),
  );

  router.put('/config', async (c) => {
    const parsed = ColabSuiteConfigPatchSchema.safeParse(await readJsonSafe(c));
    if (!parsed.success) return errJson(c, 400, 'VALIDATION_ERROR', messageOf(parsed.error));
    if (isColabPlanLocked()) return planLockedResponse(c);
    const config = saveColabSuiteConfig(deps.db, dataDir, parsed.data);
    syncChannelsIfReady(config);
    return c.json({ ok: true, data: config });
  });

  router.get('/workflows', (c) =>
    c.json({
      ok: true,
      data: { workflows: listMergedColabWorkflows(dataDir), customSpecGuide: getCustomWorkflowSpecGuide() },
    }),
  );

  router.post('/workflows/sync', async (c) => {
    if (isColabPlanLocked()) return planLockedResponse(c);
    try {
      const synced = await syncColabDriveCustomWorkflows({
        db: deps.db,
        masterKey: deps.masterKey,
        dataDir,
        httpClient: deps.httpClient,
      });
      return c.json({ ok: true, data: synced });
    } catch (err) {
      const code = err instanceof PathTraversalError ? err.code : 'DRIVE_SYNC_ERROR';
      return errJson(c, 400, code, messageOf(err));
    }
  });

  router.get('/models/scan', async (c) => {
    try {
      const scanned = await scanColabDriveModels({
        db: deps.db,
        dataDir,
        httpClient: deps.httpClient,
      });
      return c.json({ ok: true, data: scanned });
    } catch (err) {
      const code = err instanceof PathTraversalError ? err.code : 'DRIVE_SCAN_ERROR';
      return errJson(c, 400, code, messageOf(err));
    }
  });

  router.get('/drive/layout', async (c) => {
    try {
      const layout = await inspectColabDriveLayout({
        db: deps.db,
        dataDir,
        httpClient: deps.httpClient,
      });
      return c.json({ ok: true, data: layout });
    } catch (err) {
      const code = err instanceof PathTraversalError ? err.code : 'DRIVE_LAYOUT_ERROR';
      return errJson(c, 400, code, messageOf(err));
    }
  });

  router.post('/drive/init-layout', async (c) => {
    try {
      const initialized = await initColabDriveLayout({
        db: deps.db,
        dataDir,
        httpClient: deps.httpClient,
      });
      return c.json({ ok: true, data: initialized });
    } catch (err) {
      const code = err instanceof PathTraversalError ? err.code : 'DRIVE_INIT_ERROR';
      return errJson(c, 400, code, messageOf(err));
    }
  });

  router.post('/workflows/custom', async (c) => {
    const parsed = CustomWorkflowSaveSchema.safeParse(await readJsonSafe(c));
    if (isColabPlanLocked()) return planLockedResponse(c);
    if (!parsed.success) return errJson(c, 400, 'VALIDATION_ERROR', messageOf(parsed.error));
    try {
      const saved = saveCustomColabWorkflow(dataDir, parsed.data);
      syncChannelsIfReady();
      return c.json({ ok: true, data: saved });
    } catch (err) {
      const code = err instanceof PathTraversalError ? err.code : 'VALIDATION_ERROR';
      return errJson(c, 400, code, messageOf(err));
    }
  });

  router.delete('/workflows/custom/:id', (c) => {
    if (isColabPlanLocked()) return planLockedResponse(c);
    try {
      const deleted = deleteCustomColabWorkflow(dataDir, c.req.param('id'));
      syncChannelsIfReady();
      return c.json({ ok: true, data: deleted });
    } catch (err) {
      if (err instanceof ColabWorkflowNotFoundError) return errJson(c, 404, 'NOT_FOUND', err.message);
      const code = err instanceof PathTraversalError ? err.code : 'VALIDATION_ERROR';
      return errJson(c, 400, code, messageOf(err));
    }
  });

  router.get('/status', async (c) => {
    const probeRemote = c.req.query('probe') === '1' || c.req.query('probeRemote') === '1';
    const status = await getColabSuiteStatus({ db: deps.db, dataDir, httpClient: deps.httpClient, probeRemote });
    return c.json({ ok: true, data: status });
  });

  router.get('/oauth/local-candidates', (c) => c.json({ ok: true, data: detectLocalColabCredentials() }));

  router.post('/oauth/import-local', async (c) => {
    const parsed = ImportLocalSchema.safeParse(await readJsonSafe(c, true));
    if (isColabPlanLocked()) return planLockedResponse(c);
    if (!parsed.success) return errJson(c, 400, 'VALIDATION_ERROR', messageOf(parsed.error));
    try {
      const result = importLocalColabCredential({ db: deps.db, dataDir, ...parsed.data });
      ensureColabChannelsProvisioned(deps.db, deps.masterKey, result.config, undefined, dataDir);
      return c.json({ ok: true, data: result });
    } catch (err) {
      return errJson(c, 400, 'VALIDATION_ERROR', messageOf(err));
    }
  });

  router.post('/oauth/start', async (c) => {
    const parsed = OAuthStartSchema.safeParse(await readJsonSafe(c, true));
    if (isColabPlanLocked()) return planLockedResponse(c);
    if (!parsed.success) return errJson(c, 400, 'VALIDATION_ERROR', messageOf(parsed.error));
    try {
      const session = await startColabOAuthSession({
        db: deps.db, dataDir, httpClient: deps.httpClient, ...parsed.data,
        onAuthorized: (cfg) => { ensureColabChannelsProvisioned(deps.db, deps.masterKey, cfg, undefined, dataDir); },
      });
      return c.json({ ok: true, data: session }, 201);
    } catch (err) {
      return errJson(c, 400, 'VALIDATION_ERROR', messageOf(err));
    }
  });

  router.get('/oauth/status/:sessionId', (c) => {
    const status = getColabOAuthSessionStatus(c.req.param('sessionId'));
    return status ? c.json({ ok: true, data: status }) : errJson(c, 404, 'NOT_FOUND', '目标 OAuth 登录会话不存在或已清理。');
  });

  router.post('/oauth/cancel/:sessionId', (c) => {
    const sessionId = c.req.param('sessionId');
    return cancelColabOAuthSession(sessionId)
      ? c.json({ ok: true, data: { sessionId, cancelled: true } })
      : errJson(c, 404, 'NOT_FOUND', '目标 OAuth 登录会话不存在。');
  });

  router.post('/accounts/upsert', async (c) => {
    const parsed = AccountUpsertSchema.safeParse(await readJsonSafe(c));
    if (isColabPlanLocked()) return planLockedResponse(c);
    if (!parsed.success) return errJson(c, 400, 'VALIDATION_ERROR', messageOf(parsed.error));
    try {
      const config = upsertColabAccount(deps.db, dataDir, parsed.data);
      ensureColabChannelsProvisioned(deps.db, deps.masterKey, config, undefined, dataDir);
      return c.json({ ok: true, data: config });
    } catch (err) {
      return errJson(c, 400, 'VALIDATION_ERROR', messageOf(err));
    }
  });

  router.post('/accounts/switch', async (c) => {
    const parsed = AccountSwitchSchema.safeParse(await readJsonSafe(c));
    if (isColabPlanLocked()) return planLockedResponse(c);
    if (!parsed.success) return errJson(c, 400, 'VALIDATION_ERROR', messageOf(parsed.error));
    try {
      return c.json({ ok: true, data: switchColabAccount(deps.db, dataDir, parsed.data.alias) });
    } catch (err) {
      return errJson(c, 404, 'NOT_FOUND', messageOf(err));
    }
  });

  router.delete('/accounts/:alias', (c) => {
    if (isColabPlanLocked()) return planLockedResponse(c);
    try {
      return c.json({ ok: true, data: deleteColabAccount(deps.db, dataDir, c.req.param('alias')) });
    } catch (err) {
      return errJson(c, 404, 'NOT_FOUND', messageOf(err));
    }
  });

  router.post('/rclone', async (c) => {
    const parsed = RcloneSchema.safeParse(await readJsonSafe(c));
    if (isColabPlanLocked()) return planLockedResponse(c);
    if (!parsed.success) return errJson(c, 400, 'VALIDATION_ERROR', messageOf(parsed.error));
    try {
      saveColabRcloneConf(dataDir, parsed.data.content);
      return c.json({ ok: true, data: { saved: true, config: getColabSuiteConfig(deps.db, dataDir) } });
    } catch (err) {
      return errJson(c, 400, 'VALIDATION_ERROR', messageOf(err));
    }
  });

  router.post('/bundle/parse', async (c) => {
    const body = (await readJsonSafe(c)) as Record<string, unknown>;
    try {
      return c.json({ ok: true, data: parseColabBundle((body.raw ?? body.bundle ?? body) as string | Record<string, unknown>) });
    } catch (err) {
      return errJson(c, 400, 'VALIDATION_ERROR', messageOf(err));
    }
  });

  router.post('/bundle/apply', async (c) => {
    const body = (await readJsonSafe(c)) as Record<string, unknown>;
    if (isColabPlanLocked()) return planLockedResponse(c);
    const overridesCheck = body.overrides ? ColabSuiteConfigPatchSchema.safeParse(body.overrides) : { success: true as const, data: undefined };
    if (!overridesCheck.success) return errJson(c, 400, 'VALIDATION_ERROR', messageOf(overridesCheck.error));
    try {
      const applied = applyColabBundle(deps.db, dataDir, (body.raw ?? body.bundle ?? body) as string | Record<string, unknown>, overridesCheck.data);
      const provisioned = ensureColabChannelsProvisioned(deps.db, deps.masterKey, applied.config, undefined, dataDir);
      return c.json({ ok: true, data: { ...applied, provisioned } });
    } catch (err) {
      return errJson(c, 400, 'VALIDATION_ERROR', messageOf(err));
    }
  });

  router.post('/gpu/start', async (c) => {
    const parsed = GpuStartSchema.safeParse(await readJsonSafe(c, true));
    if (!parsed.success) return errJson(c, 400, 'VALIDATION_ERROR', messageOf(parsed.error));
    if (isColabPlanLocked()) return planLockedResponse(c);
    return c.json({ ok: true, data: startColabGpuSessionAsync({ db: deps.db, dataDir, masterKey: deps.masterKey, httpClient: deps.httpClient, ...parsed.data }) }, 202);
  });

  router.post('/gpu/stop', async (c) => {
    const parsed = GpuStopSchema.safeParse(await readJsonSafe(c, true));
    if (!parsed.success) return errJson(c, 400, 'VALIDATION_ERROR', messageOf(parsed.error));
    return c.json({ ok: true, data: await stopColabGpuSession({ db: deps.db, dataDir, httpClient: deps.httpClient, endpoint: parsed.data.endpoint }) });
  });

  router.post('/gpu/cancel', (c) => c.json({ ok: true, data: cancelColabGpuBoot() }));

  router.post('/gpu/keep-alive', async (c) => {
    const parsed = KeepAliveSchema.safeParse(await readJsonSafe(c));
    if (!parsed.success) return errJson(c, 400, 'VALIDATION_ERROR', messageOf(parsed.error));
    try {
      return c.json({ ok: true, data: await setColabKeepAliveHold({ db: deps.db, dataDir, httpClient: deps.httpClient, enabled: parsed.data.enabled }) });
    } catch (err) {
      return errJson(c, 400, 'PROVIDER_UPSTREAM_ERROR', messageOf(err));
    }
  });

  router.post('/gpu/auto-acquire/start', async (c) => {
    const parsed = AutoAcquireStartSchema.safeParse(await readJsonSafe(c, true));
    if (!parsed.success) return errJson(c, 400, 'VALIDATION_ERROR', messageOf(parsed.error));
    if (isColabPlanLocked()) return planLockedResponse(c);
    try {
      return c.json({ ok: true, data: startColabAutoAcquire({ db: deps.db, dataDir, masterKey: deps.masterKey, httpClient: deps.httpClient, ...parsed.data }) }, 202);
    } catch (err) {
      return errJson(c, 400, 'VALIDATION_ERROR', messageOf(err));
    }
  });

  router.post('/gpu/auto-acquire/stop', (c) => c.json({ ok: true, data: stopColabAutoAcquire() }));
  router.delete('/logs', (c) => { clearColabLogs(); return c.json({ ok: true, data: { cleared: true } }); });

  return router;
}
