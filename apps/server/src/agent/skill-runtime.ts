import { resolveVideoCapabilities } from '@cutdesk/providers';
import type { ResolvedSkillDescriptor, SkillCatalogIndexItem, UiSurface } from '@cutdesk/shared';
import { SkillLoadError, SkillOverlayLoader } from '@cutdesk/skills';
import type { CutDeskDb } from '../db/client.js';
import { CORE_DIRECTOR_SKILL_ID, getDisabledSkillIds } from '../skills/skill-manager.js';

/** 单个会话 L1 冻结区最多渲染的长期记忆条数，防止提示词前缀无限膨胀 */
const MAX_L1_PROMPT_MEMORIES = 30;

/** 全局作用域按当前视图首挂的只读工具域（绝不挂载项目域或写配置工具） */
const GLOBAL_SURFACE_INITIAL_TOOLSETS: Record<UiSurface, readonly string[]> = {
  projects: [],
  pipeline: [],
  canvas: [],
  split_dual: [],
  writer: [],
  viral: [],
  settings: ['global-settings-readonly'],
  marketplace: ['global-marketplace-readonly'],
};

/** 依据当前用户所处视图映射项目模式首轮按需挂载的初始领域工具集（零空壳幽灵域，跨页单调补齐零删旧） */
const SURFACE_INITIAL_TOOLSETS: Record<UiSurface, readonly string[]> = {
  projects: ['project-setup'],
  pipeline: ['project-setup', 'episode-storyboard', 'episode-assets'],
  canvas: ['project-setup', 'studio-canvas', 'episode-storyboard'],
  split_dual: ['project-setup', 'studio-canvas', 'episode-storyboard'],
  writer: ['project-setup', 'episode-storyboard'],
  viral: ['project-setup', 'episode-storyboard'],
  settings: ['workspace-settings', 'project-setup'],
  marketplace: ['skill-marketplace', 'project-setup'],
};

/**
 * 渐进式技能运行时（三级渐进披露 + 会话内单调热解锁 + Tier 3 项目级热覆盖）：
 * L1 常驻极简目录 (<300 tokens) -> L2 首域裁剪 + activate_skill 单调解锁 -> L3 按激活视频模型家族精准挂单份方言手册
 */
export class SkillRuntime {
  constructor(
    private readonly dataDir: string,
    private readonly db?: CutDeskDb,
  ) {}

  /** 返回技能与工作区配置根目录路径 */
  getDataDir(): string {
    return this.dataDir;
  }

  private getDisabledSet(): Set<string> {
    if (!this.db) return new Set();
    return new Set(getDisabledSkillIds(this.db));
  }

  private loaderForProject(projectId?: string): SkillOverlayLoader {
    return new SkillOverlayLoader({
      dataDir: this.dataDir,
      ...(projectId ? { projectId } : {}),
    });
  }

  /** 枚举指定剧目可见的全部已启用 L1 技能摘要（自动叠加 Tier 3 项目层 > Tier 2 用户层 > Tier 1 官方内置） */
  listCatalog(projectId?: string): SkillCatalogIndexItem[] {
    const disabled = this.getDisabledSet();
    return this.loaderForProject(projectId)
      .listSkillCatalogWithDiagnostics()
      .items.filter((item) => item.id === CORE_DIRECTOR_SKILL_ID || !disabled.has(item.id));
  }

  /** 渲染总导演常驻 L1 系统提示词（按全局/项目作用域隔离项目记忆与 Tier 3 项目覆写） */
  buildDirectorSystemPrompt(params: {
    scope?: 'global' | 'project';
    projectId: string | null;
    memories: Array<{ id?: string; category: string; content: string }>;
  }): string {
    const isGlobal = params.scope === 'global' || params.projectId === null;
    const loader = this.loaderForProject(isGlobal ? undefined : (params.projectId ?? undefined));
    const core = loader.resolveSkill(CORE_DIRECTOR_SKILL_ID);
    const disabled = this.getDisabledSet();
    const catalog = loader
      .listSkillCatalogWithDiagnostics()
      .items.filter((s) => s.id !== CORE_DIRECTOR_SKILL_ID && !disabled.has(s.id));

    const catalogLines = catalog.map(
      (s) => `- \`${s.id}\`（${s.name}）: ${s.summary} [toolsets: ${s.toolsets.join(', ') || '无'}]`,
    );

    const sections: string[] = [
      core.bodyMarkdown.trim(),
      ...(isGlobal
        ? [
            [
              '## 当前会话作用域：全局总导演（未绑定具体剧目）',
              '- 当前会话属于全局作用域，不归属任何具体剧目，严禁假设或编造项目数据、剧集、资产、长期记忆或任务板。',
              '- 你可基于当前实时工作区摘要讨论创意、审阅可见草稿节选、解答功能疑问、导航至安全页面或预填灵感表单；如用户需要落库剧目、绑定素材、查看原片或批量生成，请明确引导用户先选择或创建一个项目。',
            ].join('\n'),
          ]
        : []),
      [
        '## 可按需热解锁专项技能目录（L1 极简索引）',
        '跨模块办事或需要模型专属方言手册时，调用 `activate_skill(skillId)` 立即单调解锁该技能正文与工具域：',
        ...catalogLines,
      ].join('\n'),
    ];

    if (!isGlobal && params.memories.length > 0) {
      const visibleMemories = params.memories.slice(0, MAX_L1_PROMPT_MEMORIES);
      const omittedCount = params.memories.length - visibleMemories.length;
      const memoryLines = visibleMemories.map((m) =>
        m.id ? `- [${m.id}｜${m.category}] ${m.content}` : `- [${m.category}] ${m.content}`,
      );
      if (omittedCount > 0) {
        memoryLines.push(
          `- （其余 ${omittedCount} 条长期记忆已省略，如需查阅或修订请调用 \`manage_director_memory\`）`,
        );
      }
      sections.push(
        [
          '## 当前剧目已拍板长期记忆（L1 冻结区）',
          '最多展示最近/最重要的 30 条（修订或作废时可引用条目 ID）；若对话后续出现 `[memory_sync]` 增量同步，以最新同步的修订/作废状态为准：',
          ...memoryLines,
        ].join('\n'),
      );
    }

    return sections.join('\n\n');
  }

  /** 按作用域计算首轮初始解锁的 toolsets（全局仅允许只读域，项目沿用创作分层域） */
  resolveInitialToolsetsForScope(
    scope: 'global' | 'project',
    surface: UiSurface,
    existingUnlocked: readonly string[] = [],
  ): string[] {
    if (scope === 'global') {
      const base = GLOBAL_SURFACE_INITIAL_TOOLSETS[surface] ?? [];
      const safeExisting = existingUnlocked.filter(
        (ts) => ts === 'global-settings-readonly' || ts === 'global-marketplace-readonly',
      );
      return Array.from(new Set([...base, ...safeExisting]));
    }
    const base = SURFACE_INITIAL_TOOLSETS[surface] ?? ['project-setup'];
    return Array.from(new Set([...base, ...existingUnlocked]));
  }

  /** 计算项目模式首轮初始解锁的 toolsets（与现有会话已解锁集合取并集） */
  resolveInitialToolsets(surface: UiSurface, existingUnlocked: readonly string[] = []): string[] {
    return this.resolveInitialToolsetsForScope('project', surface, existingUnlocked);
  }

  /** 直接复用 @cutdesk/providers 唯一能力字典解析视频模型家族名，与 SKILL.md whenModelFamilies 100% 同步 */
  resolveVideoModelFamily(modelId: string | null | undefined): string | undefined {
    const trimmed = modelId?.trim();
    if (!trimmed) return undefined;
    return resolveVideoCapabilities({ modelId: trimmed }).family;
  }

  /** 执行 L2 + L3 技能激活：返回精准裁剪后的技能正文、匹配的模型方言切片及待单调解锁的 toolsets */
  activateSkill(params: {
    skillId: string;
    projectId?: string;
    activeVideoModelId?: string | null;
  }): {
    skill: ResolvedSkillDescriptor;
    unlockedToolsets: string[];
    renderedInstruction: string;
  } {
    if (params.skillId !== CORE_DIRECTOR_SKILL_ID && this.getDisabledSet().has(params.skillId)) {
      throw new SkillLoadError(
        'FORBIDDEN',
        `技能「${params.skillId}」已在设置中心停用，请先在「系统设置 → 技能管理」重新启用后再调用。`,
        params.skillId,
      );
    }
    const family = this.resolveVideoModelFamily(params.activeVideoModelId);
    const loader = this.loaderForProject(params.projectId);
    const resolved = loader.resolveSkill(params.skillId, {
      ...(family ? { activeVideoModelFamily: family } : {}),
    });

    const blocks: string[] = [
      `# 已解锁专项技能：${resolved.frontmatter.name} (${resolved.frontmatter.id}, 层级: ${resolved.sourceTier})`,
      resolved.bodyMarkdown.trim(),
    ];

    if (resolved.activeReferences.length > 0) {
      for (const ref of resolved.activeReferences) {
        blocks.push(`## L3 模型专属参考切片：${ref.file}\n${ref.contentMarkdown.trim()}`);
      }
    }

    return {
      skill: resolved,
      unlockedToolsets: [...resolved.frontmatter.toolsets],
      renderedInstruction: blocks.join('\n\n'),
    };
  }
}
