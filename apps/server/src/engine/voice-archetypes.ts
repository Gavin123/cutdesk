import type { TtsVoiceItem } from '@cutdesk/providers';

export type VoiceGender = 'male' | 'female' | 'neutral';

export interface VoiceArchetypeSpec {
  archetype: string;
  gender: VoiceGender;
  cues: readonly string[];
  fishKeywords: readonly [string, string];
  matchTags: readonly string[];
  defaultSpeed: number;
  defaultStylePrompt: string;
  defaultSampleText: string;
}

export interface CharacterVoiceProfile {
  gender: VoiceGender;
  archetype: string;
  spec: VoiceArchetypeSpec;
  isAncient: boolean;
  stylePrompt: string;
  sampleText: string;
}

export interface ScoredVoiceCandidate extends TtsVoiceItem {
  score: number;
  alreadyUsed: boolean;
}

export const VOICE_ARCHETYPES: readonly VoiceArchetypeSpec[] = [
  {
    archetype: '古风清冷侠客',
    gender: 'male',
    cues: ['剑客', '少侠', '大侠', '侠客', '剑修', '道长', '青衣', '白衣', '公子', '师兄', '古风', '仙侠', '武侠', '清冷'],
    fishKeywords: ['古风男声', '清冷公子'],
    matchTags: ['男声', '古风', '侠客', '清冷', '青年', '硬朗'],
    defaultSpeed: 0.98,
    defaultStylePrompt: '清冷克制、吐字清晰、略带江湖侠气',
    defaultSampleText: '剑锋未出，风已先至，且退后三步。',
  },
  {
    archetype: '沉稳霸总/权谋',
    gender: 'male',
    cues: ['总裁', '霸总', '董事长', 'ceo', '王爷', '皇帝', '皇上', '太子', '将军', '权谋', '掌权', '精英', '律师', '沉稳', '高冷', '世家'],
    fishKeywords: ['霸总男声', '沉稳男声'],
    matchTags: ['男声', '沉稳', '霸总', '权谋', '中年', '干练', '硬朗'],
    defaultSpeed: 0.96,
    defaultStylePrompt: '低沉沉稳、语气从容、自带压迫感',
    defaultSampleText: '这盘棋从一开始，就由我来定规矩。',
  },
  {
    archetype: '爽朗活力少年',
    gender: 'male',
    cues: ['少年', '男孩', '高中生', '大学生', '学弟', '阳光', '活力', '爽朗', '热血', '开朗', '活泼', '顽皮', '小伙', '师弟'],
    fishKeywords: ['少年男声', '阳光男声'],
    matchTags: ['男声', '少年', '活力', '明快', '爽朗', '青年'],
    defaultSpeed: 1.06,
    defaultStylePrompt: '明快爽朗、朝气十足、节奏轻快',
    defaultSampleText: '别发呆啦，咱们现在出发还来得及！',
  },
  {
    archetype: '低沉长者/旁白',
    gender: 'male',
    cues: ['长者', '老人', '老者', '老头', '师父', '师傅', '掌门', '长老', '爷爷', '父亲', '老爷', '沧桑', '沙哑', '旁白', '画外音', '解说', '大叔'],
    fishKeywords: ['沧桑老者', '旁白男声'],
    matchTags: ['男声', '长者', '沧桑', '沙哑', '低沉', '旁白', '叙事'],
    defaultSpeed: 0.92,
    defaultStylePrompt: '厚重沧桑、节奏沉缓、饱含岁月感',
    defaultSampleText: '百年风云过眼，唯有初心不可轻弃。',
  },
  {
    archetype: '冷峻反派',
    gender: 'male',
    cues: ['反派', '魔尊', '邪修', '杀手', '刺客', '冷血', '阴鸷', '狠辣', '暗卫', '侍卫', '护卫', '保镖', '冷面', '黑化', '首领', '毒枭'],
    fishKeywords: ['冷峻男声', '反派男声'],
    matchTags: ['男声', '冷峻', '反派', '低沉', '沉稳', '霸总'],
    defaultSpeed: 0.95,
    defaultStylePrompt: '冷冽低沉、语速克制、暗藏锋芒',
    defaultSampleText: '你以为守住今夜，就能改写结局吗？',
  },
  {
    archetype: '温婉古风女主',
    gender: 'female',
    cues: ['古风', '仙侠', '汉服', '宫廷', '温婉', '柔美', '公主', '王妃', '皇后', '贵妃', '妃子', '郡主', '仙子', '圣女', '侍女', '丫鬟', '宫女', '师妹', '闺秀'],
    fishKeywords: ['古风女声', '温婉女声'],
    matchTags: ['女声', '温婉', '古风', '温润', '温柔', '叙事', '柔和'],
    defaultSpeed: 0.98,
    defaultStylePrompt: '温婉轻柔、咬字雅致、含蓄动人',
    defaultSampleText: '月色尚好，公子不妨留步听我一言。',
  },
  {
    archetype: '清冷御姐',
    gender: 'female',
    cues: ['御姐', '清冷', '高冷', '女总裁', '女将军', '女王', '女皇', '女帝', '女侠', '女刺客', '女杀手', '女法医', '女律师', '女警', '干练', '飒爽', '冷艳', '强势', '精英', '师姐'],
    fishKeywords: ['御姐女声', '清冷女声'],
    matchTags: ['女声', '御姐', '清冷', '坚定', '清亮', '沉稳', '干练'],
    defaultSpeed: 0.99,
    defaultStylePrompt: '清冷果断、干练利落、气场笃定',
    defaultSampleText: '条件我只说一遍，签字还是离开？',
  },
  {
    archetype: '明快少女',
    gender: 'female',
    cues: ['少女', '女孩', '萝莉', '学生', '女大', '学妹', '甜美', '可爱', '俏皮', '灵动', '活泼', '元气', '明快', '古灵精怪', '妹妹', '小丫头'],
    fishKeywords: ['少女女声', '甜美女声'],
    matchTags: ['女声', '少女', '明快', '清甜', '甜美', '活力', '灵动'],
    defaultSpeed: 1.06,
    defaultStylePrompt: '清甜明快、语调灵动、娇俏自然',
    defaultSampleText: '哇，快看那盏灯笼，今天一定有好事！',
  },
  {
    archetype: '温柔现代女声',
    gender: 'female',
    cues: ['温柔', '治愈', '柔和', '现代', '都市', '暖心', '女医', '女医生', '医生', '老师', '主播', '母亲', '妈妈', '姐姐', '闺蜜'],
    fishKeywords: ['温柔女声', '治愈女声'],
    matchTags: ['女声', '温柔', '现代', '治愈', '柔和', '清亮'],
    defaultSpeed: 1.0,
    defaultStylePrompt: '温暖柔和、亲切自然、语气温润',
    defaultSampleText: '别太勉强自己，先喝口热茶歇会儿吧。',
  },
  {
    archetype: '温润青年男主',
    gender: 'male',
    cues: ['温润', '青年', '男主', '书生', '儒雅', '学长', '温和', '温柔', '医生', '摄影师', '设计师'],
    fishKeywords: ['青年男声', '温柔男声'],
    matchTags: ['男声', '温润', '青年', '沉稳', '侠客'],
    defaultSpeed: 1.0,
    defaultStylePrompt: '温润清朗、真诚克制、富有磁性',
    defaultSampleText: '无论前路多远，我都陪你一起走完。',
  },
];

// 剥离“救治/守护/保护...少女/少年/女大”等关系宾语从句，防止被他人性别词污染
const RELATIONAL_VERB_OBJECT_RE =
  /(?:救治|拯救|守护|保护|庇护|暗恋|追求|喜欢|爱慕|追杀|刺杀|挟持|绑架|效忠|服侍|侍奉|伺候|照顾|照料|陪伴|陪护|寻找|营救|搭救|解救|对抗|讨伐|背叛|陷害|嫁给|迎娶|抚养|收养|收留|指导|教导|辅佐|追随)[^，。；、！？!?\n]{0,12}?(?:少女|少年|女孩|男孩|女大|男大|女主|男主|女子|男子|公主|王子|王爷|王妃|皇后|皇帝|小姐|千金|少爷|公子|师妹|师姐|师兄|师弟|夫人|总裁|将军|仙子|佳人|美人)(?:的)?/g;

// 剥离“王爷的贴身侍女 / 公主的贴身侍卫 / 女主的保镖”中的归属宿主前缀
const POSSESSIVE_OWNER_PREFIX_RE =
  /(?:王爷|皇帝|太子|皇上|君王|殿下|霸总|总裁|少爷|公子|师兄|师父|将军|男主|老爷|先生|公主|女王|女皇|皇后|太后|贵妃|王妃|小姐|大小姐|千金|夫人|女主|师姐|师妹|仙子)的(?=(?:贴身|近身|专属|亲信|忠心|心腹|首席|御用|隐秘|青梅|竹马|私人|冷面|温柔|贴心|忠犬|全能|随身)?(?:侍女|丫鬟|宫女|婢女|侍卫|护卫|保镖|暗卫|管家|助理|秘书|司机|医生|谋士|幕僚|军师|徒弟|弟子|闺蜜|好友|挚友|死党|竹马|青梅|未婚夫|未婚妻|丈夫|妻子|哥哥|弟弟|姐姐|妹妹|父亲|母亲|奶娘|嬷嬷|乳母))/g;

const EXPLICIT_FEMALE_RE =
  /(?:女总裁|女将军|女侠|女剑修|女剑客|女弟子|女修|女掌门|女长老|女反派|女魔尊|女护卫|女暗卫|女书生|女学生|女高中生|女大学生|女官|女徒弟|女主|女配|女帝|女王|女皇|女刺客|女杀手|女医生|女医|女法医|女律师|女警|女侍卫|女保镖|女道士|女魔头|女大|女生|女孩|女子|少女|御姐|萝莉|侍女|丫鬟|宫女|婢女|王妃|皇后|太后|贵妃|妃子|公主|郡主|大小姐|千金|小姐|姑娘|夫人|太太|娇妻|师姐|师妹|师娘|圣女|仙子|魔女|妖女|闺蜜|姐姐|妹妹|母亲|妈妈|奶奶|婆婆|阿姨|奶娘|嬷嬷|女声|女性)/g;

const EXPLICIT_MALE_RE =
  /(?:男总裁|男主|男配|男大|男生|男孩|男子|少年|少侠|大侠|剑客|公子|少爷|王爷|皇帝|皇上|太子|霸总|男神|正太|大叔|老者|老头|爷爷|父亲|爸爸|哥哥|弟弟|师兄|师弟|师父|掌门|长老|魔尊|将军|侍卫|护卫|暗卫|保镖|道长|和尚|书生|小伙|先生|老爷|丈夫|未婚夫|男声|男性)/g;

const WEAK_FEMALE_RE = /(?:她|花旦|佳人|红颜|美人|娇俏|温婉|清甜|甜美|长发及腰|罗裙|长裙|襦裙|裙装|旗袍|凤冠|玉钗|发簪|红唇|红妆)/g;
const WEAK_MALE_RE = /(?:他|总裁|董事长|ceo|侠客|剑修|杀手|刺客|反派|胡须|短寸|西装革履|俊朗|阳刚)/gi;
const ANCIENT_STYLE_RE = /古风|仙侠|武侠|古装|宫廷|江湖|朝堂|修仙|玄幻|汉服|王爷|公主|剑客|大殿/;

/** 剥离角色描述中的关系宾语与归属前缀，还原角色自身身份文本 */
export function stripRelationalObjectClauses(text: string): string {
  return text
    .replace(RELATIONAL_VERB_OBJECT_RE, ' ')
    .replace(POSSESSIVE_OWNER_PREFIX_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function scoreGenderText(rawText: string, multiplier: number): { female: number; male: number } {
  const cleaned = stripRelationalObjectClauses(rawText);
  if (!cleaned) return { female: 0, male: 0 };

  let female = 0;
  let male = 0;

  // 先匹配强显性性别复合词并遮蔽，避免“女总裁/女将军”被弱头衔“总裁/将军”反向扣分
  const afterFemale = cleaned.replace(EXPLICIT_FEMALE_RE, () => {
    female += 8 * multiplier;
    return ' ';
  });
  const afterMale = afterFemale.replace(EXPLICIT_MALE_RE, () => {
    male += 8 * multiplier;
    return ' ';
  });

  female += (afterMale.match(WEAK_FEMALE_RE) ?? []).length * 3 * multiplier;
  male += (afterMale.match(WEAK_MALE_RE) ?? []).length * 3 * multiplier;
  return { female, male };
}

/** 分层权重防关系宾语污染性别推断（支持单字符串或结构化角色字段） */
export function inferCharacterGender(input: {
  name?: string;
  continuityBrief?: string;
  portraitGenPrompt?: string;
  dialogueSamples?: string[];
}): VoiceGender {
  const primary = scoreGenderText(`${input.name ?? ''} ${input.continuityBrief ?? ''}`, 2);
  const secondary = scoreGenderText(input.portraitGenPrompt ?? '', 1);
  let femaleScore = primary.female + secondary.female;
  let maleScore = primary.male + secondary.male;

  if (femaleScore === maleScore && input.name) {
    if (/[婉灵瑶雪嫣琳薇娜婷姝雅柔媚萱岚琪欣妍芙蓉钗儿]/.test(input.name)) femaleScore += 1;
    if (/[舟刚强猛勇伟军铁豹虎龙锋烈昊轩泽涛铭凯杰玄]/.test(input.name)) maleScore += 1;
  }

  if (femaleScore > maleScore) return 'female';
  if (maleScore > femaleScore) return 'male';
  return 'neutral';
}

/** 推断候选音色性别（优先显式字段，其次从名称/标签/描述识别） */
export function inferCandidateVoiceGender(voice: TtsVoiceItem): VoiceGender {
  if (voice.gender) return voice.gender;
  const text = `${voice.name} ${(voice.tags ?? []).join(' ')} ${voice.description ?? ''}`;
  const isFemale = /女声|女生|少女|御姐|萝莉|甜妹|小姐姐|女播|女音|阿姨|奶奶|公主|皇后|少妇|娇媚|女配|女主|\bfemale\b|\bwoman\b|\bgirl\b/i.test(
    text,
  );
  const isMale = /男声|男生|少年|大叔|青年男|霸总|沧桑|正太|小伙|男播|男音|低音炮|公子|王爷|老者|老头|男配|男主|\bmale\b|\bman\b|\bboy\b/i.test(
    text,
  );
  if (isFemale && !isMale) return 'female';
  if (isMale && !isFemale) return 'male';
  return 'neutral';
}

function pickSampleTextFromDialogues(dialogues: string[], fallback: string): string {
  for (const raw of dialogues) {
    const cleaned = raw.replace(/\s+/g, ' ').trim();
    if (cleaned.length < 4) continue;
    if (cleaned.length <= 24) return cleaned;
    // 优先在首句标点处截断为 12~22 字自然短句
    const clause = cleaned.split(/[。！？!?；;]/)[0]?.trim() ?? '';
    if (clause.length >= 8 && clause.length <= 24) return `${clause}。`;
    return `${cleaned.slice(0, 16)}。`;
  }
  return fallback;
}

/** 综合角色设定、剧目画风与对白语境归类中文影视音色原型与语气建议 */
export function analyzeCharacterVoiceProfile(input: {
  name: string;
  continuityBrief: string;
  portraitGenPrompt: string;
  projectStylePreset: string;
  dialogueSamples: string[];
}): CharacterVoiceProfile {
  const gender = inferCharacterGender(input);
  const cleanedIdentity = stripRelationalObjectClauses(
    `${input.name} ${input.continuityBrief} ${input.portraitGenPrompt}`,
  ).toLowerCase();
  const fullContext = `${cleanedIdentity} ${input.projectStylePreset.toLowerCase()} ${input.dialogueSamples.join(' ').toLowerCase()}`;
  const isAncient = ANCIENT_STYLE_RE.test(fullContext);

  const pool =
    gender === 'neutral'
      ? VOICE_ARCHETYPES
      : VOICE_ARCHETYPES.filter((spec) => spec.gender === gender);

  let bestSpec = pool[0]!;
  let bestScore = -1;
  for (const spec of pool) {
    let score = 0;
    for (const cue of spec.cues) {
      if (cleanedIdentity.includes(cue)) score += 3;
      else if (fullContext.includes(cue)) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      bestSpec = spec;
    }
  }

  if (bestScore <= 0) {
    const fallbackName =
      gender === 'female'
        ? isAncient
          ? '温婉古风女主'
          : '温柔现代女声'
        : isAncient
          ? '古风清冷侠客'
          : '温润青年男主';
    bestSpec = VOICE_ARCHETYPES.find((s) => s.archetype === fallbackName) ?? bestSpec;
  }

  const dialogueBlob = input.dialogueSamples.join(' ');
  const toneSuffix = /[！？!]/.test(dialogueBlob) ? '、情绪张力鲜明' : '';
  return {
    gender: gender === 'neutral' ? bestSpec.gender : gender,
    archetype: bestSpec.archetype,
    spec: bestSpec,
    isAncient,
    stylePrompt: `${bestSpec.defaultStylePrompt}${toneSuffix}`,
    sampleText: pickSampleTextFromDialogues(input.dialogueSamples, bestSpec.defaultSampleText),
  };
}

/** 综合性别硬约束、原型标签、热度与同剧防撞声为音色候选打分排序 */
export function scoreAndRankVoiceCandidates(params: {
  candidates: TtsVoiceItem[];
  targetGender: VoiceGender;
  matchTags: readonly string[];
  isAncient: boolean;
  usedVoiceIds: ReadonlySet<string>;
}): ScoredVoiceCandidate[] {
  const nonOpposite = params.candidates.filter((voice) => {
    if (params.targetGender === 'neutral') return true;
    const g = inferCandidateVoiceGender(voice);
    return g === params.targetGender || g === 'neutral';
  });
  // 存在同性或中性候选时硬淘汰异性音色；全库仅剩异性时才兜底保留
  const effectivePool = nonOpposite.length > 0 ? nonOpposite : params.candidates;

  return effectivePool
    .map((voice) => {
      const voiceGender = inferCandidateVoiceGender(voice);
      const haystack = `${voice.name} ${(voice.tags ?? []).join(' ')} ${voice.description ?? ''}`.toLowerCase();
      let score = 0;

      if (params.targetGender !== 'neutral') {
        score += voiceGender === params.targetGender ? 35 : voiceGender === 'neutral' ? 10 : -200;
      }

      let tagHits = 0;
      for (const tag of params.matchTags) {
        if (haystack.includes(tag.toLowerCase())) tagHits += 1;
      }
      score += Math.min(48, tagHits * 12);

      if (params.isAncient && /古风|仙侠|武侠|侠客|公子|古装/.test(haystack)) score += 10;
      if (typeof voice.taskCount === 'number' && voice.taskCount > 0) {
        score += Math.min(18, Math.round(Math.log10(Math.max(1, voice.taskCount)) * 4));
      }

      const alreadyUsed = params.usedVoiceIds.has(voice.voiceId);
      score += alreadyUsed ? -35 : 25;
      return { ...voice, score, alreadyUsed };
    })
    .sort((a, b) => b.score - a.score || (b.taskCount ?? 0) - (a.taskCount ?? 0) || a.voiceId.localeCompare(b.voiceId));
}
