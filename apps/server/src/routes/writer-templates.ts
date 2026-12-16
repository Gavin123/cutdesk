import type {
  WriterDoctorReport,
  WriterEpisodeOutline,
  WriterSparkOption,
  WriterStoryBible,
} from '@cutdesk/shared';

export function buildMockWriterSparks(idea: string, genre: string): WriterSparkOption[] {
  return [
    {
      id: 'spk_1',
      title: `《${idea.slice(0, 12)}·破局之夜》`,
      logline: `围绕「${idea.slice(0, 48)}」，主角在三分钟内陷入生死背叛，被迫动用禁忌底牌反杀破局。`,
      genre,
      hook: '开场 5 秒即亮出反转底牌，强情绪钩子直击爽点。',
      conflictCore: '宿命背叛与隐忍翻盘',
    },
    {
      id: 'spk_2',
      title: `《双生迷局：${idea.slice(0, 10)}》`,
      logline: `以双线悬疑结构切入「${idea.slice(0, 48)}」，每集结尾抛出颠覆认知的时空线索。`,
      genre: `${genre}·悬疑`,
      hook: '强信息差与高密反转，适合竖屏高完播率。',
      conflictCore: '身份真相与时间倒计时',
    },
    {
      id: 'spk_3',
      title: `《逆风执剑：${idea.slice(0, 10)}》`,
      logline: `从小人物视角展开「${idea.slice(0, 48)}」，用细腻人物关系弧光推动热血成长。`,
      genre: `${genre}·热血`,
      hook: '极致反差人设 + 强视听记忆点。',
      conflictCore: '阶层压迫与热血觉醒',
    },
  ];
}

export function buildMockStoryBible(spark: WriterSparkOption, episodeCount: number): WriterStoryBible {
  return {
    title: spark.title,
    logline: spark.logline,
    worldRules: [
      '全程统一电影级青橙暗调高对比光影，绝不穿插现代杂物。',
      '每集开场前 5 秒必给强视听冲突钩子，结尾留悬念断点。',
    ],
    styleTone: `${spark.genre} · 强节奏电影质感`,
    characters: [
      {
        name: '林砚',
        role: '主角',
        arc: '从隐忍蒙冤到步步反杀执掌全局',
        visualAnchor: '黑发高马尾，玄黑绣银云纹劲装，眼神凌厉沉静',
      },
      {
        name: '沈清秋',
        role: '关键盟友/对手',
        arc: '亦敌亦友，在真相揭晓后并肩破局',
        visualAnchor: '月白广袖长袍，腰悬玉佩，清冷疏离',
      },
    ],
    episodeCount,
  };
}

export function buildMockEpisodeOutlines(bible: WriterStoryBible): WriterEpisodeOutline[] {
  return Array.from({ length: bible.episodeCount }, (_, i) => ({
    episodeNo: i + 1,
    title: `第 ${i + 1} 集 · ${i === 0 ? '暴雨惊变' : i === bible.episodeCount - 1 ? '终局破晓' : `暗潮涌动(${i + 1})`}`,
    hook: `第 ${i + 1} 集开场 3 秒直接切入核心危机画面。`,
    beats: [
      `${bible.characters[0]?.name ?? '主角'}遭遇突发变故，陷入被动`,
      `关键线索浮现，${bible.characters[1]?.name ?? '对手'}现身施压`,
      '主角反手布局完成本集爽点逆转',
    ],
    cliffhanger: `镜头定格在新的神秘信物特写，牵出第 ${i + 2} 集悬念。`,
  }));
}

export function buildMockDirectableScript(
  bible: WriterStoryBible,
  outline: WriterEpisodeOutline,
): string {
  const hero = bible.characters[0]?.name ?? '林砚';
  const coStar = bible.characters[1]?.name ?? '沈清秋';
  return [
    `【${outline.title}】`,
    `场次 1：古道雨夜 · 夜 · 外`,
    `画面：暴雨倾盆，青石古道雾气弥漫，@${hero} 伫立檐下，手按剑柄。`,
    `${hero}（低声）：${outline.hook}`,
    `场次 2：正厅对峙 · 夜 · 内`,
    `画面：烛火摇曳，@${coStar} 缓步踏入厅中，与 @${hero} 隔案相望。`,
    `${coStar}：你以为这一局，你还有退路吗？`,
    `${hero}（冷笑）：退路，从来都是留给输家的。`,
    `尾镜悬念：${outline.cliffhanger}`,
  ].join('\n');
}

export function buildMockDoctorReport(): WriterDoctorReport {
  return {
    score: 84,
    strengths: ['开场情绪切入迅速，人物对白简洁有张力', '场次与画面意象清晰，便于直接拆镜'],
    issues: [
      {
        severity: 'medium',
        category: '视觉动作化',
        detail: '中段台词密度略高，可补充 1~2 个具体微表情或道具特写动作增强画面感。',
        fixSuggestion: '在关键对白前插入“指节叩击桌案/茶盏泛起涟漪”等视觉节拍。',
      },
    ],
  };
}
