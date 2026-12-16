import crypto from 'node:crypto';
import fs from 'node:fs';
import type { SafeHttpClientPort } from '@cutdesk/providers';
import type { CutDeskDb } from '../db/client.js';
import { assignColabRuntime, queryColabCcuAndAssignments, type ColabRuntimeDetail } from './colab-client.js';
import { ColabRuntimeGoneError } from './colab-kernel-connection.js';
import { makeIdleBoot } from './colab-log.js';
import {
  buildBootErrorSuggestion, classifyColabAcquireError, collectRequiredModelsAndHfUrls,
  computeWarmedModesFromFiles, parseBootstrapOutputLine, parseRcloneRemoteDir,
} from './colab-policy.js';
import {
  resolveBootstrapScriptPath, type ColabActiveRuntime, type ColabRuntimeExecutor, type ColabRuntimeTelemetry,
} from './colab-runtime-exec.js';
import type { ColabBootProgress, ColabBootStage, ColabCcuSummary, ColabGpuTier, ColabSuiteConfig } from './colab-types.js';
import { getColabSuiteConfig, resolveRcloneConfPath, saveColabSuiteConfig } from './colab-vault.js';
import { listMergedColabWorkflows, splitColabModesByCatalog } from './colab-workflows.js';

export interface BootSessionParams {
  db: CutDeskDb;
  dataDir: string;
  masterKey: Buffer;
  httpClient: SafeHttpClientPort;
  acquired?: ColabActiveRuntime;
  gpu?: ColabGpuTier;
  selectedModes?: string[];
  accountAlias?: string;
  runtimeExecutor?: ColabRuntimeExecutor;
}

export interface BootSessionHost {
  getBoot: () => ColabBootProgress;
  setBootRaw: (next: ColabBootProgress) => void;
  setBootStage: (stage: ColabBootStage, detail: string, extra?: Partial<ColabBootProgress>) => void;
  setBootController: (ctrl: AbortController | null) => void;
  getBootController: () => AbortController | null;
  setCcu: (ccu: ColabCcuSummary) => void;
  setTelemetryAndWarmed: (telemetry: ColabRuntimeTelemetry, warmedModes: string[]) => void;
  pushLog: (msg: string) => void;
  getExecutor: (httpClient: SafeHttpClientPort, override?: ColabRuntimeExecutor) => ColabRuntimeExecutor;
  fetchAccessToken: (dataDir: string, alias: string, httpClient: SafeHttpClientPort, signal?: AbortSignal) => Promise<string>;
  resolveCandidateAccounts: (config: ColabSuiteConfig, preferredAlias?: string) => string[];
  attachRuntime: (db: CutDeskDb, dataDir: string, httpClient: SafeHttpClientPort, alias: string, detail: ColabRuntimeDetail) => ColabActiveRuntime;
  clearStaleBinding: (db: CutDeskDb, endpoint?: string) => void;
  touchActivity: (db: CutDeskDb, dataDir: string, httpClient: SafeHttpClientPort) => void;
  provisionChannels: (db: CutDeskDb, masterKey: Buffer, config: ColabSuiteConfig, proxyUrl: string, dataDir: string, warmedModes: readonly string[]) => void;
}

/** 执行完整 5 步 Colab GPU 开机与真实 ComfyUI 预热编排（推送引导脚本、同步权重、探活遥测并更新热模） */
export async function executeColabGpuBootSession(host: BootSessionHost, params: BootSessionParams): Promise<void> {
  const config = getColabSuiteConfig(params.db, params.dataDir);
  const merged = listMergedColabWorkflows(params.dataDir);
  const rawModes = params.selectedModes?.length ? params.selectedModes : config.selectedModes;
  const targetModes = splitColabModesByCatalog(merged, rawModes).warmedModes;
  const gpuCandidates: ColabGpuTier[] = params.gpu ? [params.gpu] : config.gpuPriority;
  const targetGpu = params.acquired?.accelerator ?? gpuCandidates[0]!;
  const jobId = `boot_${crypto.randomBytes(4).toString('hex')}`;
  const ctrl = new AbortController();
  const signal = ctrl.signal;
  host.setBootController(ctrl);
  const startedIso = new Date().toISOString();
  host.setBootRaw({
    ...makeIdleBoot(), jobId, active: true, gpu: targetGpu, selectedModes: targetModes,
    accountAlias: params.accountAlias ?? config.activeAccountAlias, startedAt: startedIso, updatedAt: startedIso,
  });
  host.setBootStage('auth_check', '正在校验 Colab 账号 OAuth 凭据与可选网盘配置…');

  let activeEndpoint = '';
  let activeAccessToken = '';
  const includeOfficial = config.apiMode !== 'legacy_tunnel';

  try {
    if (!targetModes.length || targetModes.length !== new Set(rawModes).size) throw new Error('预热模型为空、已失效或重复，请重新选择。');
    const bootstrapPath = resolveBootstrapScriptPath();
    if (!fs.existsSync(bootstrapPath)) throw new Error(`缺少云端引导脚本：${bootstrapPath}`);
    const rclonePath = resolveRcloneConfPath(params.dataDir);
    const hasRclone = fs.existsSync(rclonePath) && fs.statSync(rclonePath).size > 0;

    const chosenAlias = params.acquired?.accountAlias ?? host.resolveCandidateAccounts(config, params.accountAlias)[0]!;
    const accessToken = await host.fetchAccessToken(params.dataDir, chosenAlias, params.httpClient, signal);
    activeAccessToken = accessToken;
    host.pushLog(`[开机任务 ${jobId}] 已校验账号 ${chosenAlias}，预热模型=${targetModes.join(' + ')}`);
    signal.throwIfAborted();
    let detail: ColabRuntimeDetail | undefined = params.acquired;
    if (!detail) {
      host.setBootStage('assign_gpu', '正在核对已有云端实例…', { accountAlias: chosenAlias });
      const remote = await queryColabCcuAndAssignments(accessToken, params.httpClient, { quotaProject: config.quotaProject, includeOfficialApi: includeOfficial, signal });
      host.setCcu(remote.ccu);
      if (remote.ccu.assignmentsCount > remote.assignments.length) throw new Error('实例列表不完整，请先在 Colab 核对运行时。');
      if (remote.assignments.length > 1) throw new Error('检测到多个实例，请先在 Colab 核对目标，已停止自动接管。');
      detail = remote.assignments[0];
      if (!detail) host.clearStaleBinding(params.db);
    }
    if (detail) {
      host.pushLog(`[开机任务 ${jobId}] 复用已分配的 ${detail.accelerator} 实例 (${detail.endpoint})`);
    } else {
      let assignErr: unknown = null;
      for (const gpu of gpuCandidates) {
        host.setBootStage('assign_gpu', `正在向 Google Colab 申请 ${gpu} 实例 (账号: ${chosenAlias})…`, { gpu, accountAlias: chosenAlias });
        host.pushLog(`正在向 Google Colab 直连申请 ${gpu} 实例 (账号: ${chosenAlias})…`);
        try {
          detail = await assignColabRuntime({
            accessToken, accelerator: gpu, apiMode: config.apiMode, quotaProject: config.quotaProject,
            httpClient: params.httpClient, signal, onProgress: (msg) => { host.pushLog(msg); host.setBootStage('assign_gpu', msg); },
          });
          break;
        } catch (err) {
          assignErr = err;
          const cls = classifyColabAcquireError(err);
          host.pushLog(`[开机任务 ${jobId}] ${gpu} 申请未成功：${cls.reasonLabel}`);
          if (!cls.allowCandidateFallback) throw err;
        }
      }
      if (!detail) throw assignErr ?? new Error('全部候选 GPU 均未分配成功。');
    }
    if (signal.aborted) throw new Error('用户已取消开机');

    const activeRuntime = host.attachRuntime(params.db, params.dataDir, params.httpClient, chosenAlias, detail);
    activeEndpoint = activeRuntime.endpoint;
    host.setBootStage('upload_scripts', `已连接 ${activeRuntime.accelerator} 实例 (${activeRuntime.endpoint})，正在推送引导脚本与配置…`, {
      endpoint: activeRuntime.endpoint, accelerator: activeRuntime.accelerator,
    });
    host.pushLog(`Colab ${activeRuntime.accelerator} 实例已在线 (endpoint=${activeRuntime.endpoint})`);

    const exec = host.getExecutor(params.httpClient, params.runtimeExecutor);
    await exec.ensureFreshProxy(activeRuntime, accessToken, includeOfficial);
    signal.throwIfAborted();
    const connection = { signal, onRetry: (message: string) => host.pushLog(message) };
    if (hasRclone) {
      host.pushLog('正在连接内核并写入 rclone.conf…');
      await exec.writeFile(activeRuntime, '/content/.secrets/rclone.conf', fs.readFileSync(rclonePath), 0o600, connection);
      signal.throwIfAborted();
      host.pushLog('已写入 rclone.conf。');
    } else {
      host.pushLog('未配置可选 rclone.conf，仅推送 bootstrap_gpu.sh（公开模型将直接从 HuggingFace 高速拉取）…');
    }
    host.pushLog('正在写入 bootstrap_gpu.sh…');
    const bootstrapLf = fs.readFileSync(bootstrapPath, 'utf8').replace(/\r\n/g, '\n');
    await exec.writeFile(activeRuntime, '/tmp/bootstrap_gpu.sh', Buffer.from(bootstrapLf, 'utf8'), 0o755, connection);
    if (signal.aborted) throw new Error('用户已取消开机');

    const { requiredModels, hfModelUrls } = collectRequiredModelsAndHfUrls(merged, targetModes);
    const { remote: rcloneRemote, engineRoot } = parseRcloneRemoteDir(config.rcloneRemoteDir);
    host.setBootStage('sync_models', `正在初始化 ComfyUI 环境（所选 ${targetModes.length} 个工作流，共需同步 ${requiredModels.length} 个权重文件）…`, {
      modelProgress: { current: 0, total: requiredModels.length, currentFile: '' },
    });
    host.pushLog(`正在执行 bootstrap_gpu.sh（所选工作流: ${targetModes.join(', ')}，共需同步 ${requiredModels.length} 个权重文件）…`);
    const result = await exec.runShell(activeRuntime, ['bash', '/tmp/bootstrap_gpu.sh'], {
      env: {
        RCLONE_REMOTE: rcloneRemote,
        DRIVE_ENGINE_ROOT: engineRoot,
        REQUIRED_MODELS: requiredModels.join(' '),
        KEEP_MODELS: requiredModels.join(' '),
        HF_MODEL_URLS_JSON: JSON.stringify(hfModelUrls),
        AUTO_CACHE_HF_TO_DRIVE: config.autoCacheHfToDrive ? '1' : '0',
      },
      timeoutMs: 1_200_000,
      signal,
      onOutput: (line) => {
        if (signal.aborted) return;
        host.pushLog(line);
        const parsed = parseBootstrapOutputLine(line, host.getBoot());
        if (parsed) host.setBootStage(parsed.stage, parsed.detail, parsed.modelProgress ? { modelProgress: parsed.modelProgress } : undefined);
      },
    });

    signal.throwIfAborted();
    if (result.exitCode !== 0) throw new Error(`预热脚本执行失败，退出码 ${result.exitCode}`);
    host.setBootStage('start_comfyui', '正在采集显卡 nvidia-smi、已落盘模型与 ComfyUI (:8188) 遥测…');
    const telemetry = await exec.probeTelemetry(activeRuntime, connection);
    signal.throwIfAborted();
    if (telemetry.endpoint !== activeRuntime.endpoint) throw new Error('探活实例与本次分配不一致，请刷新状态。');
    if (!telemetry.comfyuiReady) throw new Error('远端 ComfyUI (:8188) 探活未就绪，请检查实时运行日志排查启动报错。');

    const realWarmed = computeWarmedModesFromFiles(merged, telemetry.installedModels, targetModes);
    const missing = targetModes.filter(id => !realWarmed.includes(id));
    if (missing.length) throw new Error(`预热未完成，以下工作流缺少可验证的权重：${missing.join('、')}`);
    const nextCfg = saveColabSuiteConfig(params.db, params.dataDir, { activeAccountAlias: chosenAlias, selectedModes: targetModes });
    const split = splitColabModesByCatalog(merged, realWarmed);
    host.provisionChannels(params.db, params.masterKey, nextCfg, activeRuntime.proxy.url, params.dataDir, realWarmed);
    host.setTelemetryAndWarmed(telemetry, realWarmed);
    const readyText = `${activeRuntime.accelerator} 与 ComfyUI (:8188) 已就绪（已热 ${split.warmedImageModes.length} 图像 / ${split.warmedVideoModes.length} 视频模型）`;
    host.pushLog(`[开机任务 ${jobId}] ${readyText}`);
    host.setBootStage('ready', readyText, { active: false, error: null, suggestion: null });
  } catch (err) {
    if (host.getBootController() !== ctrl) throw err;
    const cls = classifyColabAcquireError(err);
    const cancelled = cls.kind === 'cancelled' || signal.aborted;
    let errMsg = err instanceof Error ? err.message : String(err);
    if (!cancelled && activeEndpoint && activeAccessToken && (err instanceof ColabRuntimeGoneError || /HTTP\s*404|原内核已不存在/.test(errMsg))) {
      try {
        const remote = await queryColabCcuAndAssignments(activeAccessToken, params.httpClient, { quotaProject: config.quotaProject, includeOfficialApi: includeOfficial });
        host.setCcu(remote.ccu);
        const stillExists = remote.assignments.some((a) => a.endpoint === activeEndpoint);
        if (!stillExists) {
          host.clearStaleBinding(params.db, activeEndpoint);
          errMsg = `云端 ${host.getBoot().gpu || targetGpu} 实例 (${activeEndpoint}) 在预热途中已被 Google Colab 回收释放（当前在线实例 ${remote.assignments.length} 台，未继续计费），可直接重新开机或使用安全排队。`;
        } else {
          errMsg = `云端 ${host.getBoot().gpu || targetGpu} 实例 (${activeEndpoint}) 代理已失联（HTTP 404），请先点击「关机释放」清理该异常实例后再重新申请。`;
        }
      } catch { /* 复查失败保留原始错误 */ }
    }
    host.pushLog(cancelled ? `[开机任务 ${jobId}] 开机预热已取消：${errMsg}` : `[开机任务 ${jobId}] 开机预热失败：${errMsg}`);
    host.setBootStage(cancelled ? 'cancelled' : 'failed', cancelled ? '已按用户指令取消本次开机' : errMsg, {
      active: false, error: cancelled ? null : errMsg, suggestion: cancelled ? null : (cls.safetyAdvice ?? buildBootErrorSuggestion(targetGpu, errMsg)),
    });
    throw err;
  } finally {
    if (host.getBootController() === ctrl) {
      host.setBootController(null);
      if (host.getBoot().endpoint) host.touchActivity(params.db, params.dataDir, params.httpClient);
    }
  }
}
