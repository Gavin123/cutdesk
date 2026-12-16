import { ColabHttpError } from './colab-client.js';
import type {
  ColabBootProgress,
  ColabBootStage,
  ColabKeepAliveSnapshot,
  ColabKeepAliveState,
  ColabModelCatalogItem,
} from './colab-types.js';

export type ColabAcquireErrorKind =
  | 'no_capacity'
  | 'rate_limited'
  | 'transient_gateway'
  | 'auth_error'
  | 'captcha_or_policy'
  | 'quota_or_cu_exhausted'
  | 'invalid_spec'
  | 'cancelled'
  | 'unknown';

export interface ColabAcquireErrorClassification {
  kind: ColabAcquireErrorKind;
  retryable: boolean;
  allowCandidateFallback: boolean;
  backoffMultiplier: number;
  reasonLabel: string;
  safetyAdvice: string | null;
}

export const AUTO_ACQUIRE_LIMITS = {
  MIN_INTERVAL_SEC: 20,
  DEFAULT_INTERVAL_SEC: 45,
  MAX_INTERVAL_SEC: 300,
  MIN_ATTEMPTS: 1,
  DEFAULT_ATTEMPTS: 20,
  MAX_ATTEMPTS: 60,
  MIN_DURATION_MIN: 2,
  DEFAULT_DURATION_MIN: 30,
  MAX_DURATION_MIN: 120,
  MAX_CONSECUTIVE_RATE_LIMITS: 3,
  MAX_BACKOFF_SEC: 300,
  CANDIDATE_PACING_MS: 4_500,
  JITTER_RATIO: 0.15,
} as const;

export const COMPLIANT_KEEPALIVE_LIMITS = {
  MIN_INTERVAL_MS: 300_000,
  MAX_INTERVAL_MS: 390_000,
  BOOT_MIN_INTERVAL_MS: 120_000,
  BOOT_MAX_INTERVAL_MS: 165_000,
  MAX_IDLE_KEEPALIVE_MIN: 30,
  MAX_CONSECUTIVE_FAILURES: 3,
} as const;

export const KEEPALIVE_STATE_LABELS: Record<ColabKeepAliveState, string> = {
  inactive: '未运行（无活跃实例）',
  manual_hold: '已暂停闲置关机',
  active_workload: '任务负载保活中',
  grace_window: '空闲 · 心跳已暂停',
  paused_idle: '已达闲置上限，暂停保活',
  stopped_safety: '保活已安全熔断停止',
};

/** 创建初始未运行的合规保活快照 */
export function makeInactiveKeepAliveSnapshot(manualHold = false): ColabKeepAliveSnapshot {
  return {
    state: 'inactive',
    label: KEEPALIVE_STATE_LABELS.inactive,
    manualHold,
    holdStartedAt: null,
    pingCount: 0,
    lastPingAt: null,
    nextPingAt: null,
    consecutiveFailures: 0,
    idleGraceCapMin: COMPLIANT_KEEPALIVE_LIMITS.MAX_IDLE_KEEPALIVE_MIN,
    lastReason: '当前无在线 GPU 实例',
  };
}

/** 严格分类 Colab 申请错误：区分瞬时库存不足与须立即熔断的鉴权/风控/配额错误 */
export function classifyColabAcquireError(
  err: unknown,
  context: { hasExistingAssignments?: boolean } = {},
): ColabAcquireErrorClassification {
  const status = err instanceof ColabHttpError ? err.status : undefined;
  const rawBody = err instanceof ColabHttpError ? err.responseBody : '';
  const msg = err instanceof Error ? err.message : String(err);
  const hay = `${msg}\n${rawBody}`;

  if (/用户已取消|已取消|AbortError/i.test(msg)) {
    return { kind: 'cancelled', retryable: false, allowCandidateFallback: false, backoffMultiplier: 1, reasonLabel: '用户已取消自动申请', safetyAdvice: null };
  }
  if (/captcha|recaptcha|verify\s+you\s+are\s+human|turnstile|denylisted|outcome_denylisted|suspended|abuse|terms\s+of\s+service|FAILED_PRECONDITION|服务条款|封禁|禁用/i.test(hay)) {
    return {
      kind: 'captcha_or_policy',
      retryable: false,
      allowCandidateFallback: false,
      backoffMultiplier: 1,
      reasonLabel: '检测到人机校验 / 服务条款限制 / 账号风控策略，已安全中止',
      safetyAdvice: '请手动打开 Colab 网页端确认账号状态、同意服务条款或完成人机校验后再使用，CutDesk 绝不绕过任何风控校验。',
    };
  }
  if (status === 401 || status === 403 || /invalid_grant|UNAUTHENTICATED|PERMISSION_DENIED|OAuth\s*刷新失败|缺少\s*OAuth|token\.json|SERVICE_DISABLED|未启用/i.test(hay)) {
    return {
      kind: 'auth_error',
      retryable: false,
      allowCandidateFallback: false,
      backoffMultiplier: 1,
      reasonLabel: '账号 OAuth 凭据失效或权限受限，已安全中止',
      safetyAdvice: '请重新执行 OAuth 登录或导入有效配置包 / token.json，或检查官方 Colab API 是否已在 GCP 项目启用。',
    };
  }
  if (status === 400 || /HTTP\s*400|INVALID_ARGUMENT|缺少\s*rclone\.conf|缺少云端引导脚本|暂不支持此\s*GPU\s*档位|拒绝硬件规格/i.test(hay)) {
    return {
      kind: 'invalid_spec',
      retryable: false,
      allowCandidateFallback: false,
      backoffMultiplier: 1,
      reasonLabel: '配置或 GPU 规格校验未通过，已安全中止',
      safetyAdvice: '请核对所选 GPU 档位是否为当前账号支持规格。',
    };
  }
  if (
    /insufficient\s+compute\s+units|OUTCOME_QUOTA_EXCEEDED|OUTCOME_QUOTA_DENIED_REQUESTED_VARIANTS|剩余\s*CU\s*为\s*0|算力单元不足|CU\s*=\s*0|余额不足/i.test(hay) ||
    (status === 412 && context.hasExistingAssignments)
  ) {
    return {
      kind: 'quota_or_cu_exhausted',
      retryable: false,
      allowCandidateFallback: false,
      backoffMultiplier: 1,
      reasonLabel: context.hasExistingAssignments ? '当前账号已有在线实例导致并发上限（HTTP 412），已安全中止' : '账号算力配额（CU）已耗尽，已安全中止',
      safetyAdvice: context.hasExistingAssignments ? '请先释放已有云端实例，或点击刷新接管正在运行的实例。' : '请检查当前账号配额和余额。',
    };
  }
  if (status === 429 || /HTTP\s*429|too\s+many\s+requests|rate\s*limit/i.test(hay)) {
    return {
      kind: 'rate_limited',
      retryable: true,
      allowCandidateFallback: false,
      backoffMultiplier: 2,
      reasonLabel: '收到 Google 接口限流（HTTP 429），已自动拉长等待退避',
      safetyAdvice: '为保护账号安全，软件已自动加倍退避；若连续 3 次限流将自动熔断停止。',
    };
  }
  if (/NO_RUNTIMES|暂无空闲库存|无空闲库存|capacity\s+exhausted/i.test(hay)) {
    return {
      kind: 'no_capacity',
      retryable: true,
      allowCandidateFallback: true,
      backoffMultiplier: 1,
      reasonLabel: '目标显卡当前机房暂无空闲库存',
      safetyAdvice: null,
    };
  }
  if (status === 502 || status === 503 || status === 504 || /HTTP\s*50[234]|DEADLINE_EXCEEDED|TimeoutError|ETIMEDOUT|ECONNRESET|EAI_AGAIN|fetch\s+failed|网关超时|超时/i.test(hay)) {
    return {
      kind: 'transient_gateway',
      retryable: true,
      allowCandidateFallback: false,
      backoffMultiplier: 1.5,
      reasonLabel: '网关异常，分配结果未确认，需先复查实例',
      safetyAdvice: null,
    };
  }
  return {
    kind: 'unknown',
    retryable: false,
    allowCandidateFallback: false,
    backoffMultiplier: 1,
    reasonLabel: '遇到未预期的响应异常，按安全策略自动停止',
    safetyAdvice: '请查看下方实时运行日志中的完整错误信息后再决定是否重试。',
  };
}

/** 计算下一次安全重试延迟（毫秒，带退避倍率、连续限流放大与 ±15% 随机抖动） */
export function computeSafeRetryDelayMs(params: {
  baseIntervalSec: number;
  backoffMultiplier: number;
  consecutiveRateLimits?: number;
  delayScaleMs?: number;
  randomFn?: () => number;
}): number {
  const unitMs = params.delayScaleMs ?? 1000;
  const baseSec = Math.max(AUTO_ACQUIRE_LIMITS.MIN_INTERVAL_SEC, Math.round(params.baseIntervalSec));
  const rlFactor = params.consecutiveRateLimits && params.consecutiveRateLimits > 0
    ? Math.pow(2, Math.min(3, params.consecutiveRateLimits - 1))
    : 1;
  const scaledSec = Math.min(AUTO_ACQUIRE_LIMITS.MAX_BACKOFF_SEC, Math.max(AUTO_ACQUIRE_LIMITS.MIN_INTERVAL_SEC, baseSec * Math.max(1, params.backoffMultiplier) * rlFactor));
  const rand = Math.min(1, Math.max(0, params.randomFn ? params.randomFn() : Math.random()));
  const jitter = 1 + (rand * 2 - 1) * AUTO_ACQUIRE_LIMITS.JITTER_RATIO;
  const finalSec = Math.min(AUTO_ACQUIRE_LIMITS.MAX_BACKOFF_SEC, Math.max(AUTO_ACQUIRE_LIMITS.MIN_INTERVAL_SEC, Math.round(scaledSec * jitter)));
  return finalSec * unitMs;
}

/** 计算合规保活下一次抖动等待时间（预热负载期 2.0 ~ 2.75 分钟；常规负载 5.0 ~ 6.5 分钟） */
export function computeCompliantKeepAliveDelayMs(randomFn: () => number = Math.random, isBooting = false): number {
  const rand = Math.min(1, Math.max(0, randomFn()));
  const minMs = isBooting ? COMPLIANT_KEEPALIVE_LIMITS.BOOT_MIN_INTERVAL_MS : COMPLIANT_KEEPALIVE_LIMITS.MIN_INTERVAL_MS;
  const maxMs = isBooting ? COMPLIANT_KEEPALIVE_LIMITS.BOOT_MAX_INTERVAL_MS : COMPLIANT_KEEPALIVE_LIMITS.MAX_INTERVAL_MS;
  return Math.round(minMs + rand * (maxMs - minMs));
}

/** 评估当前是否允许发送合规官方会话保活心跳 */
export function evaluateCompliantKeepAlive(input: {
  hasActiveRuntime: boolean;
  manualHold: boolean;
  isBooting: boolean;
  lastActivityAtMs: number;
  idleShutdownMinutes: number;
  nowMs?: number;
}): { allowPing: boolean; state: ColabKeepAliveState; reason: string; graceMinutes: number } {
  if (!input.hasActiveRuntime) return { allowPing: false, state: 'inactive', reason: '当前无活跃 GPU 实例', graceMinutes: 0 };
  const effectiveGraceMin = input.idleShutdownMinutes > 0
    ? Math.min(COMPLIANT_KEEPALIVE_LIMITS.MAX_IDLE_KEEPALIVE_MIN, Math.round(input.idleShutdownMinutes))
    : COMPLIANT_KEEPALIVE_LIMITS.MAX_IDLE_KEEPALIVE_MIN;

  if (input.isBooting) {
    return { allowPing: true, state: 'active_workload', reason: '正在执行预热任务', graceMinutes: effectiveGraceMin };
  }
  if (input.manualHold) {
    return { allowPing: false, state: 'manual_hold', reason: '已暂停本地闲置关机，空闲时不主动发送心跳，平台仍可能回收实例', graceMinutes: 0 };
  }
  const nowMs = input.nowMs ?? Date.now();
  const lastAct = input.lastActivityAtMs > 0 ? input.lastActivityAtMs : nowMs;
  const idleElapsedMs = Math.max(0, nowMs - lastAct);
  const graceMs = effectiveGraceMin * 60_000;
  if (idleElapsedMs < graceMs) {
    const remainMin = Math.max(1, Math.ceil((graceMs - idleElapsedMs) / 60_000));
    return { allowPing: false, state: 'grace_window', reason: `任务结束，空闲时不发送心跳（观察期剩余约 ${remainMin} 分钟）`, graceMinutes: effectiveGraceMin };
  }
  return { allowPing: false, state: 'paused_idle', reason: `已连续闲置超 ${effectiveGraceMin} 分钟且无真实负载，已按合规策略自动停止保活心跳`, graceMinutes: effectiveGraceMin };
}

/** 分类保活心跳错误：决定是否立即熔断或清理失效句柄 */
export function classifyKeepAliveError(err: unknown): { stopImmediately: boolean; clearStaleRuntime: boolean; reason: string } {
  const status = err instanceof ColabHttpError ? err.status : undefined;
  const hay = `${err instanceof Error ? err.message : String(err)}\n${err instanceof ColabHttpError ? err.responseBody : ''}`;
  if (status === 404 || status === 410 || /HTTP\s*(?:404|410)|not\s+found|already\s+terminated|runtime.*gone/i.test(hay)) {
    return { stopImmediately: true, clearStaleRuntime: true, reason: '云端实例已释放或不存在（HTTP 404/410），已停止保活并清理本地句柄' };
  }
  if (status === 401 || status === 403 || status === 429 || /HTTP\s*(?:401|403|429)|rate\s*limit|captcha|denylisted|suspended|invalid_grant|UNAUTHENTICATED|PERMISSION_DENIED/i.test(hay)) {
    return { stopImmediately: true, clearStaleRuntime: false, reason: `保活收到安全/限流响应 (${status ?? 'policy'})，已立即停止保活心跳以保护账号` };
  }
  return { stopImmediately: false, clearStaleRuntime: false, reason: err instanceof Error ? err.message : '保活心跳瞬时失败' };
}

/** 解析 rcloneRemoteDir（如 gdrive:Colab/ComfyUI）为 remote 名称与远端路径 */
export function parseRcloneRemoteDir(rawDir: string): { remote: string; engineRoot: string } {
  const trimmed = rawDir.trim();
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0) {
    const remote = trimmed.slice(0, colonIdx).trim() || 'gdrive';
    const root = trimmed.slice(colonIdx + 1).trim().replace(/^\/+|\/+$/g, '') || 'Colab/ComfyUI';
    return { remote, engineRoot: root };
  }
  return { remote: 'gdrive', engineRoot: trimmed.replace(/^\/+|\/+$/g, '') || 'Colab/ComfyUI' };
}

/** 汇总目标工作流清单所需的全部去重模型相对路径与可选 HuggingFace 直链映射 */
export function collectRequiredModelsAndHfUrls(
  workflows: readonly ColabModelCatalogItem[],
  targetModeIds: readonly string[],
): { requiredModels: string[]; hfModelUrls: Record<string, string> } {
  const byId = new Map(workflows.map((w) => [w.id, w]));
  const seen = new Set<string>();
  const requiredModels: string[] = [];
  const hfModelUrls: Record<string, string> = {};
  for (const modeId of targetModeIds) {
    const wf = byId.get(modeId);
    if (!wf) continue;
    for (const rel of wf.requiredModels) {
      if (!seen.has(rel)) {
        seen.add(rel);
        requiredModels.push(rel);
      }
    }
    if (wf.hfModelUrls) {
      for (const [rel, url] of Object.entries(wf.hfModelUrls)) {
        hfModelUrls[rel] = url;
      }
    }
  }
  return { requiredModels, hfModelUrls };
}

/** 基于远端 VM 实际落盘文件清单精确计算已 100% 预热的工作流 ID 列表 */
export function computeWarmedModesFromFiles(
  workflows: readonly ColabModelCatalogItem[],
  installedFiles: readonly string[],
  preferredModes: readonly string[],
): string[] {
  if (installedFiles.length === 0) return [];
  const fileSet = new Set(installedFiles.map((f) => f.replace(/\\/g, '/').replace(/^\/+/, '')));
  const matched = workflows
    .filter((m) => m.requiredModels.length > 0 && m.requiredModels.every((req) => fileSet.has(req)))
    .map((m) => m.id);
  const prioritized = preferredModes.filter((id) => matched.includes(id));
  const rest = matched.filter((id) => !prioritized.includes(id));
  return [...prioritized, ...rest];
}

/** 解析 bootstrap_gpu.sh 输出行，提取阶段切换与模型/rclone 进度增量 */
export function parseBootstrapOutputLine(
  line: string,
  currentBoot: ColabBootProgress,
): { stage: ColabBootStage; detail: string; modelProgress?: ColabBootProgress['modelProgress'] } | null {
  const clean = line.trim();
  if (!clean) return null;
  if (clean.includes('[STAGE:upload_scripts]')) {
    return { stage: 'upload_scripts', detail: clean.replace(/^.*\[STAGE:upload_scripts\]\s*/, '') };
  }
  const modelMatch = clean.match(/\[MODEL_PROGRESS\s+(\d+)\/(\d+)\]\s*(.+)$/);
  if (modelMatch) {
    const current = Number(modelMatch[1]);
    const total = Number(modelMatch[2]);
    const desc = modelMatch[3]!.trim();
    const fileMatch = desc.match(/([A-Za-z0-9_.-]+\.(?:safetensors|ckpt|pt|pth|bin|gguf))/i);
    return { stage: 'sync_models', detail: desc, modelProgress: { current, total, currentFile: fileMatch?.[1] ?? desc } };
  }
  if (clean.includes('[STAGE:sync_models]')) {
    return { stage: 'sync_models', detail: clean.replace(/^.*\[STAGE:sync_models\]\s*/, '') };
  }
  const rcloneStat = clean.match(/(\d+(?:\.\d+)?\s*[KMGT]?i?B\s*\/\s*\d+(?:\.\d+)?\s*[KMGT]?i?B,\s*\d+%[^)]*)/i);
  if (rcloneStat && (currentBoot.stage === 'sync_models' || currentBoot.stage === 'upload_scripts')) {
    const prefix = currentBoot.modelProgress?.currentFile
      ? `${currentBoot.modelProgress.current}/${currentBoot.modelProgress.total} ${currentBoot.modelProgress.currentFile} · `
      : '';
    return { stage: currentBoot.stage, detail: `${prefix}${rcloneStat[1]!.trim()}` };
  }
  if (clean.includes('[STAGE:start_comfyui]')) {
    return { stage: 'start_comfyui', detail: clean.replace(/^.*\[STAGE:start_comfyui\]\s*/, '') };
  }
  if (clean.includes('[STAGE:ready]')) {
    return { stage: 'start_comfyui', detail: '引导脚本已完成，等待服务与权重校验' };
  }
  return null;
}

/** 按报错特征生成面向用户的排查与恢复建议 */
export function buildBootErrorSuggestion(gpu: string, message: string): string | null {
  if (/NO_RUNTIMES|暂无空闲库存|capacity\s+exhausted/i.test(message)) {
    return `Google 官方接口已确认当前机房 ${gpu} 暂无空闲机器，可使用「安全排队」自动蹲卡或切换其他显卡。`;
  }
  if (/已被.*回收释放/.test(message)) {
    return `云端实例已被 Google Colab 回收释放（本地已自动清理旧绑定），可直接点击「立即开机」或「安全排队」重新申请。`;
  }
  if (/代理已失联|HTTP\s*404/.test(message)) {
    return `云端实例代理已失联（HTTP 404），请先点击「关机释放」清理异常实例，或刷新确认状态后再重新开机。`;
  }
  if (/503/.test(message)) {
    return `建议检查账号是否已在 Colab 网页端登录并同意服务条款，或点击「安全排队」等待机房空闲后自动接管并预热。`;
  }
  if (/rclone\.conf/i.test(message)) {
    return '请前往「账号与网盘」上传 rclone.conf，或重新导入配置包 JSON。';
  }
  if (/缺少公开\s*HuggingFace\s*直链|未在\s*Google\s*Drive\s*中找到/i.test(message)) {
    return '请确认 Google Drive 模型目录路径正确并补齐对应权重，或改选支持 HuggingFace 自动拉取的工作流。';
  }
  return null;
}
