import type { ProviderConfigPublic } from '@cutdesk/shared';
import { describe, expect, it } from 'vitest';
import { buildProviderGroups } from '../src/features/settings/provider-directory.js';

function channel(id: string, providerId: string, extraConfig: ProviderConfigPublic['extraConfig'] = {}): ProviderConfigPublic {
  return {
    id, providerId, extraConfig, name: '同名渠道', modality: 'text', enabled: true, concurrencyLimit: 1,
    hasApiKey: false, maskedApiKey: null, isLocalService: false, baseUrl: null, defaultModel: null,
    budget: null, relayProfile: null, pricingSettings: null,
    createdAt: '2026-12-12T00:00:00Z', updatedAt: '2026-12-12T00:00:00Z',
  };
}

describe('服务商目录', () => {
  it('按实际 Vertex 项目归组，显式项目优先，缺少项目时逐条保留', () => {
    const groups = buildProviderGroups([
      { ...channel('a', 'gemini-vertex', { gcpProjectId: 'A' }), modality: 'video' },
      channel('b', 'gemini-vertex', { gcpProjectId: 'B', gcpProject: 'A' }),
      channel('c', 'gemini-vertex', { gcpProjectId: 'B' }),
      channel('d', 'gemini-vertex'), channel('e', 'gemini-vertex'),
    ]);
    expect(groups.filter(g => g.channels.length).map(g => g.channels.map(c => c.id))).toEqual([['b', 'a'], ['c'], ['d'], ['e']]);
  });

  it('同名兼容渠道互相独立，停用渠道仍可管理', () => {
    const groups = buildProviderGroups([
      channel('a', 'openai-compat'), { ...channel('b', 'openai-compat'), enabled: false },
    ]);
    expect(groups.filter(g => g.channels.length).map(g => g.channels[0]?.enabled)).toEqual([true, false]);
  });

  it('统一 OpenAI 订阅入口，保留各渠道 ID 以及未配置的接入入口', () => {
    const groups = buildProviderGroups([channel('a', 'openai-chatgpt'), channel('b', 'openai-codex')]);
    expect(groups.map(g => g.providerId)).toEqual(['openai-codex', 'grok-build', 'claude-oauth', 'colab-bridge']);
    expect(groups[0]?.channels.map(c => c.id)).toEqual(['a', 'b']);
  });
});
