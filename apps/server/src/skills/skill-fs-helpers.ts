import fs from 'node:fs';
import path from 'node:path';
import {
  SkillReferencePathSchema,
  type CommandSafetyClass,
  type CutDeskErrorCode,
  type SkillFrontmatter,
  type SkillMode,
  type SkillSourceTier,
  type SkillTrigger,
} from '@cutdesk/shared';
import { getBuiltinSkillsDir, type SkillLoadDiagnostic } from '@cutdesk/skills';
import { resolveSafePath } from '../security/path-guard.js';

export const SKILL_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SAFE_PROJECT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export type SkillWriteScope = 'user' | 'project';

export interface SkillReferenceFileItem {
  file: string;
  content: string;
  sourceTier: SkillSourceTier;
}

export interface ManagedSkillItem {
  id: string;
  name: string;
  version: string;
  mode: SkillMode;
  summary: string;
  toolsets: string[];
  triggers: SkillTrigger;
  safetyClass: CommandSafetyClass;
  sourceTier: SkillSourceTier;
  hasBuiltin: boolean;
  hasUserOverride: boolean;
  hasProjectOverride: boolean;
  enabled: boolean;
  referenceFiles: string[];
}

export interface ManagedSkillListResult {
  items: ManagedSkillItem[];
  diagnostics: SkillLoadDiagnostic[];
  disabledSkillIds: string[];
}

export interface ManagedSkillDetail {
  id: string;
  rawMarkdown: string;
  frontmatter: SkillFrontmatter;
  bodyMarkdown: string;
  sourceTier: SkillSourceTier;
  hasBuiltin: boolean;
  hasUserOverride: boolean;
  hasProjectOverride: boolean;
  enabled: boolean;
  references: SkillReferenceFileItem[];
  builtinRawMarkdown: string | null;
}

/** Skill 管理引擎结构化业务错误（携带精确 HTTP 状态码） */
export class SkillManagerError extends Error {
  readonly code: CutDeskErrorCode;
  readonly status: 400 | 403 | 404 | 409;

  constructor(code: CutDeskErrorCode, message: string, status: 400 | 403 | 404 | 409 = 400) {
    super(message);
    this.name = 'SkillManagerError';
    this.code = code;
    this.status = status;
  }
}

export function assertValidSkillId(skillId: string): void {
  if (!SKILL_ID_PATTERN.test(skillId)) {
    throw new SkillManagerError('VALIDATION_ERROR', `非法技能标识「${skillId}」，仅允许小写字母、数字与连字符。`, 400);
  }
}

export function assertValidProjectId(projectId: string): void {
  if (!SAFE_PROJECT_ID_PATTERN.test(projectId)) {
    throw new SkillManagerError('PATH_TRAVERSAL_BLOCKED', '非法剧目标识，禁止包含路径分隔符或越权字符。', 403);
  }
}

export function assertValidReferencePath(refPath: string): void {
  const parsed = SkillReferencePathSchema.safeParse(refPath);
  if (!parsed.success || !refPath.startsWith('references/') || !refPath.endsWith('.md')) {
    throw new SkillManagerError(
      'PATH_TRAVERSAL_BLOCKED',
      '参考切片路径必须位于 references/ 目录下且以 .md 结尾，严禁包含 .. 等越权路径段。',
      400,
    );
  }
}

export function resolveTierRoot(dataDir: string, tier: SkillSourceTier, projectId?: string): string | null {
  if (tier === 'builtin') return getBuiltinSkillsDir();
  if (tier === 'user') return resolveSafePath(dataDir, 'skills');
  if (!projectId) return null;
  assertValidProjectId(projectId);
  return resolveSafePath(dataDir, path.join('projects', projectId, 'skills'));
}

export function resolveScopeRootOrThrow(dataDir: string, scope: SkillWriteScope, projectId?: string): string {
  if (scope === 'project' && !projectId) {
    throw new SkillManagerError('VALIDATION_ERROR', '项目级技能操作必须提供有效的 projectId。', 400);
  }
  return resolveTierRoot(dataDir, scope, projectId)!;
}

export function resolveTierSkillFile(
  dataDir: string,
  tier: SkillSourceTier,
  skillId: string,
  relFile: string,
  projectId?: string,
): string | null {
  const root = resolveTierRoot(dataDir, tier, projectId);
  if (!root) return null;
  return tier === 'builtin' ? path.join(root, skillId, relFile) : resolveSafePath(root, path.join(skillId, relFile));
}

export function readTierFile(
  dataDir: string,
  tier: SkillSourceTier,
  skillId: string,
  relFile: string,
  projectId?: string,
): string | null {
  const target = resolveTierSkillFile(dataDir, tier, skillId, relFile, projectId);
  if (!target || !fs.existsSync(target) || !fs.statSync(target).isFile()) return null;
  return fs.readFileSync(target, 'utf8');
}

export function skillExistsInAnyTier(dataDir: string, skillId: string, projectId?: string): boolean {
  return (
    readTierFile(dataDir, 'builtin', skillId, 'SKILL.md') !== null ||
    readTierFile(dataDir, 'user', skillId, 'SKILL.md') !== null ||
    (projectId ? readTierFile(dataDir, 'project', skillId, 'SKILL.md', projectId) !== null : false)
  );
}

/** 原子写盘（同目录临时文件 + rename，避免中断写坏半截文件） */
export function atomicWriteUtf8(targetFile: string, content: string): void {
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  const tmpFile = `${targetFile}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpFile, content, 'utf8');
  fs.renameSync(tmpFile, targetFile);
}

export function removeEmptyDirChain(dirPath: string, stopAtDir: string): void {
  let cursor = path.resolve(dirPath);
  const stop = path.resolve(stopAtDir);
  while (cursor !== stop && cursor.startsWith(`${stop}${path.sep}`)) {
    if (!fs.existsSync(cursor) || fs.readdirSync(cursor).length > 0) break;
    fs.rmdirSync(cursor);
    cursor = path.dirname(cursor);
  }
}

function scanReferencesInDir(refsDir: string, prefix = 'references'): string[] {
  if (!fs.existsSync(refsDir) || !fs.statSync(refsDir).isDirectory()) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(refsDir, { withFileTypes: true })) {
    const relPosix = `${prefix}/${entry.name}`;
    const full = path.join(refsDir, entry.name);
    if (entry.isDirectory()) results.push(...scanReferencesInDir(full, relPosix));
    else if (entry.isFile() && entry.name.endsWith('.md') && SkillReferencePathSchema.safeParse(relPosix).success) {
      results.push(relPosix);
    }
  }
  return results;
}

/** 收集三层叠加后的全部 L3 references/*.md 切片文件 */
export function collectSkillReferences(
  dataDir: string,
  skillId: string,
  projectId?: string,
): SkillReferenceFileItem[] {
  const merged = new Map<string, SkillReferenceFileItem>();
  const tiers: SkillSourceTier[] = projectId ? ['builtin', 'user', 'project'] : ['builtin', 'user'];
  for (const tier of tiers) {
    const refsDir = resolveTierSkillFile(dataDir, tier, skillId, 'references', projectId);
    if (!refsDir) continue;
    for (const relPath of scanReferencesInDir(refsDir)) {
      const content = readTierFile(dataDir, tier, skillId, relPath, projectId);
      if (content !== null) merged.set(relPath, { file: relPath, content, sourceTier: tier });
    }
  }
  return Array.from(merged.values()).sort((a, b) => a.file.localeCompare(b.file));
}

export function formatYamlScalar(value: string): string {
  const singleLine = value.replace(/\r?\n/g, ' ').trim();
  if (!singleLine.includes('"')) return `"${singleLine}"`;
  if (!singleLine.includes("'")) return `'${singleLine}'`;
  return `"${singleLine.replaceAll('"', '”')}"`;
}
