import type { VideoModelCapabilities } from '@cutdesk/shared';

export interface VideoFamilyRule {
  readonly family: string;
  readonly matchPatterns: readonly RegExp[];
  readonly capabilities: VideoModelCapabilities;
}

/** 内置主流视频模型家族能力规则库（只认模型家族，绝不绑定中转商域名） */
export const VIDEO_FAMILY_CATALOG: readonly VideoFamilyRule[] = [
  {
    family: 'seedance-2.5',
    matchPatterns: [/seedance[-_.\s]?2\.?5/i, /doubao[-_.]?seedance[-_.]?2[-_.]?5/i],
    capabilities: {
      family: 'seedance-2.5',
      mode: 'omni_reference',
      duration: { kind: 'range', minSec: 4, maxSec: 30, defaultSec: 10 },
      resolutions: ['720p', '1080p'],
      aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'],
      maxRefImages: 9,
      supportsFirstFrame: true,
      supportsLastFrame: true,
      disallowFirstFrameWithRefImages: true,
      supportsRefAudio: true,
      supportsRefVideo: true,
      supportsNativeAudio: true,
      defaultDialect: 'seedance-native',
      maxPromptChars: 1000,
    },
  },
  {
    family: 'seedance-2.0',
    matchPatterns: [/seedance[-_.\s]?2(?:\.?0)?/i, /seedance/i],
    capabilities: {
      family: 'seedance-2.0',
      mode: 'omni_reference',
      duration: { kind: 'range', minSec: 4, maxSec: 15, defaultSec: 8 },
      resolutions: ['720p', '1080p'],
      aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4'],
      maxRefImages: 9,
      supportsFirstFrame: true,
      supportsLastFrame: true,
      disallowFirstFrameWithRefImages: true,
      supportsRefAudio: true,
      supportsRefVideo: true,
      supportsNativeAudio: true,
      defaultDialect: 'seedance-native',
      maxPromptChars: 800,
    },
  },
  {
    family: 'wan',
    matchPatterns: [/\bwan[-_.\s]?\d/i, /wanx/i, /tongyi[-_.]?wan/i],
    capabilities: {
      family: 'wan',
      mode: 'omni_reference',
      duration: { kind: 'range', minSec: 3, maxSec: 15, defaultSec: 5 },
      resolutions: ['720p', '1080p'],
      aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4'],
      maxRefImages: 4,
      supportsFirstFrame: true,
      supportsLastFrame: true,
      disallowFirstFrameWithRefImages: false,
      supportsRefAudio: true,
      supportsRefVideo: false,
      supportsNativeAudio: false,
      defaultDialect: 'wan-native',
      maxPromptChars: 800,
    },
  },
  {
    family: 'sora-2',
    matchPatterns: [/sora[-_.\s]?2/i, /\bsora\b/i],
    capabilities: {
      family: 'sora-2',
      mode: 'frame_i2v',
      duration: { kind: 'range', minSec: 4, maxSec: 20, defaultSec: 8 },
      resolutions: ['720p', '1080p'],
      aspectRatios: ['16:9', '9:16', '1:1'],
      maxRefImages: 1,
      supportsFirstFrame: true,
      supportsLastFrame: false,
      disallowFirstFrameWithRefImages: false,
      supportsRefAudio: false,
      supportsRefVideo: false,
      supportsNativeAudio: true,
      defaultDialect: 'pure-frame-i2v',
      maxPromptChars: 1000,
    },
  },
  {
    family: 'kling',
    matchPatterns: [/kling/i],
    capabilities: {
      family: 'kling',
      mode: 'omni_reference',
      duration: { kind: 'discrete', valuesSec: [5, 10], defaultSec: 5 },
      resolutions: ['720p', '1080p'],
      aspectRatios: ['16:9', '9:16', '1:1'],
      maxRefImages: 4,
      supportsFirstFrame: true,
      supportsLastFrame: true,
      disallowFirstFrameWithRefImages: false,
      supportsRefAudio: false,
      supportsRefVideo: false,
      supportsNativeAudio: false,
      defaultDialect: 'indexed-en',
      maxPromptChars: 800,
    },
  },
  {
    family: 'veo',
    matchPatterns: [/\bveo[-_.\s]?\d?/i],
    capabilities: {
      family: 'veo',
      mode: 'frame_i2v',
      duration: { kind: 'discrete', valuesSec: [4, 6, 8], defaultSec: 6 },
      resolutions: ['720p', '1080p'],
      aspectRatios: ['16:9', '9:16'],
      maxRefImages: 0,
      supportsFirstFrame: true,
      supportsLastFrame: true,
      disallowFirstFrameWithRefImages: false,
      supportsRefAudio: false,
      supportsRefVideo: false,
      supportsNativeAudio: true,
      defaultDialect: 'pure-frame-i2v',
      maxPromptChars: 1000,
    },
  },
  {
    family: 'vidu',
    matchPatterns: [/vidu/i],
    capabilities: {
      family: 'vidu',
      mode: 'omni_reference',
      duration: { kind: 'range', minSec: 4, maxSec: 8, defaultSec: 5 },
      resolutions: ['720p', '1080p'],
      aspectRatios: ['16:9', '9:16', '1:1'],
      maxRefImages: 7,
      supportsFirstFrame: true,
      supportsLastFrame: true,
      disallowFirstFrameWithRefImages: false,
      supportsRefAudio: false,
      supportsRefVideo: false,
      supportsNativeAudio: false,
      defaultDialect: 'indexed-en',
      maxPromptChars: 800,
    },
  },
  {
    family: 'hailuo',
    matchPatterns: [/hailuo/i, /minimax[-_.\s]?video/i, /video-01/i],
    capabilities: {
      family: 'hailuo',
      mode: 'frame_i2v',
      duration: { kind: 'discrete', valuesSec: [6, 10], defaultSec: 6 },
      resolutions: ['720p', '1080p'],
      aspectRatios: ['16:9', '9:16', '1:1'],
      maxRefImages: 0,
      supportsFirstFrame: true,
      supportsLastFrame: false,
      disallowFirstFrameWithRefImages: false,
      supportsRefAudio: false,
      supportsRefVideo: false,
      supportsNativeAudio: false,
      defaultDialect: 'pure-frame-i2v',
      maxPromptChars: 800,
    },
  },
  {
    family: 'luma',
    matchPatterns: [/luma/i, /ray[-_.\s]?2/i],
    capabilities: {
      family: 'luma',
      mode: 'frame_i2v',
      duration: { kind: 'discrete', valuesSec: [5, 9], defaultSec: 5 },
      resolutions: ['720p', '1080p'],
      aspectRatios: ['16:9', '9:16', '1:1'],
      maxRefImages: 0,
      supportsFirstFrame: true,
      supportsLastFrame: true,
      disallowFirstFrameWithRefImages: false,
      supportsRefAudio: false,
      supportsRefVideo: false,
      supportsNativeAudio: false,
      defaultDialect: 'pure-frame-i2v',
      maxPromptChars: 800,
    },
  },
];

/** 未命中已知家族时的保守通用视频能力基线 */
export const GENERIC_VIDEO_CAPABILITIES: VideoModelCapabilities = {
  family: 'generic-video',
  mode: 'frame_i2v',
  duration: { kind: 'range', minSec: 4, maxSec: 10, defaultSec: 5 },
  resolutions: ['720p', '1080p'],
  aspectRatios: ['16:9', '9:16', '1:1'],
  maxRefImages: 0,
  supportsFirstFrame: true,
  supportsLastFrame: false,
  disallowFirstFrameWithRefImages: false,
  supportsRefAudio: false,
  supportsRefVideo: false,
  supportsNativeAudio: false,
  defaultDialect: 'pure-frame-i2v',
  maxPromptChars: 600,
};

/** 纯 ES2023 深拷贝视频能力基线（零 DOM/Node 全局依赖） */
function cloneVideoCapabilities(cap: VideoModelCapabilities): VideoModelCapabilities {
  return {
    ...cap,
    duration:
      cap.duration.kind === 'discrete'
        ? { ...cap.duration, valuesSec: [...cap.duration.valuesSec] }
        : { ...cap.duration },
    resolutions: [...cap.resolutions],
    aspectRatios: [...cap.aspectRatios],
  };
}

/** 按模型 ID 匹配内置官方视频模型家族基线 */
export function lookupVideoFamilyCapabilities(modelId: string): VideoModelCapabilities {
  for (const rule of VIDEO_FAMILY_CATALOG) {
    if (rule.matchPatterns.some((pattern) => pattern.test(modelId))) {
      return cloneVideoCapabilities(rule.capabilities);
    }
  }
  return cloneVideoCapabilities(GENERIC_VIDEO_CAPABILITIES);
}
