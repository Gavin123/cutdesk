import crypto from 'node:crypto';
import type {
  SubscriptionLoginMethod,
  SubscriptionLoginSession,
  SubscriptionProviderId,
  SubscriptionStatus,
} from '@cutdesk/shared';
import type { AuthEvent, AuthInteraction, AuthPrompt } from '@earendil-works/pi-ai';
import { redactSubscriptionSecrets } from '../../providers/subscription-vault.js';

interface PendingPromptResolver {
  resolve: (value: string) => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

interface ManagedLoginSession {
  snapshot: SubscriptionLoginSession;
  controller: AbortController;
  pendingPrompt: PendingPromptResolver | null;
  createdAtMs: number;
}

const SESSION_TTL_MS = 20 * 60 * 1000;

/** 将 pi-ai 交互式 CLI 登录流桥接为可被 Web/Desktop 轮询与提交的通用 OAuth 会话管理器 */
export class SubscriptionLoginSessionManager {
  private readonly sessions = new Map<string, ManagedLoginSession>();

  private pruneExpired(): void {
    const now = Date.now();
    for (const [id, entry] of this.sessions) {
      if (now - entry.createdAtMs > SESSION_TTL_MS) {
        entry.controller.abort();
        this.sessions.delete(id);
      }
    }
  }

  /** 启动一次通用登录会话：异步执行 pi-ai loginRunner，并立即返回可轮询会话快照 */
  start(params: {
    providerId: SubscriptionProviderId;
    method?: SubscriptionLoginMethod;
    runLogin: (interaction: AuthInteraction) => Promise<void>;
    onAuthorized: () => Promise<{ status: SubscriptionStatus; provisionSummary: string }>;
  }): SubscriptionLoginSession {
    this.pruneExpired();

    // 同提供方仅保留最新进行中会话，防止重复抢占本地回调端口（如 1455 / 53692）
    for (const entry of this.sessions.values()) {
      if (
        entry.snapshot.providerId === params.providerId &&
        entry.snapshot.status !== 'authorized' &&
        entry.snapshot.status !== 'failed' &&
        entry.snapshot.status !== 'cancelled'
      ) {
        entry.controller.abort();
        entry.snapshot.status = 'cancelled';
        entry.snapshot.prompt = null;
      }
    }

    const sessionId = `sub_login_${crypto.randomBytes(10).toString('hex')}`;
    const controller = new AbortController();
    const snapshot: SubscriptionLoginSession = {
      sessionId,
      providerId: params.providerId,
      method: params.method ?? null,
      status: 'starting',
      authUrl: null,
      instructions: null,
      userCode: null,
      verificationUri: null,
      expiresAt: null,
      prompt: null,
      progressMessage: '正在初始化授权会话...',
      error: null,
      subscriptionStatus: null,
      provisionSummary: null,
    };

    const managed: ManagedLoginSession = {
      snapshot,
      controller,
      pendingPrompt: null,
      createdAtMs: Date.now(),
    };
    this.sessions.set(sessionId, managed);

    const interaction = this.createInteraction(managed, params.method);
    void (async () => {
      try {
        await params.runLogin(interaction);
        if (controller.signal.aborted) return;
        const done = await params.onAuthorized();
        snapshot.status = 'authorized';
        snapshot.prompt = null;
        snapshot.progressMessage = '授权成功并已自动同步模型渠道。';
        snapshot.subscriptionStatus = done.status;
        snapshot.provisionSummary = done.provisionSummary;
      } catch (err) {
        if (controller.signal.aborted || snapshot.status === 'cancelled') {
          snapshot.status = 'cancelled';
          snapshot.prompt = null;
          return;
        }
        snapshot.status = 'failed';
        snapshot.prompt = null;
        snapshot.error = redactSubscriptionSecrets(err instanceof Error ? err.message : '订阅授权失败');
      }
    })();

    return { ...snapshot };
  }

  private createInteraction(
    managed: ManagedLoginSession,
    preferredMethod?: SubscriptionLoginMethod,
  ): AuthInteraction {
    const { snapshot, controller } = managed;
    return {
      signal: controller.signal,
      notify: (event: AuthEvent) => {
        if (event.type === 'auth_url') {
          snapshot.authUrl = event.url;
          snapshot.instructions = event.instructions ?? null;
          snapshot.status = 'awaiting_browser';
          snapshot.progressMessage = '请在浏览器完成登录授权（或粘贴回调链接）。';
        } else if (event.type === 'device_code') {
          snapshot.userCode = event.userCode;
          snapshot.verificationUri = event.verificationUri;
          snapshot.expiresAt = event.expiresInSeconds
            ? new Date(Date.now() + event.expiresInSeconds * 1000).toISOString()
            : null;
          snapshot.status = 'awaiting_device_code';
          snapshot.progressMessage = '请在浏览器打开授权链接并输入设备码完成验证。';
        } else if (event.type === 'progress' || event.type === 'info') {
          snapshot.progressMessage = event.message;
        }
      },
      prompt: (prompt: AuthPrompt): Promise<string> => {
        if (prompt.type === 'select' && preferredMethod) {
          const matched = prompt.options.find((opt) => opt.id === preferredMethod);
          if (matched) return Promise.resolve(matched.id);
        }

        if (managed.pendingPrompt) {
          managed.pendingPrompt.cleanup();
          managed.pendingPrompt.reject(new Error('Prompt replaced by a newer interaction step'));
          managed.pendingPrompt = null;
        }

        snapshot.prompt = {
          type: prompt.type,
          message: prompt.message,
          ...('placeholder' in prompt && prompt.placeholder ? { placeholder: prompt.placeholder } : {}),
          ...(prompt.type === 'select'
            ? { options: prompt.options.map((o) => ({ id: o.id, label: o.label, ...(o.description ? { description: o.description } : {}) })) }
            : {}),
        };
        if (snapshot.status === 'starting') snapshot.status = 'awaiting_prompt';

        return new Promise<string>((resolve, reject) => {
          const onAbort = () => {
            cleanup();
            if (managed.pendingPrompt) managed.pendingPrompt = null;
            snapshot.prompt = null;
            reject(new Error('Login prompt aborted'));
          };
          const cleanup = () => {
            prompt.signal?.removeEventListener('abort', onAbort);
            controller.signal.removeEventListener('abort', onAbort);
          };
          if (prompt.signal?.aborted || controller.signal.aborted) {
            onAbort();
            return;
          }
          prompt.signal?.addEventListener('abort', onAbort, { once: true });
          controller.signal.addEventListener('abort', onAbort, { once: true });
          managed.pendingPrompt = { resolve, reject, cleanup };
        });
      },
    };
  }

  get(sessionId: string): SubscriptionLoginSession | null {
    const entry = this.sessions.get(sessionId);
    return entry ? { ...entry.snapshot } : null;
  }

  submitPrompt(sessionId: string, value: string): SubscriptionLoginSession | null {
    const entry = this.sessions.get(sessionId);
    if (!entry) return null;
    if (!entry.pendingPrompt) return { ...entry.snapshot };
    const pending = entry.pendingPrompt;
    entry.pendingPrompt = null;
    entry.snapshot.prompt = null;
    entry.snapshot.progressMessage = '正在换取订阅访问令牌...';
    pending.cleanup();
    pending.resolve(value);
    return { ...entry.snapshot };
  }

  cancel(sessionId: string): boolean {
    const entry = this.sessions.get(sessionId);
    if (!entry) return false;
    entry.snapshot.status = 'cancelled';
    entry.snapshot.prompt = null;
    entry.controller.abort();
    return true;
  }

  closeAll(): void {
    for (const entry of this.sessions.values()) {
      entry.controller.abort();
    }
    this.sessions.clear();
  }
}
