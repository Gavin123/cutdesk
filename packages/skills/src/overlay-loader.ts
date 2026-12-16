import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SkillReferencePathSchema,
  type ResolvedSkillDescriptor,
  type SkillCatalogIndexItem,
  type SkillSourceTier,
} from '@cutdesk/shared';
import { parseSkillMarkdown, SkillLoadError } from './frontmatter-parser.js';

const SKILL_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SAFE_PROJECT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** 精确边界匹配模型家族（如 veo-3 匹配 veo，但防止 sora-20 误匹配 sora-2） */
function matchesModelFamily(ruleFamily: string, activeFamily: string): boolean {
  const rule = ruleFamily.toLowerCase();
  const active = activeFamily.toLowerCase();
  return (
    active === rule ||
    active.startsWith(`${rule}-`) ||
    active.startsWith(`${rule}.`) ||
    active.startsWith(`${rule}_`)
  );
}

/** 默认官方内置技能目录（同时兼容 src/ 开发态、dist/ 构建态与 Electron app.asar.unpacked 打包态） */
export function getBuiltinSkillsDir(): string {
  const fromMeta = fileURLToPath(new URL('../builtin', import.meta.url));
  const unpacked = fromMeta.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
  if (unpacked !== fromMeta && fs.existsSync(unpacked)) return unpacked;
  return fromMeta;
}

export interface SkillOverlayLoaderOptions {
  /** 用户数据根目录（对应 CUTDESK_DATA_DIR） */
  dataDir?: string;
  /** 当前活跃剧目 ID（用于解析 Tier 3 单项目专属剧组层） */
  projectId?: string;
  /** 可选自定义内置基线目录（测试桩使用） */
  builtinDir?: string;
}

export interface ResolveSkillOptions {
  /** 当前默认视频模型家族（如 seedance-2.5 / wan / veo），用于 L3 精准单选参考切片 */
  activeVideoModelFamily?: string;
  /** 可选业务标签过滤 */
  activeTags?: readonly string[];
}

interface TierLocation {
  tier: SkillSourceTier;
  rootDir: string;
  /** 仅用户/项目层持有：强制校验 rootDir 自身未通过符号链接逃出 dataDir */
  boundaryDir?: string;
}

export interface SkillLoadDiagnostic {
  skillId: string;
  tier: SkillSourceTier;
  code: string;
  message: string;
}

/** 校验 target 是否严格位于 base 路径之内（或等于 base） */
function isWithinRealPath(baseRealPath: string, targetRealPath: string): boolean {
  const rel = path.relative(baseRealPath, targetRealPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** 解析并通过边界校验的层根目录（拦截目录级 symlink 逃逸 dataDir） */
function resolveSafeTierRoot(location: TierLocation): string | null {
  if (!fs.existsSync(location.rootDir)) return null;
  const resolvedRoot = fs.realpathSync(location.rootDir);
  if (location.boundaryDir) {
    if (!fs.existsSync(location.boundaryDir)) return null;
    const resolvedBoundary = fs.realpathSync(location.boundaryDir);
    if (!isWithinRealPath(resolvedBoundary, resolvedRoot)) {
      throw new SkillLoadError('PATH_TRAVERSAL_BLOCKED', '技能目录符号链接越出允许数据根目录范围。');
    }
  }
  return resolvedRoot;
}

/** 安全校验目标文件处于层根目录与数据边界之内且为常规文件 */
function readFileSafelyWithin(location: TierLocation, relativeFile: string): string | null {
  const resolvedRoot = resolveSafeTierRoot(location);
  if (!resolvedRoot) return null;

  const candidate = path.resolve(resolvedRoot, relativeFile);
  if (!fs.existsSync(candidate)) return null;

  const resolvedTarget = fs.realpathSync(candidate);
  if (!isWithinRealPath(resolvedRoot, resolvedTarget)) {
    throw new SkillLoadError('PATH_TRAVERSAL_BLOCKED', '技能文件访问越出允许目录范围。');
  }
  if (!fs.statSync(resolvedTarget).isFile()) {
    throw new SkillLoadError('VALIDATION_ERROR', '技能目标路径必须为常规 Markdown 文件。');
  }
  return fs.readFileSync(resolvedTarget, 'utf8');
}

/** 校验技能 ID 合法性（禁止任意路径字符） */
function assertValidSkillId(skillId: string): void {
  if (!SKILL_ID_PATTERN.test(skillId)) {
    throw new SkillLoadError('VALIDATION_ERROR', `非法技能标识 "${skillId}"，仅允许小写字母、数字与连字符。`, skillId);
  }
}

/** 三层无损热覆盖技能加载器（优先级：project > user > builtin，零宿主机路径泄露） */
export class SkillOverlayLoader {
  private readonly tiers: TierLocation[];

  constructor(options: SkillOverlayLoaderOptions = {}) {
    const builtinDir = options.builtinDir ?? getBuiltinSkillsDir();
    const tiers: TierLocation[] = [];

    // 高层在前：Tier 3 单项目剧组层 > Tier 2 用户全局层 > Tier 1 官方内置基线
    if (options.dataDir && options.projectId) {
      if (!SAFE_PROJECT_ID_PATTERN.test(options.projectId)) {
        throw new SkillLoadError(
          'PATH_TRAVERSAL_BLOCKED',
          '非法剧目标识，禁止包含路径分隔符或越权字符。',
        );
      }
      tiers.push({
        tier: 'project',
        rootDir: path.join(options.dataDir, 'projects', options.projectId, 'skills'),
        boundaryDir: options.dataDir,
      });
    }
    if (options.dataDir) {
      tiers.push({
        tier: 'user',
        rootDir: path.join(options.dataDir, 'skills'),
        boundaryDir: options.dataDir,
      });
    }
    tiers.push({
      tier: 'builtin',
      rootDir: builtinDir,
    });

    this.tiers = tiers;
  }

  /** 枚举全部可见技能的 L1 精简目录索引（严格模式：任意层存在非法技能即抛出错误） */
  listSkillCatalog(): SkillCatalogIndexItem[] {
    const catalog = new Map<string, SkillCatalogIndexItem>();

    // 从低层向高层合并，高层同名 Skill ID 自动覆盖低层
    for (let i = this.tiers.length - 1; i >= 0; i -= 1) {
      const location = this.tiers[i]!;
      const resolvedRoot = resolveSafeTierRoot(location);
      if (!resolvedRoot) continue;

      const entries = fs.readdirSync(resolvedRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || !SKILL_ID_PATTERN.test(entry.name)) continue;
        const skillId = entry.name;
        const raw = readFileSafelyWithin(location, path.join(skillId, 'SKILL.md'));
        if (raw === null) continue;

        const { frontmatter } = parseSkillMarkdown(raw, skillId);
        catalog.set(skillId, {
          id: frontmatter.id,
          name: frontmatter.name,
          mode: frontmatter.mode,
          summary: frontmatter.summary,
          toolsets: frontmatter.toolsets,
          sourceTier: location.tier,
        });
      }
    }

    return Array.from(catalog.values()).sort((a, b) => a.id.localeCompare(b.id));
  }

  /** 容错目录枚举：官方内置层仍 Fail-Fast，用户/项目层损坏技能记录诊断并保留低层基线 */
  listSkillCatalogWithDiagnostics(): {
    items: SkillCatalogIndexItem[];
    diagnostics: SkillLoadDiagnostic[];
  } {
    const catalog = new Map<string, SkillCatalogIndexItem>();
    const diagnostics: SkillLoadDiagnostic[] = [];

    for (let i = this.tiers.length - 1; i >= 0; i -= 1) {
      const location = this.tiers[i]!;
      let resolvedRoot: string | null;
      try {
        resolvedRoot = resolveSafeTierRoot(location);
      } catch (err) {
        if (location.tier === 'builtin' || !(err instanceof SkillLoadError)) throw err;
        diagnostics.push({
          skillId: '*',
          tier: location.tier,
          code: err.code,
          message: err.message,
        });
        continue;
      }
      if (!resolvedRoot) continue;

      const entries = fs.readdirSync(resolvedRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || !SKILL_ID_PATTERN.test(entry.name)) continue;
        const skillId = entry.name;
        try {
          const raw = readFileSafelyWithin(location, path.join(skillId, 'SKILL.md'));
          if (raw === null) continue;
          const { frontmatter } = parseSkillMarkdown(raw, skillId);
          catalog.set(skillId, {
            id: frontmatter.id,
            name: frontmatter.name,
            mode: frontmatter.mode,
            summary: frontmatter.summary,
            toolsets: frontmatter.toolsets,
            sourceTier: location.tier,
          });
        } catch (err) {
          if (location.tier === 'builtin' || !(err instanceof SkillLoadError)) throw err;
          diagnostics.push({
            skillId,
            tier: location.tier,
            code: err.code,
            message: err.message,
          });
        }
      }
    }

    return {
      items: Array.from(catalog.values()).sort((a, b) => a.id.localeCompare(b.id)),
      diagnostics,
    };
  }

  /** L2 + L3 完整解析单个技能正文及按当前模型家族匹配的条件参考切片 */
  resolveSkill(skillId: string, options: ResolveSkillOptions = {}): ResolvedSkillDescriptor {
    assertValidSkillId(skillId);

    let matchedTier: SkillSourceTier | null = null;
    let rawSkillMd: string | null = null;

    for (const location of this.tiers) {
      const content = readFileSafelyWithin(location, path.join(skillId, 'SKILL.md'));
      if (content !== null) {
        matchedTier = location.tier;
        rawSkillMd = content;
        break;
      }
    }

    if (matchedTier === null || rawSkillMd === null) {
      throw new SkillLoadError('SKILL_NOT_FOUND', `未找到技能「${skillId}」。`, skillId);
    }

    const { frontmatter, bodyMarkdown } = parseSkillMarkdown(rawSkillMd, skillId);
    const activeReferences: ResolvedSkillDescriptor['activeReferences'] = [];

    // 按当前模型家族 / 标签筛选 L3 参考切片，并允许高层单文件无损覆盖对应切片
    for (const ref of frontmatter.references) {
      const pathCheck = SkillReferencePathSchema.safeParse(ref.file);
      if (!pathCheck.success) {
        throw new SkillLoadError('PATH_TRAVERSAL_BLOCKED', `技能「${skillId}」包含非法参考切片路径。`, skillId);
      }

      const matchesFamily =
        !ref.whenModelFamilies ||
        ref.whenModelFamilies.length === 0 ||
        (options.activeVideoModelFamily !== undefined &&
          ref.whenModelFamilies.some((fam) => matchesModelFamily(fam, options.activeVideoModelFamily!)));

      const matchesTag =
        !ref.whenTag ||
        (options.activeTags !== undefined && options.activeTags.includes(ref.whenTag));

      if (!matchesFamily || !matchesTag) {
        continue;
      }

      let refContent: string | null = null;
      for (const location of this.tiers) {
        refContent = readFileSafelyWithin(location, path.join(skillId, ref.file));
        if (refContent !== null) break;
      }

      if (refContent === null) {
        throw new SkillLoadError(
          'SKILL_NOT_FOUND',
          `技能「${skillId}」声明的参考切片「${ref.file}」在全部覆盖层均不存在。`,
          skillId,
        );
      }

      activeReferences.push({
        file: ref.file,
        contentMarkdown: refContent.trim(),
      });
    }

    return {
      frontmatter,
      sourceTier: matchedTier,
      bodyMarkdown,
      activeReferences,
    };
  }
}
