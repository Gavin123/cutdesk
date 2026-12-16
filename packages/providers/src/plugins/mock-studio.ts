import type { VideoRelayChannelProfile } from '@cutdesk/shared';
import { resolveVideoCapabilities } from '../capabilities/resolver.js';
import { compileVideoPromptPlan } from '../dialects/prompt-compiler.js';
import { compileImageStylePrompt } from '../dialects/style-splitter.js';
import { estimateProviderCost } from '../pricing/cost-estimator.js';
import { ProviderError } from '../transports/ports.js';
import type {
  CutDeskProviderPlugin,
  DiscoveredModelSpec,
  TtsVoiceItem,
  VideoPollResult,
} from '../types.js';
import { buildVideoDryRunPreview } from '../wire-profiles/dry-run.js';
import { filterPresetTtsVoices } from './tts-voice-filter.js';

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** 纯 TS Base64 编码器（严守 @cutdesk/providers 零 Node 与 DOM 依赖约束） */
function encodeBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    const n = (b0 << 16) | ((b1 ?? 0) << 8) | (b2 ?? 0);
    out += BASE64_ALPHABET[(n >> 18) & 63]!;
    out += BASE64_ALPHABET[(n >> 12) & 63]!;
    out += b1 === undefined ? '=' : BASE64_ALPHABET[(n >> 6) & 63]!;
    out += b2 === undefined ? '=' : BASE64_ALPHABET[n & 63]!;
  }
  return out;
}

/** 计算 PNG Chunk 标准 IEEE CRC-32 */
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i]!;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** 构造单个带长度与 CRC32 校验的 PNG Chunk */
function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  const len = data.length;
  chunk[0] = (len >>> 24) & 0xff;
  chunk[1] = (len >>> 16) & 0xff;
  chunk[2] = (len >>> 8) & 0xff;
  chunk[3] = len & 0xff;
  for (let i = 0; i < 4; i += 1) chunk[4 + i] = type.charCodeAt(i);
  chunk.set(data, 8);
  const checksum = crc32(chunk.subarray(4, 8 + len));
  chunk[8 + len] = (checksum >>> 24) & 0xff;
  chunk[9 + len] = (checksum >>> 16) & 0xff;
  chunk[10 + len] = (checksum >>> 8) & 0xff;
  chunk[11 + len] = checksum & 0xff;
  return chunk;
}

/** 按 seed 生成字节唯一、可被 sharp 与浏览器原生解码的合法 1x1 RGB PNG Base64（避免 sha256 碰撞误判） */
function buildUniqueMockPngBase64(seed: string): string {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const r = (hash >>> 16) & 0xff;
  const g = (hash >>> 8) & 0xff;
  const b = hash & 0xff;

  const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = makePngChunk(
    'IHDR',
    new Uint8Array([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]),
  );

  // 未压缩 DEFLATE stored block 封装 1x1 RGB 扫描行 [filter=0, r, g, b] + Adler32
  const rawScanline = new Uint8Array([0, r, g, b]);
  let s1 = 1;
  let s2 = 0;
  for (let i = 0; i < rawScanline.length; i += 1) {
    s1 = (s1 + rawScanline[i]!) % 65521;
    s2 = (s2 + s1) % 65521;
  }
  const adler = ((s2 << 16) | s1) >>> 0;
  const zlib = new Uint8Array([
    0x78,
    0x01,
    0x01,
    0x04,
    0x00,
    0xfb,
    0xff,
    0x00,
    r,
    g,
    b,
    (adler >>> 24) & 0xff,
    (adler >>> 16) & 0xff,
    (adler >>> 8) & 0xff,
    adler & 0xff,
  ]);
  const idat = makePngChunk('IDAT', zlib);
  const iend = makePngChunk('IEND', new Uint8Array(0));

  const png = new Uint8Array(signature.length + ihdr.length + idat.length + iend.length);
  let offset = 0;
  for (const part of [signature, ihdr, idat, iend]) {
    png.set(part, offset);
    offset += part.length;
  }
  return encodeBase64(png);
}

/** 按时长生成标准 16kHz 单声道 16-bit PCM WAV Base64（可供原生 FFmpeg / 浏览器直接解码与精确控时） */
function buildMockToneWavBase64(durationSec: number): { base64: string; durationMs: number } {
  const sampleRate = 16_000;
  const clampedSec = Math.max(0.4, Math.min(8, durationSec));
  const numSamples = Math.round(sampleRate * clampedSec);
  const dataBytes = numSamples * 2;
  const wav = new Uint8Array(44 + dataBytes);
  const view = new DataView(wav.buffer);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) wav[offset + i] = text.charCodeAt(i);
  };
  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < numSamples; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * 220 * i) / sampleRate) * 2400);
    view.setInt16(44 + i * 2, sample, true);
  }
  return { base64: encodeBase64(wav), durationMs: Math.round((numSamples / sampleRate) * 1000) };
}

const MOCK_TTS_VOICES: readonly TtsVoiceItem[] = [
  {
    voiceId: 'mock_hero_male',
    name: '演练青年男声',
    language: 'zh-CN',
    gender: 'male',
    tags: ['男声', '青年', '古风', '侠客', '温润'],
    description: '清朗温润的古风侠客与青年男主音色',
  },
  {
    voiceId: 'mock_hero_female',
    name: '演练清亮女声',
    language: 'zh-CN',
    gender: 'female',
    tags: ['女声', '清亮', '清冷', '御姐', '干练'],
    description: '清亮干练的御姐与女总裁音色',
  },
  {
    voiceId: 'mock_boss_male',
    name: '演练沉稳霸总男声',
    language: 'zh-CN',
    gender: 'male',
    tags: ['男声', '沉稳', '霸总', '冷峻', '反派'],
    description: '低沉沉稳的霸总、侍卫与冷峻反派男声',
  },
  {
    voiceId: 'mock_elder_male',
    name: '演练沧桑长者男声',
    language: 'zh-CN',
    gender: 'male',
    tags: ['男声', '长者', '沧桑', '旁白', '低沉'],
    description: '厚重沧桑的长者与旁白男声',
  },
  {
    voiceId: 'mock_gentle_female',
    name: '演练温婉古风女声',
    language: 'zh-CN',
    gender: 'female',
    tags: ['女声', '温婉', '古风', '温柔', '现代'],
    description: '温婉柔和的古风与现代女主音色',
  },
  {
    voiceId: 'mock_girl_female',
    name: '演练明快少女女声',
    language: 'zh-CN',
    gender: 'female',
    tags: ['女声', '少女', '明快', '甜美', '活力'],
    description: '明快清甜的活力少女音色',
  },
];

const MOCK_DEFAULT_RELAY: VideoRelayChannelProfile = {
  wireProfileId: 'openai-videos-v1',
  mediaTransport: { mode: 'inline-data-uri' },
};

interface MockVideoTaskState {
  polls: number;
  cancelled: boolean;
  compiledPrompt: string;
}

/** 创建零密钥全模态确定性模拟插件（用于 M0 联调、自动化测试与新手开拍演练） */
export function createMockStudioPlugin(): CutDeskProviderPlugin {
  let seq = 0;
  let imageSeq = 0;
  const tasks = new Map<string, MockVideoTaskState>();

  return {
    id: 'mock-studio',
    displayName: 'CutDesk 模拟演练工坊（零密钥）',
    supportedModalities: ['text', 'image', 'video', 'tts'],
    authSchema: [],

    async probeConnection() {
      return {
        ok: true,
        latencyMs: 1,
        message: '模拟演练通道就绪，可直接体验全流程生成与任务取消。',
        modelCount: 4,
      };
    },

    async discoverModels(): Promise<DiscoveredModelSpec[]> {
      return [
        { modelId: 'mock-director-text', displayName: 'Mock Director LLM', modality: 'text' },
        { modelId: 'mock-still-image', displayName: 'Mock Still Image', modality: 'image' },
        {
          modelId: 'mock-seedance-2.5',
          displayName: 'Mock Seedance 2.5',
          modality: 'video',
          resolvedVideoCapabilities: resolveVideoCapabilities({ modelId: 'seedance-2.5' }),
        },
        { modelId: 'mock-voice-tts', displayName: 'Mock Studio TTS', modality: 'tts' },
      ];
    },

    text: {
      async generateText(req) {
        return {
          text: `[Mock:${req.modelId}] 已接收指令：${req.userPrompt.slice(0, 120)}`,
          inputTokens: Math.max(10, Math.ceil(req.userPrompt.length / 2)),
          outputTokens: 32,
        };
      },
    },

    image: {
      async generateImage(req) {
        const styled = compileImageStylePrompt({
          basePrompt: req.prompt,
          visualStylePreset: req.visualStylePreset,
          negativePrompt: req.negativePrompt,
        });
        imageSeq += 1;
        const editSeed = req.sourceImage
          ? `edit:${req.sourceImage.mediaFileId}:${req.maskImage?.mediaFileId ?? ''}:${req.prompt}`
          : '';
        return {
          imageBase64: buildUniqueMockPngBase64(`${imageSeq}:${req.modelId}:${styled.prompt}:${editSeed}`),
          mimeType: 'image/png',
          compiledPrompt: styled.prompt,
        };
      },
    },

    video: {
      async dryRunRequest(req, ctx) {
        const profile = ctx.config.relayProfile ?? MOCK_DEFAULT_RELAY;
        return buildVideoDryRunPreview({
          baseUrl: ctx.config.baseUrl ?? 'https://mock.cutdesk.local',
          apiKey: ctx.config.apiKey,
          profile,
          request: req,
        });
      },

      async submitTask(req, ctx) {
        const profile = ctx.config.relayProfile ?? MOCK_DEFAULT_RELAY;
        const capabilities = resolveVideoCapabilities({
          modelId: req.modelId,
          discoveredDescription: req.discoveredDescription,
          channelOverrides: profile.capabilityOverrides,
        });
        const plan = compileVideoPromptPlan(req, capabilities, profile.promptDialectOverride);
        seq += 1;
        const externalTaskId = `mock_vid_${seq}`;
        tasks.set(externalTaskId, {
          polls: 0,
          cancelled: false,
          compiledPrompt: plan.compiledPrompt,
        });
        return {
          status: 'queued',
          externalTaskId,
          compiledPrompt: plan.compiledPrompt,
          warnings: plan.warnings,
        };
      },

      async pollTask(externalTaskId): Promise<VideoPollResult> {
        const state = tasks.get(externalTaskId);
        if (!state) {
          throw new ProviderError('JOB_NOT_FOUND', `模拟视频任务 "${externalTaskId}" 不存在。`);
        }
        if (state.cancelled) {
          return {
            status: 'failed',
            progressPct: 0,
            errorCode: 'CANCELLED',
            errorMessage: '任务已被用户取消。',
          };
        }
        state.polls += 1;
        if (state.polls === 1) {
          return { status: 'polling', progressPct: 35 };
        }
        if (state.polls === 2) {
          return { status: 'polling', progressPct: 75 };
        }
        return {
          status: 'succeeded',
          progressPct: 100,
          videoUrl: `https://mock.cutdesk.local/videos/${externalTaskId}.mp4`,
        };
      },

      async cancelTask(externalTaskId) {
        const state = tasks.get(externalTaskId);
        if (state) {
          state.cancelled = true;
        }
      },
    },

    tts: {
      async listVoices(_ctx, query) {
        return filterPresetTtsVoices(MOCK_TTS_VOICES, query);
      },
      async synthesize(req) {
        const speed = req.speed && req.speed > 0 ? req.speed : 1.0;
        const rawSec = Math.max(0.8, (req.text.length * 0.22) / speed);
        const generated = buildMockToneWavBase64(rawSec);
        return {
          audioBase64: generated.base64,
          mimeType: 'audio/wav',
          durationMs: generated.durationMs,
        };
      },
    },

    estimateCost(req, pricing) {
      return estimateProviderCost(req, pricing);
    },
  };
}
