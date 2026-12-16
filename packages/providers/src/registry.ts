import type { Modality } from '@cutdesk/shared';
import { ProviderError } from './transports/ports.js';
import type { CutDeskProviderPlugin } from './types.js';

/** CutDesk 默认内置官方插件标识清单 */
export const BUILTIN_PROVIDER_IDS = [
  'mock-studio',
  'openai-compat',
  'fish-audio',
  'gemini-vertex',
  'colab-bridge',
  'grok-build',
  'openai-codex',
  'openai-chatgpt',
  'claude-oauth',
] as const;

/** 声明式多模态模型插件注册表（支持热扩展与 Fail-Fast 路由校验） */
export class ProviderPluginRegistry {
  private readonly plugins = new Map<string, CutDeskProviderPlugin>();

  register(plugin: CutDeskProviderPlugin): void {
    this.plugins.set(plugin.id, plugin);
  }

  has(id: string): boolean {
    return this.plugins.has(id);
  }

  get(id: string): CutDeskProviderPlugin {
    const plugin = this.plugins.get(id);
    if (!plugin) {
      throw new ProviderError('PROVIDER_NOT_FOUND', `未注册的渠道插件 "${id}"，请检查渠道配置。`, {
        details: { providerId: id },
      });
    }
    return plugin;
  }

  /** 按插件 ID 与模态做精确路由校验（模态不匹配直接 Fail-Fast 防止静默串台） */
  getForModality(id: string, modality: Modality): CutDeskProviderPlugin {
    const plugin = this.get(id);
    if (!plugin.supportedModalities.includes(modality)) {
      throw new ProviderError(
        'PROVIDER_MODALITY_MISMATCH',
        `渠道插件 "${plugin.displayName}" 不支持 "${modality}" 模态，禁止跨模态串台调用。`,
        { details: { providerId: id, modality } },
      );
    }
    return plugin;
  }

  list(modality?: Modality): CutDeskProviderPlugin[] {
    const all = Array.from(this.plugins.values());
    return modality ? all.filter((item) => item.supportedModalities.includes(modality)) : all;
  }
}
