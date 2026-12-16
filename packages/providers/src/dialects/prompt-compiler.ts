import type { ConcretePromptDialect, PromptDialect, VideoModelCapabilities } from '@cutdesk/shared';
import { clampDurationToCapability } from '../capabilities/resolver.js';
import { ProviderError, type LocalMediaDescriptor } from '../transports/ports.js';
import type { CanonicalVideoReferenceSlot, CanonicalVideoRequest } from '../types.js';
import { compileVideoStylePhrase } from './style-splitter.js';

export interface CompiledMediaReference {
  index: number;
  mediaKind: 'image' | 'audio' | 'video';
  role: 'scene_env' | 'character_look' | 'prop' | 'first_frame' | 'last_frame' | 'ref_audio' | 'ref_video';
  label: string;
  media: LocalMediaDescriptor;
}

export interface CompiledVideoPlan {
  dialect: ConcretePromptDialect;
  compiledPrompt: string;
  resolvedDurationSec: number;
  resolvedGenerateAudio?: boolean;
  orderedImageRefs: CompiledMediaReference[];
  orderedAudioRefs: CompiledMediaReference[];
  orderedVideoRefs: CompiledMediaReference[];
  firstFrame?: LocalMediaDescriptor;
  lastFrame?: LocalMediaDescriptor;
  warnings: string[];
}

/** 构造目标模型方言对应的素材索引标签 */
function formatMediaToken(
  dialect: ConcretePromptDialect,
  mediaKind: 'image' | 'audio' | 'video',
  oneBasedIndex: number,
): string {
  if (dialect === 'seedance-native') {
    const prefix = mediaKind === 'image' ? '@图片' : mediaKind === 'audio' ? '@音频' : '@视频';
    return `${prefix}${oneBasedIndex}`;
  }
  if (dialect === 'wan-native') {
    const prefix = mediaKind === 'image' ? '图' : mediaKind === 'audio' ? '音频' : '视频';
    return `${prefix}${oneBasedIndex}`;
  }
  const prefix = mediaKind === 'image' ? '@image_' : mediaKind === 'audio' ? '@audio_' : '@video_';
  return `${prefix}${oneBasedIndex}`;
}

/** 转义正则特殊字符 */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 运行时白名单断言：角色视频参考槽仅允许单人白底主定妆卡或造型/视角单图，严禁多格拼图混入 */
function assertValidVideoReferenceSlots(references: readonly CanonicalVideoReferenceSlot[]): void {
  for (const ref of references) {
    const raw = ref as unknown as { role?: string; characterSlot?: string; label?: string };
    const isInvalidRole = raw.role === 'turnaround_sheet';
    const isInvalidCharSlot =
      raw.role === 'character_look' &&
      raw.characterSlot !== 'identity_portrait' &&
      raw.characterSlot !== 'wardrobe';
    if (isInvalidRole || isInvalidCharSlot) {
      throw new ProviderError(
        'INVALID_VIDEO_REF_SLOT',
        `角色「${raw.label ?? '未知'}」仅允许注入单人纯净白底主定妆卡（identity_portrait）或造型/视角单图卡（wardrobe），严禁混入拼图或非法参考槽。`,
      );
    }
  }
}

/** 在不切断槽位引用令牌（如 （@图片2） / (@image_1)）的前提下截断正文 */
function safeTruncateBody(body: string, budget: number): string {
  if (budget <= 0) return '';
  if (body.length <= budget) return body;

  let cut = budget;
  const openFull = body.lastIndexOf('（', cut - 1);
  const closeFull = body.lastIndexOf('）', cut - 1);
  if (openFull > closeFull) {
    cut = openFull;
  }
  const openHalf = body.lastIndexOf('(', cut - 1);
  const closeHalf = body.lastIndexOf(')', cut - 1);
  if (openHalf > closeHalf) {
    cut = openHalf;
  }
  return body.slice(0, Math.max(0, cut)).replace(/[，,、；;\s]+$/, '');
}

/** 优先保留槽位声明头、首尾帧承接声明与画风短语，仅对中间正文按预算安全截断 */
function assemblePromptWithinLimit(
  header: string | null,
  body: string,
  footerLines: readonly string[],
  maxChars: number,
): { compiledPrompt: string; wasTruncated: boolean; originalLength: number } {
  const fullParts = [header, body || null, ...footerLines].filter((x): x is string => Boolean(x));
  const fullPrompt = fullParts.join('\n');
  if (fullPrompt.length <= maxChars) {
    return { compiledPrompt: fullPrompt, wasTruncated: false, originalLength: fullPrompt.length };
  }

  const anchorParts = [header, ...footerLines].filter((x): x is string => Boolean(x));
  const anchorText = anchorParts.join('\n');
  // 留出正文前后换行符开销
  const separatorCost = anchorParts.length > 0 ? 1 : 0;
  const bodyBudget = maxChars - anchorText.length - separatorCost;

  if (bodyBudget > 0 && body) {
    const clippedBody = safeTruncateBody(body, bodyBudget);
    const rebuilt = [header, clippedBody || null, ...footerLines]
      .filter((x): x is string => Boolean(x))
      .join('\n');
    return { compiledPrompt: rebuilt, wasTruncated: true, originalLength: fullPrompt.length };
  }

  // 仅当固定声明自身已超上限时才兜底硬截断
  return {
    compiledPrompt: fullPrompt.slice(0, maxChars),
    wasTruncated: true,
    originalLength: fullPrompt.length,
  };
}

/** 决定最终生效的提示词方言 */
function selectDialect(
  capabilities: VideoModelCapabilities,
  override?: PromptDialect,
): ConcretePromptDialect {
  if (override && override !== 'auto') {
    return override;
  }
  if (capabilities.mode === 'frame_i2v' || capabilities.mode === 't2v_only') {
    return 'pure-frame-i2v';
  }
  return capabilities.defaultDialect;
}

/** L2 一致性语义提示词方言编译器：@角色/#场景 -> 模型方言、脸靠图不靠词、首尾帧去重重排 */
export function compileVideoPromptPlan(
  req: CanonicalVideoRequest,
  capabilities: VideoModelCapabilities,
  dialectOverride?: PromptDialect,
): CompiledVideoPlan {
  assertValidVideoReferenceSlots(req.references);

  const warnings: string[] = [];
  const dialect = selectDialect(capabilities, dialectOverride);

  // 1. 时长收敛与原生音频能力校验
  const durationResult = clampDurationToCapability(req.durationSec, capabilities.duration, req.modelId);
  if (durationResult.warning) {
    warnings.push(durationResult.warning);
  }
  let resolvedGenerateAudio = req.generateAudio;
  if (req.generateAudio === true && !capabilities.supportsNativeAudio) {
    warnings.push(`模型 ${req.modelId} 不支持原生声画同步，已忽略 generateAudio 开关。`);
    resolvedGenerateAudio = undefined;
  }

  // 2. 分拣多模态参考槽（图片按 场景 -> 角色 -> 道具 确定性排序）
  const sceneSlots = req.references.filter((r) => r.role === 'scene_env');
  const charSlots = req.references.filter((r) => r.role === 'character_look');
  const propSlots = req.references.filter((r) => r.role === 'prop');
  const audioSlots = req.references.filter((r) => r.role === 'ref_audio');
  const videoSlots = req.references.filter((r) => r.role === 'ref_video');

  const orderedImageRefs: CompiledMediaReference[] = [];
  const orderedAudioRefs: CompiledMediaReference[] = [];
  const orderedVideoRefs: CompiledMediaReference[] = [];
  const tagToImageToken = new Map<string, { label: string; brief?: string; token: string }>();
  const mediaIdToImageIndex = new Map<string, number>();

  const supportsMultiRefImages = dialect !== 'pure-frame-i2v' && capabilities.maxRefImages > 0;
  let effectiveFirstFrame = capabilities.supportsFirstFrame ? req.firstFrame : undefined;
  let effectiveLastFrame = capabilities.supportsLastFrame ? req.lastFrame : undefined;

  if (req.firstFrame && !capabilities.supportsFirstFrame) {
    warnings.push(`模型 ${req.modelId} 不支持首帧参考，已忽略首帧图。`);
  }
  if (req.lastFrame && !capabilities.supportsLastFrame) {
    warnings.push(`模型 ${req.modelId} 不支持尾帧参考，已忽略尾帧图。`);
  }

  const pushImageRef = (
    role: CompiledMediaReference['role'],
    label: string,
    media: LocalMediaDescriptor,
  ): number | null => {
    const existing = mediaIdToImageIndex.get(media.mediaFileId);
    if (existing !== undefined) {
      return existing;
    }
    if (orderedImageRefs.length >= capabilities.maxRefImages) {
      warnings.push(`参考图数量超出 ${req.modelId} 上限（${capabilities.maxRefImages} 张），已略过「${label}」。`);
      return null;
    }
    const index = orderedImageRefs.length + 1;
    orderedImageRefs.push({ index, mediaKind: 'image', role, label, media });
    mediaIdToImageIndex.set(media.mediaFileId, index);
    return index;
  };

  const declarationLines: string[] = [];

  if (supportsMultiRefImages) {
    for (const s of sceneSlots) {
      const idx = pushImageRef('scene_env', s.label, s.media);
      if (idx !== null) {
        const token = formatMediaToken(dialect, 'image', idx);
        tagToImageToken.set(`#${s.semanticTag}`, { label: s.label, token });
        declarationLines.push(`场景「${s.label}」环境空间与光影参考${token}`);
      }
    }
    for (const c of charSlots) {
      const idx = pushImageRef('character_look', c.label, c.media);
      if (idx !== null) {
        const token = formatMediaToken(dialect, 'image', idx);
        tagToImageToken.set(`@${c.semanticTag}`, {
          label: c.label,
          brief: c.continuityBrief,
          token,
        });
        declarationLines.push(`角色「${c.label}」五官外貌与服装严格参考${token}`);
      }
    }
    for (const p of propSlots) {
      const idx = pushImageRef('prop', p.label, p.media);
      if (idx !== null) {
        const token = formatMediaToken(dialect, 'image', idx);
        tagToImageToken.set(`#${p.semanticTag}`, { label: p.label, token });
        declarationLines.push(`道具「${p.label}」外观参考${token}`);
      }
    }
  } else if (sceneSlots.length + charSlots.length + propSlots.length > 0) {
    warnings.push(`模型 ${req.modelId} 当前处于 ${dialect} 模式，不支持多图参考槽，已仅保留语义描述与首尾帧。`);
  }

  // 3. 参考模式下禁止混发 first_frame 时：将首尾帧合并进参考图末尾去重并同步生成序号声明
  const frameLinkDeclarations: string[] = [];
  if (
    supportsMultiRefImages &&
    capabilities.disallowFirstFrameWithRefImages &&
    orderedImageRefs.length > 0 &&
    (effectiveFirstFrame || effectiveLastFrame)
  ) {
    if (effectiveFirstFrame) {
      const idx = pushImageRef('first_frame', '首帧承接图', effectiveFirstFrame);
      if (idx !== null) {
        frameLinkDeclarations.push(`首帧画面严格承接${formatMediaToken(dialect, 'image', idx)}`);
      }
      effectiveFirstFrame = undefined;
    }
    if (effectiveLastFrame) {
      const idx = pushImageRef('last_frame', '尾帧目标图', effectiveLastFrame);
      if (idx !== null) {
        frameLinkDeclarations.push(`尾帧画面自然收束至${formatMediaToken(dialect, 'image', idx)}`);
      }
      effectiveLastFrame = undefined;
    }
  }

  // 4. 音频与参考视频槽位编译
  if (capabilities.supportsRefAudio) {
    for (const a of audioSlots) {
      const idx = orderedAudioRefs.length + 1;
      orderedAudioRefs.push({ index: idx, mediaKind: 'audio', role: 'ref_audio', label: a.label, media: a.media });
      declarationLines.push(`音频「${a.label}」音色节奏参考${formatMediaToken(dialect, 'audio', idx)}`);
    }
  } else if (audioSlots.length > 0) {
    warnings.push(`模型 ${req.modelId} 不支持参考音频槽，已忽略 ${audioSlots.length} 条音频参考。`);
  }

  if (capabilities.supportsRefVideo) {
    for (const v of videoSlots) {
      const idx = orderedVideoRefs.length + 1;
      orderedVideoRefs.push({ index: idx, mediaKind: 'video', role: 'ref_video', label: v.label, media: v.media });
      declarationLines.push(`运镜动作参考${formatMediaToken(dialect, 'video', idx)}`);
    }
  } else if (videoSlots.length > 0) {
    warnings.push(`模型 ${req.modelId} 不支持参考视频槽，已忽略 ${videoSlots.length} 条视频参考。`);
  }

  // 5. 贯彻“脸靠图不靠词”：先剥离与定妆图冲突的外貌形容词，再按分词边界替换 @/# 语义标签
  let bodyPrompt = req.semanticPrompt.trim();
  for (const c of charSlots) {
    for (const conflictPhrase of c.appearanceOverridesToStrip ?? []) {
      const trimmed = conflictPhrase.trim();
      if (trimmed) {
        bodyPrompt = bodyPrompt.replace(new RegExp(escapeRegExp(trimmed), 'g'), '');
      }
    }
  }

  if (supportsMultiRefImages) {
    // 按语义标签长度降序替换，防止短前缀标签（如 @陆小凡）误伤长标签（如 @陆小凡师妹）
    const sortedEntries = Array.from(tagToImageToken.entries()).sort((a, b) => b[0].length - a[0].length);
    for (const [semanticRef, target] of sortedEntries) {
      const replacement =
        dialect === 'indexed-en'
          ? `${target.label} (${target.token})`
          : `${target.label}（${target.token}）`;
      bodyPrompt = bodyPrompt.replace(new RegExp(escapeRegExp(semanticRef), 'g'), replacement);
    }
  } else {
    // 纯首尾帧模式：按标签长度降序剥离 @/# 符号，仅留可读自然语言（不泄露 @图片N）
    const naturalReplacements: Array<[string, string]> = [
      ...sceneSlots.map((s): [string, string] => [`#${s.semanticTag}`, s.label]),
      ...charSlots.map((c): [string, string] => [
        `@${c.semanticTag}`,
        c.continuityBrief ? `${c.label}（${c.continuityBrief}）` : c.label,
      ]),
      ...propSlots.map((p): [string, string] => [`#${p.semanticTag}`, p.label]),
    ].sort((a, b) => b[0].length - a[0].length);

    for (const [semanticRef, natural] of naturalReplacements) {
      bodyPrompt = bodyPrompt.replace(new RegExp(escapeRegExp(semanticRef), 'g'), natural);
    }
    bodyPrompt = bodyPrompt.replace(
      /(^|[\s\u4e00-\u9fa5，。；：、！？,.!?;:([（【])[@#](?=[\u4e00-\u9fa5A-Za-z0-9_])/g,
      '$1',
    );
  }

  bodyPrompt = bodyPrompt.replace(/[，,]{2,}/g, '，').replace(/\s{2,}/g, ' ').trim();

  // 6. 拼装最终提示词：超限时优先保全槽位声明头、首尾帧承接与画风短语，仅安全截断正文
  const stylePhrase = compileVideoStylePhrase(req.visualStylePreset);
  const header = declarationLines.length > 0 ? `参考设定：${declarationLines.join('；')}。` : null;
  const footerLines: string[] = [];
  if (frameLinkDeclarations.length > 0) {
    footerLines.push(`${frameLinkDeclarations.join('；')}。`);
  }
  footerLines.push(`画面质感：${stylePhrase}。`);

  const assembled = assemblePromptWithinLimit(header, bodyPrompt, footerLines, capabilities.maxPromptChars);
  if (assembled.wasTruncated) {
    warnings.push(
      `编译后提示词长度（${assembled.originalLength}）超出模型上限 ${capabilities.maxPromptChars} 字，已优先保全槽位与首尾帧声明并截断正文。`,
    );
  }

  return {
    dialect,
    compiledPrompt: assembled.compiledPrompt,
    resolvedDurationSec: durationResult.resolvedSec,
    resolvedGenerateAudio,
    orderedImageRefs,
    orderedAudioRefs,
    orderedVideoRefs,
    firstFrame: effectiveFirstFrame,
    lastFrame: effectiveLastFrame,
    warnings,
  };
}
