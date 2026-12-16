import fs from 'node:fs';
import path from 'node:path';
import {
  SkillModeSchema,
  type CutDeskErrorCode,
  type SkillMode,
  type SkillSourceTier,
} from '@cutdesk/shared';
import {
  getBuiltinSkillsDir,
  parseSkillMarkdown,
  SkillLoadError,
  SkillOverlayLoader,
} from '@cutdesk/skills';
import { eq } from 'drizzle-orm';
import type { CutDeskDb } from '../db/client.js';
import { systemSettings } from '../db/schema/foundation.js';
import { resolveSafePath } from '../security/path-guard.js';
import {
  assertValidProjectId,
  assertValidReferencePath,
  assertValidSkillId,
  atomicWriteUtf8,
  collectSkillReferences,
  formatYamlScalar,
  readTierFile,
  removeEmptyDirChain,
  resolveScopeRootOrThrow,
  SKILL_ID_PATTERN,
  skillExistsInAnyTier,
  SkillManagerError,
  type ManagedSkillDetail,
  type ManagedSkillItem,
  type ManagedSkillListResult,
  type SkillReferenceFileItem,
  type SkillWriteScope,
} from './skill-fs-helpers.js';

export {
  SkillManagerError,
  type ManagedSkillDetail,
  type ManagedSkillItem,
  type ManagedSkillListResult,
  type SkillReferenceFileItem,
  type SkillWriteScope,
};

export const DISABLED_SKILLS_SETTING_KEY = 'disabled_skills';
export const CORE_DIRECTOR_SKILL_ID = 'core-director';

function saveDisabledSkillIds(db: CutDeskDb, ids: readonly string[]): string[] {
  const normalized = Array.from(
    new Set(ids.filter((id) => SKILL_ID_PATTERN.test(id) && id !== CORE_DIRECTOR_SKILL_ID)),
  ).sort();
  const now = new Date().toISOString();
  db.insert(systemSettings)
    .values({ key: DISABLED_SKILLS_SETTING_KEY, valueJson: JSON.stringify(normalized), updatedAt: now })
    .onConflictDoUpdate({
      target: systemSettings.key,
      set: { valueJson: JSON.stringify(normalized), updatedAt: now },
    })
    .run();
  return normalized;
}

/** 读取已停用的 Skill ID 列表（始终排除不可停用的 core-director） */
export function getDisabledSkillIds(db: CutDeskDb): string[] {
  const row = db.select().from(systemSettings).where(eq(systemSettings.key, DISABLED_SKILLS_SETTING_KEY)).get();
  if (!row) return [];
  const parsed: unknown = JSON.parse(row.valueJson);
  if (!Array.isArray(parsed)) return [];
  return Array.from(
    new Set(parsed.filter((v): v is string => typeof v === 'string' && v !== CORE_DIRECTOR_SKILL_ID)),
  ).sort();
}

/** 切换指定技能启停状态（校验技能存在并硬锁 core-director 禁止停用） */
export function setSkillEnabled(
  db: CutDeskDb,
  dataDir: string,
  skillId: string,
  enabled: boolean,
  projectId?: string,
): { skillId: string; enabled: boolean; disabledSkillIds: string[] } {
  assertValidSkillId(skillId);
  if (!enabled && skillId === CORE_DIRECTOR_SKILL_ID) {
    throw new SkillManagerError('VALIDATION_ERROR', '核心根技能「core-director」不可停用。', 400);
  }
  if (!skillExistsInAnyTier(dataDir, skillId, projectId)) {
    throw new SkillManagerError('SKILL_NOT_FOUND', `未找到技能「${skillId}」。`, 404);
  }
  const current = new Set(getDisabledSkillIds(db));
  if (enabled) current.delete(skillId);
  else current.add(skillId);
  return { skillId, enabled, disabledSkillIds: saveDisabledSkillIds(db, Array.from(current)) };
}

/** 枚举全部三层技能管理清单、损坏诊断信息及禁用状态 */
export function listManagedSkills(db: CutDeskDb, dataDir: string, projectId?: string): ManagedSkillListResult {
  if (projectId) assertValidProjectId(projectId);
  const loader = new SkillOverlayLoader({
    dataDir,
    builtinDir: getBuiltinSkillsDir(),
    ...(projectId ? { projectId } : {}),
  });
  const { items: catalogItems, diagnostics } = loader.listSkillCatalogWithDiagnostics();
  const disabledSkillIds = getDisabledSkillIds(db);
  const disabledSet = new Set(disabledSkillIds);

  const items: ManagedSkillItem[] = catalogItems.map((entry) => {
    const raw = readTierFile(dataDir, entry.sourceTier, entry.id, 'SKILL.md', projectId);
    if (raw === null) throw new SkillManagerError('SKILL_NOT_FOUND', `无法读取技能「${entry.id}」生效文件。`, 404);
    const { frontmatter } = parseSkillMarkdown(raw, entry.id);
    const refs = collectSkillReferences(dataDir, entry.id, projectId);
    const referenceFiles = Array.from(
      new Set([...refs.map((r) => r.file), ...frontmatter.references.map((r) => r.file)]),
    ).sort();

    return {
      id: frontmatter.id,
      name: frontmatter.name,
      version: frontmatter.version,
      mode: frontmatter.mode,
      summary: frontmatter.summary,
      toolsets: frontmatter.toolsets,
      triggers: frontmatter.triggers,
      safetyClass: frontmatter.safetyClass,
      sourceTier: entry.sourceTier,
      hasBuiltin: readTierFile(dataDir, 'builtin', entry.id, 'SKILL.md') !== null,
      hasUserOverride: readTierFile(dataDir, 'user', entry.id, 'SKILL.md') !== null,
      hasProjectOverride: projectId ? readTierFile(dataDir, 'project', entry.id, 'SKILL.md', projectId) !== null : false,
      enabled: entry.id === CORE_DIRECTOR_SKILL_ID || !disabledSet.has(entry.id),
      referenceFiles,
    };
  });

  return { items, diagnostics, disabledSkillIds };
}

/** 读取单个技能生效层原始 Markdown、解析元数据、L3 切片列表与官方内置原文 */
export function getSkillDetail(db: CutDeskDb, dataDir: string, skillId: string, projectId?: string): ManagedSkillDetail {
  assertValidSkillId(skillId);
  if (projectId) assertValidProjectId(projectId);

  const builtinRawMarkdown = readTierFile(dataDir, 'builtin', skillId, 'SKILL.md');
  const userRaw = readTierFile(dataDir, 'user', skillId, 'SKILL.md');
  const projectRaw = projectId ? readTierFile(dataDir, 'project', skillId, 'SKILL.md', projectId) : null;
  const candidates: Array<{ tier: SkillSourceTier; raw: string | null }> = [
    { tier: 'project', raw: projectRaw },
    { tier: 'user', raw: userRaw },
    { tier: 'builtin', raw: builtinRawMarkdown },
  ];

  let lastParseErr: unknown = null;
  for (const item of candidates) {
    if (item.raw === null) continue;
    try {
      const { frontmatter, bodyMarkdown } = parseSkillMarkdown(item.raw, skillId);
      const disabledSet = new Set(getDisabledSkillIds(db));
      return {
        id: skillId,
        rawMarkdown: item.raw,
        frontmatter,
        bodyMarkdown,
        sourceTier: item.tier,
        hasBuiltin: builtinRawMarkdown !== null,
        hasUserOverride: userRaw !== null,
        hasProjectOverride: projectRaw !== null,
        enabled: skillId === CORE_DIRECTOR_SKILL_ID || !disabledSet.has(skillId),
        references: collectSkillReferences(dataDir, skillId, projectId),
        builtinRawMarkdown,
      };
    } catch (err) {
      if (!(err instanceof SkillLoadError) || item.tier === 'builtin') throw err;
      lastParseErr = err;
    }
  }
  if (lastParseErr) throw lastParseErr;
  throw new SkillManagerError('SKILL_NOT_FOUND', `未找到技能「${skillId}」。`, 404);
}

/** 原子写入技能 SKILL.md 覆盖层，并在写入后二次验活（失败自动回滚防改坏） */
export function saveSkillMarkdown(
  db: CutDeskDb,
  dataDir: string,
  params: { skillId: string; scope: SkillWriteScope; projectId?: string; rawMarkdown: string },
): ManagedSkillDetail {
  assertValidSkillId(params.skillId);
  parseSkillMarkdown(params.rawMarkdown, params.skillId);

  const scopeRoot = resolveScopeRootOrThrow(dataDir, params.scope, params.projectId);
  const targetFile = resolveSafePath(scopeRoot, path.join(params.skillId, 'SKILL.md'));
  const prevContent = fs.existsSync(targetFile) ? fs.readFileSync(targetFile, 'utf8') : null;

  atomicWriteUtf8(targetFile, params.rawMarkdown);
  try {
    const verifyLoader = new SkillOverlayLoader({ dataDir, ...(params.projectId ? { projectId: params.projectId } : {}) });
    verifyLoader.resolveSkill(params.skillId);
  } catch (err) {
    if (prevContent !== null) atomicWriteUtf8(targetFile, prevContent);
    else if (fs.existsSync(targetFile)) {
      fs.unlinkSync(targetFile);
      removeEmptyDirChain(path.dirname(targetFile), scopeRoot);
    }
    const reason = err instanceof Error ? err.message : '技能二次验活失败';
    const code: CutDeskErrorCode = err instanceof SkillLoadError ? err.code : 'SKILL_FRONTMATTER_INVALID';
    throw new SkillManagerError(code, `写入后校验失败，已自动回滚至修改前版本：${reason}`, 400);
  }

  return getSkillDetail(db, dataDir, params.skillId, params.projectId);
}

/** 新建自定义技能（校验唯一 kebab-case ID 并生成标准 Frontmatter 落盘） */
export function createCustomSkill(
  db: CutDeskDb,
  dataDir: string,
  params: {
    id: string;
    name: string;
    mode: SkillMode;
    summary: string;
    toolsets: string[];
    bodyMarkdown: string;
    scope: SkillWriteScope;
    projectId?: string;
  },
): ManagedSkillDetail {
  assertValidSkillId(params.id);
  const mode = SkillModeSchema.parse(params.mode);
  if (skillExistsInAnyTier(dataDir, params.id, params.projectId)) {
    throw new SkillManagerError('CONFLICT', `技能标识「${params.id}」已存在，请更换唯一标识。`, 409);
  }
  const toolsetsList = params.toolsets.map((t) => t.trim()).filter(Boolean);
  const body = params.bodyMarkdown.trim() || `# ${params.name.trim()}\n\n请在此补充该技能的执行步骤与质量标准。`;
  const rawMarkdown = [
    '---',
    `id: ${params.id}`,
    `name: ${formatYamlScalar(params.name)}`,
    'version: 1.0.0',
    `mode: ${mode}`,
    `summary: ${formatYamlScalar(params.summary)}`,
    `toolsets: [${toolsetsList.map(formatYamlScalar).join(', ')}]`,
    'safetyClass: reversible_mutation',
    '---',
    '',
    body,
    '',
  ].join('\n');

  return saveSkillMarkdown(db, dataDir, {
    skillId: params.id,
    scope: params.scope,
    projectId: params.projectId,
    rawMarkdown,
  });
}

/** 删除自定义技能或移除覆盖层还原官方内置（绝不触碰 builtin 目录并清理残留禁用 ID） */
export function deleteOrResetSkill(
  db: CutDeskDb,
  dataDir: string,
  params: { skillId: string; scope: SkillWriteScope; projectId?: string },
): { skillId: string; action: 'restored_builtin' | 'deleted_custom' } {
  assertValidSkillId(params.skillId);
  const scopeRoot = resolveScopeRootOrThrow(dataDir, params.scope, params.projectId);
  const targetDir = resolveSafePath(scopeRoot, params.skillId);
  if (!fs.existsSync(targetDir)) {
    throw new SkillManagerError('SKILL_NOT_FOUND', `所选层级不存在技能「${params.skillId}」的覆盖目录。`, 404);
  }
  fs.rmSync(targetDir, { recursive: true, force: true });

  const hasBuiltin = readTierFile(dataDir, 'builtin', params.skillId, 'SKILL.md') !== null;
  if (!skillExistsInAnyTier(dataDir, params.skillId, params.projectId)) {
    saveDisabledSkillIds(db, getDisabledSkillIds(db).filter((id) => id !== params.skillId));
  }
  return { skillId: params.skillId, action: hasBuiltin ? 'restored_builtin' : 'deleted_custom' };
}

/** 保存指定层级的 L3 references/*.md 切片文件 */
export function saveSkillReference(
  dataDir: string,
  params: { skillId: string; scope: SkillWriteScope; projectId?: string; refPath: string; content: string },
): SkillReferenceFileItem {
  assertValidSkillId(params.skillId);
  assertValidReferencePath(params.refPath);
  if (!skillExistsInAnyTier(dataDir, params.skillId, params.projectId)) {
    throw new SkillManagerError('SKILL_NOT_FOUND', `未找到技能「${params.skillId}」。`, 404);
  }
  const scopeRoot = resolveScopeRootOrThrow(dataDir, params.scope, params.projectId);
  const targetFile = resolveSafePath(scopeRoot, path.join(params.skillId, params.refPath));
  atomicWriteUtf8(targetFile, params.content);
  return { file: params.refPath, content: params.content, sourceTier: params.scope };
}

/** 删除指定层级的 L3 references/*.md 切片文件（绝不触碰 builtin 目录） */
export function deleteSkillReference(
  dataDir: string,
  params: { skillId: string; scope: SkillWriteScope; projectId?: string; refPath: string },
): { file: string; deleted: boolean; restoredBuiltin: boolean } {
  assertValidSkillId(params.skillId);
  assertValidReferencePath(params.refPath);
  const scopeRoot = resolveScopeRootOrThrow(dataDir, params.scope, params.projectId);
  const targetFile = resolveSafePath(scopeRoot, path.join(params.skillId, params.refPath));
  if (!fs.existsSync(targetFile) || !fs.statSync(targetFile).isFile()) {
    throw new SkillManagerError('NOT_FOUND', `所选层级不存在参考切片「${params.refPath}」。`, 404);
  }
  fs.unlinkSync(targetFile);
  removeEmptyDirChain(path.dirname(targetFile), path.join(scopeRoot, params.skillId));
  return {
    file: params.refPath,
    deleted: true,
    restoredBuiltin: readTierFile(dataDir, 'builtin', params.skillId, params.refPath) !== null,
  };
}

/** 导入上传/粘贴的 SKILL.md（自动解析 Frontmatter id 并校验重名覆盖策略） */
export function importSkillMarkdown(
  db: CutDeskDb,
  dataDir: string,
  params: { rawMarkdown: string; scope: SkillWriteScope; projectId?: string; overwrite?: boolean },
): ManagedSkillDetail {
  const { frontmatter } = parseSkillMarkdown(params.rawMarkdown);
  if (skillExistsInAnyTier(dataDir, frontmatter.id, params.projectId) && !params.overwrite) {
    throw new SkillManagerError('CONFLICT', `技能「${frontmatter.id}」已存在，如需覆盖请启用「覆盖同名技能」选项。`, 409);
  }
  return saveSkillMarkdown(db, dataDir, {
    skillId: frontmatter.id,
    scope: params.scope,
    projectId: params.projectId,
    rawMarkdown: params.rawMarkdown,
  });
}
