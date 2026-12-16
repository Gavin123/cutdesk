import type { CharacterStudioTrack, StylePreset } from '@cutdesk/shared';
import { findBuiltinStylePreset } from './style-presets-catalog.js';

const DEFAULT_VIDEO_STYLE_PHRASE = '高清电影级镜头质感，统一冷暖光影与自然景深';
const IMAGE_NEGATIVE_OR_NOISE_PATTERN =
  /\b(?:nsfw|bad anatomy|extra fingers|worst quality|lowres|blurry|watermark|text|signature|masterpiece|best quality|photorealistic|8k uhd|unreal engine)\b/gi;
const TURNAROUND_NOISE_PATTERN =
  /(?:三视图|四视图|多视图|多角度视图|角色设定表|人物设定图|立绘拼图|拼图|分格|多格|turnaround\s*sheet|character\s*sheet|reference\s*sheet|multi[- ]?view|orthographic\s*view|A字站姿|T字站姿|A-pose|T-pose)/gi;
const NON_HUMAN_OR_MINIATURE_PATTERN =
  /(?:人偶|木偶|瓷偶|布偶|玩偶|泥人|粘土人|手办|机甲|机器人|机械臂|灵兽|神兽|异兽|妖怪本体|傀儡|机关|微缩|模型|器灵|雕塑|石像|雕像|automaton|mecha|puppet|figurine|doll|miniature|clay\s*figure|creature)/i;

const STUDIO_PREFIX = {
  liveHuman:
    '实拍影视定妆棚拍，85mm定焦人像镜头，柔和影棚漫射平光，纯净无缝白底，真实皮肤自然毛孔与发丝纹理，真实服装布料质感',
  liveGuofeng:
    '实拍古装影视定妆棚拍，85mm定焦人像镜头，柔和影棚漫射平光，纯净无缝白底，真实亚洲人皮肤毛孔纹理，精致织锦刺绣与真实布料垂坠质感',
  liveNonHuman:
    '实拍物理模型微距棚拍，100mm微距定焦镜头，柔和影棚无影布光，纯净无缝白底，真实物理实体表面材质肌理与手工细节',
} as const;

const STUDIO_NEG = {
  liveHuman:
    '3d render, cgi, plastic skin, anime, cartoon, illustration, neon night background, complex scene background, split screen, multiple views, turnaround sheet, collage, text, watermark',
  liveNonHuman:
    'human skin, human pores, 3d cgi plastic gloss, split screen, multiple views, turnaround sheet, collage, text, watermark',
  stylized: 'split screen, multiple views, turnaround sheet, collage, grid, text, watermark',
} as const;

export interface ImageStyleCompileInput {
  basePrompt: string;
  visualStylePreset?: string;
  negativePrompt?: string;
  preset?: StylePreset | null;
}

export interface CompiledImageStylePrompt {
  prompt: string;
  negativePrompt: string;
}

export interface CharacterStudioCompileInput {
  basePrompt: string;
  preset?: StylePreset | null;
  visualStylePreset?: string;
  assetName?: string;
  continuityBrief?: string;
  negativePrompt?: string;
  /** portrait = 主定妆正面全身卡；wardrobe = 造型/独立视角单图卡 */
  poseMode?: 'portrait' | 'wardrobe';
}

export interface CompiledCharacterStudioPrompt extends CompiledImageStylePrompt {
  track: CharacterStudioTrack;
}

/** 合并并按逗号分片去重负向提示词 */
function mergeNegativePrompts(...items: Array<string | undefined | null>): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!item?.trim()) continue;
    for (const part of item.split(/[,，\n]+/)) {
      const token = part.trim();
      const key = token.toLowerCase();
      if (!token || seen.has(key)) continue;
      seen.add(key);
      out.push(token);
    }
  }
  return out.join(', ');
}

/** 剥离角色提示词中的三视图/多视图/拼图/立绘噪声 */
function stripTurnaroundNoise(raw: string): string {
  return raw
    .replace(TURNAROUND_NOISE_PATTERN, '')
    .replace(/[，,、；;]{2,}/g, '，')
    .replace(/^[\s，,、；;]+|[\s，,、；;]+$/g, '')
    .trim();
}

/** 角色定妆卡三轨分流编译：轨道 A 真人棚拍防霓虹/CG 污染、轨道 B 微距实拍物理器物、轨道 C 动画/3D/风格化 */
export function compileCharacterStudioPrompt(
  input: CharacterStudioCompileInput,
): CompiledCharacterStudioPrompt {
  const resolved = input.preset ?? findBuiltinStylePreset(input.visualStylePreset);
  const cleanedBase = stripTurnaroundNoise(input.basePrompt);
  const brief = input.continuityBrief?.trim() ? stripTurnaroundNoise(input.continuityBrief) : '';
  const briefPart = brief && !cleanedBase.includes(brief) ? brief : '';
  const subjectText = [input.assetName, brief, cleanedBase].filter(Boolean).join(' ');
  const isWardrobe = input.poseMode === 'wardrobe';
  const singleShotRule = isWardrobe
    ? '单人纯净白底独立单图，无文字无分格无拼图'
    : '单人正面全身居中站姿，纯净白底，无文字无分格无拼图';

  if (resolved?.isLiveAction) {
    if (NON_HUMAN_OR_MINIATURE_PATTERN.test(subjectText)) {
      const rule = isWardrobe
        ? '单主体纯净白底独立单图，无文字无分格无拼图'
        : '单主体正面居中完整展示，纯净白底，无文字无分格无拼图';
      return {
        track: 'live_nonhuman',
        prompt: [STUDIO_PREFIX.liveNonHuman, cleanedBase, briefPart, rule].filter(Boolean).join('，'),
        negativePrompt: mergeNegativePrompts(STUDIO_NEG.liveNonHuman, resolved.negativePrompt, input.negativePrompt),
      };
    }

    const isGuofeng = resolved.slug === 'guofeng-live' || resolved.slug === 'modern-hanfu-mix';
    const prefix =
      resolved.characterStudioPrefix.trim() ||
      (isGuofeng ? STUDIO_PREFIX.liveGuofeng : STUDIO_PREFIX.liveHuman);
    return {
      track: 'live_human',
      prompt: [prefix, cleanedBase, briefPart, singleShotRule].filter(Boolean).join('，'),
      negativePrompt: mergeNegativePrompts(STUDIO_NEG.liveHuman, resolved.negativePrompt, input.negativePrompt),
    };
  }

  const styleTail =
    resolved?.characterStudioPrefix.trim() || resolved?.imagePrompt.trim() || input.visualStylePreset?.trim() || '';
  return {
    track: 'stylized',
    prompt: [cleanedBase, briefPart, styleTail, singleShotRule].filter(Boolean).join('，'),
    negativePrompt: mergeNegativePrompts(STUDIO_NEG.stylized, resolved?.negativePrompt, input.negativePrompt),
  };
}

/** 生图通道画风注入：优先使用预设多维 imagePrompt 并合并 negativePrompt */
export function compileImageStylePrompt(input: ImageStyleCompileInput): CompiledImageStylePrompt {
  const base = input.basePrompt.trim();
  const resolved = input.preset ?? findBuiltinStylePreset(input.visualStylePreset);
  if (resolved) {
    const stylePrompt = resolved.imagePrompt.trim();
    const parts = stylePrompt && !base.includes(stylePrompt) ? [base, stylePrompt] : [base];
    return {
      prompt: parts.filter(Boolean).join('，'),
      negativePrompt: mergeNegativePrompts(resolved.negativePrompt, input.negativePrompt),
    };
  }
  const parts = input.visualStylePreset?.trim() ? [base, input.visualStylePreset.trim()] : [base];
  return { prompt: parts.filter(Boolean).join('，'), negativePrompt: input.negativePrompt?.trim() ?? '' };
}

/** 生视频通道画风分流器：命中预设直出 15~28 字纯正向中文短语，未知自由文本走净化分流 */
export function compileVideoStylePhrase(visualStylePreset?: string, preset?: StylePreset | null): string {
  const resolved = preset ?? findBuiltinStylePreset(visualStylePreset);
  if (resolved?.videoStylePhrase.trim()) {
    return resolved.videoStylePhrase.trim();
  }
  if (!visualStylePreset?.trim()) {
    return DEFAULT_VIDEO_STYLE_PHRASE;
  }

  // 清除英文负向质量词、英文词组噪声与常见中文负向句（保留如 2077 等纯数字年代词）
  const cleaned = visualStylePreset
    .replace(/negative\s*prompt\s*[:：][\s\S]*$/i, '')
    .replace(/(?:禁止|不要|避免|无)[^，。；,.!?！？]*/g, '')
    .replace(IMAGE_NEGATIVE_OR_NOISE_PATTERN, '')
    .replace(/(?:\b\d+[A-Za-z]+\b|[A-Za-z][A-Za-z0-9_[\]()-]{1,})/g, '')
    .replace(/[，,、；;。.\s]+/g, '，')
    .replace(/^，|，$/g, '')
    .trim();

  if (cleaned.length < 8) return DEFAULT_VIDEO_STYLE_PHRASE;
  if (cleaned.length > 28) return cleaned.slice(0, 28).replace(/，$/, '');
  if (cleaned.length < 15) return `${cleaned}，统一光影与自然景深`.slice(0, 28);
  return cleaned;
}
