import type { ColabAutoAcquireState, ColabBootProgress, ColabBootStage } from './colab-types.js';

const MAX_COLAB_LOGS = 200;

export const BOOT_STAGES: Record<ColabBootStage, { index: number; label: string }> = {
  idle: { index: 0, label: '未开机' },
  auth_check: { index: 1, label: '校验 OAuth 凭据' },
  assign_gpu: { index: 2, label: '申请或接管 Colab GPU' },
  upload_scripts: { index: 3, label: '推送引导脚本与配置' },
  init_runtime: { index: 3, label: '推送引导脚本与配置' },
  sync_models: { index: 4, label: '同步模型权重与 LoRA' },
  start_comfyui: { index: 5, label: '启动 ComfyUI 并探活' },
  ready: { index: 5, label: 'GPU 与 ComfyUI 已就绪' },
  failed: { index: 0, label: '开机预热失败' },
  cancelled: { index: 0, label: '已取消开机' },
};

export const ACQUIRE_LABELS: Record<ColabAutoAcquireState['phase'], string> = {
  idle: '未开启自动申请',
  checking: '检测已有实例与配额',
  requesting: '正在安全申请 GPU',
  waiting: '安全等待下轮检测',
  acquired: '已成功获取 GPU 实例',
  warming: '已获取实例 · 正在预热 ComfyUI',
  succeeded: '自动申请并就绪完成',
  stopped_safety: '已触发安全熔断中止',
  exhausted: '已达预设上限，安全结束',
  cancelled: '已手动停止自动申请',
};

export const makeIdleBoot = (): ColabBootProgress => ({
  jobId: null, active: false, stage: 'idle', stageIndex: 0, stageTotal: 5, stageLabel: BOOT_STAGES.idle.label,
  detail: '', gpu: '', selectedModes: [], accountAlias: '', endpoint: null, accelerator: null,
  startedAt: null, updatedAt: null, elapsedSec: 0, modelProgress: null, error: null, suggestion: null,
});

export const makeIdleAcquire = (): ColabAutoAcquireState => ({
  jobId: null, active: false, phase: 'idle', phaseLabel: ACQUIRE_LABELS.idle, detail: '',
  gpuCandidates: [], currentGpu: '', accountAlias: '', autoWarmup: true, keepAliveHold: false,
  attempt: 0, maxAttempts: 20, intervalSec: 45, maxDurationMin: 30,
  consecutiveRateLimits: 0, startedAt: null, updatedAt: null, nextRetryAt: null, elapsedSec: 0,
  acquiredGpu: null, acquiredEndpoint: null, reusedExisting: false, lastError: null, lastErrorKind: null,
  stopReason: null, safetyAdvice: null,
});

/** 格式化为紧凑易读的本地时钟戳 HH:mm:ss */
export function formatLocalClock(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** Colab 内存环形运行日志缓冲区（上限 200 条，完整留痕开机、热身与多轮安全排队） */
export class ColabLogBuffer {
  private readonly lines: string[] = [];

  push(message: string): void {
    const clean = message.trim();
    if (!clean) return;
    this.lines.push(`[${formatLocalClock()}] ${clean}`);
    if (this.lines.length > MAX_COLAB_LOGS) {
      this.lines.splice(0, this.lines.length - MAX_COLAB_LOGS);
    }
  }

  snapshot(): string[] {
    return [...this.lines];
  }

  clear(): void {
    this.lines.length = 0;
  }
}
