import path from 'node:path';
import {
  ProviderError,
  type GrokAuthProviderPort,
  type ProviderRuntimeConfig,
  type SafeHttpClientPort,
} from '@cutdesk/providers';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import {
  createAssistantMessageEventStream,
  type Api,
  type ApiKeyAuth,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type CredentialStore,
  type JsonValue,
  type Model,
  type Provider,
  type SimpleStreamOptions,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { createGcpAuthProvider, resolveVertexEndpoint } from '../../providers/gcp-vertex-auth.js';
import { createGrokAuthProvider, GROK_API_BASE } from '../../providers/grok-build-auth.js';
import { createFauxPiRuntime, fauxAssistantMessage, fauxText, fauxToolCall } from './faux-harness.js';
import { createMockDirectorProvider } from './mock-director-stream.js';
import {
  createAnthropicRelayStreamSimple,
  createGeminiRelayStreamSimple,
  createOpenAiRelayStreamSimple,
  normalizeAnthropicBaseUrl,
  normalizeGeminiBaseUrl,
  normalizeOpenAiBaseUrl,
  sanitizeGeminiToolParameters,
} from './provider-relays.js';
import { resolveEffectiveReasoningEffort, type ReasoningEffortLevel } from './reasoning-effort.js';
import { buildPiModel, type DirectorRuntimeHandle, type EngineModelSpec } from './session-port.js';
import { isPiNativeSubscriptionProvider, type SubscriptionPiBridge } from './subscription-bridge.js';
import { resolveModelSupportsVision } from './vision-capability.js';

export { normalizeAnthropicBaseUrl, normalizeOpenAiBaseUrl, sanitizeGeminiToolParameters };

export type ResolvedTextDriverKind =
  | 'anthropic-messages'
  | 'gemini-vertex'
  | 'openai-compat'
  | 'openai-responses'
  | 'pi-native-subscription';

export interface UnifiedTextRuntimeOptions {
  config: ProviderRuntimeConfig;
  modelId: string;
  httpClient: SafeHttpClientPort;
  grokAuthProvider?: GrokAuthProviderPort;
  subscriptionBridge?: SubscriptionPiBridge;
  dataDir?: string;
  reasoningEffort?: ReasoningEffortLevel;
  /** 设为 false 时拒绝视觉 400 自动剥图降级（供视觉审片防纯文本盲判） */
  allowVisionDowngrade?: boolean;
}

export interface UnifiedTextRuntimeHandle extends DirectorRuntimeHandle {
  driverKind: ResolvedTextDriverKind;
  configId: string;
  reasoningEffort: ReasoningEffortLevel;
}

const ZERO_USAGE = {
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const handleProviders = new WeakMap<DirectorRuntimeHandle, Provider>();
const inFlightRuntimes = new WeakMap<DirectorRuntimeHandle, Promise<ModelRuntime>>();

function createEmptyCredentialStore(): CredentialStore {
  return { read: async () => undefined, list: async () => [], modify: async () => undefined, delete: async () => undefined };
}

function createStaticApiKeyAuth(name: string, source: string, resolveKey: (override?: string) => string | undefined): ApiKeyAuth {
  return {
    name,
    check: async () => ({ type: 'api_key', source }),
    resolve: async ({ credential }) => {
      const apiKey = resolveKey(credential?.key);
      return { auth: apiKey === undefined ? {} : { apiKey }, source };
    },
  };
}

function makeSingleModelProvider(
  id: string,
  name: string,
  model: Model<Api>,
  apiKeyAuth: ApiKeyAuth,
  streamSimple: (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => AssistantMessageEventStream,
): Provider {
  return {
    id, name, baseUrl: model.baseUrl, auth: { apiKey: apiKeyAuth },
    getModels: () => [model],
    stream: (m, c, o) => streamSimple(m, c, o as SimpleStreamOptions | undefined),
    streamSimple,
  };
}

/** 构造委托至缓存 ModelRuntime 的同步流式入口（直调 streamFn 与 ModelRuntime 共用同一 Provider.auth.apiKey.resolve） */
function createModelRuntimeDelegatingStreamFn(getHandle: () => DirectorRuntimeHandle): StreamFn {
  return (model, context, options) => {
    const out = createAssistantMessageEventStream();
    const startedAt = Date.now();
    void (async () => {
      try {
        const { modelRuntime } = await ensureModelRuntimeForHandle(getHandle());
        const inner = modelRuntime.streamSimple(model, context, options);
        let finalMsg: AssistantMessage | undefined;
        for await (const ev of inner) {
          out.push(ev);
          if (ev.type === 'done') finalMsg = ev.message;
          else if (ev.type === 'error') finalMsg = ev.error;
        }
        out.end(finalMsg ?? (await inner.result()));
      } catch (err) {
        const reason = options?.signal?.aborted ? 'aborted' : 'error';
        const errMsg: AssistantMessage = {
          role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
          usage: ZERO_USAGE, stopReason: reason,
          errorMessage: err instanceof Error ? err.message : String(err), timestamp: startedAt,
        };
        out.push({ type: 'error', reason, error: errMsg });
        out.end(errMsg);
      }
    })();
    return out;
  };
}

function bindProviderHandle(provider: Provider, base: Omit<UnifiedTextRuntimeHandle, 'streamFn'>): UnifiedTextRuntimeHandle {
  const handle = { ...base } as UnifiedTextRuntimeHandle;
  handle.streamFn = createModelRuntimeDelegatingStreamFn(() => handle);
  handleProviders.set(handle, provider);
  return handle;
}

/** 识别渠道应走的 Pi 原生协议栈 */
export function resolveTextProviderProtocol(config: ProviderRuntimeConfig): ResolvedTextDriverKind {
  if (isPiNativeSubscriptionProvider(config.providerId)) return 'pi-native-subscription';
  if (config.providerId === 'gemini-vertex') return 'gemini-vertex';
  const explicit = String(config.extraConfig['apiProtocol'] ?? '').trim().toLowerCase();
  if (explicit === 'anthropic-messages' || config.providerId === 'anthropic-compat' || /\/v1\/messages(?:\/|\?|$)/i.test(config.baseUrl ?? '')) {
    return 'anthropic-messages';
  }
  if (explicit === 'openai-responses' || /\/responses(?:\/|\?|$)/i.test(config.baseUrl ?? '')) return 'openai-responses';
  return 'openai-compat';
}

/** 构造隔离宿主 `~/.pi/agent` 的零污染 ModelRuntime 并注册指定 Provider */
export async function createIsolatedModelRuntime(params: {
  provider?: Provider;
  subscriptionBridge?: SubscriptionPiBridge;
}): Promise<ModelRuntime> {
  const runtime = await ModelRuntime.create({
    credentials: params.subscriptionBridge?.getCredentialStore() ?? createEmptyCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
  });
  if (params.subscriptionBridge) params.subscriptionBridge.attachToModelRuntime(runtime);
  if (params.provider) {
    runtime.registerNativeProvider(params.provider);
    await runtime.refresh({ allowNetwork: false, providers: [params.provider.id] });
  }
  return runtime;
}

/** 将任意 DirectorRuntimeHandle 统一收敛为隔离 ModelRuntime + Model（写回 handle.modelRuntime 并单飞防并发重复创建） */
export async function ensureModelRuntimeForHandle(
  handle: DirectorRuntimeHandle,
): Promise<{ modelRuntime: ModelRuntime; model: Model<Api> }> {
  if (handle.modelRuntime instanceof ModelRuntime) return { modelRuntime: handle.modelRuntime, model: handle.model };
  const existing = inFlightRuntimes.get(handle);
  if (existing) return { modelRuntime: await existing, model: handle.model };

  const boundProvider = handleProviders.get(handle);
  const task = (async (): Promise<ModelRuntime> => {
    let provider = boundProvider;
    if (!provider) {
      const streamFn = handle.streamFn as StreamFn | undefined;
      if (!streamFn) throw new ProviderError('VALIDATION_ERROR', '运行时句柄既未提供 ModelRuntime 也未提供 streamFn。');
      const bridgedAuth = createStaticApiKeyAuth('CutDesk Bridged Key', 'cutdesk-bridged', () => handle.apiKey ?? 'cutdesk-bridged');
      bridgedAuth.login = async () => ({ type: 'api_key', key: handle.apiKey ?? 'cutdesk-bridged' });
      provider = makeSingleModelProvider(
        handle.model.provider, handle.model.provider, handle.model, bridgedAuth,
        (m, c, o) => streamFn(m, c, o) as AssistantMessageEventStream,
      );
    }
    const rt = await createIsolatedModelRuntime({ provider });
    handle.modelRuntime = rt;
    return rt;
  })();

  inFlightRuntimes.set(handle, task);
  try {
    return { modelRuntime: await task, model: handle.model };
  } finally {
    inFlightRuntimes.delete(handle);
  }
}

/** 构造 Gemini / GCP Vertex 标准 ApiKeyAuth（将 SA JWT 换票与端点推导统一收归 ModelRuntime） */
function createGeminiApiKeyAuth(
  config: ProviderRuntimeConfig,
  gcpAuth: ReturnType<typeof createGcpAuthProvider>,
  ep: ReturnType<typeof resolveVertexEndpoint>,
  isConfigSa: boolean,
): ApiKeyAuth {
  const authMode = String(config.extraConfig['authMode'] ?? '').toLowerCase();
  const buildBearerResult = (token: string, resolvedEp: ReturnType<typeof resolveVertexEndpoint>, source: string) => ({
    auth: {
      apiKey: 'cutdesk-vertex-bearer',
      baseUrl: normalizeGeminiBaseUrl(resolvedEp.baseUrl, resolvedEp.isVertex),
      headers: { Authorization: `Bearer ${token}` },
    },
    source,
  });
  return {
    name: 'CutDesk Gemini / Vertex Auth',
    check: async () => ({ type: 'api_key', source: isConfigSa ? 'cutdesk-gcp-sa' : 'cutdesk-gemini-vertex' }),
    resolve: async ({ credential }) => {
      const rawToken = (credential?.key ?? config.apiKey)?.trim() ?? '';
      if (rawToken && gcpAuth.isServiceAccountCredential(rawToken)) {
        const exchanged = await gcpAuth.getAccessToken(rawToken);
        const resolvedEp = resolveVertexEndpoint({ baseUrl: config.baseUrl, projectId: exchanged.projectId, extraConfig: config.extraConfig });
        return buildBearerResult(exchanged.accessToken, resolvedEp, 'cutdesk-gcp-sa');
      }
      if (rawToken && (authMode === 'bearer' || ep.isVertex || rawToken.startsWith('ya29.'))) {
        return buildBearerResult(rawToken, ep, 'cutdesk-vertex-bearer');
      }
      return { auth: { apiKey: rawToken || 'cutdesk-gemini-key' }, source: 'cutdesk-gemini-key' };
    },
  };
}

/** 统一主会话、子任务、视觉审片与单发摘要的真实文本模型规格与标准 Pi Provider 驱动 */
export function createUnifiedRealTextRuntime(params: UnifiedTextRuntimeOptions): UnifiedTextRuntimeHandle {
  const modelId = params.modelId.trim();
  if (!modelId) throw new ProviderError('VALIDATION_ERROR', `文本渠道「${params.config.name}」未配置默认模型 ID。`);
  const effort = params.reasoningEffort ?? resolveEffectiveReasoningEffort(undefined, params.config.extraConfig);
  const supportsVision = resolveModelSupportsVision({
    configId: params.config.id, providerId: params.config.providerId, modelId, extraConfig: params.config.extraConfig,
  });
  const protocol = resolveTextProviderProtocol(params.config);
  const allowVisionDowngrade = params.allowVisionDowngrade !== false;
  const sharedMeta = { configId: params.config.id, apiKey: params.config.apiKey, supportsVision, isMock: false, reasoningEffort: effort };

  if (protocol === 'pi-native-subscription') {
    if (!params.subscriptionBridge || !isPiNativeSubscriptionProvider(params.config.providerId)) {
      throw new ProviderError('PROVIDER_AUTH_FAILED', `订阅文本渠道「${params.config.name}」缺少 subscriptionBridge 运行时上下文，无法执行原厂 OAuth 协议调用。`);
    }
    const native = params.subscriptionBridge.createNativeStreamFn(params.config.providerId, modelId, { reasoningEffort: effort });
    const provider = makeSingleModelProvider(
      native.model.provider, params.config.name, native.model,
      createStaticApiKeyAuth('CutDesk Native Subscription', 'pi-native-subscription', () => undefined),
      (m, c, o) => native.streamFn(m, c, o) as AssistantMessageEventStream,
    );
    return bindProviderHandle(provider, {
      driverKind: 'pi-native-subscription', configId: params.config.id, model: native.model,
      supportsVision: native.model.input.includes('image'), isMock: false, reasoningEffort: effort,
    });
  }

  if (protocol === 'gemini-vertex') {
    const gcpAuth = createGcpAuthProvider(params.httpClient);
    const ep = resolveVertexEndpoint({ baseUrl: params.config.baseUrl, extraConfig: params.config.extraConfig });
    const configRawToken = params.config.apiKey?.trim() ?? '';
    const isConfigSa = Boolean(configRawToken && gcpAuth.isServiceAccountCredential(configRawToken));
    const model = buildPiModel({
      id: modelId, name: modelId, provider: params.config.providerId, api: 'google-generative-ai',
      baseUrl: normalizeGeminiBaseUrl(ep.baseUrl, ep.isVertex), contextWindow: 1_000_000, maxTokens: 8_192,
      reasoning: effort !== 'off', supportsVision,
    });
    const provider = makeSingleModelProvider(
      params.config.providerId, params.config.name, model,
      createGeminiApiKeyAuth(params.config, gcpAuth, ep, isConfigSa),
      createGeminiRelayStreamSimple({
        config: params.config, httpClient: params.httpClient, effort, supportsVision, allowVisionDowngrade,
        refreshBearerToken: isConfigSa ? async () => (await gcpAuth.getAccessToken(configRawToken, { forceRefresh: true })).accessToken : undefined,
      }),
    );
    return bindProviderHandle(provider, { ...sharedMeta, driverKind: 'gemini-vertex', model });
  }

  if (protocol === 'anthropic-messages') {
    const rawBaseUrl = params.config.baseUrl?.trim();
    if (!rawBaseUrl) throw new ProviderError('VALIDATION_ERROR', `文本渠道「${params.config.name}」未配置接口地址 baseUrl。`);
    const model = buildPiModel({
      id: modelId, name: modelId, provider: params.config.providerId, api: 'anthropic-messages',
      baseUrl: normalizeAnthropicBaseUrl(rawBaseUrl), contextWindow: 200_000, maxTokens: 8_192,
      reasoning: effort !== 'off', supportsVision,
    });
    const provider = makeSingleModelProvider(
      params.config.providerId, params.config.name, model,
      createStaticApiKeyAuth('CutDesk Anthropic Key', 'cutdesk-anthropic-key', (k) => (k ?? params.config.apiKey)?.trim() || 'cutdesk-anthropic-key'),
      createAnthropicRelayStreamSimple({ config: params.config, httpClient: params.httpClient, effort, supportsVision, allowVisionDowngrade }),
    );
    return bindProviderHandle(provider, { ...sharedMeta, driverKind: 'anthropic-messages', model });
  }

  const isGrokBuild = params.config.providerId === 'grok-build';
  const rawBaseUrl = params.config.baseUrl?.trim() || (isGrokBuild ? GROK_API_BASE : '');
  if (!rawBaseUrl) throw new ProviderError('VALIDATION_ERROR', `文本渠道「${params.config.name}」未配置接口地址 baseUrl，拒绝静默回退公网域名。`);
  const baseUrl = normalizeOpenAiBaseUrl(rawBaseUrl);
  const api = protocol === 'openai-responses' ? 'openai-responses' : 'openai-completions';
  const spec: EngineModelSpec = {
    id: modelId, name: modelId, provider: params.config.providerId, api,
    baseUrl, contextWindow: isGrokBuild ? 256_000 : 128_000, maxTokens: 8_192,
    reasoning: effort !== 'off', supportsVision,
    ...(api === 'openai-completions' ? { compat: { supportsStore: false, supportsFinishReason: false } } : {}),
  };
  const model = buildPiModel(spec);
  const grokAuth = isGrokBuild
    ? (params.grokAuthProvider ?? createGrokAuthProvider(params.dataDir ?? path.resolve(process.env['CUTDESK_DATA_DIR'] ?? './data'), params.httpClient))
    : null;
  const localNoKeyDefault = params.config.isLocalService && !params.config.apiKey?.trim();
  const apiKeyAuth: ApiKeyAuth = grokAuth
    ? {
        name: 'CutDesk Grok Build OAuth',
        check: async () => ({ type: 'api_key', source: 'cutdesk-grok-oauth' }),
        resolve: async ({ credential }) => ({
          auth: { apiKey: (await grokAuth.getAccessToken(credential?.key ?? params.config.apiKey)).accessToken },
          source: 'cutdesk-grok-oauth',
        }),
      }
    : createStaticApiKeyAuth(
        'CutDesk OpenAI Key',
        localNoKeyDefault ? 'cutdesk-local' : 'cutdesk-openai-key',
        (k) => (k ?? params.config.apiKey)?.trim() || (params.config.isLocalService ? 'cutdesk-local' : 'cutdesk-openai-key'),
      );
  const provider = makeSingleModelProvider(
    params.config.providerId, params.config.name, model, apiKeyAuth,
    createOpenAiRelayStreamSimple({
      api, config: params.config, baseUrl, httpClient: params.httpClient, effort, supportsVision, allowVisionDowngrade,
      refreshBearerToken: grokAuth ? async () => (await grokAuth.getAccessToken(params.config.apiKey, { forceRefresh: true })).accessToken : undefined,
    }),
  );
  return bindProviderHandle(provider, { ...sharedMeta, driverKind: protocol, model });
}

/** 构造总导演主会话运行期模型与流式驱动（严禁缺失渠道静默回退 Mock 或公网域名） */
export function createDirectorLiveRuntime(
  params: Omit<UnifiedTextRuntimeOptions, 'config' | 'modelId'> & { config: ProviderRuntimeConfig | null; modelId: string | null },
): DirectorRuntimeHandle {
  if (!params.config) {
    throw new ProviderError(
      'VALIDATION_ERROR',
      '尚未配置或已停用默认文本（TEXT）渠道，无法启动总导演会话。请前往「设置中心」配置并启用文本渠道（零密钥演练请绑定内置 Mock Studio）。',
    );
  }
  const effort = params.reasoningEffort ?? resolveEffectiveReasoningEffort(undefined, params.config.extraConfig);
  if (params.config.providerId === 'mock-studio') {
    const id = params.modelId || params.config.defaultModel || 'mock-director-text';
    const supportsVision = resolveModelSupportsVision({
      configId: params.config.id, providerId: params.config.providerId, modelId: id, extraConfig: params.config.extraConfig,
    });
    const mockProvider = createMockDirectorProvider(id, supportsVision);
    const handle: DirectorRuntimeHandle = {
      model: mockProvider.getModels()[0]!,
      streamFn: ((m: Model<Api>, c: TranscriptContext, o?: SimpleStreamOptions) =>
        mockProvider.streamSimple(m, c, o)) as unknown as DirectorRuntimeHandle['streamFn'],
      supportsVision, isMock: true, reasoningEffort: effort,
    };
    handleProviders.set(handle, mockProvider);
    return handle;
  }
  const resolvedModelId = params.modelId || params.config.defaultModel;
  if (!resolvedModelId) {
    throw new ProviderError('VALIDATION_ERROR', `文本渠道「${params.config.name}」未配置默认模型 ID，无法启动总导演会话。`);
  }
  return createUnifiedRealTextRuntime({ ...params, config: params.config, modelId: resolvedModelId, reasoningEffort: effort });
}

/** 为 PiTaskRunner 构造运行期模型句柄（非 Mock 渠道与主会话完全同源） */
export function createTaskRunnerRuntime(
  params: UnifiedTextRuntimeOptions & {
    mockToolStep?: { toolName: string; toolArgs: Record<string, unknown>; finalSummary: string };
  },
): DirectorRuntimeHandle {
  if (params.config.providerId === 'mock-studio') {
    if (!params.mockToolStep) {
      throw new ProviderError('VALIDATION_ERROR', 'mock-studio 文本渠道缺少确定性演练脚本，拒绝静默回退公网模型地址。');
    }
    const faux = createFauxPiRuntime({ id: params.modelId, name: params.modelId });
    const plainArgs = JSON.parse(JSON.stringify(params.mockToolStep.toolArgs)) as Record<string, JsonValue>;
    faux.setSteps([
      fauxAssistantMessage([fauxToolCall(params.mockToolStep.toolName, plainArgs)], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxText(params.mockToolStep.finalSummary)], { stopReason: 'stop' }),
    ]);
    return {
      model: faux.model,
      streamFn: faux.streamFn as unknown as DirectorRuntimeHandle['streamFn'],
      supportsVision: true, isMock: true,
    };
  }
  return createUnifiedRealTextRuntime(params);
}
