export * from './types.js';
export * from './registry.js';
export * from './transports/ports.js';
export * from './transports/inline-data-uri.js';
export * from './transports/presigned-put.js';
export * from './transports/openai-files-api.js';
export * from './transports/s3-staging.js';
export * from './capabilities/family-catalog.js';
export * from './capabilities/resolver.js';
export * from './dialects/style-presets-catalog.js';
export * from './dialects/style-splitter.js';
export * from './dialects/prompt-compiler.js';
export * from './wire-profiles/extractor.js';
export * from './wire-profiles/openai-videos-v1.js';
export * from './wire-profiles/newapi-generations.js';
export * from './wire-profiles/volcengine-ark.js';
export * from './wire-profiles/dashscope-video.js';
export * from './wire-profiles/custom-template.js';
export * from './wire-profiles/dry-run.js';
export * from './pricing/aggregator-discovery.js';
export * from './pricing/cost-estimator.js';
export * from './market/catalog-loader.js';
export * from './plugins/mock-studio.js';
export * from './plugins/openai-compat.js';
export * from './plugins/fish-audio.js';
export * from './plugins/gemini-vertex-helpers.js';
export * from './plugins/gemini-vertex-tts.js';
export * from './plugins/gemini-vertex.js';
export * from './plugins/colab-bridge.js';
export * from './plugins/grok-build.js';
export * from './plugins/subscription-text.js';

import { createColabBridgePlugin } from './plugins/colab-bridge.js';
import { createFishAudioPlugin } from './plugins/fish-audio.js';
import { createGeminiVertexPlugin } from './plugins/gemini-vertex.js';
import { grokBuildPlugin } from './plugins/grok-build.js';
import { createMockStudioPlugin } from './plugins/mock-studio.js';
import { createOpenAiCompatPlugin } from './plugins/openai-compat.js';
import {
  createClaudeOAuthPlugin,
  createOpenAiChatGptPlugin,
  createOpenAiCodexPlugin,
} from './plugins/subscription-text.js';
import { ProviderPluginRegistry } from './registry.js';

/** 创建预装内置官方插件（含多模态直连与 OpenAI/Grok/Claude 订阅插件）的默认注册表 */
export function createDefaultProviderRegistry(): ProviderPluginRegistry {
  const registry = new ProviderPluginRegistry();
  registry.register(createMockStudioPlugin());
  registry.register(createOpenAiCompatPlugin());
  registry.register(createFishAudioPlugin());
  registry.register(createGeminiVertexPlugin());
  registry.register(createColabBridgePlugin());
  registry.register(grokBuildPlugin);
  registry.register(createOpenAiCodexPlugin());
  registry.register(createOpenAiChatGptPlugin());
  registry.register(createClaudeOAuthPlugin());
  return registry;
}
