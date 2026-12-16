import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getBuiltinSkillsDir,
  parseSkillMarkdown,
  SkillLoadError,
  SkillOverlayLoader,
} from '../src/index.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-skills-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('@cutdesk/skills 内置技能与三层无损热覆盖加载器', () => {
  it('8 大官方内置 SKILL.md 全部通过 Frontmatter Zod 校验且不含 workspace 敏感词', () => {
    const loader = new SkillOverlayLoader();
    const catalog = loader.listSkillCatalog();

    expect(catalog.map((s) => s.id)).toEqual([
      'canvas-and-story-graph',
      'character-and-asset-design',
      'continuity-and-export-qa',
      'core-director',
      'script-ideation',
      'storyboard-cinematography',
      'video-prompt-dialect',
      'viral-deconstruction',
    ]);

    const builtinDir = getBuiltinSkillsDir();
    for (const item of catalog) {
      expect(item.sourceTier).toBe('builtin');
      const resolved = loader.resolveSkill(item.id);
      // 严禁在正文或切片中出现 workspace 字样或宿主机绝对路径
      expect(resolved.bodyMarkdown.toLowerCase()).not.toContain('workspace');
      expect(resolved.bodyMarkdown).not.toContain(builtinDir);
    }
  });

  it('L3 模型条件参考切片：video-prompt-dialect 按激活视频模型家族精准单选 1 份方言手册', () => {
    const loader = new SkillOverlayLoader();

    const seedance = loader.resolveSkill('video-prompt-dialect', {
      activeVideoModelFamily: 'seedance-2.5',
    });
    expect(seedance.activeReferences).toHaveLength(1);
    expect(seedance.activeReferences[0]?.file).toBe('references/seedance.md');
    expect(seedance.activeReferences[0]?.contentMarkdown).toContain('@图片1..N');

    const wan = loader.resolveSkill('video-prompt-dialect', {
      activeVideoModelFamily: 'wan',
    });
    expect(wan.activeReferences).toHaveLength(1);
    expect(wan.activeReferences[0]?.file).toBe('references/wan.md');

    const veo = loader.resolveSkill('video-prompt-dialect', {
      activeVideoModelFamily: 'veo',
    });
    expect(veo.activeReferences).toHaveLength(1);
    expect(veo.activeReferences[0]?.file).toBe('references/pure-frame-i2v.md');

    const generic = loader.resolveSkill('video-prompt-dialect', {
      activeVideoModelFamily: 'generic-video',
    });
    expect(generic.activeReferences).toHaveLength(1);
    expect(generic.activeReferences[0]?.file).toBe('references/pure-frame-i2v.md');
  });

  it('三层无损热覆盖（project > user > builtin），删除上层文件自动回退恢复官方默认', () => {
    const dataDir = createTempDir();
    const projectId = 'prj_01TEST0001';
    const userSkillPath = path.join(dataDir, 'skills', 'video-prompt-dialect', 'SKILL.md');
    const userRefPath = path.join(
      dataDir,
      'skills',
      'video-prompt-dialect',
      'references',
      'seedance.md',
    );
    const projectSkillPath = path.join(
      dataDir,
      'projects',
      projectId,
      'skills',
      'video-prompt-dialect',
      'SKILL.md',
    );

    fs.mkdirSync(path.dirname(userRefPath), { recursive: true });
    fs.writeFileSync(
      userSkillPath,
      [
        '---',
        'id: video-prompt-dialect',
        'name: 用户全局视频方言覆盖版',
        'mode: hybrid',
        'summary: 用户全局自定义视频多模态提示词编排规范测试版本',
        'toolsets: [episode-storyboard]',
        'references:',
        '  - file: references/seedance.md',
        '    whenModelFamilies: [seedance-2.5]',
        '---',
        '',
        '# 用户全局自定义正文',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(userRefPath, '# 用户定制 Seedance 方言切片', 'utf8');

    const loader = new SkillOverlayLoader({ dataDir, projectId });

    // Tier 2 覆盖 Tier 1
    const fromUser = loader.resolveSkill('video-prompt-dialect', {
      activeVideoModelFamily: 'seedance-2.5',
    });
    expect(fromUser.sourceTier).toBe('user');
    expect(fromUser.bodyMarkdown).toContain('用户全局自定义正文');
    expect(fromUser.activeReferences[0]?.contentMarkdown).toContain('用户定制 Seedance');

    // Tier 3 覆盖 Tier 2
    fs.mkdirSync(path.dirname(projectSkillPath), { recursive: true });
    fs.writeFileSync(
      projectSkillPath,
      [
        '---',
        'id: video-prompt-dialect',
        'name: 单项目剧组专属视频规范',
        'mode: hybrid',
        'summary: 仅对当前仙侠剧目生效的视频多模态提示词专属规则',
        'toolsets: [episode-storyboard]',
        'references:',
        '  - file: references/seedance.md',
        '    whenModelFamilies: [seedance-2.5]',
        '---',
        '',
        '# 单项目剧组专属正文',
      ].join('\n'),
      'utf8',
    );

    const fromProject = loader.resolveSkill('video-prompt-dialect', {
      activeVideoModelFamily: 'seedance-2.5',
    });
    expect(fromProject.sourceTier).toBe('project');
    expect(fromProject.bodyMarkdown).toContain('单项目剧组专属正文');
    // 项目层未覆盖 references/seedance.md 时，自动透出用户层切片
    expect(fromProject.activeReferences[0]?.contentMarkdown).toContain('用户定制 Seedance');

    // 删除项目层与用户层后，无损恢复官方内置基线
    fs.rmSync(projectSkillPath);
    fs.rmSync(path.join(dataDir, 'skills', 'video-prompt-dialect'), { recursive: true, force: true });
    const restored = loader.resolveSkill('video-prompt-dialect', {
      activeVideoModelFamily: 'seedance-2.5',
    });
    expect(restored.sourceTier).toBe('builtin');
    expect(restored.activeReferences[0]?.contentMarkdown).toContain('Seedance 2.0 / 2.5');
  });

  it('严格拦截畸形 Frontmatter、越权技能 ID 与目录穿越，且报错不泄露宿主机路径', () => {
    const dataDir = createTempDir();
    const loader = new SkillOverlayLoader({ dataDir });

    expect(() => new SkillOverlayLoader({ dataDir, projectId: '../../etc' })).toThrow(SkillLoadError);
    expect(() => loader.resolveSkill('../etc')).toThrow(SkillLoadError);
    expect(() =>
      parseSkillMarkdown('---\nid: bad\nname: 缺字段\n---\n正文', 'bad'),
    ).toThrow(SkillLoadError);

    // 验证符号链接逃逸 dataDir 被 realpath 校验拦截
    const outsideSecret = path.join(createTempDir(), 'secret.md');
    fs.writeFileSync(outsideSecret, 'SECRET_DATA', 'utf8');
    const symlinkSkillDir = path.join(dataDir, 'skills', 'symlink-escape');
    fs.mkdirSync(symlinkSkillDir, { recursive: true });
    fs.symlinkSync(outsideSecret, path.join(symlinkSkillDir, 'SKILL.md'));
    expect(() => loader.resolveSkill('symlink-escape')).toThrow(SkillLoadError);

    try {
      loader.resolveSkill('non-existent-skill');
    } catch (err) {
      expect(err).toBeInstanceOf(SkillLoadError);
      expect((err as SkillLoadError).code).toBe('SKILL_NOT_FOUND');
      expect((err as Error).message).not.toContain(dataDir);
      expect((err as Error).message.toLowerCase()).not.toContain('workspace');
    }
  });

  it('支持标准多行 YAML 块数组、引号字面量保字符串、目录级符号链接防护、缺失切片报错与容错诊断', () => {
    // 1. BOM + 分隔线尾空格 + 二级多行块数组 + 引号数字/布尔保留 string
    const blockMd = [
      '\uFEFF---   ',
      'id: custom-director',
      'name: 自定义多行块技能',
      'mode: hybrid # 行尾注释测试',
      'summary: 验证多行块数组 triggers 与 references 完整解析',
      'triggers:',
      '  surfaces:',
      '    - pipeline',
      '    - canvas',
      '  keywords: ["true", "123", "分镜"]',
      'toolsets:',
      '  - episode-storyboard',
      'references:',
      '  - file: references/custom.md',
      '    whenModelFamilies:',
      '      - seedance-2.5',
      '      - wan',
      '---  ',
      '# 正文',
    ].join('\n');
    const parsed = parseSkillMarkdown(blockMd, 'custom-director');
    expect(parsed.frontmatter.triggers?.surfaces).toEqual(['pipeline', 'canvas']);
    expect(parsed.frontmatter.triggers?.keywords).toEqual(['true', '123', '分镜']);
    expect(parsed.frontmatter.references[0]?.whenModelFamilies).toEqual(['seedance-2.5', 'wan']);

    // 2. 命中条件但三层均缺失参考切片文件时 Fail-Fast 抛 SKILL_NOT_FOUND
    const dataDir = createTempDir();
    const missingRefDir = path.join(dataDir, 'skills', 'custom-director');
    fs.mkdirSync(missingRefDir, { recursive: true });
    fs.writeFileSync(path.join(missingRefDir, 'SKILL.md'), blockMd, 'utf8');
    const loader = new SkillOverlayLoader({ dataDir });
    expect(() =>
      loader.resolveSkill('custom-director', { activeVideoModelFamily: 'seedance-2.5' }),
    ).toThrow(SkillLoadError);

    // 3. 容错目录枚举：损坏的用户层技能写入 diagnostics，不瘫痪官方 8 大内置技能
    const brokenDir = path.join(dataDir, 'skills', 'broken-skill');
    fs.mkdirSync(brokenDir, { recursive: true });
    fs.writeFileSync(path.join(brokenDir, 'SKILL.md'), '---\nid: broken-skill\n---\n坏技能', 'utf8');
    const { items, diagnostics } = loader.listSkillCatalogWithDiagnostics();
    expect(items.length).toBe(9); // 8 官方 + 1 合法 custom-director
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.skillId).toBe('broken-skill');

    // 4. 目录级 symlink 逃逸：整个 dataDir/skills 软链到外部目录必须被拦下
    const escapedDataDir = createTempDir();
    const outsideSkillsRoot = createTempDir();
    const outsideSkill = path.join(outsideSkillsRoot, 'evil-skill');
    fs.mkdirSync(outsideSkill, { recursive: true });
    fs.writeFileSync(path.join(outsideSkill, 'SKILL.md'), blockMd.replaceAll('custom-director', 'evil-skill'), 'utf8');
    fs.symlinkSync(outsideSkillsRoot, path.join(escapedDataDir, 'skills'));

    const escapedLoader = new SkillOverlayLoader({ dataDir: escapedDataDir });
    expect(() => escapedLoader.resolveSkill('evil-skill')).toThrow(SkillLoadError);
    expect(() => escapedLoader.listSkillCatalog()).toThrow(SkillLoadError);
  });
});
