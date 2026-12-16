import type { TimeOfDay } from '@cutdesk/shared';

/** 禁止落库任何模型方言槽位标记（数据库分镜只存纯净 @角色名 / #场景名） */
const FORBIDDEN_DIALECT_PATTERN = /(@图片\d+|@image_\d+|@音频\d+|@视频\d+|(?<![\u4e00-\u9fa5A-Za-z0-9_])图\d+)/i;

export interface BreakdownDialogueInput {
  speakerName: string;
  text: string;
  emotion?: string;
}

export interface BreakdownShotInput {
  sceneNo: number;
  shotNo: number;
  durationSec: number;
  shotSize: string;
  cameraMove: string;
  spatialBlocking: string;
  visualPrompt: string;
  dialogueLines: BreakdownDialogueInput[];
  continuityMode: 'independent' | 'chain_prev_tail';
}

export interface BreakdownSceneInput {
  sceneNo: number;
  title: string;
  sceneTag: string;
  timeOfDay: TimeOfDay;
  lightingMood: string;
}

export interface BreakdownPlanResult {
  scenes: BreakdownSceneInput[];
  shots: BreakdownShotInput[];
  characters: Array<{ name: string; semanticTag: string; brief: string }>;
  sceneAssets: Array<{ name: string; semanticTag: string; lightingHint: string }>;
}

/** 校验分镜提示词不含模型专属方言标记，违规则抛可读中文错误 */
export function assertPureSemanticPrompt(visualPrompt: string): void {
  const hit = visualPrompt.match(FORBIDDEN_DIALECT_PATTERN);
  if (hit) {
    throw new Error(
      `分镜提示词禁止落库模型专属索引标记 "${hit[0]}"，请改用纯净语义标签（@角色名 / #场景名）。`,
    );
  }
}

/** 从分镜画面描述中提取去重后的纯净 @角色名 与 #场景名 标签列表 */
export function extractSemanticTags(text: string): {
  characterTags: string[];
  sceneTags: string[];
} {
  const characterSet = new Set<string>();
  const sceneSet = new Set<string>();

  for (const match of text.matchAll(/@([\u4e00-\u9fa5A-Za-z0-9_-]{1,24})/g)) {
    const tag = match[1]?.trim();
    if (tag) characterSet.add(tag);
  }
  for (const match of text.matchAll(/#([\u4e00-\u9fa5A-Za-z0-9_-]{1,30})/g)) {
    const tag = match[1]?.trim();
    if (tag) sceneSet.add(tag);
  }

  return {
    characterTags: Array.from(characterSet),
    sceneTags: Array.from(sceneSet),
  };
}

/** 根据场次标题推断时段枚举 */
function inferTimeOfDay(header: string): TimeOfDay {
  if (/雨夜|暴雨夜|雷雨/.test(header)) return 'rain_night';
  if (/黄昏|傍晚|夕阳|日落/.test(header)) return 'dusk';
  if (/黎明|拂晓|清晨|日出/.test(header)) return 'dawn';
  if (/夜|子时|月色|深夜/.test(header)) return 'night';
  if (/内|室内|殿内|房间|书房|客厅/.test(header)) return 'indoor';
  return 'day';
}

/** 根据时段生成默认光影基调 */
function defaultLightingForTime(timeOfDay: TimeOfDay): string {
  switch (timeOfDay) {
    case 'rain_night':
      return '冷青暴雨主调，高反差轮廓光与湿润地面反光';
    case 'night':
      return '冷月低照度主光，局部暖色灯火点缀人物面部';
    case 'dusk':
      return '暖橘低角度逆光，长阴影与金色空气透视';
    case 'dawn':
      return '淡蓝晨雾微光，柔和冷暖过渡天光';
    case 'indoor':
      return '柔和室内漫射主光，窗侧自然辅光勾勒层次';
    default:
      return '清晰自然日光，均衡明暗层次与电影级对比度';
  }
}

/** 清理场景头提取场景语义标签 */
function parseSceneHeader(line: string, fallbackNo: number): BreakdownSceneInput {
  const cleaned = line.replace(/^[【[]|[】\]]$/g, '').trim();
  const timeOfDay = inferTimeOfDay(cleaned);
  const parts = cleaned
    .split(/[·・\s\-—|/]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^(第?[0-9一二三四五六七八九十]+场|内|外|内外|日|夜|雨夜|黄昏|清晨|室内)$/.test(s));
  const sceneTag = (parts[0] ?? `场次${fallbackNo}场景`).slice(0, 28);
  return {
    sceneNo: fallbackNo,
    title: cleaned.slice(0, 100) || `第 ${fallbackNo} 场 · ${sceneTag}`,
    sceneTag,
    timeOfDay,
    lightingMood: defaultLightingForTime(timeOfDay),
  };
}

/**
 * 确定性自然语义切点拆场拆镜器（供零密钥 mock-studio 渠道在 PiTaskRunner 内完整走通技能工具调用）：
 * 严格遵循 storyboard-cinematography 规范：单镜 ≤ maxShotDurationSec、描述 ≤ 380 字、纯净 @/# 标签、多人站位描述。
 */
export function buildDeterministicBreakdown(
  rawScript: string,
  options?: { maxShotDurationSec?: number },
): BreakdownPlanResult {
  const maxDuration = Math.max(4, Math.min(30, options?.maxShotDurationSec ?? 10));
  const lines = rawScript
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const sceneBuckets: Array<{ meta: BreakdownSceneInput; bodyLines: string[] }> = [];
  let current: { meta: BreakdownSceneInput; bodyLines: string[] } | null = null;

  for (const line of lines) {
    const isHeader =
      /^[【[]/.test(line) || /^(第[0-9一二三四五六七八九十]+场|场景\s*[:：]|INT\.|EXT\.)/i.test(line);
    if (isHeader) {
      current = {
        meta: parseSceneHeader(line, sceneBuckets.length + 1),
        bodyLines: [],
      };
      sceneBuckets.push(current);
      continue;
    }
    if (!current) {
      current = {
        meta: {
          sceneNo: 1,
          title: '第 1 场 · 主场景',
          sceneTag: '主场景',
          timeOfDay: inferTimeOfDay(line),
          lightingMood: defaultLightingForTime(inferTimeOfDay(line)),
        },
        bodyLines: [],
      };
      sceneBuckets.push(current);
    }
    current.bodyLines.push(line);
  }

  if (sceneBuckets.length === 0) {
    sceneBuckets.push({
      meta: {
        sceneNo: 1,
        title: '第 1 场 · 开场空间',
        sceneTag: '开场空间',
        timeOfDay: 'day',
        lightingMood: defaultLightingForTime('day'),
      },
      bodyLines: ['空镜缓缓推进，交代剧集核心氛围与人物登场。'],
    });
  }

  const charNames = new Set<string>();
  const sceneAssetMap = new Map<string, { name: string; semanticTag: string; lightingHint: string }>();
  const shots: BreakdownShotInput[] = [];
  let globalShotNo = 0;

  const shotSizes = ['全景', '中景', '近景', '特写', '中全景'];
  const cameraMoves = ['缓慢推镜', '横向跟拍', '固定构图', '缓摇衔接', '低角度仰拍'];

  for (const bucket of sceneBuckets) {
    sceneAssetMap.set(bucket.meta.sceneTag, {
      name: bucket.meta.sceneTag,
      semanticTag: bucket.meta.sceneTag,
      lightingHint: bucket.meta.lightingMood,
    });

    // 按自然动作/台词节拍切分（每 1~2 行语义紧凑构成 1 镜，避免过碎或过长）
    const body = bucket.bodyLines.length > 0 ? bucket.bodyLines : [`#${bucket.meta.sceneTag} 环境建立镜头`];
    let sceneShotIndex = 0;
    for (let i = 0; i < body.length; i += 1) {
      const segment = body[i]!;
      const nextLine = body[i + 1];
      const dialogueLines: BreakdownDialogueInput[] = [];
      let actionText = segment;

      const dialogueMatch = segment.match(/^@?([\u4e00-\u9fa5A-Za-z0-9_]{1,16})\s*[:：]\s*(.+)$/);
      if (dialogueMatch?.[1] && dialogueMatch[2]) {
        const speaker = dialogueMatch[1].trim();
        charNames.add(speaker);
        dialogueLines.push({ speakerName: speaker, text: dialogueMatch[2].trim() });
        actionText = `@${speaker} 神情专注开口说出台词，情绪自然递进`;
      } else if (nextLine) {
        const nextDialogue = nextLine.match(/^@?([\u4e00-\u9fa5A-Za-z0-9_]{1,16})\s*[:：]\s*(.+)$/);
        if (nextDialogue?.[1] && nextDialogue[2]) {
          const speaker = nextDialogue[1].trim();
          charNames.add(speaker);
          dialogueLines.push({ speakerName: speaker, text: nextDialogue[2].trim() });
          i += 1;
        }
      }

      const tags = extractSemanticTags(actionText);
      for (const c of tags.characterTags) charNames.add(c);
      for (const d of dialogueLines) {
        if (!tags.characterTags.includes(d.speakerName)) {
          tags.characterTags.push(d.speakerName);
        }
      }

      const shotCharacters = tags.characterTags;
      const hasSceneTag = actionText.includes(`#${bucket.meta.sceneTag}`);
      const enrichedPrompt = `${hasSceneTag ? '' : `在 #${bucket.meta.sceneTag}，`}${actionText}`
        .replace(FORBIDDEN_DIALECT_PATTERN, '')
        .slice(0, 360);

      const spatialBlocking =
        shotCharacters.length >= 2
          ? `画面左侧前景 @${shotCharacters[0]}，右侧中景 @${shotCharacters[1]} 形成清晰视线对峙与景深层次`
          : shotCharacters.length === 1
            ? `画面居中偏黄金分割位 @${shotCharacters[0]} 面向镜头四分之三侧身`
            : `广角对称构图呈现 #${bucket.meta.sceneTag} 空间透视与主光影`;

      globalShotNo += 1;
      const estimatedDuration = Math.min(
        maxDuration,
        Math.max(4, dialogueLines.length > 0 ? Math.min(maxDuration, 6 + Math.ceil(dialogueLines[0]!.text.length / 8)) : 5),
      );

      shots.push({
        sceneNo: bucket.meta.sceneNo,
        shotNo: globalShotNo,
        durationSec: estimatedDuration,
        shotSize: shotSizes[sceneShotIndex % shotSizes.length]!,
        cameraMove: cameraMoves[sceneShotIndex % cameraMoves.length]!,
        spatialBlocking,
        visualPrompt: enrichedPrompt,
        dialogueLines,
        continuityMode: sceneShotIndex > 0 ? 'chain_prev_tail' : 'independent',
      });
      sceneShotIndex += 1;
    }
  }

  return {
    scenes: sceneBuckets.map((b) => b.meta),
    shots,
    characters: Array.from(charNames).map((name) => ({
      name,
      semanticTag: name,
      brief: `剧本核心角色「${name}」`,
    })),
    sceneAssets: Array.from(sceneAssetMap.values()),
  };
}
