import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { SkillRuntime } from '../src/agent/skill-runtime.js';
import { createCutDeskServer } from '../src/app.js';
import { createSkillsRoutes } from '../src/routes/skills.js';
import type { CutDeskAppDeps } from '../src/routes/types.js';
import {
  getDisabledSkillIds,
  type ManagedSkillDetail,
  type ManagedSkillListResult,
} from '../src/skills/skill-manager.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-skills-mgmt-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function setupSkillsHarness() {
  const dataDir = createTempDir();
  const server = createCutDeskServer({
    dataDir,
    dbPath: path.join(dataDir, 'cutdesk.db'),
    logLevel: 'silent',
    sseOptions: { heartbeatIntervalMs: 0 },
  });
  const api = new Hono();
  api.route(
    '/api/v1/skills',
    createSkillsRoutes({
      config: server.config,
      db: server.db,
    } as CutDeskAppDeps),
  );
  return { dataDir, server, api };
}

async function reqJson<T>(
  app: Hono,
  url: string,
  init?: { method?: string; body?: unknown },
): Promise<{ status: number; body: { ok: boolean; data?: T; error?: { code: string; message: string } } }> {
  const res = await app.request(url, {
    method: init?.method ?? 'GET',
    ...(init?.body !== undefined
      ? {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(init.body),
        }
      : {}),
  });
  const body = (await res.json()) as { ok: boolean; data?: T; error?: { code: string; message: string } };
  return { status: res.status, body };
}

describe('Skill 技能全生命周期管理、防改坏回滚、启停过滤与 L3 参考切片', () => {
  it('支持列出全部内置技能、查看详情、覆盖保存，并在破坏 Frontmatter 或引用不存在切片时自动回滚 400', async () => {
    const { dataDir, server, api } = setupSkillsHarness();
    try {
      const listRes = await reqJson<ManagedSkillListResult>(api, '/api/v1/skills');
      expect(listRes.status).toBe(200);
      expect(listRes.body.data!.items.length).toBeGreaterThanOrEqual(8);
      expect(listRes.body.data!.diagnostics).toEqual([]);
      expect(listRes.body.data!.disabledSkillIds).toEqual([]);

      const dialectItem = listRes.body.data!.items.find((s) => s.id === 'video-prompt-dialect')!;
      expect(dialectItem.hasBuiltin).toBe(true);
      expect(dialectItem.hasUserOverride).toBe(false);
      expect(dialectItem.sourceTier).toBe('builtin');
      expect(dialectItem.referenceFiles).toContain('references/seedance.md');

      const detailRes = await reqJson<ManagedSkillDetail>(api, '/api/v1/skills/video-prompt-dialect');
      expect(detailRes.status).toBe(200);
      expect(detailRes.body.data!.builtinRawMarkdown).toContain('video-prompt-dialect');
      expect(detailRes.body.data!.references.some((r) => r.file === 'references/wan.md')).toBe(true);

      // 保存合法用户级覆盖
      const validOverride = detailRes.body.data!.rawMarkdown.replace(
        '视频多模态方言提示词精修',
        '视频多模态方言提示词精修（用户定制版）',
      );
      const saveOk = await reqJson<ManagedSkillDetail>(api, '/api/v1/skills/video-prompt-dialect', {
        method: 'PUT',
        body: { rawMarkdown: validOverride, scope: 'user' },
      });
      expect(saveOk.status).toBe(200);
      expect(saveOk.body.data!.sourceTier).toBe('user');
      expect(saveOk.body.data!.hasUserOverride).toBe(true);
      expect(saveOk.body.data!.frontmatter.name).toContain('用户定制版');

      // 破坏 Frontmatter 语法/字段 -> 返回 400 且原覆盖文件保持不变
      const badFrontmatter = await reqJson(api, '/api/v1/skills/video-prompt-dialect', {
        method: 'PUT',
        body: { rawMarkdown: '---\nid: wrong-id\nmode: broken\n---\n坏内容', scope: 'user' },
      });
      expect(badFrontmatter.status).toBe(400);

      // Frontmatter 合法但引用不存在的 L3 切片 -> 二次 resolveSkill 验活失败并自动回滚到 prevContent
      const brokenRefMarkdown = [
        '---',
        'id: video-prompt-dialect',
        'name: 坏引用测试',
        'version: 1.0.0',
        'mode: hybrid',
        'summary: 这是一段合法长度的摘要用于验证二次验活失败自动回滚机制',
        'toolsets: [episode-storyboard]',
        'references:',
        '  - file: references/non-existent-dialect.md',
        '---',
        '',
        '# 坏引用正文',
      ].join('\n');
      const saveRollback = await reqJson(api, '/api/v1/skills/video-prompt-dialect', {
        method: 'PUT',
        body: { rawMarkdown: brokenRefMarkdown, scope: 'user' },
      });
      expect(saveRollback.status).toBe(400);
      expect(saveRollback.body.error?.message).toContain('回滚');

      // 校验磁盘文件已精确回滚为 validOverride
      const persisted = fs.readFileSync(
        path.join(dataDir, 'skills', 'video-prompt-dialect', 'SKILL.md'),
        'utf8',
      );
      expect(persisted).toBe(validOverride);

      // 还原官方内置版本（不触碰 builtin 目录）
      const resetRes = await reqJson<{ action: string }>(
        api,
        '/api/v1/skills/video-prompt-dialect?scope=user',
        { method: 'DELETE' },
      );
      expect(resetRes.status).toBe(200);
      expect(resetRes.body.data!.action).toBe('restored_builtin');

      const afterReset = await reqJson<ManagedSkillDetail>(api, '/api/v1/skills/video-prompt-dialect');
      expect(afterReset.status).toBe(200);
      expect(afterReset.body.data!.sourceTier).toBe('builtin');
      expect(afterReset.body.data!.hasUserOverride).toBe(false);
    } finally {
      server.close();
    }
  });

  it('支持新建自定义 Skill、启停开关、core-director 禁停保护、SkillRuntime 停用过滤与删除清理残留 ID', async () => {
    const { dataDir, server, api } = setupSkillsHarness();
    try {
      // core-director 禁止停用
      const disableCore = await reqJson(api, '/api/v1/skills/core-director/enabled', {
        method: 'PUT',
        body: { enabled: false },
      });
      expect(disableCore.status).toBe(400);
      expect(disableCore.body.error?.message).toContain('core-director');

      // 新建自定义技能
      const createRes = await reqJson<ManagedSkillDetail>(api, '/api/v1/skills', {
        method: 'POST',
        body: {
          id: 'wuxia-action-director',
          name: '武侠动作分镜强化',
          mode: 'hybrid',
          summary: '强化冷兵器交锋、招式拆解、慢镜定格与衣袂物理动态表现规范',
          toolsets: ['episode-storyboard', 'continuity-audit'],
          bodyMarkdown: '# 武侠动作分镜强化\n\n1. 每场打戏保证起手、碰撞、收势完整三拍。',
          scope: 'user',
        },
      });
      expect(createRes.status).toBe(201);
      expect(createRes.body.data!.id).toBe('wuxia-action-director');
      expect(createRes.body.data!.hasBuiltin).toBe(false);

      // 重名新建拦截 409
      const dupRes = await reqJson(api, '/api/v1/skills', {
        method: 'POST',
        body: {
          id: 'wuxia-action-director',
          name: '重复技能',
          mode: 'hybrid',
          summary: '重复技能摘要测试必须超过十个字符校验',
          toolsets: [],
          bodyMarkdown: '# 重复',
          scope: 'user',
        },
      });
      expect(dupRes.status).toBe(409);

      // 停用内置技能 viral-deconstruction 与自定义技能 wuxia-action-director
      const disBuiltin = await reqJson<{ disabledSkillIds: string[] }>(
        api,
        '/api/v1/skills/viral-deconstruction/enabled',
        { method: 'PUT', body: { enabled: false } },
      );
      expect(disBuiltin.status).toBe(200);
      expect(disBuiltin.body.data!.disabledSkillIds).toContain('viral-deconstruction');

      await reqJson(api, '/api/v1/skills/wuxia-action-director/enabled', {
        method: 'PUT',
        body: { enabled: false },
      });

      // 验证 SkillRuntime 全面过滤停用技能并在 activateSkill 时明确报错
      const runtime = new SkillRuntime(dataDir, server.db);
      const catalogIds = runtime.listCatalog().map((s) => s.id);
      expect(catalogIds).not.toContain('viral-deconstruction');
      expect(catalogIds).not.toContain('wuxia-action-director');
      expect(catalogIds).toContain('core-director');

      const sysPrompt = runtime.buildDirectorSystemPrompt({ projectId: 'proj_test', memories: [] });
      expect(sysPrompt).not.toContain('`viral-deconstruction`');
      expect(sysPrompt).not.toContain('`wuxia-action-director`');
      expect(sysPrompt).toContain('`storyboard-cinematography`');

      expect(() =>
        runtime.activateSkill({ skillId: 'viral-deconstruction', projectId: 'proj_test' }),
      ).toThrow(/停用/);

      // 重新启用后立即可激活
      await reqJson(api, '/api/v1/skills/viral-deconstruction/enabled', {
        method: 'PUT',
        body: { enabled: true },
      });
      expect(runtime.activateSkill({ skillId: 'viral-deconstruction' }).skill.frontmatter.id).toBe(
        'viral-deconstruction',
      );

      // 删除已停用的自定义技能，自动清理 disabled_skills 中的残留 ID
      const delCustom = await reqJson<{ action: string }>(
        api,
        '/api/v1/skills/wuxia-action-director?scope=user',
        { method: 'DELETE' },
      );
      expect(delCustom.status).toBe(200);
      expect(delCustom.body.data!.action).toBe('deleted_custom');
      expect(getDisabledSkillIds(server.db)).not.toContain('wuxia-action-director');
    } finally {
      server.close();
    }
  });

  it('支持 L3 参考切片增删与路径穿越防护，以及 SKILL.md 导入与覆写控制', async () => {
    const { server, api } = setupSkillsHarness();
    try {
      // 新增 L3 参考切片
      const saveRef = await reqJson<{ file: string; sourceTier: string }>(
        api,
        '/api/v1/skills/video-prompt-dialect/references',
        {
          method: 'PUT',
          body: {
            refPath: 'references/custom-sora.md',
            content: '# Sora 2 专属提示词\n\n使用简洁镜头运动短语。',
            scope: 'user',
          },
        },
      );
      expect(saveRef.status).toBe(200);
      expect(saveRef.body.data!.file).toBe('references/custom-sora.md');

      // 路径穿越拦截
      const badRef = await reqJson(api, '/api/v1/skills/video-prompt-dialect/references', {
        method: 'PUT',
        body: { refPath: 'references/../../escape.md', content: 'bad', scope: 'user' },
      });
      expect(badRef.status).toBe(400);

      // 覆盖内置切片后再删除覆盖 -> 自动恢复内置切片
      await reqJson(api, '/api/v1/skills/video-prompt-dialect/references', {
        method: 'PUT',
        body: { refPath: 'references/wan.md', content: '# 自定义 Wan 覆盖', scope: 'user' },
      });
      const delOverrideRef = await reqJson<{ deleted: boolean; restoredBuiltin: boolean }>(
        api,
        '/api/v1/skills/video-prompt-dialect/references',
        {
          method: 'DELETE',
          body: { refPath: 'references/wan.md', scope: 'user' },
        },
      );
      expect(delOverrideRef.status).toBe(200);
      expect(delOverrideRef.body.data!.restoredBuiltin).toBe(true);

      // 删除自定义切片
      const delCustomRef = await reqJson<{ deleted: boolean; restoredBuiltin: boolean }>(
        api,
        '/api/v1/skills/video-prompt-dialect/references',
        {
          method: 'DELETE',
          body: { refPath: 'references/custom-sora.md', scope: 'user' },
        },
      );
      expect(delCustomRef.status).toBe(200);
      expect(delCustomRef.body.data!.restoredBuiltin).toBe(false);

      // 导入 SKILL.md
      const importMd = [
        '---',
        'id: anime-lighting-guide',
        'name: 二次元赛璐璐光影手册',
        'version: 1.0.0',
        'mode: task',
        'summary: 统一二次元厚涂与赛璐璐硬边阴影、轮廓逆光与色彩层次控制规范',
        'toolsets: [episode-assets]',
        'safetyClass: reversible_mutation',
        '---',
        '',
        '# 二次元赛璐璐光影手册',
        '',
        '1. 主光与冷色背光形成清晰明暗交界线。',
      ].join('\n');

      const imported1 = await reqJson<ManagedSkillDetail>(api, '/api/v1/skills/import', {
        method: 'POST',
        body: { rawMarkdown: importMd, scope: 'user', overwrite: false },
      });
      expect(imported1.status).toBe(201);
      expect(imported1.body.data!.id).toBe('anime-lighting-guide');

      // 重复导入且 overwrite=false -> 409
      const importedConflict = await reqJson(api, '/api/v1/skills/import', {
        method: 'POST',
        body: { rawMarkdown: importMd, scope: 'user', overwrite: false },
      });
      expect(importedConflict.status).toBe(409);

      // overwrite=true -> 201 覆写成功
      const imported2 = await reqJson<ManagedSkillDetail>(api, '/api/v1/skills/import', {
        method: 'POST',
        body: {
          rawMarkdown: importMd.replace('二次元赛璐璐光影手册', '二次元赛璐璐光影手册 v2'),
          scope: 'user',
          overwrite: true,
        },
      });
      expect(imported2.status).toBe(201);
      expect(imported2.body.data!.frontmatter.name).toBe('二次元赛璐璐光影手册 v2');
    } finally {
      server.close();
    }
  });
});
