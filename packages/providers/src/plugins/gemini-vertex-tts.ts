import { ProviderError } from '../transports/ports.js';
import type {
  ProviderContext,
  TtsModalityAdapter,
  TtsSynthesizeRequest,
  TtsSynthesizeResult,
  TtsVoiceItem,
  TtsVoiceSearchQuery,
} from '../types.js';
import { filterPresetTtsVoices } from './tts-voice-filter.js';
import { extractHttpFailure } from '../wire-profiles/extractor.js';
import {
  buildModelEndpointUrl,
  resolveGeminiAuthAndEndpoint,
  resolveVertexBaseUrlForLocation,
  safeParseJson,
} from './gemini-vertex-helpers.js';

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64_CHARS.length; i += 1) {
    table[BASE64_CHARS.charCodeAt(i)] = i;
  }
  return table;
})();

const DEFAULT_TTS_MODEL = 'gemini-2.5-flash-preview-tts';
const DEFAULT_PCM_SAMPLE_RATE = 24_000;
const DEFAULT_PCM_CHANNELS = 1;
const PCM_BITS_PER_SAMPLE = 16;

/** Gemini 2.5 Preview TTS 精选内置多语言音色目录 */
export const GEMINI_TTS_VOICES: readonly TtsVoiceItem[] = [
  {
    voiceId: 'Kore',
    name: 'Kore · 坚定沉稳女声',
    language: 'multilingual',
    gender: 'female',
    tags: ['女声', '御姐', '沉稳', '坚定', '干练'],
    description: '坚定沉稳的御姐女声，吐字清晰果断，适合女总裁、女侠与高冷女主',
  },
  {
    voiceId: 'Puck',
    name: 'Puck · 明快活力青年男声',
    language: 'multilingual',
    gender: 'male',
    tags: ['男声', '少年', '活力', '明快', '爽朗'],
    description: '明快有活力的青年与少年男声，富有朝气与表现力',
  },
  {
    voiceId: 'Zephyr',
    name: 'Zephyr · 清亮通透女声',
    language: 'multilingual',
    gender: 'female',
    tags: ['女声', '清亮', '清冷', '通透', '古风'],
    description: '清亮通透、略带清冷感的气质女声，适合清冷女主与仙侠角色',
  },
  {
    voiceId: 'Aoede',
    name: 'Aoede · 温润自然叙事女声',
    language: 'multilingual',
    gender: 'female',
    tags: ['女声', '温婉', '古风', '叙事', '温润'],
    description: '温润自然的叙事女声，适合温婉古风女主与细腻独白',
  },
  {
    voiceId: 'Fenrir',
    name: 'Fenrir · 浑厚激昂硬朗男声',
    language: 'multilingual',
    gender: 'male',
    tags: ['男声', '硬朗', '侠客', '霸总', '古风'],
    description: '浑厚激昂的硬朗男声，适合古风侠客、将军与气场强硬的男主',
  },
  {
    voiceId: 'Charon',
    name: 'Charon · 低沉冷静旁白男声',
    language: 'multilingual',
    gender: 'male',
    tags: ['男声', '低沉', '冷峻', '反派', '旁白'],
    description: '低沉冷静的磁性男声，适合冷峻反派、侍卫与深沉旁白',
  },
  {
    voiceId: 'Leda',
    name: 'Leda · 轻盈清甜少女女声',
    language: 'multilingual',
    gender: 'female',
    tags: ['女声', '少女', '清甜', '明快', '灵动'],
    description: '轻盈清甜的少女音色，灵动俏皮，适合活泼少女与妹妹角色',
  },
  {
    voiceId: 'Orus',
    name: 'Orus · 干练果断中年男声',
    language: 'multilingual',
    gender: 'male',
    tags: ['男声', '沉稳', '霸总', '权谋', '温润'],
    description: '干练果断的成熟男声，适合沉稳霸总、权谋王爷与精英男主',
  },
  {
    voiceId: 'Sulafat',
    name: 'Sulafat · 温暖柔和治愈女声',
    language: 'multilingual',
    gender: 'female',
    tags: ['女声', '温柔', '治愈', '现代', '柔和'],
    description: '温暖柔和的现代治愈女声，亲切自然，适合现代都市与暖心女主',
  },
  {
    voiceId: 'Algenib',
    name: 'Algenib · 沙哑沧桑长者男声',
    language: 'multilingual',
    gender: 'male',
    tags: ['男声', '长者', '沧桑', '沙哑', '旁白'],
    description: '沙哑沧桑的长者与老戏骨音色，厚重沉郁，适合师父、掌门与历史旁白',
  },
];

/** 纯 ES2023 Base64 解码器（严守 @cutdesk/providers 零 Node 与 DOM 依赖） */
export function decodeBase64ToBytes(input: string): Uint8Array {
  const cleaned = input.replace(/\s+/g, '');
  if (cleaned.length === 0) return new Uint8Array(0);
  const padLen = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0;
  const outLen = Math.floor((cleaned.length * 3) / 4) - padLen;
  const out = new Uint8Array(Math.max(0, outLen));

  let outIdx = 0;
  for (let i = 0; i < cleaned.length; i += 4) {
    const c0 = cleaned.charCodeAt(i);
    const c1 = cleaned.charCodeAt(i + 1);
    const c2 = cleaned.charCodeAt(i + 2);
    const c3 = cleaned.charCodeAt(i + 3);
    const v0 = c0 < 128 ? (BASE64_LOOKUP[c0] ?? 0) : 0;
    const v1 = c1 < 128 ? (BASE64_LOOKUP[c1] ?? 0) : 0;
    const v2 = c2 === 61 || Number.isNaN(c2) ? 0 : c2 < 128 ? (BASE64_LOOKUP[c2] ?? 0) : 0;
    const v3 = c3 === 61 || Number.isNaN(c3) ? 0 : c3 < 128 ? (BASE64_LOOKUP[c3] ?? 0) : 0;
    const triplet = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;

    if (outIdx < outLen) out[outIdx++] = (triplet >>> 16) & 0xff;
    if (outIdx < outLen) out[outIdx++] = (triplet >>> 8) & 0xff;
    if (outIdx < outLen) out[outIdx++] = triplet & 0xff;
  }
  return out;
}

/** 纯 ES2023 Base64 编码器 */
export function encodeBytesToBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    const n = (b0 << 16) | ((b1 ?? 0) << 8) | (b2 ?? 0);
    out += BASE64_CHARS[(n >>> 18) & 63]!;
    out += BASE64_CHARS[(n >>> 12) & 63]!;
    out += b1 === undefined ? '=' : BASE64_CHARS[(n >>> 6) & 63]!;
    out += b2 === undefined ? '=' : BASE64_CHARS[n & 63]!;
  }
  return out;
}

/** 写入 4 字节 ASCII 标识至 WAV 头缓冲 */
function writeAscii4(target: Uint8Array, offset: number, text: string): void {
  for (let i = 0; i < 4; i += 1) {
    target[offset + i] = text.charCodeAt(i);
  }
}

/** 将裸 PCM 16-bit LE Base64 封装标准 44 字节 RIFF/WAVE 头并返回 audio/wav Base64 与精确时长 */
export function wrapPcm16AsWavBase64(
  pcmBase64: string,
  sampleRate = DEFAULT_PCM_SAMPLE_RATE,
  channels = DEFAULT_PCM_CHANNELS,
): { wavBase64: string; durationMs: number } {
  const pcmBytes = decodeBase64ToBytes(pcmBase64);
  const blockAlign = channels * (PCM_BITS_PER_SAMPLE / 8);
  const byteRate = sampleRate * blockAlign;
  const wavBytes = new Uint8Array(44 + pcmBytes.length);
  const view = new DataView(wavBytes.buffer);

  writeAscii4(wavBytes, 0, 'RIFF');
  view.setUint32(4, 36 + pcmBytes.length, true);
  writeAscii4(wavBytes, 8, 'WAVE');
  writeAscii4(wavBytes, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, PCM_BITS_PER_SAMPLE, true);
  writeAscii4(wavBytes, 36, 'data');
  view.setUint32(40, pcmBytes.length, true);
  wavBytes.set(pcmBytes, 44);

  const durationMs = byteRate > 0 ? Math.round((pcmBytes.length / byteRate) * 1000) : 0;
  return {
    wavBase64: encodeBytesToBase64(wavBytes),
    durationMs,
  };
}

/** 检测上游音频 MIME 是否为裸 PCM / audio/L16 并提取采样率与声道数 */
function parsePcmMimeParams(mimeType: string): { isPcm: boolean; sampleRate: number; channels: number } {
  const lower = mimeType.toLowerCase();
  const isPcm = lower.includes('audio/l16') || lower.includes('audio/pcm') || lower.includes('codec=pcm');
  if (!isPcm) {
    return { isPcm: false, sampleRate: DEFAULT_PCM_SAMPLE_RATE, channels: DEFAULT_PCM_CHANNELS };
  }
  const rateMatch = lower.match(/rate=(\d+)/);
  const chanMatch = lower.match(/channels=(\d+)/);
  const sampleRate = rateMatch?.[1] ? Number(rateMatch[1]) : DEFAULT_PCM_SAMPLE_RATE;
  const channels = chanMatch?.[1] ? Number(chanMatch[1]) : DEFAULT_PCM_CHANNELS;
  return {
    isPcm: true,
    sampleRate: Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : DEFAULT_PCM_SAMPLE_RATE,
    channels: Number.isFinite(channels) && channels > 0 ? channels : DEFAULT_PCM_CHANNELS,
  };
}

/** 创建 Gemini 2.5 Preview TTS 语音合成适配器 */
export function createGeminiVertexTtsAdapter(): TtsModalityAdapter {
  return {
    async listVoices(_ctx: ProviderContext, query?: TtsVoiceSearchQuery): Promise<TtsVoiceItem[]> {
      return filterPresetTtsVoices(GEMINI_TTS_VOICES, query);
    },

    async synthesize(req: TtsSynthesizeRequest, ctx: ProviderContext): Promise<TtsSynthesizeResult> {
      const resolved = await resolveGeminiAuthAndEndpoint(ctx);
      const modelId = req.modelId.trim() || ctx.config.defaultModel || DEFAULT_TTS_MODEL;
      const voiceName = req.voiceId.trim() || 'Kore';
      const endpointBaseUrl = /^gemini-3/i.test(modelId)
        ? resolveVertexBaseUrlForLocation(resolved, 'global')
        : resolved.baseUrl;
      const style = req.stylePrompt?.trim();
      const promptText = style ? `请以「${style}」的语气与情绪自然演绎以下台词：\n${req.text}` : req.text;

      const res = await ctx.httpClient.request({
        url: buildModelEndpointUrl(endpointBaseUrl, resolved.isVertex, modelId, 'generateContent'),
        method: 'POST',
        headers: resolved.headers,
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: promptText }] }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName },
              },
            },
          },
        }),
        allowLocalService: ctx.config.isLocalService,
        signal: ctx.signal,
      });

      if (!res.ok) {
        const failure = extractHttpFailure(res);
        throw new ProviderError(failure.code, `Gemini TTS 配音合成失败：${failure.message}`, {
          retryable: failure.retryable,
        });
      }

      const json = safeParseJson<{
        candidates?: Array<{
          content?: {
            parts?: Array<{
              inlineData?: { mimeType?: string; data?: string };
            }>;
          };
        }>;
      }>(res.bodyText, 'Gemini TTS 配音合成');

      const audioPart = json.candidates?.[0]?.content?.parts?.find(
        (part) => typeof part.inlineData?.data === 'string' && part.inlineData.data.length > 0,
      );
      if (!audioPart?.inlineData?.data) {
        throw new ProviderError('PROVIDER_UPSTREAM_ERROR', 'Gemini TTS 未返回音频 inlineData 载荷。');
      }

      const rawMime = audioPart.inlineData.mimeType?.trim() || 'audio/L16;codec=pcm;rate=24000';
      const pcmInfo = parsePcmMimeParams(rawMime);
      if (pcmInfo.isPcm) {
        const wrapped = wrapPcm16AsWavBase64(
          audioPart.inlineData.data,
          pcmInfo.sampleRate,
          pcmInfo.channels,
        );
        return {
          audioBase64: wrapped.wavBase64,
          mimeType: 'audio/wav',
          durationMs: wrapped.durationMs,
        };
      }

      return {
        audioBase64: audioPart.inlineData.data,
        mimeType: rawMime,
      };
    },
  };
}
