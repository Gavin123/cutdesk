import { PUBLIC_SUBSCRIPTION_PROVIDER_IDS, type ProviderConfigPublic } from '@cutdesk/shared';
import { MODALITY_CONSOLE_CARDS } from './provider-presets.js';

export interface ProviderGroup {
  key: string;
  providerId: string;
  label: string;
  project: string | null;
  channels: ProviderConfigPublic[];
}

const labels: Record<string, string> = {
  'gemini-vertex': 'Google Vertex',
  'grok-build': 'SuperGrok',
  'openai-codex': 'OpenAI',
  'openai-chatgpt': 'OpenAI',
  'claude-oauth': 'Claude',
  'colab-bridge': 'Colab',
  'fish-audio': 'Fish Audio',
  'mock-studio': '本地演示',
};

export function vertexProject(config: ProviderConfigPublic): string | null {
  const explicit = config.extraConfig['gcpProject'];
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  // 服务账号的项目由服务端脱敏后提供，显式项目优先。
  const account = config.extraConfig['gcpProjectId'];
  return typeof account === 'string' && account.trim() ? account.trim() : null;
}

export function groupKey(config: ProviderConfigPublic): string {
  const id = config.providerId;
  if (id === 'gemini-vertex') {
    const project = vertexProject(config);
    return project ? `vertex:${project}` : `channel:${config.id}`;
  }
  if (id === 'openai-chatgpt') return 'openai-codex';
  // 兼容协议不能标识服务商，独立保留每条渠道。
  return Object.hasOwn(labels, id) ? id : `channel:${config.id}`;
}

export function buildProviderGroups(configs: ProviderConfigPublic[]): ProviderGroup[] {
  const groups = new Map<string, ProviderGroup>();
  for (const config of configs) {
    const key = groupKey(config);
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        providerId: key === 'openai-codex' ? key : config.providerId,
        label: key.startsWith('channel:') ? config.name : labels[config.providerId]!,
        project: config.providerId === 'gemini-vertex' ? vertexProject(config) : null,
        channels: [],
      };
      groups.set(key, group);
    }
    group.channels.push(config);
  }
  for (const id of [...PUBLIC_SUBSCRIPTION_PROVIDER_IDS, 'colab-bridge']) {
    if (!groups.has(id)) groups.set(id, { key: id, providerId: id, label: labels[id]!, project: null, channels: [] });
  }
  const order = MODALITY_CONSOLE_CARDS.map(card => card.key);
  for (const group of groups.values()) {
    group.channels.sort((a, b) => order.indexOf(a.modality) - order.indexOf(b.modality));
  }
  return [...groups.values()];
}
