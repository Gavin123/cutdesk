import fs from 'node:fs';
import path from 'node:path';
import { resolveSafePath } from '../security/path-guard.js';
import { COLAB_MODEL_CATALOG, resolveColabModeId, type ColabModelCatalogItem } from './colab-catalog.js';
import {
  ColabCustomWorkflowMetaSchema, ColabWorkflowIdSchema,
  type ColabAdultLevel, type ColabCustomWorkflowMeta, type ColabGpuTier,
} from './colab-types.js';
import { getColabVaultRoot } from './colab-vault.js';

const DRIVE_CUSTOM_WORKFLOWS_REL_DIR = 'custom-workflows';
const CUSTOM_WORKFLOWS_REL_DIR = 'workflows/custom';
const MAX_WORKFLOW_JSON_BYTES = 2 * 1024 * 1024;
const FLAGSHIP_GPUS: readonly ColabGpuTier[] = ['G4', 'H100', 'A100'];
const HIGH_VRAM_GPUS: readonly ColabGpuTier[] = ['G4', 'H100', 'A100', 'L4'];
const ALL_GPUS: readonly ColabGpuTier[] = ['G4', 'H100', 'A100', 'L4', 'T4'];

/** 自定义工作流不存在错误（供路由精准返回 HTTP 404） */
export class ColabWorkflowNotFoundError extends Error {
  readonly code = 'NOT_FOUND' as const;
  constructor(id: string) {
    super(`自定义工作流 "${id}" 不存在。`);
    this.name = 'ColabWorkflowNotFoundError';
  }
}

export interface SaveCustomWorkflowInput { meta: unknown; workflowJson: unknown; }
export interface SaveCustomWorkflowResult { workflow: ColabModelCatalogItem; workflows: ColabModelCatalogItem[]; }
export interface DeleteCustomWorkflowResult { deletedId: string; deletedFiles: string[]; workflows: ColabModelCatalogItem[]; }

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function parseJsonOrObject(raw: unknown, label: string): Record<string, unknown> {
  const parsed: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!isPlainObject(parsed)) throw new Error(`${label} 必须为合法的 JSON 对象结构。`);
  return parsed;
}

function writeJsonAtomic(targetPath: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, targetPath);
}

/** 推导未显式声明 adultLevel 的自定义工作流尺度分级 */
export function inferCustomAdultLevel(tags: readonly string[], family: string): ColabAdultLevel {
  const hasNsfwTag = tags.some((tag) => {
    const low = tag.toLowerCase();
    return low.includes('18+') || low.includes('成人') || low.includes('nsfw');
  });
  if (hasNsfwTag) return 'nsfw';
  if (family.toLowerCase().includes('h3')) return 'capable';
  return 'general';
}

/** 兼容蛇形与驼峰双格式的自定义 .meta.json 字段归一化 */
export function normalizeCustomMetaInput(raw: unknown): Record<string, unknown> {
  const obj = parseJsonOrObject(raw, '自定义工作流 .meta.json');
  const pick = (camel: string, snake?: string): unknown =>
    obj[camel] !== undefined ? obj[camel] : snake !== undefined ? obj[snake] : undefined;
  const mapped: Record<string, unknown> = {
    id: obj.id, label: obj.label, mediaType: pick('mediaType', 'media_type'), family: obj.family,
    category: obj.category, adultLevel: pick('adultLevel', 'adult_level'),
    template: obj.template, loraName: pick('loraName', 'lora_name'), steps: obj.steps,
    defaultSize: pick('defaultSize', 'default_size'),
    supportsReferenceImages: pick('supportsReferenceImages', 'supports_reference_images'),
    modelSource: pick('modelSource', 'model_source'), badge: obj.badge, vramHint: pick('vramHint', 'vram_hint'),
    tags: obj.tags, description: obj.description, strengths: obj.strengths, tips: obj.tips,
    requiredModels: pick('requiredModels', 'required_models'), hfModelUrls: pick('hfModelUrls', 'hf_model_urls'),
  };
  return Object.fromEntries(Object.entries(mapped).filter(([, v]) => v !== undefined));
}

/** 校验 ComfyUI API 工作流 JSON 对象合法性 */
export function validateComfyWorkflowJson(raw: unknown): Record<string, unknown> {
  const obj = parseJsonOrObject(raw, 'ComfyUI 工作流 JSON');
  if (Object.keys(obj).length === 0) throw new Error('ComfyUI 工作流 JSON 不能为空对象，至少需包含 1 个有效节点。');
  if (Buffer.byteLength(JSON.stringify(obj), 'utf8') > MAX_WORKFLOW_JSON_BYTES) {
    throw new Error('ComfyUI 工作流 JSON 体积超出 2MB 上限。');
  }
  const hasApiNode = Object.values(obj).some(
    (node) => isPlainObject(node) && typeof node.class_type === 'string' && node.class_type.trim().length > 0,
  );
  if (!hasApiNode && !(Array.isArray(obj.nodes) && obj.nodes.length > 0)) {
    throw new Error('ComfyUI 工作流 JSON 格式无效：需为包含 class_type 节点的 API 模板或标准工作流结构。');
  }
  return obj;
}

function inferMinVramGb(vramHint: string): number {
  const match = vramHint.match(/(\d{1,3})\s*GB/i);
  const gb = match ? Number(match[1]) : 24;
  return Number.isFinite(gb) && gb >= 8 && gb <= 256 ? gb : 24;
}

function toCatalogItem(
  meta: ColabCustomWorkflowMeta,
  source: 'custom_local' | 'custom_drive' = 'custom_local',
): ColabModelCatalogItem {
  const minVramGb = inferMinVramGb(meta.vramHint);
  const supportedGpus = minVramGb >= 32 ? FLAGSHIP_GPUS : minVramGb >= 24 ? HIGH_VRAM_GPUS : ALL_GPUS;
  const adultLevel = meta.adultLevel ?? inferCustomAdultLevel(meta.tags, meta.family);
  const sourceLabel = source === 'custom_drive' ? 'Drive 同步' : '本地自定义';
  return {
    id: meta.id, name: meta.label, mediaType: meta.mediaType, family: meta.family,
    source, category: meta.category, adultLevel, template: meta.template, loraName: meta.loraName,
    steps: meta.steps, defaultSteps: meta.steps,
    defaultSize: meta.defaultSize ?? (meta.mediaType === 'video' ? [1280, 720] : [1024, 1024]),
    supportsReferenceImages: meta.supportsReferenceImages ?? false, modelSource: meta.modelSource,
    badge: meta.badge || sourceLabel, minVramGb, vramLabel: meta.vramHint, supportedGpus,
    requiredModels: meta.requiredModels, ...(meta.hfModelUrls ? { hfModelUrls: meta.hfModelUrls } : {}),
    summary: meta.description || `${meta.label}（${sourceLabel} ComfyUI 工作流）`,
    ...(meta.strengths ? { strengths: meta.strengths } : {}),
    ...(meta.tips ? { tips: meta.tips } : {}),
    tags: meta.tags.length > 0 ? meta.tags : ['自定义'],
  };
}

/** 解析 Drive 同步自定义工作流受控目录（${dataDir}/colab-vault/custom-workflows） */
export function resolveDriveCustomWorkflowsDir(dataDir: string): string {
  return resolveSafePath(getColabVaultRoot(dataDir), DRIVE_CUSTOM_WORKFLOWS_REL_DIR);
}

/** 解析本地自定义工作流受控目录（${dataDir}/colab-vault/workflows/custom） */
export function resolveCustomWorkflowsDir(dataDir: string): string {
  return resolveSafePath(getColabVaultRoot(dataDir), CUSTOM_WORKFLOWS_REL_DIR);
}

function tryLoadCustomEntry(
  customDir: string,
  metaFileName: string,
  source: 'custom_local' | 'custom_drive',
): ColabModelCatalogItem | null {
  try {
    const metaPath = resolveSafePath(customDir, metaFileName);
    if (!fs.lstatSync(metaPath).isFile()) return null;
    const meta = ColabCustomWorkflowMetaSchema.parse(normalizeCustomMetaInput(JSON.parse(fs.readFileSync(metaPath, 'utf8'))));
    const templatePath = resolveSafePath(customDir, meta.template);
    if (!fs.existsSync(templatePath) || !fs.lstatSync(templatePath).isFile()) return null;
    validateComfyWorkflowJson(fs.readFileSync(templatePath, 'utf8'));
    return toCatalogItem(meta, source);
  } catch (err) {
    // 忽略损坏单文件，避免阻塞其余自定义工作流扫描
    return err instanceof Error ? null : null;
  }
}

/** 双目录兼容扫描自定义工作流：先扫 Drive 同步目录，再扫本地目录（同 ID 本地覆写 Drive） */
export function discoverCustomColabWorkflows(dataDir: string): ColabModelCatalogItem[] {
  const byId = new Map<string, ColabModelCatalogItem>();
  const sources: ReadonlyArray<{ dir: string; source: 'custom_drive' | 'custom_local' }> = [
    { dir: resolveDriveCustomWorkflowsDir(dataDir), source: 'custom_drive' },
    { dir: resolveCustomWorkflowsDir(dataDir), source: 'custom_local' },
  ];
  for (const { dir, source } of sources) {
    if (!fs.existsSync(dir)) continue;
    const seenInDir = new Set<string>();
    for (const fileName of fs.readdirSync(dir).filter((n) => n.endsWith('.meta.json')).sort()) {
      const item = tryLoadCustomEntry(dir, fileName, source);
      if (!item || seenInDir.has(item.id)) continue;
      seenInDir.add(item.id);
      byId.set(item.id, item);
    }
  }
  return Array.from(byId.values());
}

/** 合并 14 套内置模式与自定义工作流（自定义同 ID 可覆写内置条目） */
export function listMergedColabWorkflows(dataDir: string): ColabModelCatalogItem[] {
  const merged = new Map<string, ColabModelCatalogItem>(COLAB_MODEL_CATALOG.map((item) => [item.id, item]));
  for (const custom of discoverCustomColabWorkflows(dataDir)) {
    const prev = merged.get(custom.id);
    merged.set(
      custom.id,
      prev && prev.source === 'builtin'
        ? { ...custom, ...(prev.aliases ? { aliases: prev.aliases } : {}), overridesBuiltin: true }
        : custom,
    );
  }
  return Array.from(merged.values());
}

/** 按已合并目录精确拆解模式数组为视频/图像热模（自动兼容历史别名） */
export function splitColabModesByCatalog(workflows: readonly ColabModelCatalogItem[], rawModes: readonly string[]) {
  const byId = new Map(workflows.map((w) => [w.id, w]));
  const seen = new Set<string>();
  const warmedModes: string[] = [];
  const warmedVideoModes: string[] = [];
  const warmedImageModes: string[] = [];
  for (const raw of rawModes) {
    const wf = byId.get(raw) ?? byId.get(resolveColabModeId(raw));
    if (!wf || seen.has(wf.id)) continue;
    seen.add(wf.id);
    warmedModes.push(wf.id);
    if (wf.mediaType === 'video') warmedVideoModes.push(wf.id);
    else warmedImageModes.push(wf.id);
  }
  return { warmedModes, warmedVideoModes, warmedImageModes, activeWarmedMode: warmedModes[0] ?? null };
}

function listReferencedTemplates(customDir: string, excludeId: string): Set<string> {
  const referenced = new Set<string>();
  if (!fs.existsSync(customDir)) return referenced;
  for (const name of fs.readdirSync(customDir)) {
    if (!name.endsWith('.meta.json') || name === `${excludeId}.meta.json`) continue;
    const item = tryLoadCustomEntry(customDir, name, 'custom_local');
    if (item) referenced.add(item.template);
  }
  return referenced;
}

/** 校验并原子保存自定义工作流 .meta.json 与 ComfyUI API .json 模板 */
export function saveCustomColabWorkflow(dataDir: string, input: SaveCustomWorkflowInput): SaveCustomWorkflowResult {
  const meta = ColabCustomWorkflowMetaSchema.parse(normalizeCustomMetaInput(input.meta));
  const workflowObj = validateComfyWorkflowJson(input.workflowJson);
  const customDir = resolveCustomWorkflowsDir(dataDir);
  fs.mkdirSync(customDir, { recursive: true });

  const metaPath = resolveSafePath(customDir, `${meta.id}.meta.json`);
  const templatePath = resolveSafePath(customDir, meta.template);
  const prev = fs.existsSync(metaPath) ? tryLoadCustomEntry(customDir, `${meta.id}.meta.json`, 'custom_local') : null;
  const staleTemplate = prev && prev.template !== meta.template ? prev.template : null;

  writeJsonAtomic(templatePath, workflowObj);
  writeJsonAtomic(metaPath, meta);

  if (staleTemplate && !listReferencedTemplates(customDir, meta.id).has(staleTemplate)) {
    const stalePath = resolveSafePath(customDir, staleTemplate);
    if (fs.existsSync(stalePath)) fs.rmSync(stalePath, { force: true });
  }
  const workflows = listMergedColabWorkflows(dataDir);
  return { workflow: workflows.find((item) => item.id === meta.id) ?? toCatalogItem(meta, 'custom_local'), workflows };
}

/** 校验工作流 ID 并删除对应的本地 .meta.json 与未共享的模板 .json 文件 */
export function deleteCustomColabWorkflow(dataDir: string, rawId: string): DeleteCustomWorkflowResult {
  const id = ColabWorkflowIdSchema.parse(rawId);
  const customDir = resolveCustomWorkflowsDir(dataDir);
  const metaFile = `${id}.meta.json`;
  const metaPath = resolveSafePath(customDir, metaFile);
  if (!fs.existsSync(metaPath)) throw new ColabWorkflowNotFoundError(id);

  let templateFile = `${id}.json`;
  try {
    const parsed = ColabCustomWorkflowMetaSchema.safeParse(normalizeCustomMetaInput(JSON.parse(fs.readFileSync(metaPath, 'utf8'))));
    if (parsed.success) templateFile = parsed.data.template;
  } catch (err) {
    if (err instanceof Error) templateFile = `${id}.json`;
  }

  const deletedFiles: string[] = [metaFile];
  fs.rmSync(metaPath, { force: true });
  if (!listReferencedTemplates(customDir, id).has(templateFile)) {
    const templatePath = resolveSafePath(customDir, templateFile);
    if (fs.existsSync(templatePath)) {
      fs.rmSync(templatePath, { force: true });
      deletedFiles.push(templateFile);
    }
  }
  return { deletedId: id, deletedFiles, workflows: listMergedColabWorkflows(dataDir) };
}

/** 返回自定义模型/工作流规范说明、占位符约定与一键套用示例 JSON */
export function getCustomWorkflowSpecGuide() {
  return {
    version: '1.1',
    storageDir: 'colab-vault/workflows/custom/（同时自动发现 colab-vault/custom-workflows/）',
    fileConvention: '每个自定义工作流由 <id>.meta.json 与 ComfyUI API 模板 <template>（默认 <id>.json）成对组成；本地同 ID 覆写 Drive 与内置条目。',
    metaFields: [
      { field: 'id', snakeAlias: 'id', required: true, rule: '^[a-z0-9][a-z0-9_-]{1,63}$', description: '工作流唯一标识（小写字母/数字/下划线/连字符）' },
      { field: 'label', snakeAlias: 'label', required: true, rule: '1~120 字符', description: '界面展示名称' },
      { field: 'mediaType', snakeAlias: 'media_type', required: true, rule: '"video" | "image"', description: '产出模态（决定拆入视频或图像热模队列）' },
      { field: 'requiredModels', snakeAlias: 'required_models', required: true, rule: '至少 1 项安全相对路径，禁含 ".." 或绝对路径', description: '依赖权重相对路径列表' },
      { field: 'family', snakeAlias: 'family', required: false, rule: '默认 "Custom"', description: '模型家族分组标签' },
      { field: 'category', snakeAlias: 'category', required: false, rule: '"recommended" | "ref_lock" | "speed" | "advanced"', description: '工作流场景分类' },
      { field: 'adultLevel', snakeAlias: 'adult_level', required: false, rule: '"nsfw" | "capable" | "general"', description: '内容尺度分级（未填时按 tags / family 自动推导）' },
      { field: 'strengths', snakeAlias: 'strengths', required: false, rule: '最多 240 字符', description: '模型核心擅长场景与画风优势说明' },
      { field: 'tips', snakeAlias: 'tips', required: false, rule: '最多 320 字符', description: '步数、CFG、分辨率与提示词调参建议' },
      { field: 'template', snakeAlias: 'template', required: false, rule: '默认 "<id>.json"，安全 .json 文件名', description: '对应 ComfyUI API 工作流模板名' },
      { field: 'loraName', snakeAlias: 'lora_name', required: false, rule: '可选字符串', description: '主加速或风格 LoRA 文件名' },
      { field: 'steps', snakeAlias: 'steps', required: false, rule: '1~100 整数，默认 12', description: '默认采样步数' },
      { field: 'defaultSize', snakeAlias: 'default_size', required: false, rule: '[width, height]（64~4096）', description: '默认输出分辨率' },
      { field: 'supportsReferenceImages', snakeAlias: 'supports_reference_images', required: false, rule: 'boolean', description: '是否支持角色/场景多图参考注入' },
      { field: 'modelSource', snakeAlias: 'model_source', required: false, rule: '"drive_ready" | "hf_auto_cache"', description: '权重获取方式' },
      { field: 'tags', snakeAlias: 'tags', required: false, rule: '最多 8 个短标签', description: '用于筛选与卡片展示的风格/能力标签' },
      { field: 'hfModelUrls', snakeAlias: 'hf_model_urls', required: false, rule: 'Record<相对路径, https://URL>', description: '可选 HuggingFace 自动拉取映射表' },
    ],
    placeholders: [
      { token: '{{PROMPT}}', description: '正向提示词文本（自动由语义标签展开）' },
      { token: '{{NEGATIVE_PROMPT}}', description: '负向提示词文本' },
      { token: '{{WIDTH}}', description: '输出画面宽度（像素）' },
      { token: '{{HEIGHT}}', description: '输出画面高度（像素）' },
      { token: '{{STEPS}}', description: '采样迭代步数整数' },
      { token: '{{SEED}}', description: '采样随机种子整数' },
      { token: '{{FILENAME_PREFIX}}', description: 'ComfyUI 输出文件名前缀' },
      { token: '{{IMAGE_1}}', description: '主输入/首帧参考图 1（兼容 {{FIRST_FRAME}} / {{REF_IMAGE_1}}）' },
      { token: '{{IMAGE_2}}', description: '参考图 2（兼容 {{REF_IMAGE_2}}）' },
      { token: '{{IMAGE_3}}', description: '参考图 3' },
      { token: '{{IMAGE_4}}', description: '参考图 4' },
      { token: '{{FIRST_FRAME}}', description: '首帧图兼容别名（等价 {{IMAGE_1}}）' },
      { token: '{{REF_IMAGE_1}}', description: '角色/场景参考图 1 兼容别名（等价 {{IMAGE_1}}）' },
      { token: '{{SECONDS}}', description: '视频生成时长（秒）' },
      { token: '{{FPS}}', description: '输出视频帧率（如 16 / 24）' },
      { token: '{{LENGTH}}', description: '视频总帧数（如 81 / 97）' },
    ],
    exampleMeta: {
      id: 'custom_h3_cinema_8step', label: '自定义 H3 电影级 8 步', mediaType: 'video', family: 'MiniMax-H3',
      category: 'recommended', adultLevel: 'capable', template: 'custom_h3_cinema_8step.json',
      loraName: 'custom_cinema_8step.safetensors', steps: 8, defaultSize: [1280, 720],
      supportsReferenceImages: true, modelSource: 'drive_ready', badge: '自定义 · 8步锁脸',
      vramHint: '≥ 24GB（推荐 A100/L4）', tags: ['自定义', '锁脸', '8步'],
      description: '示例自定义 ComfyUI API 工作流，支持首帧与角色参考图双注入。',
      strengths: '高保真锁脸与平滑电影运镜，适合角色连贯出片。',
      tips: '推荐 8 步采样配合单人白底正面参考图。',
      requiredModels: ['diffusion_models/h3_ref2v_fp8.safetensors', 'loras/custom_cinema_8step.safetensors'],
    },
    exampleWorkflowJson: {
      '1': { class_type: 'LoadImage', inputs: { image: '{{IMAGE_1}}' } },
      '2': { class_type: 'LoadImage', inputs: { image: '{{IMAGE_2}}' } },
      '3': { class_type: 'CLIPTextEncode', inputs: { text: '{{PROMPT}}' } },
      '4': { class_type: 'CLIPTextEncode', inputs: { text: '{{NEGATIVE_PROMPT}}' } },
      '5': { class_type: 'KSampler', inputs: { seed: '{{SEED}}', steps: '{{STEPS}}', width: '{{WIDTH}}', height: '{{HEIGHT}}', seconds: '{{SECONDS}}', fps: '{{FPS}}', length: '{{LENGTH}}', filename_prefix: '{{FILENAME_PREFIX}}' } },
    },
  };
}
