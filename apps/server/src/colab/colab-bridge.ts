import { spawnSync } from 'node:child_process';
import type { SafeHttpClientPort } from '@cutdesk/providers';
import { ID_PREFIXES, type ProviderConfigPublic } from '@cutdesk/shared';
import { and, eq } from 'drizzle-orm';
import { createEntityId, type CutDeskDb } from '../db/client.js';
import { providerConfigs } from '../db/schema/foundation.js';
import { toPublicProviderConfig } from '../routes/provider-mapper.js';
import { launchColabAutoAcquire, type AutoAcquireParams } from './colab-auto-acquire-runner.js';
import { executeColabGpuBootSession, type BootSessionParams } from './colab-boot-runner.js';
import { COLAB_MODEL_CATALOG } from './colab-catalog.js';
import {
  COLAB_DOMAIN, getColabAccessToken, queryColabCcuAndAssignments,
  toPublicRuntimeAssignment, unassignColabRuntime, type ColabRuntimeDetail,
} from './colab-client.js';
import { ColabKeepAliveController } from './colab-keepalive.js';
import { BOOT_STAGES, ColabLogBuffer, makeIdleAcquire, makeIdleBoot } from './colab-log.js';
import { hasEnvColabOAuthClient } from './colab-oauth.js';
import { computeWarmedModesFromFiles } from './colab-policy.js';
import {
  createColabRuntimeExecutor,
  type ColabActiveRuntime, type ColabRuntimeExecutor, type ColabRuntimeTelemetry,
} from './colab-runtime-exec.js';
import type {
  ColabAutoAcquireState, ColabBootProgress, ColabBootStage, ColabCcuSummary,
  ColabRuntimeAssignment, ColabRuntimeStatus, ColabSuiteConfig,
} from './colab-types.js';
import { getColabSuiteConfig, readAccountTokenFile, saveColabSuiteConfig } from './colab-vault.js';
import { listMergedColabWorkflows, splitColabModesByCatalog } from './colab-workflows.js';

export const COLAB_PROVIDER_ID = 'colab-bridge';

const rt = {
  logBuf: new ColabLogBuffer(),
  binding: null as ColabActiveRuntime | null,
  warmedModes: [] as string[],
  telemetry: null as ColabRuntimeTelemetry | null,
  ccu: null as ColabCcuSummary | null,
  assignments: [] as ColabRuntimeAssignment[],
  stopping: false,
  bootCtrl: null as AbortController | null,
  acqCtrl: null as AbortController | null,
  rcloneCache: null as { available: boolean; checkedAt: number } | null,
  boot: makeIdleBoot(),
  acq: makeIdleAcquire(),
  testExecutor: null as ColabRuntimeExecutor | null,
};

const pushLog = (message: string): void => rt.logBuf.push(message);
const getExecutor = (httpClient: SafeHttpClientPort, override?: ColabRuntimeExecutor): ColabRuntimeExecutor =>
  override ?? rt.testExecutor ?? createColabRuntimeExecutor(httpClient);

/** 单元测试可注入 mock ColabRuntimeExecutor（生产环境默认直连 Jupyter Runtime API） */
export function setColabRuntimeExecutorForTest(executor: ColabRuntimeExecutor | null): void {
  rt.testExecutor = executor;
}

const fetchAccessToken = (dataDir: string, alias: string, httpClient: SafeHttpClientPort, signal?: AbortSignal) =>
  getColabAccessToken(readAccountTokenFile(dataDir, alias), httpClient, { signal }).then((r) => r.accessToken);

const fetchRemoteState = (accessToken: string, config: ColabSuiteConfig, httpClient: SafeHttpClientPort, signal?: AbortSignal) =>
  queryColabCcuAndAssignments(accessToken, httpClient, {
    quotaProject: config.quotaProject,
    includeOfficialApi: config.apiMode !== 'legacy_tunnel',
    signal,
  });

const keepAlive = new ColabKeepAliveController({
  getBinding: () => rt.binding,
  clearStaleBinding: (endpoint) => {
    if (rt.binding?.endpoint === endpoint) { rt.binding = null; rt.telemetry = null; rt.warmedModes = []; }
  },
  isBooting: () => rt.boot.active,
  pushLog,
  fetchAccessToken: (dataDir, alias, httpClient) => fetchAccessToken(dataDir, alias, httpClient),
  getExecutor: (httpClient) => getExecutor(httpClient),
  onIdleAutoStop: async (db, dataDir, httpClient) => { await stopColabGpuSession({ db, dataDir, httpClient }); },
});

function probeLocalRclone(): boolean {
  const now = Date.now();
  if (rt.rcloneCache && now - rt.rcloneCache.checkedAt < 60_000) return rt.rcloneCache.available;
  const res = spawnSync('rclone', ['version'], { timeout: 1500, stdio: 'ignore', windowsHide: true });
  rt.rcloneCache = { available: !res.error && res.status === 0, checkedAt: now };
  return rt.rcloneCache.available;
}

function setBoot(stage: ColabBootStage, detail: string, extra?: Partial<ColabBootProgress>): void {
  const startedMs = rt.boot.startedAt ? Date.parse(rt.boot.startedAt) : Date.now();
  const stageIdx = stage === 'failed' || stage === 'cancelled' ? rt.boot.stageIndex : BOOT_STAGES[stage].index;
  rt.boot = {
    ...rt.boot, ...extra, stage, stageIndex: stageIdx, stageLabel: BOOT_STAGES[stage].label, detail,
    updatedAt: new Date().toISOString(), elapsedSec: Math.max(0, Math.round((Date.now() - startedMs) / 1000)),
  };
}

function clearProvisionedWarmedModes(db: CutDeskDb): void {
  const now = new Date().toISOString();
  for (const row of db.select().from(providerConfigs).where(eq(providerConfigs.providerId, COLAB_PROVIDER_ID)).all()) {
    let extra: Record<string, unknown> = { managedBy: COLAB_PROVIDER_ID, warmedModes: [] };
    try {
      const parsed = row.extraConfigJson ? (JSON.parse(row.extraConfigJson) as unknown) : null;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) extra = { ...(parsed as Record<string, unknown>), warmedModes: [] };
    } catch { extra = { managedBy: COLAB_PROVIDER_ID, warmedModes: [] }; }
    db.update(providerConfigs).set({ baseUrl: COLAB_DOMAIN, extraConfigJson: JSON.stringify(extra), updatedAt: now }).where(eq(providerConfigs.id, row.id)).run();
  }
}

function resolveCandidateAccounts(config: ColabSuiteConfig, preferredAlias?: string): string[] {
  const ready = config.accounts.filter((a) => a.enabled && a.hasToken).sort((a, b) => a.priority - b.priority).map((a) => a.alias);
  const first = (preferredAlias ?? config.activeAccountAlias).trim();
  if (first && ready.includes(first)) return [first];
  if (first) throw new Error('当前 Colab 账号未启用或凭据缺失，请手动选择账号。');
  if (ready.length === 1) return ready;
  throw new Error('尚未配置含 OAuth 凭据的 Colab 账号，请先完成登录或导入本机凭据。');
}

function attachActiveRuntime(
  db: CutDeskDb, dataDir: string, httpClient: SafeHttpClientPort, alias: string, detail: ColabRuntimeDetail,
): ColabActiveRuntime {
  const same = rt.binding && rt.binding.endpoint === detail.endpoint && rt.binding.accountAlias === alias;
  if (same && rt.binding) {
    rt.binding.proxy = detail.proxy;
    rt.binding.accelerator = detail.accelerator;
    if (detail.officialRuntimeName) rt.binding.officialRuntimeName = detail.officialRuntimeName;
    if (detail.quotaProject) rt.binding.quotaProject = detail.quotaProject;
  } else {
    rt.binding = { ...detail, accountAlias: alias };
    rt.telemetry = null;
    rt.warmedModes = [];
  }
  rt.assignments = [toPublicRuntimeAssignment(detail)];
  if (rt.boot.active) {
    rt.telemetry = null;
    rt.warmedModes = [];
    clearProvisionedWarmedModes(db);
    keepAlive.touchActivity(db, dataDir, httpClient);
    keepAlive.startLoop(db, dataDir, httpClient, rt.binding, { sendImmediateBeat: true });
  }
  return rt.binding;
}

/** 幂等创建或更新 providerId='colab-bridge' 的 video（及可选 image）渠道，同步 availableModels 与 warmedModes */
export function ensureColabChannelsProvisioned(
  db: CutDeskDb, masterKey: Buffer, config: ColabSuiteConfig, proxyUrl?: string, dataDir?: string, warmedOverride?: readonly string[],
): { videoProviderConfigId: string; imageProviderConfigId: string | null; videoChannel: ProviderConfigPublic; imageChannel: ProviderConfigPublic | null } {
  const now = new Date().toISOString();
  const baseUrl = proxyUrl ?? (rt.binding ? rt.binding.proxy.url : COLAB_DOMAIN);
  const merged = dataDir ? listMergedColabWorkflows(dataDir) : [...COLAB_MODEL_CATALOG];
  const videoCatalog = merged.filter((m) => m.mediaType === 'video').map((m) => m.id);
  const imageCatalog = merged.filter((m) => m.mediaType === 'image').map((m) => m.id);
  const selected = splitColabModesByCatalog(merged, config.selectedModes);
  const effectiveWarmed = warmedOverride ?? (rt.binding && rt.telemetry?.comfyuiReady && rt.warmedModes.length > 0 && !rt.boot.active && !rt.stopping ? rt.warmedModes : []);
  const warmed = splitColabModesByCatalog(merged, effectiveWarmed);
  const upsert = (modality: 'video' | 'image', name: string, defaultModel: string, availableModels: string[], warmedModes: string[]) => {
    const existing = db.select().from(providerConfigs).where(and(eq(providerConfigs.providerId, COLAB_PROVIDER_ID), eq(providerConfigs.modality, modality))).get();
    const extraConfigJson = JSON.stringify({ managedBy: COLAB_PROVIDER_ID, apiMode: config.apiMode, activeAccountAlias: config.activeAccountAlias, gpuPriority: config.gpuPriority, idleShutdownMinutes: config.idleShutdownMinutes, availableModels, warmedModes, h3Preset: config.h3Preset });
    if (existing) {
      db.update(providerConfigs).set({ name, baseUrl, defaultModel, extraConfigJson, updatedAt: now }).where(eq(providerConfigs.id, existing.id)).run();
      return db.select().from(providerConfigs).where(eq(providerConfigs.id, existing.id)).get()!;
    }
    const id = createEntityId(ID_PREFIXES.providerConfig);
    db.insert(providerConfigs).values({ id, providerId: COLAB_PROVIDER_ID, name, modality, baseUrl, encryptedApiKey: null, isLocalService: false, defaultModel, enabled: true, concurrencyLimit: 1, relayProfileJson: null, pricingSettingsJson: null, budgetJson: null, extraConfigJson, createdAt: now, updatedAt: now }).run();
    return db.select().from(providerConfigs).where(eq(providerConfigs.id, id)).get()!;
  };
  const videoRow = upsert('video', 'Colab GPU · 云端开源视频模型', warmed.warmedVideoModes[0] ?? selected.warmedVideoModes[0] ?? videoCatalog[0] ?? 'h3_easy_selflift', videoCatalog, warmed.warmedVideoModes);
  const hasImg = Boolean(db.select({ id: providerConfigs.id }).from(providerConfigs).where(and(eq(providerConfigs.providerId, COLAB_PROVIDER_ID), eq(providerConfigs.modality, 'image'))).get());
  const imageRow = selected.warmedImageModes.length > 0 || warmed.warmedImageModes.length > 0 || hasImg
    ? upsert('image', 'Colab GPU · 云端开源图像模型', warmed.warmedImageModes[0] ?? selected.warmedImageModes[0] ?? imageCatalog[0] ?? 'flux_dev_t2i', imageCatalog, warmed.warmedImageModes)
    : null;
  return { videoProviderConfigId: videoRow.id, imageProviderConfigId: imageRow?.id ?? null, videoChannel: toPublicProviderConfig(videoRow, masterKey), imageChannel: imageRow ? toPublicProviderConfig(imageRow, masterKey) : null };
}

/** 汇总 Colab 算力中枢运行态快照（含防死锁遥测、6 态状态机与「所热即所得」真实热模） */
export async function getColabSuiteStatus(params: {
  db: CutDeskDb; dataDir: string; httpClient: SafeHttpClientPort; probeRemote?: boolean; runtimeExecutor?: ColabRuntimeExecutor;
}): Promise<ColabRuntimeStatus> {
  const config = getColabSuiteConfig(params.db, params.dataDir);
  const mergedWorkflows = listMergedColabWorkflows(params.dataDir);
  let probeError: string | null = null;
  if (params.probeRemote && !isColabPlanLocked()) {
    const activeAcc = config.accounts.find((a) => a.alias === (rt.binding?.accountAlias ?? config.activeAccountAlias) && a.hasToken);
    if (activeAcc) {
      try {
        const accessToken = await fetchAccessToken(params.dataDir, activeAcc.alias, params.httpClient);
        const remote = await fetchRemoteState(accessToken, config, params.httpClient);
        if (isColabPlanLocked()) throw new Error('任务正在执行，已跳过远端状态覆盖。');
        if (remote.ccu.assignmentsCount > remote.assignments.length) throw new Error('实例列表不完整，请先在 Colab 核对运行时。');
        rt.ccu = remote.ccu;
        rt.assignments = remote.assignments.map(toPublicRuntimeAssignment);
        if (remote.assignments.length > 0) {
          const target = rt.binding ? remote.assignments.find(item => item.endpoint === rt.binding!.endpoint)
            : remote.assignments.length === 1 ? remote.assignments[0] : undefined;
          if (!target) throw new Error('未能唯一确认目标实例，请在 Colab 核对。');
          const attached = attachActiveRuntime(params.db, params.dataDir, params.httpClient, activeAcc.alias, target);
          if (!rt.boot.active && !rt.stopping) {
            const exec = getExecutor(params.httpClient, params.runtimeExecutor);
            try {
              await exec.ensureFreshProxy(attached, accessToken, config.apiMode !== 'legacy_tunnel');
              const telemetry = await exec.probeTelemetry(attached);
              if (rt.binding !== attached || isColabPlanLocked()) throw new Error('实例或预热任务已变化，请重新刷新。');
              rt.telemetry = telemetry;
              const warmed = telemetry.comfyuiReady ? computeWarmedModesFromFiles(mergedWorkflows, telemetry.installedModels, config.selectedModes) : [];
              rt.warmedModes = config.selectedModes.every(id => warmed.includes(id)) ? warmed : [];
            } catch (err) {
              if (rt.binding === attached && !isColabPlanLocked()) { rt.telemetry = null; rt.warmedModes = []; }
              throw err;
            }
          }
        } else if (rt.binding?.accountAlias === activeAcc.alias) {
          rt.binding = null; rt.telemetry = null; rt.warmedModes = [];
          keepAlive.clearAll(true); clearProvisionedWarmedModes(params.db);
        }
      } catch (err) {
        probeError = err instanceof Error ? err.message : '远程查询 Colab 状态失败。';
      }
    }
  }

  const hasToken = config.accounts.some((a) => a.enabled && a.hasToken);
  const comfyReady = Boolean(rt.binding && rt.telemetry?.comfyuiReady && rt.warmedModes.length > 0 && !rt.boot.active && !rt.stopping);
  let runtimeState: ColabRuntimeStatus['runtimeState'];
  let runtimeSummary: string;
  if (rt.stopping) {
    runtimeState = 'stopping'; runtimeSummary = '正在释放云端 GPU 实例以停止计费…';
  } else if (rt.boot.active) {
    runtimeState = 'starting';
    runtimeSummary = `${rt.boot.stageIndex > 0 ? `[步骤 ${rt.boot.stageIndex}/5] ` : ''}${rt.boot.detail || '正在开机并预热 ComfyUI…'}`;
  } else if (rt.acq.active) {
    runtimeState = 'starting';
    runtimeSummary = `[安全自动申请 第 ${rt.acq.attempt}/${rt.acq.maxAttempts} 轮] ${rt.acq.detail || rt.acq.phaseLabel}`;
  } else if (!hasToken) {
    runtimeState = 'offline'; runtimeSummary = '尚未连接 Colab 账号，请先完成 OAuth 登录或导入配置包';
  } else if (!rt.binding) {
    runtimeState = 'idle'; runtimeSummary = '账号已连接 · 本地未绑定实例，刷新可核对云端状态';
  } else if (comfyReady) {
    runtimeState = 'ready'; runtimeSummary = `${rt.binding.accelerator} 运行中 · ComfyUI (:8188) 已就绪`;
  } else {
    runtimeState = 'running_warming'; runtimeSummary = `${rt.binding.accelerator} 实例已在线 · 服务或模型尚未确认就绪，请刷新或重新预热`;
  }

  const warmed = comfyReady ? splitColabModesByCatalog(mergedWorkflows, rt.warmedModes) : { warmedModes: [] as string[], warmedVideoModes: [] as string[], warmedImageModes: [] as string[], activeWarmedMode: null };
  if (runtimeState === 'ready' && rt.binding) {
    const parts: string[] = [];
    if (warmed.warmedImageModes.length > 0) parts.push(`${warmed.warmedImageModes.length} 个图像模型`);
    if (warmed.warmedVideoModes.length > 0) parts.push(`${warmed.warmedVideoModes.length} 个视频模型`);
    if (parts.length > 0) runtimeSummary = `${rt.binding.accelerator} 运行中 · ComfyUI (:8188) 已就绪（已热 ${parts.join(' · ')}）`;
  }
  const nowMs = Date.now();
  return {
    runtimeState, runtimeSummary, comfyReady, runningGpu: rt.binding ? rt.binding.accelerator : null,
    warmedModes: warmed.warmedModes, warmedVideoModes: warmed.warmedVideoModes, warmedImageModes: warmed.warmedImageModes,
    activeWarmedMode: warmed.activeWarmedMode, installedModelsCount: rt.telemetry?.installedModels.length ?? 0,
    activeAccountAlias: config.activeAccountAlias, accounts: config.accounts,
    rcloneConfExists: config.rcloneConfExists, rcloneAvailable: probeLocalRclone(), hasEnvOAuthClient: hasEnvColabOAuthClient(),
    keepAliveHold: config.keepAliveHold, keepAlive: keepAlive.getSnapshot(config.keepAliveHold),
    activeRuntime: rt.binding ? toPublicRuntimeAssignment(rt.binding) : null, telemetry: rt.telemetry,
    ccu: rt.ccu, assignments: rt.assignments,
    bootProgress: { ...rt.boot, elapsedSec: rt.boot.active && rt.boot.startedAt ? Math.max(0, Math.round((nowMs - Date.parse(rt.boot.startedAt)) / 1000)) : rt.boot.elapsedSec },
    autoAcquire: { ...rt.acq, elapsedSec: rt.acq.active && rt.acq.startedAt ? Math.max(0, Math.round((nowMs - Date.parse(rt.acq.startedAt)) / 1000)) : rt.acq.elapsedSec },
    logs: rt.logBuf.snapshot(), probeError, checkedAt: new Date(nowMs).toISOString(),
  };
}

function createBootHost() {
  return {
    getBoot: () => rt.boot,
    setBootRaw: (next: ColabBootProgress) => { rt.boot = next; },
    setBootStage: setBoot,
    setBootController: (ctrl: AbortController | null) => { rt.bootCtrl = ctrl; },
    getBootController: () => rt.bootCtrl,
    setCcu: (ccu: ColabCcuSummary) => { rt.ccu = ccu; },
    setTelemetryAndWarmed: (telemetry: ColabRuntimeTelemetry, warmedModes: string[]) => { rt.telemetry = telemetry; rt.warmedModes = warmedModes; },
    pushLog, getExecutor, fetchAccessToken, resolveCandidateAccounts,
    attachRuntime: attachActiveRuntime,
    clearStaleBinding: (db: CutDeskDb, endpoint?: string) => {
      if (!rt.binding || (endpoint && rt.binding.endpoint !== endpoint)) return;
      rt.binding = null; rt.telemetry = null; rt.warmedModes = [];
      rt.assignments = endpoint ? rt.assignments.filter((a) => a.endpoint !== endpoint) : [];
      keepAlive.clearAll(true); clearProvisionedWarmedModes(db);
    },
    touchActivity: (db: CutDeskDb, dataDir: string, httpClient: SafeHttpClientPort) => {
      if (!rt.binding || rt.stopping) return;
      keepAlive.touchActivity(db, dataDir, httpClient);
      if (keepAlive.getSnapshot(false).state === 'active_workload') keepAlive.startLoop(db, dataDir, httpClient, rt.binding);
    },
    provisionChannels: (db: CutDeskDb, masterKey: Buffer, cfg: ColabSuiteConfig, proxyUrl: string, dataDir: string, modes: readonly string[]) => {
      ensureColabChannelsProvisioned(db, masterKey, cfg, proxyUrl, dataDir, modes);
    },
  };
}

export function isColabPlanLocked(): boolean {
  return rt.boot.active || rt.acq.active || rt.stopping;
}

/** 异步启动 5 步 Colab GPU 开机与真实模型预热编排 */
export function startColabGpuSessionAsync(params: BootSessionParams): ColabBootProgress {
  if (rt.boot.active) return rt.boot;
  if (rt.stopping || rt.acq.active) throw new Error('正在关机或排队，请等待当前任务结束。');
  rt.acq = makeIdleAcquire();
  // 手动开机/重连始终先向云端核对最新实例列表，防止复用已回收/404 的本地过期句柄死循环
  const completion = executeColabGpuBootSession(createBootHost(), params);
  const job = rt.boot;
  void completion.catch((err: unknown) => {
    if (rt.boot === job) setBoot('failed', String(err), { active: false, error: String(err) });
  });
  return rt.boot;
}

/** 取消正在进行中的 Colab GPU 开机流程 */
export function cancelColabGpuBoot(): ColabBootProgress {
  if (rt.bootCtrl && !rt.bootCtrl.signal.aborted) {
    rt.bootCtrl.abort(new Error('用户已取消开机'));
    setBoot('cancelled', '正在停止预热任务，取消不会释放实例。');
  }
  return rt.boot;
}

/** 仅释放当前绑定的 Colab 实例并清空对应热模 */
export async function stopColabGpuSession(params: { db: CutDeskDb; dataDir: string; httpClient: SafeHttpClientPort; endpoint?: string }) {
  const target = rt.binding;
  if (rt.stopping || !target || (params.endpoint && params.endpoint !== target.endpoint)) throw new Error('没有可释放的当前绑定实例，请先刷新核对。');
  rt.stopping = true; cancelColabGpuBoot(); stopColabAutoAcquire(); keepAlive.clearAll(true);
  const config = getColabSuiteConfig(params.db, params.dataDir);
  const released = [target.endpoint];
  try {
    const accessToken = await fetchAccessToken(params.dataDir, target.accountAlias, params.httpClient);
    await unassignColabRuntime({
      accessToken, endpoint: target.endpoint, officialRuntimeName: target.officialRuntimeName,
      quotaProject: target.quotaProject, httpClient: params.httpClient,
    });
    pushLog(`已释放云端 Colab GPU 实例：${target.endpoint}`);
    rt.binding = null; rt.telemetry = null; rt.warmedModes = [];
    rt.assignments = rt.assignments.filter((item) => !released.includes(item.endpoint));
    clearProvisionedWarmedModes(params.db);
    if (config.keepAliveHold) saveColabSuiteConfig(params.db, params.dataDir, { keepAliveHold: false });
    rt.bootCtrl = null; rt.boot = makeIdleBoot();
    rt.acq = makeIdleAcquire();
    return { stopped: true, endpoint: target.endpoint, releasedEndpoints: released };
  } catch (err) {
    pushLog('未确认实例释放，可能仍在计费，请刷新核对。');
    throw err;
  } finally { rt.stopping = false; }
}

/** 手动锁定只控制本地闲置关机，空闲时不模拟任务。 */
export async function setColabKeepAliveHold(params: { db: CutDeskDb; dataDir: string; httpClient: SafeHttpClientPort; enabled: boolean }) {
  const config = saveColabSuiteConfig(params.db, params.dataDir, { keepAliveHold: params.enabled });
  if (rt.binding) {
    keepAlive.touchActivity(params.db, params.dataDir, params.httpClient);
    keepAlive.startLoop(params.db, params.dataDir, params.httpClient, rt.binding);
  }
  pushLog(params.enabled ? '已暂停闲置关机，云端可能持续计费。' : `已恢复闲置关机配置（${config.idleShutdownMinutes} 分钟，0 表示禁用）。`);
  return { keepAliveHold: config.keepAliveHold, keepAlive: keepAlive.getSnapshot(config.keepAliveHold), activeEndpoint: rt.binding?.endpoint ?? null, config };
}

/** 启动保守抖动退避 GPU 自动排队（含拿卡自动衔接 ComfyUI 预热） */
export function startColabAutoAcquire(params: AutoAcquireParams): ColabAutoAcquireState {
  if (rt.stopping || rt.binding) throw new Error('当前已有实例或正在关机，请先核对状态。');
  if (!rt.acq.active && !rt.boot.active) rt.boot = makeIdleBoot();
  return launchColabAutoAcquire({
    getState: () => rt.acq, setState: (next) => { rt.acq = next; }, setController: (ctrl) => { rt.acqCtrl = ctrl; },
    setCcu: (ccu) => { rt.ccu = ccu; }, isBooting: () => rt.boot.active, pushLog, fetchAccessToken, resolveCandidateAccounts,
    attachRuntime: (db, dataDir, httpClient, alias, detail) => attachActiveRuntime(db, dataDir, httpClient, alias, detail),
    provisionChannels: (db, masterKey, dataDir, runtime, cfg, modes) => {
      ensureColabChannelsProvisioned(db, masterKey, cfg, runtime.proxy.url, dataDir, modes);
    },
    runWarmup: async (warmParams) => executeColabGpuBootSession(createBootHost(), warmParams),
  }, params);
}

/** 停止正在运行中的 GPU 自动排队（若已进入自动预热阶段则同步中止预热） */
export function stopColabAutoAcquire(): ColabAutoAcquireState {
  if (rt.acqCtrl) { rt.acqCtrl.abort(new Error('用户停止安全自动申请')); rt.acqCtrl = null; }
  if (rt.boot.active && rt.acq.phase === 'warming') cancelColabGpuBoot();
  if (rt.acq.active) {
    rt.acq = { ...rt.acq, active: false, phase: 'cancelled', phaseLabel: '已手动停止自动申请', detail: '已停止后续申请，请刷新核对云端是否有运行实例', nextRetryAt: null, stopReason: '用户手动停止', updatedAt: new Date().toISOString() };
    pushLog('[安全自动申请] 已手动停止安全自动申请。');
  }
  return rt.acq;
}

/** 清空内存中的 Colab 运行日志 */
export function clearColabLogs(): void { rt.logBuf.clear(); }

/** 重置 Colab 运行态内存与定时器（用于服务关闭或单元测试隔离） */
export function resetColabBridgeRuntime(): void {
  cancelColabGpuBoot(); stopColabAutoAcquire(); keepAlive.clearAll(true);
  rt.binding = null; rt.telemetry = null; rt.warmedModes = []; rt.ccu = null; rt.assignments = [];
  rt.bootCtrl = null; rt.acqCtrl = null;
  rt.stopping = false; rt.boot = makeIdleBoot(); rt.acq = makeIdleAcquire();
  rt.logBuf.clear(); rt.rcloneCache = null; rt.testExecutor = null;
}
