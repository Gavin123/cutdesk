import type {
  ColabGpuStrategyPresetId, ColabGpuTier, ColabH3Recipe,
  ColabModelCatalogItem, ColabModelMediaType, ColabQuickCombo,
} from './colab-types.js';

export type { ColabModelCatalogItem, ColabModelMediaType, ColabQuickCombo } from './colab-types.js';

export interface ColabGpuTierInfo {
  tier: ColabGpuTier; label: string; vramLabel: string; estimatedCuPerHour: number; summary: string;
}

export interface ColabGpuStrategyPreset {
  id: ColabGpuStrategyPresetId; name: string; description: string;
  gpuPriority: readonly ColabGpuTier[]; intervalSec: number; maxAttempts: number; maxDurationMin: number;
}

export interface ColabH3RecipePreset {
  id: string; name: string; badge: string; description: string; recipe: ColabH3Recipe;
}

const FLAGSHIP_GPUS: readonly ColabGpuTier[] = ['G4', 'H100', 'A100'];
const HIGH_VRAM_GPUS: readonly ColabGpuTier[] = ['G4', 'H100', 'A100', 'L4'];
const ALL_GPUS: readonly ColabGpuTier[] = ['G4', 'H100', 'A100', 'L4', 'T4'];

type BuiltinSeed = Omit<ColabModelCatalogItem, 'source' | 'template' | 'defaultSteps'> & { template?: string };

const builtin = (seed: BuiltinSeed): ColabModelCatalogItem => ({
  ...seed, source: 'builtin', template: seed.template ?? `${seed.id}.json`, defaultSteps: seed.steps,
});

/** 14 套覆盖实战工作流的开源 ComfyUI 内置模式目录（视频 11 + 图像 3） */
export const COLAB_MODEL_CATALOG: readonly ColabModelCatalogItem[] = [
  builtin({
    id: 'h3_easy_selflift', name: 'H3 Easy SelfLift · 主力图生视频', mediaType: 'video', family: 'MiniMax-H3',
    category: 'recommended', adultLevel: 'capable', loraName: 'h3_easy_selflift_v1.safetensors', steps: 12,
    defaultSize: [1280, 720], supportsReferenceImages: false, modelSource: 'drive_ready', badge: '主力推荐 · 12步',
    minVramGb: 24, vramLabel: '≥ 24GB（推荐 A100/H100/G4）', supportedGpus: HIGH_VRAM_GPUS,
    requiredModels: ['diffusion_models/h3_i2v_fp8.safetensors', 'loras/h3_easy_selflift_v1.safetensors', 'vae/h3_video_vae.safetensors'],
    aliases: ['minimax-h3-i2v'], tags: ['图生视频', '主力推荐', '防崩脸'],
    summary: '高连贯度影视级图生视频主力工作流，结合 SelfLift 稳脸配方与首帧高保真控制。',
    strengths: '人物五官高保真、肤质自然且对开放尺度动作理解流畅，适合剧情正片与亲密特写。',
    tips: '建议 12 步配合防烧脸开关，首帧分辨率对齐 1280×720 即可获得稳定出片。',
  }),
  builtin({
    id: 'h3_easy_turbo_v12_8step', name: 'H3 Turbo v1.2 · 8步加速图生视频', mediaType: 'video', family: 'MiniMax-H3',
    category: 'recommended', adultLevel: 'capable', loraName: 'h3_easy_turbo_v12_8step.safetensors', steps: 8,
    defaultSize: [1280, 720], supportsReferenceImages: false, modelSource: 'drive_ready', badge: '8步高速 · 均衡',
    minVramGb: 24, vramLabel: '≥ 24GB（推荐 A100/L4）', supportedGpus: HIGH_VRAM_GPUS,
    requiredModels: ['diffusion_models/h3_i2v_fp8.safetensors', 'loras/h3_easy_turbo_v12_8step.safetensors', 'vae/h3_video_vae.safetensors'],
    tags: ['图生视频', '8步加速', '高性价比'],
    summary: '8 步蒸馏加速图生视频管线，兼顾画面质感与出片效率，适合批量正片生产。',
    strengths: '8 步快速收敛且保留 H3 动态与肢体表现力，适合高吞吐批量镜头渲染。',
    tips: 'CFG 建议控制在 3.0~3.5，动作幅度描述明确可避免过度平滑。',
  }),
  builtin({
    id: 'h3_easy_larry_v4_ema', name: 'H3 Larry v4 EMA · 电影光影精修', mediaType: 'video', family: 'MiniMax-H3',
    category: 'recommended', adultLevel: 'capable', loraName: 'h3_easy_larry_v4_ema.safetensors', steps: 14,
    defaultSize: [1280, 720], supportsReferenceImages: false, modelSource: 'drive_ready', badge: '电影质感 · EMA',
    minVramGb: 24, vramLabel: '≥ 24GB（推荐 A100/H100）', supportedGpus: HIGH_VRAM_GPUS,
    requiredModels: ['diffusion_models/h3_i2v_fp8.safetensors', 'loras/h3_easy_larry_v4_ema.safetensors', 'vae/h3_video_vae.safetensors'],
    tags: ['图生视频', '电影光影', '平滑运镜'],
    summary: 'EMA 平滑权重调优版，抑制高频闪烁并强化胶片肤色过渡与镜头运动稳定性。',
    strengths: '暗部光影层次细腻、肤色真实不发灰，非常适合夜间氛围与情绪慢镜。',
    tips: '推荐 14~16 步配合 FP8/FP16 底模，提示词强调光源方向效果最佳。',
  }),
  builtin({
    id: 'h3_easy_ref2v_v11_8step', name: 'H3 Ref2V v1.1 · 角色参考锁脸 8步', mediaType: 'video', family: 'MiniMax-H3',
    category: 'ref_lock', adultLevel: 'capable', loraName: 'h3_easy_ref2v_v11_8step.safetensors', steps: 8,
    defaultSize: [1280, 720], supportsReferenceImages: true, modelSource: 'drive_ready', badge: '参考锁脸 · 8步',
    minVramGb: 24, vramLabel: '≥ 24GB（推荐 A100/H100）', supportedGpus: HIGH_VRAM_GPUS,
    requiredModels: ['diffusion_models/h3_ref2v_fp8.safetensors', 'loras/h3_easy_ref2v_v11_8step.safetensors', 'vae/h3_video_vae.safetensors'],
    tags: ['参考生视频', '角色锁脸', '8步'],
    summary: '支持注入单人定妆参考卡的 Ref2V 8 步锁脸管线，保障跨镜五官与服化道高度一致。',
    strengths: '直连单人正面定妆卡强锁五官与身材比例，支持写实/成人向生图后无缝转视频。',
    tips: '请优先传入单人白底正面定妆卡，避免多格拼图污染身份特征。',
  }),
  builtin({
    id: 'h3_easy_ref2v_fusion_8step', name: 'H3 Ref2V Fusion · 多主体融合锁脸', mediaType: 'video', family: 'MiniMax-H3',
    category: 'ref_lock', adultLevel: 'capable', loraName: 'h3_easy_ref2v_fusion_8step.safetensors', steps: 8,
    defaultSize: [1280, 720], supportsReferenceImages: true, modelSource: 'drive_ready', badge: '多图融合 · 锁脸',
    minVramGb: 32, vramLabel: '≥ 32GB（推荐 A100/H100/G4）', supportedGpus: FLAGSHIP_GPUS,
    requiredModels: ['diffusion_models/h3_ref2v_fp8.safetensors', 'loras/h3_easy_ref2v_fusion_8step.safetensors', 'vae/h3_video_vae.safetensors'],
    tags: ['多图参考', '双人对手戏', '身份融合'],
    summary: '多主体特征融合 Ref2V 管线，支持同时注入多张角色与场景参考卡演绎同框对手戏。',
    strengths: '双人互动与复杂同框场景下依然稳住各自脸部特征，不易串脸。',
    tips: '显存占用较高，建议在 A100/H100/G4 运行并限制参考图在 2~3 张。',
  }),
  builtin({
    id: 'h3_easy_turbo_v13_4step', name: 'H3 Turbo v1.3 · 4步极速直出', mediaType: 'video', family: 'MiniMax-H3',
    category: 'speed', adultLevel: 'capable', loraName: 'h3_easy_turbo_v13_4step.safetensors', steps: 4,
    defaultSize: [1024, 576], supportsReferenceImages: false, modelSource: 'drive_ready', badge: '4步极速 · v1.3',
    minVramGb: 16, vramLabel: '≥ 16GB（兼容 L4/T4）', supportedGpus: ALL_GPUS,
    requiredModels: ['diffusion_models/h3_i2v_fp8.safetensors', 'loras/h3_easy_turbo_v13_4step.safetensors', 'vae/h3_video_vae.safetensors'],
    tags: ['4步极速', '快速试镜', '低显存'],
    summary: '新一代 4 步极速蒸馏工作流，大幅缩短单镜等待时间，适合动态分镜快速试镜。',
    strengths: '出片极快且兼容 L4/T4 经济卡，便于快速筛选构图与动作节奏。',
    tips: '保持 4 步采样不要随意加步数，确认动态满意后再切主力模式精渲。',
  }),
  builtin({
    id: 'h3_pika_flex_ref2va_lcm', name: 'H3 Pika Flex · 参考音画联动 LCM', mediaType: 'video', family: 'MiniMax-H3',
    category: 'ref_lock', adultLevel: 'capable', loraName: 'h3_pika_flex_ref2va_lcm.safetensors', steps: 6,
    defaultSize: [1024, 576], supportsReferenceImages: true, modelSource: 'hf_auto_cache', badge: '音画联动 · LCM',
    minVramGb: 24, vramLabel: '≥ 24GB（推荐 A100/L4）', supportedGpus: HIGH_VRAM_GPUS,
    requiredModels: ['diffusion_models/h3_ref2va_fp8.safetensors', 'loras/h3_pika_flex_ref2va_lcm.safetensors', 'vae/h3_video_vae.safetensors'],
    tags: ['音画同步', '参考锁脸', 'LCM 6步'],
    summary: '面向参考图与音频节奏联动的 LCM 6 步管线，支持灵活表情节奏与高效试拍。',
    strengths: '6 步 LCM 兼顾响应速度与人物神态起伏，适合带情绪节奏的近景表演。',
    tips: '首次在云端启用会自动缓存权重，适合搭配明确微表情提示词。',
  }),
  builtin({
    id: 'h3_easy_4step', name: 'H3 Easy 4-Step · 轻量极速预览', mediaType: 'video', family: 'MiniMax-H3',
    category: 'speed', adultLevel: 'capable', loraName: 'h3_easy_4step.safetensors', steps: 4,
    defaultSize: [832, 480], supportsReferenceImages: false, modelSource: 'drive_ready', badge: '4步轻量 · T4 兼容',
    minVramGb: 16, vramLabel: '≥ 16GB（兼容 T4/L4）', supportedGpus: ALL_GPUS,
    requiredModels: ['diffusion_models/h3_i2v_fp8.safetensors', 'loras/h3_easy_4step.safetensors', 'vae/h3_video_vae.safetensors'],
    aliases: ['ltx-video'], tags: ['极速预览', '4步', 'T4 兼容'],
    summary: '轻量化低显存 4 步图生视频预览管线，适合 T4/L4 经济算力下的动态分镜草稿验证。',
    strengths: '极低算力开销下快速产出 480p 动态小样，适合长时间挂机试镜。',
    tips: '默认 832×480 输出，不建议强行拉高分辨率以免 T4 显存溢出。',
  }),
  builtin({
    id: 'h3_easy_digital_human', name: 'H3 Digital Human · 口型驱动数字人', mediaType: 'video', family: 'MiniMax-H3',
    category: 'advanced', adultLevel: 'capable', loraName: 'h3_easy_digital_human.safetensors', steps: 10,
    defaultSize: [768, 1024], supportsReferenceImages: true, modelSource: 'drive_ready', badge: '口型驱动 · 数字人',
    minVramGb: 24, vramLabel: '≥ 24GB（推荐 A100/L4）', supportedGpus: HIGH_VRAM_GPUS,
    requiredModels: ['diffusion_models/h3_i2v_fp8.safetensors', 'loras/h3_easy_digital_human.safetensors', 'audio_encoders/wav2vec2_base.safetensors'],
    tags: ['数字人', '对白口型', '近景特写'],
    summary: '针对台词特写与音频口型同步优化的数字人工作流，稳住头部微表情与唇形自然度。',
    strengths: '中近景人像口型贴合度高、眨眼与微颔首自然，适合旁白口播与独白特写。',
    tips: '建议竖屏或半身正面构图，避免首帧人物侧脸角度过大。',
  }),
  builtin({
    id: 'wan22_i2v', name: 'Wan 2.2 · 高动态图生视频', mediaType: 'video', family: 'Wan-2.2',
    category: 'recommended', adultLevel: 'general', loraName: 'wan22_i2v_lightx2v.safetensors', steps: 16,
    defaultSize: [1280, 720], supportsReferenceImages: false, modelSource: 'drive_ready', badge: '高动态 · Wan 2.2',
    minVramGb: 24, vramLabel: '≥ 24GB（推荐 A100/L4）', supportedGpus: HIGH_VRAM_GPUS,
    requiredModels: ['diffusion_models/wan22_i2v_14b_fp8.safetensors', 'vae/wan22_vae.safetensors'],
    aliases: ['wan22-i2v'], tags: ['图生视频', '高动态', '大运镜'],
    summary: '开源 Wan 2.2 高动态图生视频管线，兼顾大幅镜头运镜表现与主体形态保持。',
    strengths: '大幅度推拉摇移与物理运动规律出色，适合动作戏、航拍与大场面转场。',
    tips: '提示词明确写清镜头运动动词（如缓慢推进、环绕跟拍），16 步即可稳定出片。',
  }),
  builtin({
    id: 'wan22_t2v', name: 'Wan 2.2 · 纯文本分镜生视频', mediaType: 'video', family: 'Wan-2.2',
    category: 'advanced', adultLevel: 'general', loraName: '', steps: 20,
    defaultSize: [1280, 720], supportsReferenceImages: false, modelSource: 'hf_auto_cache', badge: '文生视频 · 空镜',
    minVramGb: 24, vramLabel: '≥ 24GB（推荐 A100/H100）', supportedGpus: HIGH_VRAM_GPUS,
    requiredModels: ['diffusion_models/wan22_t2v_14b_fp8.safetensors', 'vae/wan22_vae.safetensors'],
    aliases: ['wan22-t2v'], tags: ['文生视频', '空镜', '创意探索'],
    summary: '无需首帧参考的纯文本分镜空镜与场景氛围生成方案，适合快速视觉探索。',
    strengths: '无需预制首帧即可直接生成环境空镜、天气氛围与转场概念短片。',
    tips: '角色特写建议改用图生视频，本模式最擅长建筑、自然风光与氛围空镜。',
  }),
  builtin({
    id: 'flux_dev_t2i', name: 'FLUX.1-dev · 电影质感文生图', mediaType: 'image', family: 'FLUX',
    category: 'recommended', adultLevel: 'general', loraName: '', steps: 24,
    defaultSize: [1280, 720], supportsReferenceImages: false, modelSource: 'drive_ready', badge: '电影光影 · 定妆主力',
    minVramGb: 24, vramLabel: '≥ 24GB（推荐 A100/L4）', supportedGpus: HIGH_VRAM_GPUS,
    requiredModels: ['diffusion_models/flux1_dev_fp8.safetensors', 'vae/ae.safetensors'],
    aliases: ['flux-dev', 'sdxl-cinema'], tags: ['电影光影', '定妆卡', '高精度'],
    summary: '高还原电影光影与构图生图主力，适合单人纯净白底定妆卡与核心场景概念设计。',
    strengths: '影院级布光、材质纹理与构图准确度高，英文长提示词遵循度极强。',
    tips: '24 步出片细腻，生成角色主定妆卡时建议明确要求纯白背景与正面半身。',
  }),
  builtin({
    id: 'flux_kontext_i2i', name: 'FLUX Kontext · 参考图一致性编辑', mediaType: 'image', family: 'FLUX',
    category: 'ref_lock', adultLevel: 'general', loraName: '', steps: 20,
    defaultSize: [1280, 720], supportsReferenceImages: true, modelSource: 'drive_ready', badge: '多视角改图 · 一致性',
    minVramGb: 24, vramLabel: '≥ 24GB（推荐 A100/L4）', supportedGpus: HIGH_VRAM_GPUS,
    requiredModels: ['diffusion_models/flux1_kontext_dev_fp8.safetensors', 'vae/ae.safetensors'],
    tags: ['参考编辑', '造型扩展', '分镜首帧'],
    summary: '基于主定妆卡扩展造型单图卡或合成带角色的分镜首帧，高度锁定面部与布光一致性。',
    strengths: '精准保持原人物五官与服饰细节，擅长换装、换角度与跨场景首帧合成。',
    tips: '指令聚焦「保留人物面部与发型，改为…」的局部改动表达，20 步效果最稳。',
  }),
  builtin({
    id: 'qwen_image_t2i', name: 'Qwen-Image · 中文语义精绘文生图', mediaType: 'image', family: 'Qwen-Image',
    category: 'recommended', adultLevel: 'general', loraName: '', steps: 20,
    defaultSize: [1280, 720], supportsReferenceImages: false, modelSource: 'hf_auto_cache', badge: '中文语义 · 国风精绘',
    minVramGb: 24, vramLabel: '≥ 24GB（推荐 A100/L4）', supportedGpus: HIGH_VRAM_GPUS,
    requiredModels: ['diffusion_models/qwen_image_fp8.safetensors', 'vae/qwen_image_vae.safetensors'],
    aliases: ['qwen-image'], tags: ['中文理解', '国风', '语义精准'],
    summary: '原生强中文提示词与版式理解能力，适合古风/国潮人物与细腻场景设定。',
    strengths: '中文提示词与画面文字渲染极准，东方审美人物与古建服饰还原出色。',
    tips: '直接用自然中文分段描述主体、服饰与环境光，无需刻意翻译为英文标签。',
  }),
] as const;

/** 快捷多模型同热组合预设（前端仅展示所需模型全部存在于当前目录的组合） */
export const COLAB_QUICK_COMBOS: readonly ColabQuickCombo[] = [
  {
    id: 'lustify_h3_ref2v',
    name: 'Lustify 生图 + H3 锁脸 8步',
    description: '18+ 写实定妆生图直连 H3 Ref2V 角色锁脸出片，兼顾颜值还原与连贯动态。',
    modes: ['sdxl_lustify_v9_t2i', 'h3_easy_ref2v_v11_8step'],
    adultLevel: 'nsfw',
    badge: '18+ 图+视',
  },
  {
    id: 'lustify_smoothmix_i2v',
    name: 'Lustify 生图 + SmoothMix I2V',
    description: '18+ 写实首帧直连 SmoothMix Wan2.2 图生视频，全链路成人向高质感出片。',
    modes: ['sdxl_lustify_v9_t2i', 'smoothmix_wan22_i2v'],
    adultLevel: 'nsfw',
    badge: '18+ 图+视',
  },
  {
    id: 'h3_ref2v_smoothmix_i2v',
    name: 'H3 锁脸 + SmoothMix 双视频',
    description: '角色锁脸镜头与 SmoothMix 高动态成人向 I2V 双视频同热，按镜灵活切换。',
    modes: ['h3_easy_ref2v_v11_8step', 'smoothmix_wan22_i2v'],
    adultLevel: 'nsfw',
    badge: '18+ 双视频',
  },
  {
    id: 'smoothmix_dual',
    name: 'SmoothMix I2V + T2V 全套',
    description: 'SmoothMix Wan2.2 图生视频与纯文本生视频双管线同热。',
    modes: ['smoothmix_wan22_i2v', 'smoothmix_wan22_t2v'],
    adultLevel: 'nsfw',
    badge: '18+ 全套',
  },
  {
    id: 'flux_h3_selflift',
    name: 'FLUX 电影定妆 + H3 主力 I2V',
    description: '内置电影光影定妆生图搭配 H3 Easy SelfLift 主力图生视频，开箱即用。',
    modes: ['flux_dev_t2i', 'h3_easy_selflift'],
    adultLevel: 'capable',
    badge: '主力图+视',
  },
  {
    id: 'flux_kontext_h3_ref2v',
    name: 'FLUX Kontext 改图 + H3 锁脸',
    description: '多视角一致性改图联动 H3 Ref2V 8 步锁脸视频，保障全剧角色不跑脸。',
    modes: ['flux_kontext_i2i', 'h3_easy_ref2v_v11_8step'],
    adultLevel: 'capable',
    badge: '锁脸组合',
  },
  {
    id: 'qwen_wan22_i2v',
    name: 'Qwen 国风精绘 + Wan 2.2 高动态',
    description: '原生中文语义精绘配 Wan 2.2 大幅度运镜，适合国风与大场景叙事。',
    modes: ['qwen_image_t2i', 'wan22_i2v'],
    adultLevel: 'general',
    badge: '通用图+视',
  },
] as const;

/** 历史模式 ID 到 14 套规范 ID 的兼容别名映射表 */
export const COLAB_MODE_ALIASES: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(
    COLAB_MODEL_CATALOG.flatMap((item) => (item.aliases ?? []).map((alias) => [alias, item.id] as const)),
  ),
);

/** Colab 云端 GPU 硬件档位元数据 */
export const COLAB_GPU_CATALOG: readonly ColabGpuTierInfo[] = [
  { tier: 'G4', label: 'RTX PRO 6000 (G4)', vramLabel: '96GB', estimatedCuPerHour: 13.0, summary: '超大显存旗舰档，适合 FP16 高精视频并行预热。' },
  { tier: 'H100', label: 'NVIDIA H100', vramLabel: '80GB', estimatedCuPerHour: 11.7, summary: '高吞吐批量渲染旗舰卡，出片耗时最短。' },
  { tier: 'A100', label: 'NVIDIA A100', vramLabel: '40/80GB', estimatedCuPerHour: 8.8, summary: 'H3 / Wan 2.2 / FLUX 综合性价比与稳定性主力。' },
  { tier: 'L4', label: 'NVIDIA L4', vramLabel: '24GB', estimatedCuPerHour: 1.8, summary: '经济省算力档位，胜任 FP8/INT8 常规出片与生图。' },
  { tier: 'T4', label: 'NVIDIA T4', vramLabel: '16GB', estimatedCuPerHour: 1.1, summary: '轻量测试与 4 步极速预览低成本试镜。' },
  { tier: 'CPU', label: 'CPU Runtime', vramLabel: '无 GPU', estimatedCuPerHour: 0.15, summary: '仅用于联调脚本或无显卡环境探活。' },
] as const;

/** GPU 自动申请策略预设 */
export const COLAB_GPU_STRATEGY_PRESETS: readonly ColabGpuStrategyPreset[] = [
  { id: 'balanced', name: '均衡主力（推荐）', description: '优先申请 A100，若无库存则按 H100 → L4 → T4 顺序回退，兼顾速度与成本。', gpuPriority: ['A100', 'H100', 'L4', 'T4'], intervalSec: 45, maxAttempts: 20, maxDurationMin: 30 },
  { id: 'high_vram', name: '高显存旗舰', description: '锁定 G4 → H100 → A100 高显存档位，绝不降级到 24GB 以下卡型。', gpuPriority: ['G4', 'H100', 'A100'], intervalSec: 60, maxAttempts: 24, maxDurationMin: 45 },
  { id: 'budget_t4', name: '经济省算力', description: '仅在 L4 → T4 低消耗档位申请，适合试镜预演与长时间轻负载挂机。', gpuPriority: ['L4', 'T4'], intervalSec: 35, maxAttempts: 16, maxDurationMin: 20 },
  { id: 'custom', name: '自定义优先级', description: '完全遵循用户配置的 gpuPriority 顺序与退避参数进行排队。', gpuPriority: ['A100', 'L4'], intervalSec: 45, maxAttempts: 20, maxDurationMin: 30 },
] as const;

/** MiniMax H3 底模精度与画质增强配方预设 */
export const COLAB_H3_RECIPE_PRESETS: readonly ColabH3RecipePreset[] = [
  { id: 'drama_continuity', name: '短剧连贯防崩脸（主力）', badge: 'FP8 · 均衡', description: 'FP8 精度配防烧脸与动作稳定，适合多镜连拍与人物对话稳脸。', recipe: { presetId: 'drama_continuity', precision: 'fp8', qualityTier: 'balanced', steps: 12, cfgScale: 3.5, enableAntiBurn: true, enableMotionStabilizer: true, enableSeamlessAnimeVae: false } },
  { id: 'cinema_fp16', name: '影院高精母带', badge: 'FP16 · 影院', description: 'FP16 高精度权重配 20 步细致采样，适合 A100/H100/G4 大戏终版出片。', recipe: { presetId: 'cinema_fp16', precision: 'fp16', qualityTier: 'cinema', steps: 20, cfgScale: 4.0, enableAntiBurn: true, enableMotionStabilizer: true, enableSeamlessAnimeVae: false } },
  { id: 'turbo_int8', name: '极速省显存试镜', badge: 'INT8 · 极速', description: 'INT8 量化 8 步直出，显著缩短单镜等待时间并适配 24GB 显存。', recipe: { presetId: 'turbo_int8', precision: 'int8', qualityTier: 'turbo', steps: 8, cfgScale: 3.0, enableAntiBurn: false, enableMotionStabilizer: false, enableSeamlessAnimeVae: false } },
  { id: 'anime_seamless', name: '2D 漫剧无缝精修', badge: 'FP8 · 二次元', description: '启用动漫无缝视频解码器消除细碎格子纹，强化二次元线条清晰度。', recipe: { presetId: 'anime_seamless', precision: 'fp8', qualityTier: 'balanced', steps: 14, cfgScale: 3.8, enableAntiBurn: true, enableMotionStabilizer: true, enableSeamlessAnimeVae: true } },
] as const;

/** 将历史模式别名归一化为规范内置模式 ID（未命中别名表则原样返回） */
export function resolveColabModeId(id: string): string {
  const clean = id.trim();
  return COLAB_MODE_ALIASES[clean] ?? clean;
}

/** 按可选媒体类型筛选开源 ComfyUI 内置模型目录 */
export function listColabModelCatalog(mediaType?: ColabModelMediaType): ColabModelCatalogItem[] {
  return mediaType ? COLAB_MODEL_CATALOG.filter((item) => item.mediaType === mediaType) : [...COLAB_MODEL_CATALOG];
}

/** 根据 ID 或历史别名查询单个内置预热模型条目 */
export function getColabModelCatalogItem(id: string): ColabModelCatalogItem | undefined {
  const canonical = resolveColabModeId(id);
  return COLAB_MODEL_CATALOG.find((item) => item.id === id || item.id === canonical);
}

/** 获取指定 GPU 申请策略预设 */
export function getColabGpuStrategyPreset(id: ColabGpuStrategyPresetId): ColabGpuStrategyPreset {
  return COLAB_GPU_STRATEGY_PRESETS.find((item) => item.id === id) ?? COLAB_GPU_STRATEGY_PRESETS[0]!;
}

/** 获取指定 H3 配方预设 */
export function getColabH3RecipePreset(id: string): ColabH3RecipePreset | undefined {
  return COLAB_H3_RECIPE_PRESETS.find((item) => item.id === id);
}

/** 返回供设置中心渲染的完整目录快照 */
export function getColabCatalogSnapshot() {
  return {
    models: COLAB_MODEL_CATALOG,
    quickCombos: COLAB_QUICK_COMBOS,
    gpus: COLAB_GPU_CATALOG,
    gpuStrategies: COLAB_GPU_STRATEGY_PRESETS,
    h3Recipes: COLAB_H3_RECIPE_PRESETS,
  };
}
