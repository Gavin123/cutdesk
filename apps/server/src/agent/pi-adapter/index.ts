export {
  BUILTIN_CODING_TOOLS,
  buildPiModel,
  computeEffectivePromptTokens,
  detectPiContextOverflow,
  negotiateThinkingLevel,
  normalizeLooseToolArgs,
  toPiToolDefinition,
  toPlainJsonDetails,
  type AppendBatchAssistantJsonlParams,
  type BeforeToolGateFn,
  type DirectorCompactionHookFn,
  type DirectorCompactionHookInput,
  type DirectorCompactionHookResult,
  type DirectorDiagnosticLogger,
  type DirectorRetryOptions,
  type DirectorRuntimeHandle,
  type DirectorSessionCreateOptions,
  type DirectorSessionHandle,
  type DirectorTurnRunResult,
  type EngineContentBlock,
  type EngineModelSpec,
  type EngineTool,
  type EngineToolAnnotations,
  type EngineToolResult,
  type EngineUsage,
  type ForkSessionJsonlParams,
  type HeadlessTaskRunOptions,
  type HeadlessTaskRunResult,
  type PlainHistoryEntry,
} from './session-port.js';

export { createCutDeskAgentSession } from './director-session.js';
export { runHeadlessPiSession } from './headless-runner.js';

export {
  createDirectorLiveRuntime,
  createIsolatedModelRuntime,
  createTaskRunnerRuntime,
  createUnifiedRealTextRuntime,
  ensureModelRuntimeForHandle,
  normalizeAnthropicBaseUrl,
  normalizeOpenAiBaseUrl,
  resolveTextProviderProtocol,
  sanitizeGeminiToolParameters,
  type ResolvedTextDriverKind,
  type UnifiedTextRuntimeHandle,
  type UnifiedTextRuntimeOptions,
} from './provider-bridge.js';

export {
  appendBatchAssistantToJsonl,
  createSessionJsonlFile,
  CUSTOM_ENTRY_APPROVAL_CARD,
  CUSTOM_ENTRY_TOOL_ARTIFACTS,
  CUSTOM_ENTRY_TURN_ATTACHMENTS,
  forkSessionJsonl,
  isLargeBase64String,
  migrateLegacyEnvelopeToJsonl,
  openOrCreateSessionManager,
  projectSessionEntriesToCanonical,
  projectSessionFileToCanonical,
  repairSessionJsonlOnStartup,
  sanitizeDetailsForStorage,
} from './session-jsonl-view.js';

export { runSingleShotTextCompletion, type SingleShotTextCompletionParams } from './single-shot-completion.js';
export { mapPiEventToDirectorEvents } from './event-mapper.js';
export { compactAgedWorkspaceDeltaText, projectMessagesForLlm } from './transcript-projection.js';

export {
  isPiNativeSubscriptionProvider,
  SubscriptionPiBridge,
  type PiManagedSubscriptionId,
  type SubscriptionCatalogModel,
} from './subscription-bridge.js';

export {
  resolveEffectiveReasoningEffort,
  type ReasoningEffortLevel,
} from './reasoning-effort.js';

export {
  clearRuntimeVisionCacheForTest,
  invalidateRuntimeVisionCacheForConfig,
  isUnsupportedVisionError,
  markRuntimeVisionUnsupported,
  resolveModelSupportsVision,
} from './vision-capability.js';

export {
  createFauxPiRuntime,
  extractSystemPromptText,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  type FauxResponseStep,
  type FauxRuntimeHarness,
  type TranscriptContext,
} from './faux-harness.js';
