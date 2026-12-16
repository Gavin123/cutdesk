import {
  getDirectorToolLabel,
  type Asset, type CanonicalTurnRecord, type DirectorAttachmentRef, type DirectorNextAction,
  type DirectorQuestionCard, type DirectorRichMediaItem, type MediaAssetRef,
  type PipelineStage, type UiSurface,
} from '@cutdesk/shared';
import { withMediaAuthToken } from '../../api/http.js';

export { getDirectorToolLabel };

export interface ToolTraceItem { id: string; name: string; label: string; status: 'done' | 'error'; summary: string; }
export interface InlineMediaItem { mediaId: string; kind: 'image' | 'video'; thumbUrl: string; previewUrl: string; caption: string; }
export interface TextSegment { type: 'text' | 'bold' | 'code'; value: string; }
export interface QuickPromptItem { title: string; desc: string; prompt: string; }

export interface FeedBlock {
  key: string;
  role: 'checkpoint' | 'user' | 'assistant';
  thinking: string[];
  texts: string[];
  attachments: DirectorAttachmentRef[];
  tools: ToolTraceItem[];
  media: InlineMediaItem[];
  richMedia: DirectorRichMediaItem[];
  questionCards: DirectorQuestionCard[];
  nextActions: DirectorNextAction[];
}

export interface DynamicEmptyPromptContext {
  surface: UiSurface;
  projectTitle: string | null;
  characterAssets: Asset[];
  allAssetsCount: number;
  shotsCount: number;
  episodesCount: number;
}

/** 清理注入给模型的内部 XML 脉冲、附件摘要尾缀，并美化自动审批派发指令 */
export function cleanDisplayText(raw: string): string {
  const stripped = raw
    .replace(/<turn_attachments\b[^>]*>[\s\S]*?<\/turn_attachments>/g, '')
    .replace(/<workspace_(?:baseline|delta)[\s\S]*$/m, '')
    .trim();
  const approvalMatch = stripped.match(/^用户已批准「([^」]+)」[\s\S]*?shotIds=\[([^\]]*)\][\s\S]*?approvalToken=apr_[A-Za-z0-9]+$/);
  if (approvalMatch) {
    const title = approvalMatch[1]!;
    const count = approvalMatch[2]!.split(',').map((s) => s.trim()).filter(Boolean).length;
    return `已批准「${title}」${count > 0 ? `（共 ${count} 项）` : ''}，开始后台并发制作。`;
  }
  return stripped;
}

/** 将行内 **加粗** 与 `代码` 切分为安全结构化片段（保留兼容） */
export function parseInlineSegments(line: string): TextSegment[] {
  const segments: TextSegment[] = [];
  const regex = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let lastIndex = 0;
  let match = regex.exec(line);
  while (match !== null) {
    if (match.index > lastIndex) segments.push({ type: 'text', value: line.slice(lastIndex, match.index) });
    const token = match[0];
    segments.push(token.startsWith('**') ? { type: 'bold', value: token.slice(2, -2) } : { type: 'code', value: token.slice(1, -1) });
    lastIndex = match.index + token.length;
    match = regex.exec(line);
  }
  if (lastIndex < line.length) segments.push({ type: 'text', value: line.slice(lastIndex) });
  return segments.length > 0 ? segments : [{ type: 'text', value: line }];
}

/** 根据项目真实资产、配音与分镜缺口动态生成 3 条导演级开场建议 */
export function buildDynamicEmptyPrompts(ctx: DynamicEmptyPromptContext): QuickPromptItem[] {
  if (ctx.episodesCount === 0 && ctx.allAssetsCount === 0 && ctx.shotsCount === 0) {
    return [
      { title: '帮我策划一部古风悬疑短剧', desc: '立项高能三幕钩子、主角设定与视觉基调', prompt: '帮我策划一部古风悬疑短剧：先给出核心悬念钩子、2 位主角人设与整体视觉风格建议' },
      { title: '快速搭建本剧角色与世界观', desc: '梳理视觉锚点，打好一致性底盘', prompt: '请先帮我梳理当前剧目的核心世界观、画风铁律与主要角色定妆方向' },
      { title: '生成 2 张雨夜电影概念氛围图', desc: '先用视觉参考锁定光影与色调', prompt: '请为当前剧目直接生成 2 张电影感雨夜概念氛围图，用来锁定整体光影色调' },
    ];
  }

  const prompts: QuickPromptItem[] = [];
  const pushUnique = (item: QuickPromptItem): void => {
    if (!prompts.some((p) => p.title === item.title)) prompts.push(item);
  };

  const missingPortrait = ctx.characterAssets.filter((a) => !a.identityPortraitMediaId);
  const missingVoice = ctx.characterAssets.filter((a) => !a.voiceBinding);
  const lead = ctx.characterAssets[0] ?? null;

  if (missingPortrait.length > 0 || missingVoice.length > 0) {
    const gaps: string[] = [];
    if (missingPortrait.length > 0) gaps.push(`${missingPortrait.length} 位缺主定妆`);
    if (missingVoice.length > 0) gaps.push(`${missingVoice.length} 位未绑配音`);
    pushUnique({
      title: '检查角色定妆与配音缺口',
      desc: `发现 ${gaps.join(' · ')}，一键规划补齐`,
      prompt: '请盘点当前剧目所有角色的定妆图与配音绑定缺口，给出优先补齐方案与音色推荐',
    });
  }
  if (lead) {
    pushUnique({
      title: `为「${lead.name}」生成 2 张雨夜概念图`,
      desc: '直接探索人物情绪光影与镜头表现',
      prompt: `请为角色 @${lead.name} 生成 2 张高质感雨夜电影概念图，保持人物特征一致`,
    });
  }
  if (ctx.shotsCount > 0) {
    pushUnique({
      title: '检查当前集一致性与出片计划',
      desc: `核查 ${ctx.shotsCount} 个分镜的人物、场景与尾帧衔接`,
      prompt: '检查当前集一致性病灶并给出批量出图/出视频计划，涉及计费前先由我确认',
    });
  } else {
    pushUnique({
      title: '将本集剧本拆解为高节奏分镜',
      desc: '补齐景别、运镜与 @角色 #场景 语义锚点',
      prompt: '请结合当前剧目设定，帮我规划第 1 集的分镜节奏与核心镜头画面提示词',
    });
  }
  pushUnique(
    ctx.surface === 'canvas' || ctx.surface === 'split_dual'
      ? { title: '探索多风格光影提示词实验', desc: '针对画布镜头给出 3 组对比方案', prompt: '针对当前关注的分镜或画面，提供 3 组不同电影光影风格的提示词用于画布试验' }
      : { title: '打磨前 30 秒高能冲突钩子', desc: '强化开场悬念节奏与情绪张力', prompt: '请审阅当前剧目开场前 30 秒剧情与镜头节奏，给出更抓人的冲突反转优化建议' },
  );
  return prompts.slice(0, 3);
}

/** 保留旧导出兼容：按页面返回默认快捷指令 */
export function getContextualQuickPrompts(surface: UiSurface): QuickPromptItem[] {
  return buildDynamicEmptyPrompts({ surface, projectTitle: null, characterAssets: [], allAssetsCount: 0, shotsCount: 0, episodesCount: 0 });
}

/** 将当前所处页面与阶段翻译为友好中文工坊名称 */
export function getWorkshopDisplayName(surface: UiSurface, stage: PipelineStage | null): string {
  if (surface === 'pipeline') {
    const map: Record<PipelineStage, string> = {
      script: '制片台 · 剧本拆镜', assets: '制片台 · 资产定妆', storyboard: '制片台 · 分镜制作', export: '制片台 · 成片导出',
    };
    return stage ? map[stage] : '制片台';
  }
  const surfaceMap: Record<UiSurface, string> = {
    projects: '剧目工作台', pipeline: '制片台', canvas: '无限画布', split_dual: '分镜画布双屏',
    writer: 'AI 剧本工坊', viral: '爆款拉片工坊', settings: '设置中心', marketplace: '算力市场',
  };
  return surfaceMap[surface];
}

/** 将 ISO 时间戳格式化为友好中文相对时间 */
export function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return `${diffDay} 天前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function appendRichMediaItems(target: DirectorRichMediaItem[], incoming: DirectorRichMediaItem[]): void {
  for (const item of incoming) {
    const idx = target.findIndex((x) => {
      if (item.id && x.id) return x.id === item.id;
      if (item.mediaFileId && x.mediaFileId) return x.mediaFileId === item.mediaFileId;
      return x.url === item.url;
    });
    if (idx >= 0) target[idx] = item;
    else target.push(item);
  }
}

function appendQuestionCard(target: DirectorQuestionCard[], card: DirectorQuestionCard): void {
  const idx = target.findIndex((c) => c.questionId === card.questionId);
  if (idx >= 0) target[idx] = card;
  else target.push(card);
}

/** 将标准版本化对话记录聚合为气泡、思考块、中文轨迹、富媒体、决策卡与跟进建议 */
export function buildFeedBlocks(
  turns: CanonicalTurnRecord[],
  getMedia: (id: string) => MediaAssetRef | null,
  getMediaUrl: (id: string, variant: 'thumb' | 'preview' | 'original') => string | null,
): FeedBlock[] {
  const toMedia = (mediaId: string, caption = ''): InlineMediaItem => {
    const refObj = getMedia(mediaId);
    const kind: 'image' | 'video' = refObj?.mediaKind === 'video' ? 'video' : 'image';
    const thumbUrl = getMediaUrl(mediaId, 'thumb') ?? withMediaAuthToken(`/api/v1/media/${mediaId}/thumb`);
    const variant = kind === 'video' ? 'original' : 'preview';
    const previewUrl = getMediaUrl(mediaId, variant) ?? withMediaAuthToken(`/api/v1/media/${mediaId}/${variant}`);
    return { mediaId, kind, thumbUrl, previewUrl, caption };
  };

  const toFallbackRichItem = (mediaId: string, label: string): DirectorRichMediaItem => {
    const refObj = getMedia(mediaId);
    const kind: 'image' | 'video' | 'audio' = refObj?.mediaKind === 'video' ? 'video' : refObj?.mediaKind === 'audio' ? 'audio' : 'image';
    return {
      id: `ref_${mediaId}`, kind,
      url: kind === 'image' ? `/api/v1/media/${mediaId}/preview` : `/api/v1/media/${mediaId}/original`,
      thumbUrl: kind === 'audio' ? null : `/api/v1/media/${mediaId}/thumb`,
      mediaFileId: mediaId, label: label || '生成预览', status: 'completed',
    };
  };

  const makeBlock = (key: string, role: FeedBlock['role']): FeedBlock => ({
    key, role, thinking: [], texts: [], attachments: [], tools: [], media: [],
    richMedia: [], questionCards: [], nextActions: [],
  });

  const out: FeedBlock[] = [];
  for (const turn of turns) {
    if (turn.role === 'checkpoint') { out.push(makeBlock(turn.turnId, 'checkpoint')); continue; }
    if (turn.role === 'user') {
      const texts: string[] = [];
      const attachments: DirectorAttachmentRef[] = [];
      for (const part of turn.parts) {
        if (part.kind === 'text') { const cleaned = cleanDisplayText(part.text); if (cleaned) texts.push(cleaned); }
        else if (part.kind === 'attachments') attachments.push(...part.items);
      }
      if (texts.length > 0 || attachments.length > 0) out.push({ ...makeBlock(turn.turnId, 'user'), texts, attachments });
      continue;
    }
    if (turn.role === 'tool_result') {
      const prev = out[out.length - 1];
      const target = prev && prev.role === 'assistant' ? prev : makeBlock(turn.turnId, 'assistant');
      if (target !== prev) out.push(target);
      for (const part of turn.parts) {
        if (part.kind === 'rich_media') { appendRichMediaItems(target.richMedia, part.items); continue; }
        if (part.kind === 'question_card') { appendQuestionCard(target.questionCards, part.card); continue; }
        if (part.kind === 'next_actions') { target.nextActions = part.actions; continue; }
        if (part.kind !== 'tool_result') continue;
        const summary = part.compactSummary ?? part.text.slice(0, 120);
        const existing = target.tools.find((t) => t.id === part.toolCallId);
        if (existing) { existing.status = part.isError ? 'error' : 'done'; existing.summary = summary; }
        else target.tools.push({ id: part.toolCallId, name: part.toolName, label: getDirectorToolLabel(part.toolName), status: part.isError ? 'error' : 'done', summary });
        const label = getDirectorToolLabel(part.toolName);
        if (part.toolName === 'dispatch_batch_generation' && !part.isError && part.text.trim()) {
          if (!target.texts.includes(part.text.trim())) target.texts.push(part.text.trim());
        }
        for (const mid of part.mediaFileIds) {
          if (!target.media.some((m) => m.mediaId === mid)) target.media.push(toMedia(mid, label));
          if (!target.richMedia.some((rm) => rm.mediaFileId === mid)) appendRichMediaItems(target.richMedia, [toFallbackRichItem(mid, label)]);
        }
      }
      continue;
    }

    const block = makeBlock(turn.turnId, 'assistant');
    for (const part of turn.parts) {
      if (part.kind === 'thinking') { const c = part.text.trim(); if (c) block.thinking.push(c); }
      else if (part.kind === 'text') { const c = cleanDisplayText(part.text); if (c) block.texts.push(c); }
      else if (part.kind === 'tool_call') block.tools.push({ id: part.toolCallId, name: part.toolName, label: getDirectorToolLabel(part.toolName), status: 'done', summary: '' });
      else if (part.kind === 'rich_media') appendRichMediaItems(block.richMedia, part.items);
      else if (part.kind === 'question_card') appendQuestionCard(block.questionCards, part.card);
      else if (part.kind === 'next_actions') block.nextActions = part.actions;
      else if (part.kind === 'media_ref') {
        block.media.push(toMedia(part.mediaFileId, part.caption ?? '生成预览'));
        if (!block.richMedia.some((rm) => rm.mediaFileId === part.mediaFileId)) appendRichMediaItems(block.richMedia, [toFallbackRichItem(part.mediaFileId, part.caption ?? '生成预览')]);
      }
    }
    if (block.thinking.length > 0 || block.texts.length > 0 || block.tools.length > 0 || block.media.length > 0 || block.richMedia.length > 0 || block.questionCards.length > 0 || block.nextActions.length > 0) {
      out.push(block);
    }
  }
  return dedupeRichMediaAcrossTurnGroups(out);
}

/** 同一用户回合内跨多步工具块与总结气泡按 mediaFileId 去重，优先保留最完整的正式富媒体卡片 */
function dedupeRichMediaAcrossTurnGroups(blocks: FeedBlock[]): FeedBlock[] {
  const scoreItem = (item: DirectorRichMediaItem): number => {
    let score = item.id.startsWith('ref_') ? 0 : 10;
    if (item.model) score += 4;
    if (item.prompt) score += 3;
    return score;
  };
  const dedupeGroup = (group: FeedBlock[]): void => {
    if (group.length <= 1) return;
    const winner = new Map<string, { blockIdx: number; score: number }>();
    group.forEach((b, bIdx) => {
      for (const item of b.richMedia) {
        const key = item.mediaFileId || item.url;
        if (!key) continue;
        const s = scoreItem(item);
        const cur = winner.get(key);
        if (!cur || s >= cur.score) winner.set(key, { blockIdx: bIdx, score: s });
      }
    });
    group.forEach((b, bIdx) => {
      if (b.richMedia.length === 0) return;
      b.richMedia = b.richMedia.filter((item) => {
        const key = item.mediaFileId || item.url;
        return !key || winner.get(key)?.blockIdx === bIdx;
      });
    });
  };

  let currentGroup: FeedBlock[] = [];
  for (const b of blocks) {
    if (b.role === 'assistant') {
      currentGroup.push(b);
    } else {
      dedupeGroup(currentGroup);
      currentGroup = [];
    }
  }
  dedupeGroup(currentGroup);
  return blocks;
}
