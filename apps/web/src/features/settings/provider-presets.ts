import type { Modality } from '@cutdesk/shared';

export type ProviderAdapterId =
  | 'gemini-vertex'
  | 'grok-build'
  | 'openai-codex'
  | 'openai-chatgpt'
  | 'claude-oauth'
  | 'openai-compat'
  | 'fish-audio'
  | 'mock-studio';

export const GCP_LOCATIONS = ['global', 'us-central1', 'asia-northeast1', 'europe-west4'] as const;

/** GCP Vertex AI 各模态旗舰推荐模型（按最新版本置顶） */
export const GCP_RECOMMENDED_MODELS: Record<Modality, readonly string[]> = {
  image: [
    'gemini-nano-banana-3',
    'gemini-nano-banana-2.1',
    'gemini-3.1-flash-image',
    'gemini-3-pro-image',
    'gemini-2.5-flash-image',
  ],
  video: [
    'gemini-omni-1.2-flash',
    'veo-3.1-generate-001',
    'veo-3.1-fast-generate-001',
    'veo-3.1-lite-generate-001',
  ],
  text: ['gemini-3.8-flash', 'gemini-4-argon', 'gemini-2.5-pro', 'gemini-2.5-flash'],
  tts: ['gemini-3.8-flash-tts', 'gemini-2.5-flash-tts', 'gemini-2.5-pro-tts'],
};

/** Grok Build（SuperGrok 订阅 OAuth）支持模态与推荐旗舰模型 */
export const GROK_RECOMMENDED_MODELS: Record<'text' | 'image' | 'video', readonly string[]> = {
  text: ['grok-4.7', 'grok-4.6', 'grok-4.5'],
  image: ['grok-imagine-image-2.0', 'grok-imagine-image'],
  video: ['grok-imagine-video-1.5', 'grok-imagine-video-1.5-lite', 'grok-imagine-video'],
};

export interface QuickProviderTemplate {
  label: string;
  providerId: ProviderAdapterId;
  modality: Modality;
  name: string;
  baseUrl: string;
  defaultModel: string;
}

export const QUICK_PROVIDER_TEMPLATES: readonly QuickProviderTemplate[] = [
  {
    label: 'Google Vertex AI',
    providerId: 'gemini-vertex',
    modality: 'text',
    name: 'Google Vertex AI',
    baseUrl: '',
    defaultModel: 'gemini-3.8-flash',
  },
  {
    label: 'Grok Build（SuperGrok）',
    providerId: 'grok-build',
    modality: 'text',
    name: 'Grok Build（SuperGrok 文本）',
    baseUrl: 'https://api.x.ai/v1',
    defaultModel: 'grok-4.7',
  },
  {
    label: 'CLIProxyAPI 本地订阅网关',
    providerId: 'openai-compat',
    modality: 'text',
    name: 'CLIProxyAPI 本地订阅网关',
    baseUrl: 'http://127.0.0.1:8317/v1',
    defaultModel: 'gpt-5',
  },
  {
    label: 'OpenAI 兼容中转',
    providerId: 'openai-compat',
    modality: 'text',
    name: 'OpenAI 兼容渠道',
    baseUrl: 'https://api.openai.com',
    defaultModel: 'gpt-4.1',
  },
  {
    label: 'Fish Audio TTS',
    providerId: 'fish-audio',
    modality: 'tts',
    name: 'Fish Audio 角色配音',
    baseUrl: 'https://api.fish.audio',
    defaultModel: 'speech-1.6',
  },
  {
    label: '本地模拟演示',
    providerId: 'mock-studio',
    modality: 'video',
    name: '本地零密钥演示',
    baseUrl: '',
    defaultModel: 'mock-studio-v1',
  },
];

export interface ProviderBadgeMeta {
  label: string;
  cls: string;
}

/** 渠道适配器视觉配色徽章映射 */
export const PROVIDER_BADGE_MAP: Readonly<Record<string, ProviderBadgeMeta>> = {
  'grok-build': {
    label: 'SuperGrok OAuth',
    cls: 'border-violet-400/45 bg-violet-500/18 text-violet-300',
  },
  'openai-codex': {
    label: 'ChatGPT 订阅',
    cls: 'border-emerald-400/45 bg-emerald-500/16 text-emerald-300',
  },
  'openai-chatgpt': {
    label: 'OpenAI 订阅',
    cls: 'border-teal-400/45 bg-teal-500/16 text-teal-300',
  },
  'claude-oauth': {
    label: 'Claude 订阅',
    cls: 'border-amber-400/45 bg-amber-500/16 text-amber-300',
  },
  'gemini-vertex': {
    label: 'Google Vertex',
    cls: 'border-sky-400/45 bg-sky-500/16 text-sky-300',
  },
  'colab-bridge': {
    label: 'Colab GPU',
    cls: 'border-emerald-400/45 bg-emerald-500/16 text-emerald-300',
  },
  'openai-compat': {
    label: 'OpenAI 兼容',
    cls: 'border-amber-400/45 bg-amber-500/15 text-amber-300',
  },
  'fish-audio': {
    label: 'Fish Audio',
    cls: 'border-rose-400/45 bg-rose-500/16 text-rose-300',
  },
  'mock-studio': {
    label: 'Mock 演示',
    cls: 'border-slate-400/35 bg-slate-500/15 text-slate-300',
  },
};

export const MODALITY_CONSOLE_CARDS = [
  { key: 'text', title: '文本模型' },
  { key: 'image', title: '图像模型' },
  { key: 'video', title: '视频模型' },
  { key: 'tts', title: '语音模型' },
] as const;
