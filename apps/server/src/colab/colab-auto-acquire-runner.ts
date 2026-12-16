import crypto from 'node:crypto';
import type { SafeHttpClientPort } from '@cutdesk/providers';
import type { CutDeskDb } from '../db/client.js';
import { assignColabRuntime, queryColabCcuAndAssignments, type ColabRuntimeDetail } from './colab-client.js';
import { ACQUIRE_LABELS, formatLocalClock, makeIdleAcquire } from './colab-log.js';
import { AUTO_ACQUIRE_LIMITS, classifyColabAcquireError, computeSafeRetryDelayMs } from './colab-policy.js';
import type { ColabActiveRuntime, ColabRuntimeExecutor } from './colab-runtime-exec.js';
import type { ColabAutoAcquireState, ColabCcuSummary, ColabGpuTier, ColabSuiteConfig } from './colab-types.js';
import { getColabSuiteConfig, saveColabSuiteConfig } from './colab-vault.js';

export interface AutoAcquireParams {
  db: CutDeskDb;
  dataDir: string;
  masterKey: Buffer;
  httpClient: SafeHttpClientPort;
  gpuPriority?: ColabGpuTier[];
  intervalSec?: number;
  maxAttempts?: number;
  maxDurationMin?: number;
  autoWarmup?: boolean;
  keepAliveHold?: boolean;
  delayScaleMs?: number;
  runtimeExecutor?: ColabRuntimeExecutor;
}

export interface AutoAcquireHost {
  getState: () => ColabAutoAcquireState;
  setState: (next: ColabAutoAcquireState) => void;
  setController: (ctrl: AbortController | null) => void;
  setCcu: (ccu: ColabCcuSummary) => void;
  isBooting: () => boolean;
  pushLog: (msg: string) => void;
  fetchAccessToken: (dataDir: string, alias: string, httpClient: SafeHttpClientPort, signal?: AbortSignal) => Promise<string>;
  resolveCandidateAccounts: (config: ColabSuiteConfig, preferredAlias?: string) => string[];
  attachRuntime: (db: CutDeskDb, dataDir: string, httpClient: SafeHttpClientPort, alias: string, detail: ColabRuntimeDetail) => ColabActiveRuntime;
  provisionChannels: (db: CutDeskDb, masterKey: Buffer, dataDir: string, runtime: ColabActiveRuntime, config: ColabSuiteConfig, rawModes: readonly string[]) => void;
  runWarmup: (params: {
    db: CutDeskDb; dataDir: string; masterKey: Buffer; httpClient: SafeHttpClientPort;
    acquired: ColabActiveRuntime; selectedModes: string[]; accountAlias: string; runtimeExecutor?: ColabRuntimeExecutor;
  }) => Promise<void>;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('用户已取消自动申请')); return; }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    timer.unref();
    const onAbort = () => { clearTimeout(timer); reject(new Error('用户已取消自动申请')); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 启动保守抖动退避 GPU 安全自动排队（支持双通道复用、余额预检、卡间停顿与拿卡自动预热） */
export function launchColabAutoAcquire(host: AutoAcquireHost, params: AutoAcquireParams): ColabAutoAcquireState {
  if (host.getState().active) return host.getState();
  if (host.isBooting()) throw new Error('当前已有开机预热任务运行中，请先等待完成或取消开机。');

  const config = getColabSuiteConfig(params.db, params.dataDir);
  const gpuCandidates: ColabGpuTier[] = params.gpuPriority?.length ? params.gpuPriority : config.gpuPriority;
  const intervalSec = Math.min(AUTO_ACQUIRE_LIMITS.MAX_INTERVAL_SEC, Math.max(AUTO_ACQUIRE_LIMITS.MIN_INTERVAL_SEC, Math.round(params.intervalSec ?? config.autoAcquire.intervalSec)));
  const maxAttempts = Math.min(AUTO_ACQUIRE_LIMITS.MAX_ATTEMPTS, Math.max(AUTO_ACQUIRE_LIMITS.MIN_ATTEMPTS, Math.round(params.maxAttempts ?? config.autoAcquire.maxAttempts)));
  const maxDurationMin = Math.min(AUTO_ACQUIRE_LIMITS.MAX_DURATION_MIN, Math.max(AUTO_ACQUIRE_LIMITS.MIN_DURATION_MIN, Math.round(params.maxDurationMin ?? config.autoAcquire.maxDurationMin)));
  const autoWarmup = params.autoWarmup ?? config.autoAcquire.autoWarmup;
  const keepAliveHold = params.keepAliveHold ?? config.keepAliveHold;
  const delayScaleMs = params.delayScaleMs ?? 1000;
  const pacingMs = Math.round((AUTO_ACQUIRE_LIMITS.CANDIDATE_PACING_MS / 1000) * delayScaleMs);
  const initialAlias = host.resolveCandidateAccounts(config)[0]!;
  if (keepAliveHold !== config.keepAliveHold) saveColabSuiteConfig(params.db, params.dataDir, { keepAliveHold });
  const startedMs = Date.now();
  const deadlineMs = startedMs + maxDurationMin * 60_000;
  const jobId = `auto_${crypto.randomBytes(4).toString('hex')}`;
  const ctrl = new AbortController();
  const signal = ctrl.signal;
  host.setController(ctrl);

  const updatePhase = (phase: ColabAutoAcquireState['phase'], detail: string, extra?: Partial<ColabAutoAcquireState>) => {
    const prev = host.getState();
    if (prev.jobId !== jobId || signal.aborted) return;
    const nowMs = Date.now();
    host.setState({
      ...prev,
      ...extra,
      phase,
      phaseLabel: ACQUIRE_LABELS[phase],
      detail,
      updatedAt: new Date(nowMs).toISOString(),
      elapsedSec: Math.max(0, Math.round((nowMs - startedMs) / 1000)),
    });
  };

  host.setState({
    ...makeIdleAcquire(),
    jobId,
    active: true,
    phase: 'checking',
    phaseLabel: ACQUIRE_LABELS.checking,
    detail: `已启动安全自动申请（候选：${gpuCandidates.join(' → ')}，间隔 ${intervalSec}s，上限 ${maxAttempts} 轮 / ${maxDurationMin} 分钟）`,
    gpuCandidates,
    currentGpu: gpuCandidates[0] ?? 'A100',
    accountAlias: initialAlias,
    autoWarmup,
    keepAliveHold,
    maxAttempts,
    intervalSec,
    maxDurationMin,
    startedAt: new Date(startedMs).toISOString(),
    updatedAt: new Date(startedMs).toISOString(),
  });
  host.pushLog(`[安全自动申请 ${jobId}] 启动：目标=${gpuCandidates.join('→')}，间隔=${intervalSec}s(含±15%抖动)，上限=${maxAttempts}轮/${maxDurationMin}分钟，自动预热=${autoWarmup ? '开' : '关'}，保活锁定=${keepAliveHold ? '开' : '关'}`);

  const finalizeAcquired = async (alias: string, detail: ColabRuntimeDetail, reusedExisting: boolean, attempt: number) => {
    signal.throwIfAborted();
    const latestCfg = getColabSuiteConfig(params.db, params.dataDir);
    const attached = host.attachRuntime(params.db, params.dataDir, params.httpClient, alias, detail);
    host.pushLog(
      reusedExisting
        ? `[安全自动申请 ${jobId}] 检测到云端已有活跃 ${detail.accelerator} 实例 (${detail.endpoint})，直接接管复用（避免重复计费）`
        : `[安全自动申请 ${jobId}] 成功获取 ${detail.accelerator} 实例 (${detail.endpoint})！`,
    );
    updatePhase('acquired', reusedExisting ? `已检测到云端已有 ${detail.accelerator} 实例，直接复用` : `已成功获取 ${detail.accelerator} 实例（${detail.endpoint}）`, {
      attempt,
      acquiredGpu: detail.accelerator,
      acquiredEndpoint: detail.endpoint,
      reusedExisting,
      nextRetryAt: null,
      lastError: null,
      lastErrorKind: null,
    });
    if (autoWarmup) {
      updatePhase('warming', `已获取 ${detail.accelerator}，正在推送脚本、同步模型并启动 ComfyUI…`);
      host.pushLog(`[安全自动申请 ${jobId}] 开始自动衔接 ComfyUI 预热与模型同步…`);
      await host.runWarmup({
        db: params.db,
        dataDir: params.dataDir,
        masterKey: params.masterKey,
        httpClient: params.httpClient,
        acquired: attached,
        selectedModes: config.selectedModes,
        accountAlias: alias,
        runtimeExecutor: params.runtimeExecutor,
      });
    } else {
      host.provisionChannels(params.db, params.masterKey, params.dataDir, attached, latestCfg, []);
    }
    updatePhase('succeeded', `已${reusedExisting ? '复用' : '获取'} ${detail.accelerator}${autoWarmup ? ' 并完成 ComfyUI 预热就绪' : '（尚未预热，空闲时不发送心跳）'}`, {
      active: false,
      nextRetryAt: null,
    });
  };

  void (async () => {
    const currentAlias = initialAlias;
    let consecutiveRateLimits = 0;
    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (signal.aborted) throw new Error('用户已取消自动申请');
        if (Date.now() >= deadlineMs) {
          const reason = `已达到最长等待时间 ${maxDurationMin} 分钟，自动安全结束`;
          host.pushLog(`[安全自动申请 ${jobId}] ${reason}`);
          updatePhase('exhausted', reason, { active: false, nextRetryAt: null, stopReason: reason });
          return;
        }
        const latestCfg = getColabSuiteConfig(params.db, params.dataDir);
        const includeOfficialApi = latestCfg.apiMode !== 'legacy_tunnel';
        updatePhase('checking', `第 ${attempt}/${maxAttempts} 轮：检查云端已有实例与算力余额…`, { attempt, nextRetryAt: null, accountAlias: currentAlias });

        const accessToken = await host.fetchAccessToken(params.dataDir, currentAlias, params.httpClient, signal);
        const remote = await queryColabCcuAndAssignments(accessToken, params.httpClient, {
          quotaProject: latestCfg.quotaProject,
          includeOfficialApi,
          signal,
        });
        signal.throwIfAborted();
        host.setCcu(remote.ccu);
        host.pushLog(`[安全自动申请 第${attempt}/${maxAttempts}轮] 账号 ${currentAlias} 鉴权通过（余额 ${remote.ccu.currentBalance.toFixed(1)} CU），在线实例 ${remote.assignments.length} 台`);

        if (remote.ccu.assignmentsCount > remote.assignments.length) throw new Error('实例列表不完整，请先在 Colab 核对运行时。');
        if (remote.assignments.length > 1) throw new Error('检测到多个实例，请先在 Colab 核对目标，已停止自动接管。');
        if (remote.assignments.length > 0) {
          await finalizeAcquired(currentAlias, remote.assignments[0]!, true, attempt);
          return;
        }

        const wantsPaidGpu = gpuCandidates.some((g) => g !== 'CPU');
        if (wantsPaidGpu && Number.isFinite(remote.ccu.currentBalance) && remote.ccu.currentBalance <= 0 && remote.ccu.eligibleGpus.length === 0) {
          const reason = '当前账号剩余 CU 为 0 且无可用付费 GPU 权限，已安全中止自动申请';
          host.pushLog(`[安全自动申请熔断] ${reason}`);
          updatePhase('stopped_safety', reason, {
            active: false, nextRetryAt: null, lastError: reason, lastErrorKind: 'quota_or_cu_exhausted',
            stopReason: reason, safetyAdvice: '请检查当前账号配额和余额。',
          });
          return;
        }

        let acquiredDetail: ColabRuntimeDetail | null = null;
        let roundBackoff = 1;
        let lastRoundErr = '';
        let lastCls: ReturnType<typeof classifyColabAcquireError> | null = null;

        for (let gi = 0; gi < gpuCandidates.length; gi += 1) {
          if (signal.aborted) throw new Error('用户已取消自动申请');
          if (Date.now() >= deadlineMs) break;
          const gpu = gpuCandidates[gi]!;
          updatePhase('requesting', `第 ${attempt}/${maxAttempts} 轮：正在向 Colab 申请 ${gpu}（账号 ${currentAlias}）…`, { currentGpu: gpu });
          try {
            acquiredDetail = await assignColabRuntime({
              accessToken,
              accelerator: gpu,
              apiMode: latestCfg.apiMode,
              quotaProject: latestCfg.quotaProject,
              httpClient: params.httpClient,
              retryDelayMs: delayScaleMs === 1000 ? 4_000 : Math.max(1, Math.round(delayScaleMs)),
              signal,
              onProgress: (msg) => {
                host.pushLog(`[自动申请] ${msg}`);
                updatePhase('requesting', `第 ${attempt}/${maxAttempts} 轮 (${gpu})：${msg}`, { currentGpu: gpu });
              },
            });
            consecutiveRateLimits = 0;
            break;
          } catch (err) {
            if (signal.aborted) throw err;
            const cls = classifyColabAcquireError(err, { hasExistingAssignments: remote.assignments.length > 0 });
            lastRoundErr = err instanceof Error ? err.message : String(err);
            lastCls = cls;
            roundBackoff = Math.max(roundBackoff, cls.backoffMultiplier);
            host.pushLog(`[安全自动申请 第${attempt}轮 ${gpu}] ${cls.reasonLabel} (${lastRoundErr.slice(0, 140)})`);

            if (!cls.retryable) {
              updatePhase('stopped_safety', cls.reasonLabel, {
                active: false, nextRetryAt: null, lastError: lastRoundErr, lastErrorKind: cls.kind,
                stopReason: cls.reasonLabel, safetyAdvice: cls.safetyAdvice,
              });
              return;
            }
            if (cls.kind === 'rate_limited') {
              consecutiveRateLimits += 1;
              if (consecutiveRateLimits >= AUTO_ACQUIRE_LIMITS.MAX_CONSECUTIVE_RATE_LIMITS) {
                const reason = `连续收到 ${consecutiveRateLimits} 次 Google 接口限流（HTTP 429），已自动触发安全熔断以保护账号`;
                host.pushLog(`[安全自动申请熔断] ${reason}`);
                updatePhase('stopped_safety', reason, {
                  active: false, nextRetryAt: null, consecutiveRateLimits, lastError: lastRoundErr,
                  lastErrorKind: 'rate_limited', stopReason: reason, safetyAdvice: '请暂停 15–30 分钟后再试，避免高频触发 Google 频控。',
                });
                return;
              }
              updatePhase('waiting', `触发第 ${consecutiveRateLimits}/${AUTO_ACQUIRE_LIMITS.MAX_CONSECUTIVE_RATE_LIMITS} 次 429 限流，停止本轮备用卡尝试并拉长退避`, { consecutiveRateLimits, lastError: lastRoundErr, lastErrorKind: 'rate_limited' });
              break;
            }
            if (!cls.allowCandidateFallback) break;
            if (gi < gpuCandidates.length - 1) {
              const nextGpu = gpuCandidates[gi + 1]!;
              host.pushLog(`[安全自动申请 第${attempt}轮] ${gpu} 暂无空闲库存，安全停顿后尝试备用卡 ${nextGpu}…`);
              updatePhase('waiting', `${gpu} 暂无库存，安全停顿后尝试备用卡 ${nextGpu}…`, { lastError: lastRoundErr, lastErrorKind: cls.kind });
              await sleepAbortable(pacingMs, signal);
            }
          }
        }

        if (acquiredDetail) {
          await finalizeAcquired(currentAlias, acquiredDetail, false, attempt);
          return;
        }

        if (attempt >= maxAttempts) {
          const reason = `已完成预设 ${maxAttempts} 轮安全检测，未确认取得目标实例，请刷新核对`;
          host.pushLog(`[安全自动申请 ${jobId}] ${reason}`);
          updatePhase('exhausted', reason, { active: false, nextRetryAt: null, lastError: lastRoundErr || null, lastErrorKind: lastCls?.kind ?? null, stopReason: reason });
          return;
        }

        const delayMs = computeSafeRetryDelayMs({ baseIntervalSec: intervalSec, backoffMultiplier: roundBackoff, consecutiveRateLimits, delayScaleMs });
        if (Date.now() + delayMs > deadlineMs) {
          const reason = `剩余等待时间不足一轮安全间隔（上限 ${maxDurationMin} 分钟），已自动停止`;
          host.pushLog(`[安全自动申请 ${jobId}] ${reason}`);
          updatePhase('exhausted', reason, { active: false, nextRetryAt: null, lastError: lastRoundErr || null, lastErrorKind: lastCls?.kind ?? null, stopReason: reason });
          return;
        }

        const delaySec = Math.max(1, Math.round(delayMs / Math.max(1, delayScaleMs)));
        const nextAt = new Date(Date.now() + delayMs);
        const waitDetail = `第 ${attempt}/${maxAttempts} 轮暂未分配到卡（${lastCls?.reasonLabel ?? '库存紧张'}），将在 ${delaySec}s 后（${formatLocalClock(nextAt)}）安全重试`;
        host.pushLog(`[安全自动申请 ${jobId}] ${waitDetail}`);
        updatePhase('waiting', waitDetail, {
          nextRetryAt: nextAt.toISOString(),
          lastError: lastRoundErr || null,
          lastErrorKind: lastCls?.kind ?? null,
          consecutiveRateLimits,
          safetyAdvice: lastCls?.safetyAdvice ?? null,
        });
        await sleepAbortable(delayMs, signal);
      }
    } catch (err) {
      const cls = classifyColabAcquireError(err);
      const state = host.getState();
      if (state.jobId !== jobId || !state.active) return;
      const isCancel = cls.kind === 'cancelled' || signal.aborted;
      const msg = err instanceof Error ? err.message : String(err);
      if (isCancel) {
        if (host.getState().phase !== 'cancelled') host.pushLog(`[安全自动申请 ${jobId}] 已手动停止：${msg}`);
        updatePhase('cancelled', '已按指令停止安全自动申请（未再发起新请求）', { active: false, nextRetryAt: null, stopReason: '用户手动停止' });
      } else if (state.acquiredEndpoint) {
        const reason = `已取得 ${state.acquiredGpu}，但预热未完成，实例可能继续计费`;
        host.pushLog(`[安全自动申请 ${jobId}] ${reason}`);
        updatePhase('acquired', reason, { active: false, nextRetryAt: null, lastError: msg, phaseLabel: '已取得实例 · 预热失败' });
      } else {
        host.pushLog(`[安全自动申请 ${jobId}] 异常中止：${msg}`);
        updatePhase('stopped_safety', cls.reasonLabel, { active: false, nextRetryAt: null, lastError: msg, lastErrorKind: cls.kind, stopReason: cls.reasonLabel, safetyAdvice: cls.safetyAdvice });
      }
    } finally {
      if (host.getState().jobId === jobId) host.setController(null);
    }
  })();

  return host.getState();
}
