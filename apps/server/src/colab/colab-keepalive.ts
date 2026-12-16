import type { SafeHttpClientPort } from '@cutdesk/providers';
import type { CutDeskDb } from '../db/client.js';
import { keepAliveColabRuntime } from './colab-client.js';
import {
  COMPLIANT_KEEPALIVE_LIMITS,
  KEEPALIVE_STATE_LABELS,
  classifyKeepAliveError,
  computeCompliantKeepAliveDelayMs,
  evaluateCompliantKeepAlive,
  makeInactiveKeepAliveSnapshot,
} from './colab-policy.js';
import type { ColabActiveRuntime, ColabRuntimeExecutor } from './colab-runtime-exec.js';
import type { ColabKeepAliveSnapshot } from './colab-types.js';
import { getColabSuiteConfig, saveColabSuiteConfig } from './colab-vault.js';

export interface KeepAliveControllerDeps {
  getBinding: () => ColabActiveRuntime | null;
  clearStaleBinding: (endpoint: string) => void;
  isBooting: () => boolean;
  pushLog: (msg: string) => void;
  fetchAccessToken: (dataDir: string, alias: string, httpClient: SafeHttpClientPort) => Promise<string>;
  getExecutor: (httpClient: SafeHttpClientPort) => ColabRuntimeExecutor;
  onIdleAutoStop: (db: CutDeskDb, dataDir: string, httpClient: SafeHttpClientPort) => Promise<void>;
}

/** 合规保活与闲置自动释放控制器（5~6.5 分钟随机抖动心跳 + 临期代理续期 + 安全熔断） */
export class ColabKeepAliveController {
  private keepAliveTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private lastActivityAtMs = 0;
  private snapshot: ColabKeepAliveSnapshot = makeInactiveKeepAliveSnapshot();

  constructor(private readonly deps: KeepAliveControllerDeps) {}

  clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  clearKeepAliveTimer(resetSnapshot: boolean): void {
    if (this.keepAliveTimer) {
      clearTimeout(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
    if (resetSnapshot) {
      this.snapshot = makeInactiveKeepAliveSnapshot(this.snapshot.manualHold);
    }
  }

  clearAll(resetSnapshot = true): void {
    this.clearIdleTimer();
    this.clearKeepAliveTimer(resetSnapshot);
    if (resetSnapshot) this.lastActivityAtMs = 0;
  }

  getSnapshot(manualHold: boolean): ColabKeepAliveSnapshot {
    return { ...this.snapshot, manualHold };
  }

  /** 执行一次官方会话保活 + 临期（< 10 分钟）代理 Token 续期 */
  async sendBeat(db: CutDeskDb, dataDir: string, httpClient: SafeHttpClientPort, runtime: ColabActiveRuntime): Promise<void> {
    const accessToken = await this.deps.fetchAccessToken(dataDir, runtime.accountAlias, httpClient);
    await keepAliveColabRuntime({ accessToken, endpoint: runtime.endpoint, httpClient });
    if (runtime.proxy.expiresAtMs - Date.now() < 10 * 60_000) {
      const cfg = getColabSuiteConfig(db, dataDir);
      const includeOfficial = cfg.apiMode !== 'legacy_tunnel';
      try {
        await this.deps.getExecutor(httpClient).ensureFreshProxy(runtime, accessToken, includeOfficial);
      } catch (err) {
        this.deps.pushLog(`[合规保活] 代理续期提醒：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /** 记录一次真实算力活动并刷新闲置自动释放定时器 */
  touchActivity(db: CutDeskDb, dataDir: string, httpClient: SafeHttpClientPort): void {
    this.lastActivityAtMs = Date.now();
    this.clearIdleTimer();
    const cfg = getColabSuiteConfig(db, dataDir);
    const active = this.deps.getBinding();
    if (active && !this.keepAliveTimer && this.snapshot.state === 'paused_idle') {
      this.startLoop(db, dataDir, httpClient, active);
    }
    if (cfg.keepAliveHold || !active || cfg.idleShutdownMinutes <= 0) return;

    const minutes = cfg.idleShutdownMinutes;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      const latest = getColabSuiteConfig(db, dataDir);
      if (latest.keepAliveHold || !this.deps.getBinding()) return;
      if (this.deps.isBooting()) {
        this.touchActivity(db, dataDir, httpClient);
        return;
      }
      this.deps.pushLog(`[合规保活] 闲置超过 ${minutes} 分钟，自动释放 Colab GPU 节省算力单元。`);
      void this.deps.onIdleAutoStop(db, dataDir, httpClient).catch((err: unknown) => {
        this.deps.pushLog(`[合规保活] 自动停机失败：${err instanceof Error ? err.message : String(err)}`);
      });
    }, minutes * 60_000);
    this.idleTimer.unref();
  }

  /** 启动合规随机抖动保活循环（遇 404/410/401/403/429 或连续 3 次失败立即熔断；预热起步可立即认领心跳） */
  startLoop(
    db: CutDeskDb,
    dataDir: string,
    httpClient: SafeHttpClientPort,
    runtime: ColabActiveRuntime,
    opts?: { sendImmediateBeat?: boolean },
  ): void {
    this.clearKeepAliveTimer(false);
    let immediatePending = Boolean(opts?.sendImmediateBeat);
    const scheduleNext = () => {
      const current = this.deps.getBinding();
      if (!current || current.endpoint !== runtime.endpoint) {
        this.clearKeepAliveTimer(true);
        return;
      }
      const cfg = getColabSuiteConfig(db, dataDir);
      const isBooting = this.deps.isBooting();
      const evalRes = evaluateCompliantKeepAlive({
        hasActiveRuntime: true,
        manualHold: cfg.keepAliveHold,
        isBooting,
        lastActivityAtMs: this.lastActivityAtMs,
        idleShutdownMinutes: cfg.idleShutdownMinutes,
      });
      if (!evalRes.allowPing) {
        this.snapshot = {
          ...this.snapshot,
          state: evalRes.state,
          label: KEEPALIVE_STATE_LABELS[evalRes.state],
          manualHold: cfg.keepAliveHold,
          nextPingAt: null,
          idleGraceCapMin: evalRes.graceMinutes,
          lastReason: evalRes.reason,
        };
        this.deps.pushLog(`[合规保活] ${evalRes.reason}`);
        this.clearKeepAliveTimer(false);
        return;
      }
      const delayMs = immediatePending ? 500 : computeCompliantKeepAliveDelayMs(Math.random, isBooting);
      immediatePending = false;
      this.snapshot = {
        ...this.snapshot,
        state: evalRes.state,
        label: KEEPALIVE_STATE_LABELS[evalRes.state],
        manualHold: cfg.keepAliveHold,
        holdStartedAt: cfg.keepAliveHold ? (this.snapshot.holdStartedAt ?? new Date().toISOString()) : null,
        nextPingAt: new Date(Date.now() + delayMs).toISOString(),
        idleGraceCapMin: evalRes.graceMinutes,
        lastReason: evalRes.reason,
      };
      this.keepAliveTimer = setTimeout(async () => {
        this.keepAliveTimer = null;
        const live = this.deps.getBinding();
        if (!live || live.endpoint !== runtime.endpoint) {
          this.clearKeepAliveTimer(true);
          return;
        }
        const curCfg = getColabSuiteConfig(db, dataDir);
        const decision = evaluateCompliantKeepAlive({
          hasActiveRuntime: true,
          manualHold: curCfg.keepAliveHold,
          isBooting: this.deps.isBooting(),
          lastActivityAtMs: this.lastActivityAtMs,
          idleShutdownMinutes: curCfg.idleShutdownMinutes,
        });
        if (!decision.allowPing) {
          this.snapshot = { ...this.snapshot, state: decision.state, label: KEEPALIVE_STATE_LABELS[decision.state], manualHold: curCfg.keepAliveHold, nextPingAt: null, idleGraceCapMin: decision.graceMinutes, lastReason: decision.reason };
          this.deps.pushLog(`[合规保活] ${decision.reason}`);
          return;
        }
        try {
          await this.sendBeat(db, dataDir, httpClient, live);
          if (this.deps.getBinding() !== live || this.keepAliveTimer) return;
          this.snapshot = {
            ...this.snapshot,
            state: decision.state,
            label: KEEPALIVE_STATE_LABELS[decision.state],
            manualHold: curCfg.keepAliveHold,
            holdStartedAt: curCfg.keepAliveHold ? (this.snapshot.holdStartedAt ?? new Date().toISOString()) : null,
            pingCount: this.snapshot.pingCount + 1,
            lastPingAt: new Date().toISOString(),
            consecutiveFailures: 0,
            idleGraceCapMin: decision.graceMinutes,
            lastReason: decision.reason,
          };
          scheduleNext();
        } catch (err) {
          if (this.deps.getBinding() !== live || this.keepAliveTimer) return;
          const cls = classifyKeepAliveError(err);
          const fails = this.snapshot.consecutiveFailures + 1;
          if (cls.clearStaleRuntime) {
            this.deps.clearStaleBinding(runtime.endpoint);
            this.clearIdleTimer();
            if (curCfg.keepAliveHold) saveColabSuiteConfig(db, dataDir, { keepAliveHold: false });
          }
          if (cls.stopImmediately || fails >= COMPLIANT_KEEPALIVE_LIMITS.MAX_CONSECUTIVE_FAILURES) {
            const finalState = cls.clearStaleRuntime ? 'inactive' : 'stopped_safety';
            this.snapshot = {
              ...this.snapshot,
              state: finalState,
              label: KEEPALIVE_STATE_LABELS[finalState],
              manualHold: cls.clearStaleRuntime ? false : curCfg.keepAliveHold,
              holdStartedAt: cls.clearStaleRuntime ? null : this.snapshot.holdStartedAt,
              nextPingAt: null,
              consecutiveFailures: fails,
              lastReason: cls.stopImmediately ? cls.reason : `保活心跳连续失败 ${fails} 次，已自动熔断停止：${cls.reason}`,
            };
            this.deps.pushLog(`[合规保活熔断] ${this.snapshot.lastReason}`);
            return;
          }
          this.snapshot = { ...this.snapshot, consecutiveFailures: fails, lastReason: `保活心跳瞬时警告 (${fails}/${COMPLIANT_KEEPALIVE_LIMITS.MAX_CONSECUTIVE_FAILURES})：${cls.reason}` };
          this.deps.pushLog(`[合规保活警告] ${this.snapshot.lastReason}`);
          scheduleNext();
        }
      }, delayMs);
      this.keepAliveTimer.unref();
    };
    scheduleNext();
  }
}
