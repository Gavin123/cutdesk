import { BUILTIN_STYLE_PRESETS, findBuiltinStylePreset, ProviderError } from '@cutdesk/providers';
import {
  CreateStylePresetInputSchema,
  StylePresetSchema,
  UpdateStylePresetInputSchema,
  type CreateStylePresetInput,
  type StylePreset,
  type UpdateStylePresetInput,
} from '@cutdesk/shared';
import { eq } from 'drizzle-orm';
import { ulid } from 'ulid';
import type { CutDeskDb } from '../db/client.js';
import { systemSettings } from '../db/schema/foundation.js';

export const STYLE_PRESETS_SETTING_KEY = 'style_presets_catalog';

interface StoredStylePresetsPayload {
  version: 1;
  builtinOverrides: Record<string, Partial<StylePreset>>;
  customPresets: StylePreset[];
}

const BUILTIN_BY_ID = new Map(BUILTIN_STYLE_PRESETS.map((item) => [item.id, item]));

/** 读取持久化在 system_settings 中的画风覆盖与自定义条目（零迁移、老库无损兼容） */
function loadStoredCatalog(db: CutDeskDb): StoredStylePresetsPayload {
  const row = db
    .select()
    .from(systemSettings)
    .where(eq(systemSettings.key, STYLE_PRESETS_SETTING_KEY))
    .get();
  if (!row) {
    return { version: 1, builtinOverrides: {}, customPresets: [] };
  }
  const parsed = JSON.parse(row.valueJson) as Partial<StoredStylePresetsPayload>;
  return {
    version: 1,
    builtinOverrides:
      parsed.builtinOverrides && typeof parsed.builtinOverrides === 'object' ? parsed.builtinOverrides : {},
    customPresets: Array.isArray(parsed.customPresets) ? parsed.customPresets : [],
  };
}

/** 原子落盘画风覆盖与自定义目录到 system_settings */
function saveStoredCatalog(db: CutDeskDb, payload: StoredStylePresetsPayload): void {
  const now = new Date().toISOString();
  const valueJson = JSON.stringify(payload);
  db.insert(systemSettings)
    .values({ key: STYLE_PRESETS_SETTING_KEY, valueJson, updatedAt: now })
    .onConflictDoUpdate({ target: systemSettings.key, set: { valueJson, updatedAt: now } })
    .run();
}

/** 将 18 套官方内置预设、内置局部覆盖与用户自定义画风无损合并为排序列表 */
function mergeAllPresets(stored: StoredStylePresetsPayload): StylePreset[] {
  const mergedBuiltins = BUILTIN_STYLE_PRESETS.map((builtin) => {
    const patch = stored.builtinOverrides[builtin.id];
    if (!patch) return builtin;
    return StylePresetSchema.parse({
      ...builtin,
      ...patch,
      id: builtin.id,
      slug: builtin.slug,
      isBuiltin: true,
    });
  });
  const validCustoms = stored.customPresets.map((item) =>
    StylePresetSchema.parse({ ...item, isBuiltin: false }),
  );
  return [...mergedBuiltins, ...validCustoms].sort(
    (a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id),
  );
}

function findByKey(list: readonly StylePreset[], idOrSlug: string): StylePreset | undefined {
  const key = idOrSlug.trim().toLowerCase();
  if (!key) return undefined;
  return list.find((item) => item.id.toLowerCase() === key || item.slug.toLowerCase() === key);
}

/** 列出画风预设（默认仅返回已启用项；传 includeInactive=true 返回全部含停用项） */
export function listStylePresets(db: CutDeskDb, opts: { includeInactive?: boolean } = {}): StylePreset[] {
  const all = mergeAllPresets(loadStoredCatalog(db));
  return opts.includeInactive ? all : all.filter((item) => item.isActive);
}

/** 按精确 id 或 slug 查询画风预设（含停用项） */
export function getStylePresetByIdOrSlug(db: CutDeskDb, idOrSlug: string): StylePreset | undefined {
  return findByKey(mergeAllPresets(loadStoredCatalog(db)), idOrSlug);
}

/** 创建用户自定义影视画风 */
export function createStylePreset(db: CutDeskDb, rawInput: CreateStylePresetInput): StylePreset {
  const parsed = CreateStylePresetInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new ProviderError('VALIDATION_ERROR', parsed.error.issues[0]?.message ?? '画风参数非法');
  }
  const input = parsed.data;
  const stored = loadStoredCatalog(db);
  const all = mergeAllPresets(stored);
  const slug = input.slug ?? `custom-${ulid().toLowerCase().slice(0, 10)}`;

  if (all.some((item) => item.slug.toLowerCase() === slug.toLowerCase())) {
    throw new ProviderError('CONFLICT', `画风标识 "${slug}" 已存在，请更换其他 slug。`);
  }

  const maxSort = all.reduce((max, item) => Math.max(max, item.sortOrder), 0);
  const candidateId = `style_${slug}`;
  const id = all.some((item) => item.id === candidateId) ? `style_${ulid()}` : candidateId;
  const created = StylePresetSchema.parse({
    id,
    slug,
    name: input.name,
    category: input.category,
    isLiveAction: input.isLiveAction,
    imagePrompt: input.imagePrompt,
    negativePrompt: input.negativePrompt,
    videoStylePhrase: input.videoStylePhrase,
    characterStudioPrefix: input.characterStudioPrefix,
    paletteColors: input.paletteColors,
    description: input.description,
    sortOrder: input.sortOrder ?? maxSort + 1,
    isBuiltin: false,
    isActive: input.isActive,
    updatedAt: new Date().toISOString(),
  });

  stored.customPresets.push(created);
  saveStoredCatalog(db, stored);
  return created;
}

/** 更新内置覆盖或用户自定义画风 */
export function updateStylePreset(
  db: CutDeskDb,
  idOrSlug: string,
  rawPatch: UpdateStylePresetInput,
): StylePreset {
  const parsed = UpdateStylePresetInputSchema.safeParse(rawPatch);
  if (!parsed.success) {
    throw new ProviderError('VALIDATION_ERROR', parsed.error.issues[0]?.message ?? '画风更新参数非法');
  }
  const stored = loadStoredCatalog(db);
  const target = findByKey(mergeAllPresets(stored), idOrSlug);
  if (!target) {
    throw new ProviderError('NOT_FOUND', `画风预设 "${idOrSlug}" 不存在。`);
  }

  const now = new Date().toISOString();
  if (target.isBuiltin) {
    const builtin = BUILTIN_BY_ID.get(target.id)!;
    const nextOverride: Partial<StylePreset> = {
      ...(stored.builtinOverrides[target.id] ?? {}),
      ...parsed.data,
      updatedAt: now,
    };
    const merged = StylePresetSchema.parse({
      ...builtin,
      ...nextOverride,
      id: builtin.id,
      slug: builtin.slug,
      isBuiltin: true,
    });
    stored.builtinOverrides[target.id] = nextOverride;
    saveStoredCatalog(db, stored);
    return merged;
  }

  const idx = stored.customPresets.findIndex((item) => item.id === target.id);
  const updated = StylePresetSchema.parse({
    ...target,
    ...parsed.data,
    id: target.id,
    slug: target.slug,
    isBuiltin: false,
    updatedAt: now,
  });
  stored.customPresets[idx] = updated;
  saveStoredCatalog(db, stored);
  return updated;
}

/** 删除自定义画风（内置官方画风严禁真删，明确提示改为停用或还原默认） */
export function deleteStylePreset(db: CutDeskDb, idOrSlug: string): { id: string; deleted: boolean } {
  const stored = loadStoredCatalog(db);
  const target = findByKey(mergeAllPresets(stored), idOrSlug);
  if (!target) {
    throw new ProviderError('NOT_FOUND', `画风预设 "${idOrSlug}" 不存在。`);
  }
  if (target.isBuiltin) {
    throw new ProviderError(
      'VALIDATION_ERROR',
      `内置官方画风「${target.name}」不支持删除，请改为「停用」或「还原官方默认」。`,
    );
  }
  stored.customPresets = stored.customPresets.filter((item) => item.id !== target.id);
  saveStoredCatalog(db, stored);
  return { id: target.id, deleted: true };
}

/** 将已修改的内置画风一键还原为官方原始提示词与短语 */
export function resetBuiltinStylePreset(db: CutDeskDb, idOrSlug: string): StylePreset {
  const stored = loadStoredCatalog(db);
  const builtin = findByKey(BUILTIN_STYLE_PRESETS, idOrSlug);
  if (!builtin) {
    if (findByKey(stored.customPresets, idOrSlug)) {
      throw new ProviderError('VALIDATION_ERROR', '仅官方内置画风支持「还原默认」。');
    }
    throw new ProviderError('NOT_FOUND', `画风预设 "${idOrSlug}" 不存在。`);
  }
  if (stored.builtinOverrides[builtin.id]) {
    delete stored.builtinOverrides[builtin.id];
    saveStoredCatalog(db, stored);
  }
  return builtin;
}

/** 解析剧目绑定的 visualStylePreset（兼容 slug / id / 中文名 / 旧文案前缀，并命中用户覆盖） */
export function resolveProjectStylePreset(
  db: CutDeskDb,
  visualStylePreset?: string | null,
): StylePreset | undefined {
  if (!visualStylePreset?.trim()) return undefined;
  return findBuiltinStylePreset(visualStylePreset, mergeAllPresets(loadStoredCatalog(db)));
}
