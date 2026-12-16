import type { StreamFn } from '@earendil-works/pi-agent-core';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  getSystemMessageText,
  type Api,
  type AssistantMessage,
  type FauxModelDefinition,
  type FauxResponseStep,
  type Model,
  type Provider,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';

export interface FauxRuntimeHarness {
  streamFn: StreamFn;
  model: Model<Api>;
  provider: Provider;
  recordedContexts: TranscriptContext[];
  attachToModelRuntime(runtime: ModelRuntime): Promise<void>;
  setSteps(steps: FauxResponseStep[]): void;
  appendSteps(steps: FauxResponseStep[]): void;
  getCallCount(): number;
}

/** 创建基于 @earendil-works/pi-ai 零网络 faux 桩的确定性单测运行环境（同时支持 ModelRuntime 与 StreamFn 注入） */
export function createFauxPiRuntime(modelDef?: Partial<FauxModelDefinition>): FauxRuntimeHarness {
  const faux = fauxProvider({
    models: [
      {
        id: modelDef?.id ?? 'faux-director-v1',
        name: modelDef?.name ?? 'Faux Director Model',
        input: ['text', 'image'],
        contextWindow: modelDef?.contextWindow ?? 100_000,
        maxTokens: modelDef?.maxTokens ?? 8_192,
        reasoning: modelDef?.reasoning ?? true,
      },
    ],
  });

  const models = createModels();
  const recordedContexts: TranscriptContext[] = [];
  const wrappedProvider: Provider = {
    ...faux.provider,
    stream: (model, context, options) => {
      recordedContexts.push(structuredClone(context));
      return faux.provider.stream(model, context, options);
    },
    streamSimple: (model, context, options) => {
      recordedContexts.push(structuredClone(context));
      return faux.provider.streamSimple(model, context, options);
    },
  };
  models.setProvider(wrappedProvider);

  const streamFn: StreamFn = (model, context, options) => {
    return models.streamSimple(model, context, options);
  };

  return {
    streamFn,
    model: faux.getModel(),
    provider: wrappedProvider,
    recordedContexts,
    async attachToModelRuntime(runtime: ModelRuntime) {
      runtime.registerNativeProvider(wrappedProvider);
      await runtime.refresh({ allowNetwork: false, providers: [wrappedProvider.id] });
    },
    setSteps(steps) {
      faux.setResponses(steps);
    },
    appendSteps(steps) {
      faux.appendResponses(steps);
    },
    getCallCount() {
      return faux.state.callCount;
    },
  };
}

/** 从 Pi 1.10.0 TranscriptContext 中提取首条 system 消息完整文本（兼容 content 与 sections） */
export function extractSystemPromptText(ctx: TranscriptContext | undefined): string {
  if (!ctx) return '';
  const first = ctx.messages.find((m) => m.role === 'system');
  return first && first.role === 'system' ? getSystemMessageText(first) : '';
}

export { fauxAssistantMessage, fauxText, fauxToolCall };
export type { AssistantMessage, FauxResponseStep, TranscriptContext };
