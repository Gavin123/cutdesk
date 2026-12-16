import { estimateProviderCost } from '../pricing/cost-estimator.js';
import type { DiscoveredModelSpec, ProbeResult, ProviderContext, CutDeskProviderPlugin } from '../types.js';

export interface SubscriptionTextPluginSpec {
  id: 'openai-codex' | 'openai-chatgpt' | 'claude-oauth';
  displayName: string;
  defaultModels: readonly { id: string; displayName: string }[];
}

/** 构造声明式 LLM 订阅文本渠道插件（纯 TS，真实鉴权与协议执行交由服务端 pi-adapter 注入端口） */
export function createSubscriptionTextPlugin(spec: SubscriptionTextPluginSpec): CutDeskProviderPlugin {
  return {
    id: spec.id,
    displayName: spec.displayName,
    supportedModalities: ['text'],
    authSchema: [],

    async probeConnection(ctx: ProviderContext): Promise<ProbeResult> {
      const start = Date.now();
      if (!ctx.subscriptionAuth) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          errorCode: 'PROVIDER_AUTH_FAILED',
          message: `当前执行上下文未注入 subscriptionAuth，无法校验 ${spec.displayName} 订阅凭据。`,
        };
      }
      return ctx.subscriptionAuth.probe(spec.id);
    },

    async discoverModels(ctx: ProviderContext): Promise<DiscoveredModelSpec[]> {
      if (ctx.subscriptionAuth) {
        const dynamic = await ctx.subscriptionAuth.listModels(spec.id);
        if (dynamic.length > 0) return dynamic;
      }
      return spec.defaultModels.map((m) => ({
        modelId: m.id,
        displayName: m.displayName,
        modality: 'text',
      }));
    },

    estimateCost(req, pricing) {
      return estimateProviderCost(req, pricing);
    },
  };
}

export function createOpenAiCodexPlugin(): CutDeskProviderPlugin {
  return createSubscriptionTextPlugin({
    id: 'openai-codex',
    displayName: 'OpenAI Codex（ChatGPT Plus/Pro 订阅）',
    defaultModels: [
      { id: 'gpt-6.2-astra', displayName: 'GPT-6.2 Astra' },
      { id: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol' },
      { id: 'gpt-6.1-sol', displayName: 'GPT-6.1 Sol' },
      { id: 'gpt-6-astra', displayName: 'GPT-6 Astra' },
    ],
  });
}

export function createOpenAiChatGptPlugin(): CutDeskProviderPlugin {
  return createSubscriptionTextPlugin({
    id: 'openai-chatgpt',
    displayName: 'OpenAI ChatGPT（Sign in with ChatGPT）',
    defaultModels: [
      { id: 'gpt-5', displayName: 'GPT-5' },
      { id: 'gpt-5-mini', displayName: 'GPT-5 Mini' },
      { id: 'gpt-4.1', displayName: 'GPT-4.1' },
      { id: 'gpt-4o', displayName: 'GPT-4o' },
    ],
  });
}

export function createClaudeOAuthPlugin(): CutDeskProviderPlugin {
  return createSubscriptionTextPlugin({
    id: 'claude-oauth',
    displayName: 'Anthropic Claude（Pro/Max 订阅 · 实验性）',
    defaultModels: [
      { id: 'claude-opus-4-7', displayName: 'Claude Opus 4.7' },
      { id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6' },
      { id: 'claude-haiku-4-5', displayName: 'Claude Haiku 4.5' },
    ],
  });
}
