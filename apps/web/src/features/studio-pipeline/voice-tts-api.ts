import type { DialogueLine, TtsDurationMode, VoiceBinding } from '@cutdesk/shared';
import { apiRequest, withMediaAuthToken } from '../../api/http.js';

export type TtsVoiceGender = 'male' | 'female' | 'neutral';

export interface TtsVoiceItem {
  voiceId: string;
  name: string;
  language?: string;
  previewUrl?: string;
  tags?: string[];
  description?: string;
  gender?: TtsVoiceGender;
  authorName?: string;
  taskCount?: number;
}

export interface TtsChannelWithVoices {
  providerConfigId: string;
  providerId: string;
  name: string;
  defaultModel: string | null;
  voices: TtsVoiceItem[];
  error: string | null;
}

export interface VoiceSearchParams {
  providerConfigId?: string;
  q?: string;
  language?: string;
  tag?: string;
  selfOnly?: boolean;
  page?: number;
  pageSize?: number;
  refresh?: boolean;
}

export interface VoiceSearchResult {
  providerConfigId: string;
  providerId: string;
  channelName: string;
  page: number;
  pageSize: number;
  cached: boolean;
  voices: TtsVoiceItem[];
}

export interface TtsPreviewRequest {
  providerConfigId: string;
  voiceId: string;
  text: string;
  speed: number;
  modelId?: string;
  stylePrompt?: string;
  targetDurationSec?: number | null;
  durationMode?: TtsDurationMode;
}

export interface TtsPreviewResponse {
  audioBase64: string;
  mimeType: string;
  durationMs: number;
  actualDurationSec: number;
  targetDurationSec: number | null;
  appliedSpeed: number;
  durationAdjusted: boolean;
}

export interface ScoredVoiceCandidate extends TtsVoiceItem {
  score: number;
  alreadyUsed: boolean;
}

export interface CharacterVoiceSuggestion {
  providerConfigId: string;
  providerId: string;
  channelName: string;
  voiceId: string;
  voiceName: string;
  baseSpeed: number;
  stylePrompt: string;
  sampleText: string;
  archetype: string;
  gender: TtsVoiceGender;
  reason: string;
  candidates: ScoredVoiceCandidate[];
}

export interface AutoAssignVoiceItemResult {
  assetId: string;
  assetName: string;
  voiceId: string;
  voiceName: string;
  archetype: string;
  gender: TtsVoiceGender;
  stylePrompt: string;
  sampleText: string;
  reason: string;
}

export interface AutoAssignVoicesResult {
  assignedCount: number;
  skippedCount: number;
  results: AutoAssignVoiceItemResult[];
}

/** 24~40 位十六进制 Fish Audio 克隆音色 ID 格式 */
export const FISH_CLONE_ID_RE = /^[0-9a-f]{24,40}$/i;

export function isFishCloneVoiceId(raw: string): boolean {
  return FISH_CLONE_ID_RE.test(raw.trim());
}

/** 构造经后端代理且附带鉴权令牌的官方样本音频 URL */
export function buildSampleAudioUrl(previewUrl: string): string {
  return withMediaAuthToken(`/api/v1/studio/tts/sample-audio?url=${encodeURIComponent(previewUrl)}`);
}

/** 规范化目标配音秒数（限定 0.5~60s，非法或留空返回 null） */
export function sanitizeTargetDurationSec(raw: number | string | null | undefined): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(num) || num < 0.5 || num > 60) return null;
  return Math.round(num * 100) / 100;
}

/** 将分镜镜长夹紧到合法台词控时区间（0.5~60s） */
export function clampShotDurationForDialogue(shotDurationSec: number): number {
  const num = Number.isFinite(shotDurationSec) ? shotDurationSec : 5;
  const clamped = Math.min(60, Math.max(0.5, num));
  return Math.round(clamped * 100) / 100;
}

/** 构造完整落库的角色 VoiceBinding 契约对象 */
export function buildVoiceBindingPayload(input: {
  providerConfigId: string;
  voiceId: string;
  voiceName?: string;
  baseSpeed: number;
  stylePrompt?: string;
  targetDurationSec?: number | string | null;
  durationMode: TtsDurationMode;
}): VoiceBinding {
  const trimmedName = input.voiceName?.trim();
  const trimmedStyle = input.stylePrompt?.trim();
  const safeDuration = input.durationMode === 'natural' ? null : sanitizeTargetDurationSec(input.targetDurationSec);
  const resolvedMode: TtsDurationMode = safeDuration !== null ? input.durationMode : 'natural';
  return {
    providerConfigId: input.providerConfigId,
    voiceId: input.voiceId.trim(),
    baseSpeed: Math.min(2, Math.max(0.5, Number.isFinite(input.baseSpeed) ? input.baseSpeed : 1)),
    ...(trimmedName ? { voiceName: trimmedName.slice(0, 120) } : {}),
    ...(trimmedStyle ? { stylePrompt: trimmedStyle.slice(0, 200) } : {}),
    targetDurationSec: safeDuration,
    durationMode: resolvedMode,
  };
}

/** 清洗并序列化分镜台词列表，完整保留合法控时秒数与控时模式 */
export function sanitizeDialogueLines(lines: DialogueLine[]): DialogueLine[] {
  return lines
    .filter((line) => line.text.trim().length > 0)
    .map((line) => {
      const safeTarget = sanitizeTargetDurationSec(line.targetDurationSec);
      const safeMode: TtsDurationMode | undefined =
        safeTarget !== null ? (line.durationMode === 'stretch' ? 'stretch' : 'fit') : undefined;
      return {
        lineId: line.lineId,
        characterAssetId: line.characterAssetId,
        speakerName: line.speakerName.trim() || '旁白',
        text: line.text.trim(),
        ...(line.emotion?.trim() ? { emotion: line.emotion.trim() } : {}),
        ...(typeof line.speedOverride === 'number' && Number.isFinite(line.speedOverride)
          ? { speedOverride: line.speedOverride }
          : {}),
        ...(safeTarget !== null ? { targetDurationSec: safeTarget, durationMode: safeMode } : {}),
      };
    });
}

/** 将单条台词的控时目标一键对齐到当前分镜时长 */
export function applyShotDurationToDialogue(line: DialogueLine, shotDurationSec: number): void {
  line.targetDurationSec = clampShotDurationForDialogue(shotDurationSec);
  if (!line.durationMode || line.durationMode === 'natural') {
    line.durationMode = 'fit';
  }
}

export function formatVoiceGender(gender?: TtsVoiceGender): string {
  if (gender === 'female') return '女声';
  if (gender === 'male') return '男声';
  if (gender === 'neutral') return '中性';
  return '';
}

export function formatVoiceTaskCount(count?: number): string {
  if (typeof count !== 'number' || !Number.isFinite(count) || count <= 0) return '';
  if (count >= 10_000) return `${(count / 10_000).toFixed(1)}万次`;
  return `${count}次`;
}

// --- 全局互斥单 <audio> 样本试听播放器（确保切换音色或卸载组件时自动停播释放） ---
let sharedSampleAudio: HTMLAudioElement | null = null;
let sharedSampleKey: string | null = null;
let sharedStopHook: (() => void) | null = null;

/** 停止当前正在播放的官方样本音频并清理事件句柄 */
export function stopExclusiveSampleAudio(onlyKey?: string): void {
  if (onlyKey && sharedSampleKey !== onlyKey) return;
  const audio = sharedSampleAudio;
  const prevHook = sharedStopHook;
  sharedSampleAudio = null;
  sharedSampleKey = null;
  sharedStopHook = null;
  if (audio) {
    audio.onended = null;
    audio.onerror = null;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
  }
  prevHook?.();
}

/** 播放官方样本音频（自动互斥停掉上一个正在播放的样本） */
export function playExclusiveSampleAudio(
  key: string,
  previewUrl: string,
  callbacks: { onStop: () => void; onError: (message: string) => void },
): void {
  stopExclusiveSampleAudio();
  const audio = new Audio(buildSampleAudioUrl(previewUrl));
  sharedSampleAudio = audio;
  sharedSampleKey = key;
  sharedStopHook = callbacks.onStop;

  audio.onended = () => {
    stopExclusiveSampleAudio(key);
  };
  audio.onerror = () => {
    stopExclusiveSampleAudio(key);
    callbacks.onError('官方样本音频播放失败，可尝试直接合成试听');
  };
  void audio.play().catch(() => {
    stopExclusiveSampleAudio(key);
    callbacks.onError('浏览器拦截或无法加载该样本音频');
  });
}

/** 拉取已启用 TTS 渠道及默认音色 */
export function fetchTtsChannels(): Promise<TtsChannelWithVoices[]> {
  return apiRequest<TtsChannelWithVoices[]>('/api/v1/studio/tts/channels');
}

/** 多条件实网/本地搜索音色 */
export function searchTtsVoices(params: VoiceSearchParams): Promise<VoiceSearchResult> {
  const qs = new URLSearchParams();
  if (params.providerConfigId) qs.set('providerConfigId', params.providerConfigId);
  if (params.q?.trim()) qs.set('q', params.q.trim());
  if (params.language) qs.set('language', params.language);
  if (params.tag) qs.set('tag', params.tag);
  if (params.selfOnly) qs.set('selfOnly', '1');
  if (params.page && params.page > 0) qs.set('page', String(params.page));
  if (params.pageSize && params.pageSize > 0) qs.set('pageSize', String(params.pageSize));
  if (params.refresh) qs.set('refresh', '1');
  const query = qs.toString();
  return apiRequest<VoiceSearchResult>(`/api/v1/studio/tts/voices/search${query ? `?${query}` : ''}`);
}

/** 合成单角色控时试听音频 */
export function previewTtsVoice(body: TtsPreviewRequest): Promise<TtsPreviewResponse> {
  return apiRequest<TtsPreviewResponse>('/api/v1/studio/tts/preview', {
    method: 'POST',
    body,
  });
}

/** 按剧本与角色人设推荐默认音色 */
export function fetchCharacterVoiceSuggest(
  assetId: string,
  params?: { providerConfigId?: string; refresh?: boolean },
): Promise<CharacterVoiceSuggestion> {
  const qs = new URLSearchParams();
  if (params?.providerConfigId) qs.set('providerConfigId', params.providerConfigId);
  if (params?.refresh) qs.set('refresh', '1');
  const query = qs.toString();
  return apiRequest<CharacterVoiceSuggestion>(`/api/v1/studio/assets/${assetId}/voice-suggest${query ? `?${query}` : ''}`);
}

/** 一键为全剧角色分配不撞声默认配音 */
export function autoAssignProjectVoices(
  projectId: string,
  body: { providerConfigId?: string; overwriteExisting?: boolean },
): Promise<AutoAssignVoicesResult> {
  return apiRequest<AutoAssignVoicesResult>(`/api/v1/studio/projects/${projectId}/assets/auto-assign-voices`, {
    method: 'POST',
    body,
  });
}

/** 保存或解绑单个角色的配音音色 */
export function saveAssetVoiceBinding(assetId: string, voiceBinding: VoiceBinding | null): Promise<void> {
  return apiRequest<void>(`/api/v1/studio/assets/${assetId}/voice-binding`, {
    method: 'PUT',
    body: { voiceBinding },
  });
}
