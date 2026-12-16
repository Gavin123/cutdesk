import type { StylePreset, StylePresetCategory } from '@cutdesk/shared';

const BUILTIN_UPDATED_AT = '2026-01-01T00:00:00.000Z';

interface BuiltinPresetSeed {
  slug: string;
  name: string;
  category: StylePresetCategory;
  isLiveAction: boolean;
  paletteColors: [string, string, string];
  description: string;
  imagePrompt: string;
  negativePrompt: string;
  videoStylePhrase: string;
  characterStudioPrefix?: string;
}

function makeBuiltin(seed: BuiltinPresetSeed, index: number): StylePreset {
  return {
    id: `style_${seed.slug}`,
    slug: seed.slug,
    name: seed.name,
    category: seed.category,
    isLiveAction: seed.isLiveAction,
    imagePrompt: seed.imagePrompt,
    negativePrompt: seed.negativePrompt,
    videoStylePhrase: seed.videoStylePhrase,
    characterStudioPrefix: seed.characterStudioPrefix ?? '',
    paletteColors: [...seed.paletteColors],
    description: seed.description,
    sortOrder: index + 1,
    isBuiltin: true,
    isActive: true,
    updatedAt: BUILTIN_UPDATED_AT,
  };
}

const LIVE_NEG =
  'anime, cartoon, 3d render, cgi, plastic skin, wax figure, illustration, painting, deformed anatomy, watermark, text';
const ANIME_NEG =
  'photorealistic live action photo, 3d cgi uncanny face, blurry lineart, muddy shading, extra fingers, watermark, text';
const STYLIZED_NEG =
  'generic digital airbrush, muddy composition, messy artifacts, extra limbs, watermark, text, logo';

const BUILTIN_SEEDS: readonly BuiltinPresetSeed[] = [
  // ===== 一、真人实拍系（8 套） =====
  {
    slug: 'cinematic-live',
    name: '真人电影写实',
    category: 'live_action',
    isLiveAction: true,
    paletteColors: ['#0F172A', '#3B6E8C', '#D99B52'],
    description: '院线电影实拍质感，ARRI 胶片宽容度、自然肤质与青橙冷暖电影调色',
    imagePrompt:
      'live-action theatrical film still, shot on ARRI Alexa 65 with 50mm anamorphic prime lens, natural cinematic teal-and-amber lighting, shallow depth of field, authentic skin pores and fabric texture, subtle 35mm film grain, rich tonal latitude',
    negativePrompt: LIVE_NEG,
    videoStylePhrase: '电影实拍自然光影质感，青橙冷暖层次分明，浅景深镜头',
  },
  {
    slug: 'commercial-live',
    name: '真人商业广告',
    category: 'live_action',
    isLiveAction: true,
    paletteColors: ['#18181B', '#E5E7EB', '#C9A25E'],
    description: '旗舰 TVC 商业广告质感，通透柔和影棚布光、高级肤质与克制精良构图',
    imagePrompt:
      'high-end live-action luxury commercial photography, Hasselblad medium format clarity, sculpted softbox key lighting, clean specular highlights, refined skin realism, crisp tailored wardrobe texture, editorial color grading',
    negativePrompt: `${LIVE_NEG}, harsh flash, amateur snapshot, cluttered background`,
    videoStylePhrase: '高端商业广告影棚布光，明净通透高质感实拍，细腻肤质',
  },
  {
    slug: 'guofeng-live',
    name: '古装真人影视',
    category: 'live_action',
    isLiveAction: true,
    paletteColors: ['#1C252C', '#4A6B6E', '#D4A359'],
    description: 'S+ 古装权谋武侠实拍剧质感，冷月青瓦、暖色烛火与精致织锦刺绣肌理',
    imagePrompt:
      'live-action Chinese historical period cinema still, shot on 35mm anamorphic cinema lens, moody cyan moonlight contrasting warm amber lantern glow, intricate silk brocade embroidery and authentic Hanfu fabric folds, atmospheric mist, realistic East Asian skin texture',
    negativePrompt: `${LIVE_NEG}, modern clothing, neon lights, cosplay plastic wig`,
    videoStylePhrase: '古装影视实拍大片质感，冷月青瓦与暖色烛火光影交织',
    characterStudioPrefix:
      '实拍古装影视定妆棚拍，85mm定焦人像镜头，柔和影棚漫射平光，纯净无缝白底，真实亚洲人皮肤自然毛孔纹理，精致汉服织锦刺绣与真实布料垂坠质感，发髻发丝清晰自然',
  },
  {
    slug: 'modern-hanfu-mix',
    name: '现代×古风混搭',
    category: 'live_action',
    isLiveAction: true,
    paletteColors: ['#1E1B2E', '#7C5C8E', '#E6B87D'],
    description: '现代摩登都市建筑与新中式东方华服碰撞，电影级国潮时尚实拍光影',
    imagePrompt:
      'live-action neo-Chinese fashion cinema still, sleek modern glass architecture blending with embroidered traditional silk silhouettes, dramatic twilight rim lighting, crisp reflections, natural skin texture, high-fashion editorial film grade',
    negativePrompt: `${LIVE_NEG}, sloppy costume, cheap synthetic shine`,
    videoStylePhrase: '新中式都市实拍光影，霓虹玻璃映照东方绸缎，层次通透',
    characterStudioPrefix:
      '实拍新中式时尚定妆棚拍，85mm人像定焦镜头，柔和影棚漫射光，纯净无缝白底，真实皮肤毛孔与自然妆容，新中式现代剪裁融合东方刺绣织锦材质细节',
  },
  {
    slug: 'cyberpunk-live',
    name: '赛博朋克写实',
    category: 'live_action',
    isLiveAction: true,
    paletteColors: ['#090D1F', '#06B6D4', '#EC4899'],
    description: '暗调雨夜霓虹科幻实拍，变形宽银幕拉丝炫光与潮湿金属路面倒影',
    imagePrompt:
      'live-action neo-noir cyberpunk film frame, rain-slicked metropolis at night, volumetric cyan and magenta neon reflections on wet asphalt and brushed metal, anamorphic lens flare, moody practical lighting, gritty realism on ARRI Alexa',
    negativePrompt: `${LIVE_NEG}, bright daytime cartoon, oversaturated flat neon`,
    videoStylePhrase: '实拍赛博雨夜冷青紫霓虹，潮湿地面倒影与宽银幕光晕',
  },
  {
    slug: 'hongkong-retro',
    name: '港风复古胶片',
    category: 'live_action',
    isLiveAction: true,
    paletteColors: ['#1B241E', '#2F6F5E', '#D97736'],
    description: '90 年代港片 35mm 胶片美学，翡翠暗绿与琥珀暖光碰撞、柔焦光晕与颗粒感',
    imagePrompt:
      '1990s Hong Kong cinema 35mm Kodak Vision3 film still, Wong Kar-wai inspired emerald-green shadows and warm tungsten amber highlights, subtle halation glow, nostalgic film grain, intimate shallow depth of field, authentic retro street textures',
    negativePrompt: `${LIVE_NEG}, sterile digital sharpness, cold modern HDR`,
    videoStylePhrase: '九十年代港风胶片实拍，翡翠暗绿与琥珀暖光交错，柔和颗粒',
  },
  {
    slug: 'absurd-comedy',
    name: '无厘头港式喜剧',
    category: 'live_action',
    isLiveAction: true,
    paletteColors: ['#231F20', '#F59E0B', '#EF4444'],
    description: '高明度港式贺岁喜剧实拍，饱满鲜活色彩、明快布光与生动夸张戏剧张力',
    imagePrompt:
      'vibrant live-action Hong Kong slapstick comedy film still, high-key lively cinematic lighting, punchy warm reds and sunny yellows, expressive comedic framing with 28mm wide cinema lens, crisp realistic textures, energetic theatrical atmosphere',
    negativePrompt: `${LIVE_NEG}, gloomy dark horror lighting, desaturated dull palette`,
    videoStylePhrase: '明亮轻快港式实拍喜剧光影，饱满明快色彩与生动表情张力',
  },
  {
    slug: 'documentary-handheld',
    name: '伪纪录片纪实',
    category: 'live_action',
    isLiveAction: true,
    paletteColors: ['#1F2421', '#6B7280', '#B8A88A'],
    description: '16mm 手持纪实实拍，原生自然现场光、克制低饱和影调与真实呼吸感',
    imagePrompt:
      'authentic live-action cinema verite documentary frame, 16mm handheld camera aesthetic, unpolished natural ambient available lighting, restrained desaturated earthy tones, candid composition, organic film grain and realistic imperfections',
    negativePrompt: `${LIVE_NEG}, overly glossy studio lighting, staged glamour retouch`,
    videoStylePhrase: '手持纪实实拍自然现场光，低饱和写实影调与轻微浅景深',
  },

  // ===== 二、动漫 / 3D 系（6 套） =====
  {
    slug: 'anime',
    name: '日漫赛璐璐',
    category: 'animation',
    isLiveAction: false,
    paletteColors: ['#1E3A5F', '#38BDF8', '#FDE047'],
    description: '剧场版二维赛璐璐动画，干净锐利线稿、通透云天色彩与清晰分层光影',
    imagePrompt:
      'theatrical Japanese 2D cel-shaded anime film frame, crisp clean ink lineart, luminous volumetric sky lighting, vivid clear color harmony, layered cel shadows, delicate eye highlights, studio feature animation production quality',
    negativePrompt: ANIME_NEG,
    videoStylePhrase: '剧场版日漫赛璐璐动画质感，明净清透光影与通透云天色彩',
  },
  {
    slug: '3d',
    name: '3D 影视漫剧',
    category: 'animation',
    isLiveAction: false,
    paletteColors: ['#171E36', '#6366F1', '#F59E0B'],
    description: '院线级 3D 渲染漫剧质感，细腻皮肤次表面散射、物理材质与电影体积光',
    imagePrompt:
      'theatrical 3D CGI animated feature film render, stylized semi-realistic character design, refined subsurface scattering skin, physically based cloth and metal shaders, cinematic volumetric god rays, Octane and Unreal film look',
    negativePrompt: 'flat 2D sketch, low-poly rough mesh, plastic toy sheen, blurry render, watermark, text',
    videoStylePhrase: '高端三维动画电影级光影，精致次表面材质与通透体积光效',
  },
  {
    slug: 'guofeng',
    name: '国风 2.5D 奇幻',
    category: 'animation',
    isLiveAction: false,
    paletteColors: ['#16262E', '#2A9D8F', '#E9C46A'],
    description: '东方仙侠 2.5D 厚涂漫剧，青绿重彩搭配鎏金光效、飘逸云纹与史诗意境',
    imagePrompt:
      'Chinese 2.5D fantasy xianxia donghua painting style, rich mineral cyan-green and gilded gold color palette, luminous silk ribbons, flowing spiritual mist and cloud motifs, painterly thick impasto shading with refined linework',
    negativePrompt: `${ANIME_NEG}, western sci-fi mecha, flat cheap vector`,
    videoStylePhrase: '东方仙侠厚涂奇幻光影，青绿金辉云雾流动，史诗华丽质感',
  },
  {
    slug: 'ghibli',
    name: '吉卜力手绘治愈',
    category: 'animation',
    isLiveAction: false,
    paletteColors: ['#2D5A27', '#60A5FA', '#FDE68A'],
    description: '手绘水粉背景治愈系动画，蓬松白云、温暖日光与柔和手绘线条空气感',
    imagePrompt:
      'hand-painted pastoral anime feature film frame, lush gouache painted backgrounds, billowing cumulus clouds, dappled warm sunlight through foliage, gentle organic pencil linework, nostalgic healing atmosphere and soft airy depth',
    negativePrompt: `${ANIME_NEG}, dark cyberpunk neon, harsh metallic gloss`,
    videoStylePhrase: '手绘水粉治愈系动画光影，温暖柔和日光与清新田园空气感',
  },
  {
    slug: 'cyberpunk-anime',
    name: '赛博朋克动画',
    category: 'animation',
    isLiveAction: false,
    paletteColors: ['#120B29', '#A855F7', '#22D3EE'],
    description: '高张力霓虹赛博二维动画，锐利阴影切面、强烈色差与炫目荧光速度感',
    imagePrompt:
      'high-contrast cyberpunk 2D anime key visual, razor-sharp dynamic ink linework, electric cyan and ultraviolet neon bloom, chromatic aberration edge accents, hard graphic cel shadows, kinetic futuristic cityscape energy',
    negativePrompt: `${ANIME_NEG}, pastel soft watercolor, dull muted beige`,
    videoStylePhrase: '高反差赛博霓虹动画光影，凌厉线条与荧光青紫速度感质感',
  },
  {
    slug: 'webtoon',
    name: '韩系厚涂网漫',
    category: 'animation',
    isLiveAction: false,
    paletteColors: ['#231932', '#EC4899', '#FBBF24'],
    description: '精品韩系彩漫厚涂插画，精致五官光影、唯美逆光发丝高光与梦幻光斑',
    imagePrompt:
      'premium Korean webtoon semi-painterly illustration, luminous backlit hair strands, delicate facial lighting and translucent skin tone, dreamy bokeh light particles, refined fashion drapery, polished digital brushwork',
    negativePrompt: `${ANIME_NEG}, rough sketchy doodle, harsh heavy black ink`,
    videoStylePhrase: '精致韩系厚涂条漫质感，唯美逆光发丝高光与柔焦梦幻光斑',
  },

  // ===== 三、风格化 / 艺术定格系（4 套） =====
  {
    slug: 'miniature-clay',
    name: '微缩粘土定格',
    category: 'stylized',
    isLiveAction: false,
    paletteColors: ['#3B2F2F', '#E07A5F', '#F2CC8F'],
    description: '手工定格动画质感，真实粘土指纹与毡布肌理、微缩布景与移轴浅景深',
    imagePrompt:
      'handcrafted stop-motion claymation miniature photography, tactile polymer clay figures with subtle thumbprint textures, miniature felt and wood diorama set, warm tabletop studio key light, tilt-shift macro shallow depth of field',
    negativePrompt: `${STYLIZED_NEG}, smooth 2D anime, flat digital vector, human skin pores`,
    videoStylePhrase: '微缩粘土定格动画实拍质感，移轴浅景深与温润手工塑形光影',
  },
  {
    slug: 'watercolor',
    name: '东方水彩绘本',
    category: 'stylized',
    isLiveAction: false,
    paletteColors: ['#2B4141', '#81B29A', '#F4D35E'],
    description: '东方水墨淡彩与湿画法水彩绘本，宣纸纤维肌理、自然颜料晕染与诗意留白',
    imagePrompt:
      'poetic East Asian watercolor and ink-wash storybook illustration, textured cold-press xuan paper grain, organic wet-on-wet pigment blooms, delicate mineral color washes, expressive negative space and soft luminous atmosphere',
    negativePrompt: `${STYLIZED_NEG}, 3d plastic render, heavy neon glow, photorealistic photo`,
    videoStylePhrase: '水彩宣纸手绘绘本光影，柔和晕染色彩与留白通透空气质感',
  },
  {
    slug: 'comic',
    name: '美式硬核漫画',
    category: 'stylized',
    isLiveAction: false,
    paletteColors: ['#111827', '#DC2626', '#FACC15'],
    description: '硬核美漫视觉张力，粗犷墨线排线阴影、复古半调网点与高饱和撞色构图',
    imagePrompt:
      'bold American graphic novel comic art, heavy dynamic black ink outlines, dramatic cross-hatching shadows, vintage Ben-Day halftone dots, high-contrast saturated primary color blocking, kinetic comic panel energy',
    negativePrompt: `${STYLIZED_NEG}, soft airbrushed realism, pastel watercolor, blurry edges`,
    videoStylePhrase: '美式硬核漫画高对比光影，粗犷墨线阴影与复古网点视觉张力',
  },
  {
    slug: 'noir',
    name: '黑白硬派漫剧',
    category: 'stylized',
    isLiveAction: false,
    paletteColors: ['#09090B', '#52525B', '#F4F4F5'],
    description: '高反差黑白硬派漫剧，锐利明暗剪影、百叶窗戏剧光影与冷峻银盐颗粒',
    imagePrompt:
      'high-contrast monochrome sin-city graphic noir frame, stark chiaroscuro black and white ink silhouettes, dramatic venetian blind shadow stripes, rain streaks catching rim light, crisp silver-halide film grain',
    negativePrompt: `${STYLIZED_NEG}, full rainbow colors, bright cheerful daylight, low contrast gray mud`,
    videoStylePhrase: '高反差黑白硬派影调，明暗剪影锐利对比与百叶窗戏剧光影',
  },
];

/** 官方内置 18 套高价值影视画风预设目录（sortOrder 1..18） */
export const BUILTIN_STYLE_PRESETS: readonly StylePreset[] = BUILTIN_SEEDS.map(makeBuiltin);

/** 旧版本画风文案前缀到标准 slug 的平滑兼容映射（仅前缀匹配，严禁误伤任意自由文本） */
const LEGACY_PREFIX_TO_SLUG: ReadonlyArray<readonly [string, string]> = [
  ['电影写实', 'cinematic-live'],
  ['赛博霓虹', 'cyberpunk-live'],
  ['赛博朋克冷青霓虹', 'cyberpunk-live'],
  ['国风古韵', 'guofeng-live'],
  ['国风电影级写实', 'guofeng-live'],
  ['盛唐工笔重彩', 'guofeng'],
  ['日漫赛璐璐', 'anime'],
  ['3d 动画电影', '3d'],
  ['3d动画电影', '3d'],
  ['胶片文艺', 'hongkong-retro'],
  ['悬疑冷峻', 'cinematic-live'],
  ['都市冷峻写实', 'cinematic-live'],
];

/** 按 slug、id、中文名或旧版前缀平滑匹配画风预设（支持传入合并后的全量目录） */
export function findBuiltinStylePreset(
  query?: string | null,
  catalog: readonly StylePreset[] = BUILTIN_STYLE_PRESETS,
): StylePreset | undefined {
  const trimmed = query?.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();

  // 1. 精确命中 id / slug / name
  for (const item of catalog) {
    if (
      item.id.toLowerCase() === lower ||
      item.slug.toLowerCase() === lower ||
      item.name.toLowerCase() === lower
    ) {
      return item;
    }
  }

  // 2. 分隔符前缀命中（兼容 "电影写实 · 自然电影光影..." / "真人电影写实 - ..."）
  const head = trimmed.split(/[·—–|：:]/)[0]?.trim().toLowerCase() ?? '';
  if (head && head !== lower) {
    for (const item of catalog) {
      if (item.slug.toLowerCase() === head || item.name.toLowerCase() === head) {
        return item;
      }
    }
  }

  // 3. 旧格式预设文案前缀平滑映射
  for (const [legacyPrefix, targetSlug] of LEGACY_PREFIX_TO_SLUG) {
    if (head === legacyPrefix || lower.startsWith(legacyPrefix)) {
      const matched = catalog.find((item) => item.slug === targetSlug);
      if (matched) return matched;
    }
  }

  return undefined;
}
