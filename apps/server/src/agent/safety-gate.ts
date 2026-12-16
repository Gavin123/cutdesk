import crypto from 'node:crypto';
import type { AutoHealGrant } from '@cutdesk/shared';
import type { ApprovalTokenVerifier } from '../engine/command-dispatcher.js';
import type { BeforeToolGateFn } from './pi-adapter/session-port.js';

export interface ApprovalTokenConstraints {
  kind?: 'video' | 'image' | 'tts';
  allowedShotIds?: string[];
}

interface ApprovalGrantRecord {
  sessionId?: string;
  allowedToolOrCommand: string;
  expiresAtMs: number;
  consumed: boolean;
  constraints?: ApprovalTokenConstraints;
}

interface AutoHealGrantRecord {
  batchId: string;
  grant: AutoHealGrant;
  roundsUsed: number;
  spentUsd: number;
}

/** B 类计费/高危操作审批令牌与批次限额自愈令牌管理器（内存一次性消费防重放） */
export class ApprovalTokenStore implements ApprovalTokenVerifier {
  private readonly grants = new Map<string, ApprovalGrantRecord>();
  private readonly autoHealGrants = new Map<string, AutoHealGrantRecord>();

  /** 签发一次性 B 类审批令牌（默认 15 分钟有效，可精确绑定批准模态与勾选镜头集合防越权） */
  issueApprovalToken(
    sessionId: string | undefined,
    allowedToolOrCommand: string,
    ttlMs = 15 * 60 * 1000,
    constraints?: ApprovalTokenConstraints,
  ): string {
    const token = `apr_${crypto.randomBytes(16).toString('hex')}`;
    this.grants.set(token, {
      sessionId,
      allowedToolOrCommand,
      expiresAtMs: Date.now() + ttlMs,
      consumed: false,
      ...(constraints ? { constraints } : {}),
    });
    return token;
  }

  /** 校验并一次性消费审批令牌（存在作用域约束时严禁跨模态或越权派发未勾选镜头） */
  verifyAndConsume(
    sessionId: string | undefined,
    token: string,
    toolOrCommand: string,
    args?: Record<string, unknown>,
  ): boolean {
    const record = this.grants.get(token);
    if (!record || record.consumed || Date.now() > record.expiresAtMs) {
      return false;
    }
    if (record.sessionId && record.sessionId !== sessionId) {
      return false;
    }
    if (record.allowedToolOrCommand !== '*' && record.allowedToolOrCommand !== toolOrCommand) {
      return false;
    }
    if (record.constraints) {
      if (record.constraints.kind && args?.['kind'] !== record.constraints.kind) {
        return false;
      }
      if (record.constraints.allowedShotIds && record.constraints.allowedShotIds.length > 0) {
        const requested = args?.['shotIds'];
        if (!Array.isArray(requested) || requested.length === 0) {
          return false;
        }
        const allowedSet = new Set(record.constraints.allowedShotIds);
        for (const item of requested) {
          if (typeof item !== 'string' || !allowedSet.has(item)) {
            return false;
          }
        }
      }
    }
    record.consumed = true;
    return true;
  }

  /** 签发老手挂机档批次限额自愈令牌（强封顶 maxRounds = 1） */
  issueAutoHealGrant(batchId: string, grant: AutoHealGrant): string {
    const token = `heal_${crypto.randomBytes(12).toString('hex')}`;
    this.autoHealGrants.set(token, {
      batchId,
      grant: { ...grant, maxRounds: 1 },
      roundsUsed: 0,
      spentUsd: 0,
    });
    return token;
  }

  /** 核销一次批次自动补拍额度，超轮次（>1）或超镜数/超预算立即拒绝 */
  consumeAutoHealRound(
    token: string,
    batchId: string,
    retryShotCount: number,
    estimatedCostUsd: number,
  ): { allowed: boolean; reason?: string } {
    const rec = this.autoHealGrants.get(token);
    if (!rec || rec.batchId !== batchId || !rec.grant.enabled) {
      return { allowed: false, reason: '缺少有效的批次自动补拍授权令牌。' };
    }
    if (rec.roundsUsed >= rec.grant.maxRounds) {
      return { allowed: false, reason: '自动补拍已达最多 1 轮封顶上限，停止二次扣费。' };
    }
    if (retryShotCount > rec.grant.maxRetryShots) {
      return {
        allowed: false,
        reason: `待补拍镜头数 (${retryShotCount}) 超出授权上限 (${rec.grant.maxRetryShots})。`,
      };
    }
    if (rec.spentUsd + estimatedCostUsd > rec.grant.maxBudgetUsd) {
      return {
        allowed: false,
        reason: `预计补拍费用 ($${estimatedCostUsd}) 超出授权预算上限 ($${rec.grant.maxBudgetUsd})。`,
      };
    }

    rec.roundsUsed += 1;
    rec.spentUsd += estimatedCostUsd;
    return { allowed: true };
  }
}

/** 构造 Pi beforeToolCall 代码级安全硬闸门（无令牌 100% 拦截全部 B 类扣费/高危工具） */
export function createBeforeToolSafetyGate(
  sessionId: string,
  approvalStore: ApprovalTokenStore,
): BeforeToolGateFn {
  return ({ toolName, args, safetyClass }) => {
    if (safetyClass !== 'billable_confirm') {
      return undefined;
    }

    const token = typeof args['approvalToken'] === 'string' ? args['approvalToken'] : '';
    if (!token || !approvalStore.verifyAndConsume(sessionId, token, toolName, args)) {
      return {
        block: true,
        reason:
          '代码安全闸门拦截：该操作属于 B 类计费/高危动作，且缺少有效用户批准令牌或调用参数（模态/镜头范围）超出用户实际批准范围。请先经 propose_production_plan 获取用户确认。',
      };
    }

    return undefined;
  };
}
