import { loadMarketPartnerCatalog } from '@cutdesk/providers';
import {
  listManagedSkills,
  setSkillEnabled,
  SkillManagerError,
} from '../skills/skill-manager.js';
import type { DirectorToolBuildDeps } from './director-tools.js';
import type { EngineTool } from './pi-adapter/session-port.js';

/** 构建只读技能与算力广场目录工具（全局传 projectId=undefined 禁读项目覆写，项目模式读当前剧目） */
export function buildListSkillsAndMarketplaceTool(
  deps: Pick<DirectorToolBuildDeps, 'db' | 'httpClient' | 'mediaIngest' | 'skillRuntime'>,
  projectId?: string,
): EngineTool {
  const dataDir = deps.mediaIngest?.dataDir ?? deps.skillRuntime.getDataDir();
  return {
    name: 'list_skills_and_marketplace',
    label: '查看技能与算力广场目录',
    description:
      '返回当前作用域全部开放技能目录（含启用状态 enabled、生效层级 sourceTier、工具域与摘要）及中立模型/算力广场伙伴模板目录。',
    safetyClass: 'read_only',
    executionMode: 'parallel',
    defaultActive: false,
    toolset: projectId ? 'skill-marketplace' : 'global-marketplace-readonly',
    parameters: {
      type: 'object',
      properties: {
        includeDisabled: { type: 'boolean', description: '是否包含已停用技能，默认 true' },
      },
    },
    execute: async (_callId, params, signal) => {
      const includeDisabled = params['includeDisabled'] !== false;
      const managed = listManagedSkills(deps.db, dataDir, projectId);
      const visibleSkills = includeDisabled ? managed.items : managed.items.filter((item) => item.enabled);
      const market = await loadMarketPartnerCatalog({
        registryUrl: process.env['CUTDESK_MARKET_REGISTRY_URL']?.trim() || undefined,
        httpClient: deps.httpClient,
        signal,
      });

      const payload = {
        skillCount: visibleSkills.length,
        enabledSkillCount: managed.items.filter((i) => i.enabled).length,
        disabledSkillIds: managed.disabledSkillIds,
        skills: visibleSkills.map((s) => ({
          id: s.id,
          name: s.name,
          version: s.version,
          mode: s.mode,
          enabled: s.enabled,
          sourceTier: s.sourceTier,
          toolsets: s.toolsets,
          summary: s.summary,
          referenceFiles: s.referenceFiles,
          hasUserOverride: s.hasUserOverride,
          hasProjectOverride: s.hasProjectOverride,
        })),
        diagnosticsCount: managed.diagnostics.length,
        marketplace: {
          source: market.source,
          ...(market.fallbackReason ? { fallbackReason: market.fallbackReason } : {}),
          updatedAt: market.catalog.updatedAt,
          partnerCount: market.catalog.partners.length,
          partners: market.catalog.partners.map((p) => ({
            id: p.id,
            name: p.name,
            tagline: p.tagline,
            supportedModalities: p.supportedModalities,
            highlightModels: p.highlightModels,
            referencePricing: p.referencePricing,
            presetProviderId: p.presetProviderId,
          })),
        },
      };

      return {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        compactSummary: `[技能与广场目录] 技能 ${payload.enabledSkillCount}/${managed.items.length} 启用，广场伙伴模板 ${market.catalog.partners.length} 项（${market.source}）。`,
      };
    },
  };
}

/** 构建归属 skill-marketplace 工具域的技能目录查询、算力广场目录与安全技能启停工具 */
export function buildDirectorSkillMarketTools(deps: DirectorToolBuildDeps): EngineTool[] {
  const dataDir = deps.mediaIngest?.dataDir ?? deps.skillRuntime.getDataDir();
  const listSkillsAndMarketplace = buildListSkillsAndMarketplaceTool(deps, deps.projectId);

  const toggleSkillEnabled: EngineTool = {
    name: 'toggle_skill_enabled',
    label: '启停总导演专项技能',
    description:
      '安全启用或停用指定开放技能（硬锁核心根技能 core-director 不可停用），变更后自动刷新空闲总导演会话缓存。',
    safetyClass: 'reversible_mutation',
    executionMode: 'sequential',
    defaultActive: false,
    toolset: 'skill-marketplace',
    promptGuidelines: ['启停技能前先调 list_skills_and_marketplace 确认精确 skillId；严禁尝试停用 core-director。'],
    parameters: {
      type: 'object',
      properties: {
        skillId: { type: 'string', description: '技能标识（如 video-prompt-dialect）' },
        enabled: { type: 'boolean', description: 'true=启用，false=停用' },
      },
      required: ['skillId', 'enabled'],
    },
    execute: async (_callId, params) => {
      const skillId = typeof params['skillId'] === 'string' ? params['skillId'].trim() : '';
      const enabled = params['enabled'];
      if (!skillId) {
        return { isError: true, content: [{ type: 'text', text: '启停技能失败：必须提供 skillId。' }] };
      }
      if (typeof enabled !== 'boolean') {
        return { isError: true, content: [{ type: 'text', text: '启停技能失败：enabled 必须为布尔值。' }] };
      }

      try {
        const result = setSkillEnabled(deps.db, dataDir, skillId, enabled, deps.projectId);
        deps.onInvalidateIdleActors?.();
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          compactSummary: `[技能开关] 已${enabled ? '启用' : '停用'}技能「${skillId}」。`,
        };
      } catch (err) {
        if (err instanceof SkillManagerError) {
          return {
            isError: true,
            content: [{ type: 'text', text: err.message }],
            details: { code: err.code, status: err.status },
          };
        }
        throw err;
      }
    },
  };

  return [listSkillsAndMarketplace, toggleSkillEnabled];
}
