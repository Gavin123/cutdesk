import type {
  AspectRatio,
  BudgetCalibration,
  CutDeskErrorCode,
  DryRunPreview,
  Modality,
  PricingSettings,
  VideoAllowedCharacterSlot,
  VideoModelCapabilities,
  VideoRelayChannelProfile,
} from '@cutdesk/shared';
import type {
  CancelSignal,
  LocalMediaDescriptor,
  MediaProcessorPort,
  S3StagingUploadPort,
  SafeHttpClientPort,
} from './transports/ports.js';

/** 渠道鉴权表单字段描述 */
export interface AuthFieldSpec {
  key: string;
  label: string;
  required: boolean;
  secret: boolean;
  placeholder?: string;
}

/** 服务端解密后传入插件的运行期渠道配置 */
export interface ProviderRuntimeConfig {
  readonly id: string;
  readonly providerId: string;
  readonly name: string;
  readonly modality: Modality;
  readonly baseUrl: string | null;
  readonly apiKey?: string;
  readonly isLocalService: boolean;
  readonly defaultModel: string | null;
  readonly relayProfile: VideoRelayChannelProfile | null;
  readonly pricingSettings: PricingSettings | null;
  readonly budget: BudgetCalibration | null;
  readonly extraConfig: Record<string, unknown>;
}

/** GCP Service Account OAuth2 换票结果 */
export interface GcpAuthTokenResult {
  accessToken: string;
  projectId: string;
  clientEmail: string;
}

/** 服务端注入的 GCP Service Account 鉴权端口（保持 @cutdesk/providers 100% 纯 TS，零 node:*） */
export interface GcpAuthProviderPort {
  isServiceAccountCredential(raw: string): boolean;
  getAccessToken(raw: string, opts?: { forceRefresh?: boolean }): Promise<GcpAuthTokenResult>;
}

/** Grok Build (xAI SuperGrok OAuth) 鉴权令牌结果 */
export interface GrokAuthTokenResult {
  accessToken: string;
  email?: string;
}

/** 服务端注入的 Grok Build OAuth 鉴权端口（保持 @cutdesk/providers 100% 纯 TS，零 node:*） */
export interface GrokAuthProviderPort {
  getAccessToken(
    apiKeyOrPath?: string,
    opts?: { forceRefresh?: boolean },
  ): Promise<GrokAuthTokenResult>;
}

/** 服务端注入的统一 LLM 订阅鉴权与模型目录端口（保持 @cutdesk/providers 零 node:* 与零 pi-ai 耦合） */
export interface SubscriptionAuthPort {
  probe(providerId: string): Promise<ProbeResult>;
  listModels(providerId: string): Promise<DiscoveredModelSpec[]>;
}

/** 依赖反转执行上下文：确保 @cutdesk/providers 零原生依赖且强制收口 SSRF 与进程池 */
export interface ProviderContext {
  readonly config: ProviderRuntimeConfig;
  readonly httpClient: SafeHttpClientPort;
  readonly mediaProcessor: MediaProcessorPort;
  readonly s3Staging?: S3StagingUploadPort;
  readonly gcpAuthProvider?: GcpAuthProviderPort;
  readonly grokAuthProvider?: GrokAuthProviderPort;
  readonly subscriptionAuth?: SubscriptionAuthPort;
  readonly signal?: CancelSignal;
}

/** 连通性探针结果 */
export interface ProbeResult {
  ok: boolean;
  latencyMs: number;
  message: string;
  modelCount?: number;
  errorCode?: CutDeskErrorCode;
}

/** 渠道自动发现的单个模型描述 */
export interface DiscoveredModelSpec {
  modelId: string;
  displayName: string;
  modality: Modality;
  description?: string;
  resolvedVideoCapabilities?: VideoModelCapabilities;
  unitPriceUsd?: number;
}

/** 视频参考槽位条目（类型层强制角色资产仅限单人纯净白底 identity_portrait / wardrobe 独立单图） */
export type CanonicalVideoReferenceSlot =
  | {
      role: 'scene_env';
      label: string;
      semanticTag: string;
      media: LocalMediaDescriptor;
    }
  | {
      role: 'character_look';
      characterSlot: VideoAllowedCharacterSlot;
      label: string;
      semanticTag: string;
      continuityBrief?: string;
      /** 当绑定了定妆照时需从原始分镜词中剥离的冲突外貌描述短语 */
      appearanceOverridesToStrip?: string[];
      media: LocalMediaDescriptor;
    }
  | {
      role: 'prop';
      label: string;
      semanticTag: string;
      media: LocalMediaDescriptor;
    }
  | {
      role: 'ref_audio';
      label: string;
      media: LocalMediaDescriptor;
    }
  | {
      role: 'ref_video';
      label: string;
      media: LocalMediaDescriptor;
    };

/** 模型无关标准视频生成中间表示（IR） */
export interface CanonicalVideoRequest {
  modelId: string;
  /** 纯净语义提示词（仅含 @角色名 / #场景名） */
  semanticPrompt: string;
  aspectRatio: AspectRatio;
  durationSec: number;
  resolution?: string;
  /** 剧目视觉画风预设（视频通道会经 style-splitter 净化为 15~28 字纯正向中文光影短语） */
  visualStylePreset?: string;
  references: CanonicalVideoReferenceSlot[];
  firstFrame?: LocalMediaDescriptor;
  lastFrame?: LocalMediaDescriptor;
  /** 是否开启模型原生同步声画（仅 supportsNativeAudio 为 true 时透传） */
  generateAudio?: boolean;
  seed?: number;
  discoveredDescription?: string;
}

/** 异步/同步视频任务提交结果 */
export interface VideoSubmitResult {
  status: 'queued' | 'polling' | 'succeeded';
  externalTaskId?: string;
  videoUrl?: string;
  videoBase64?: string;
  compiledPrompt: string;
  warnings: string[];
}

/** 视频轮询状态归一化结果 */
export interface VideoPollResult {
  status: 'queued' | 'polling' | 'succeeded' | 'failed';
  progressPct?: number;
  videoUrl?: string;
  videoBase64?: string;
  errorCode?: CutDeskErrorCode;
  errorMessage?: string;
}

/** 生图标准请求与响应 */
export interface ImageGenerateRequest {
  modelId: string;
  prompt: string;
  negativePrompt?: string;
  visualStylePreset?: string;
  aspectRatio: AspectRatio;
  size?: string;
  referenceImages?: LocalMediaDescriptor[];
  /** 存在时进入二次编辑模式，锁定原图主体与构图 */
  sourceImage?: LocalMediaDescriptor;
  /** 可选黑白局部编辑遮罩 PNG：白色=编辑区，黑色=保持不变区 */
  maskImage?: LocalMediaDescriptor;
  editMode?: 'inpaint' | 'global_edit';
}

export interface ImageGenerateResult {
  imageUrl?: string;
  imageBase64?: string;
  mimeType: string;
  compiledPrompt: string;
}

/** TTS 音色检索查询条件 */
export interface TtsVoiceSearchQuery {
  keyword?: string;
  language?: string;
  tag?: string;
  selfOnly?: boolean;
  page?: number;
  pageSize?: number;
}

/** TTS 音色与合成契约 */
export interface TtsVoiceItem {
  voiceId: string;
  name: string;
  language?: string;
  previewUrl?: string;
  tags?: string[];
  description?: string;
  gender?: 'male' | 'female' | 'neutral';
  authorName?: string;
  taskCount?: number;
}

export interface TtsSynthesizeRequest {
  modelId: string;
  voiceId: string;
  text: string;
  speed?: number;
  format?: 'mp3' | 'wav' | 'pcm';
  stylePrompt?: string;
}

export interface TtsSynthesizeResult {
  audioBase64: string;
  mimeType: string;
  durationMs?: number;
}

/** 文本生成极简适配器（用于非 Agent 简单探活/摘要） */
export interface TextGenerateRequest {
  modelId: string;
  systemPrompt?: string;
  userPrompt: string;
  temperature?: number;
  maxTokens?: number;
}

export interface TextGenerateResult {
  text: string;
  inputTokens?: number;
  outputTokens?: number;
}

export interface TextModalityAdapter {
  generateText(req: TextGenerateRequest, ctx: ProviderContext): Promise<TextGenerateResult>;
}

export interface ImageModalityAdapter {
  generateImage(req: ImageGenerateRequest, ctx: ProviderContext): Promise<ImageGenerateResult>;
}

export interface VideoModalityAdapter {
  dryRunRequest(req: CanonicalVideoRequest, ctx: ProviderContext): Promise<DryRunPreview>;
  submitTask(req: CanonicalVideoRequest, ctx: ProviderContext): Promise<VideoSubmitResult>;
  pollTask(externalTaskId: string, ctx: ProviderContext): Promise<VideoPollResult>;
  cancelTask?(externalTaskId: string, ctx: ProviderContext): Promise<void>;
}

export interface TtsModalityAdapter {
  listVoices(ctx: ProviderContext, query?: TtsVoiceSearchQuery): Promise<TtsVoiceItem[]>;
  synthesize(req: TtsSynthesizeRequest, ctx: ProviderContext): Promise<TtsSynthesizeResult>;
}

/** 费用预估输入与结果 */
export interface CostEstimateInput {
  modality: Modality;
  modelId: string;
  count?: number;
  durationSec?: number;
  inputTokens?: number;
  outputTokens?: number;
  textChars?: number;
}

export interface CostEstimateResult {
  estimatedCost: number;
  currency: 'USD' | 'CNY';
  estimatedCostUsd: number;
  estimatedCostCny: number;
  unitPrice: number;
  unitCount: number;
  isConfigured: boolean;
  note: string;
}

/** CutDesk 声明式四模态模型插件统一接口 */
export interface CutDeskProviderPlugin {
  readonly id: string;
  readonly displayName: string;
  readonly supportedModalities: readonly Modality[];
  readonly authSchema: readonly AuthFieldSpec[];

  probeConnection(ctx: ProviderContext): Promise<ProbeResult>;
  discoverModels?(ctx: ProviderContext): Promise<DiscoveredModelSpec[]>;

  text?: TextModalityAdapter;
  image?: ImageModalityAdapter;
  video?: VideoModalityAdapter;
  tts?: TtsModalityAdapter;

  estimateCost(req: CostEstimateInput, pricing: PricingSettings | null): CostEstimateResult;
}
