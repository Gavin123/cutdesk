import type { AgentToolResult } from '@earendil-works/pi-agent-core';
import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import type { ToolAnnotations, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { extractRichMediaFromToolPayload } from '../rich-media-helper.js';
import type { EngineContentBlock, EngineTool } from './session-port.js';

function getDeclaredTypes(propSchema: unknown): Set<string> {
  const types = new Set<string>();
  if (!propSchema || typeof propSchema !== 'object') return types;
  const rec = propSchema as Record<string, unknown>;
  if (typeof rec['type'] === 'string') types.add(rec['type']);
  else if (Array.isArray(rec['type'])) {
    for (const item of rec['type']) {
      if (typeof item === 'string') types.add(item);
    }
  }
  return types;
}

/** 按 JSON Schema 宽容归一化小模型常见的工具入参类型毛刺（绝不捏造缺失字段，保持 Fail-Fast） */
export function normalizeLooseToolArgs(
  rawArgs: unknown,
  parameters: Record<string, unknown>,
): Record<string, unknown> {
  let obj: Record<string, unknown>;
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (!trimmed.startsWith('{')) return {};
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = { ...(parsed as Record<string, unknown>) };
      } else {
        return {};
      }
    } catch {
      return {};
    }
  } else if (rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    obj = { ...(rawArgs as Record<string, unknown>) };
  } else {
    return {};
  }

  const rawProps = parameters['properties'];
  if (!rawProps || typeof rawProps !== 'object' || Array.isArray(rawProps)) return obj;
  const props = rawProps as Record<string, unknown>;

  for (const [key, propSchema] of Object.entries(props)) {
    if (!(key in obj)) continue;
    const val = obj[key];
    if (typeof val !== 'string') continue;
    const declared = getDeclaredTypes(propSchema);
    if (declared.size === 0 || declared.has('string')) continue;

    const trimmed = val.trim();
    if (!trimmed) continue;

    if (declared.has('array') && trimmed.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (Array.isArray(parsed)) obj[key] = parsed;
      } catch {
        // 保持原值交由后续 Schema 校验明确报错
      }
      continue;
    }

    if (declared.has('object') && trimmed.startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) obj[key] = parsed;
      } catch {
        // 保持原值交由后续 Schema 校验明确报错
      }
      continue;
    }

    if (declared.has('boolean')) {
      const lower = trimmed.toLowerCase();
      if (lower === 'true') obj[key] = true;
      else if (lower === 'false') obj[key] = false;
      continue;
    }

    if (declared.has('integer') || declared.has('number')) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && (!declared.has('integer') || declared.has('number') || Number.isInteger(num))) {
        obj[key] = num;
      }
    }
  }

  return obj;
}

function resolveDefaultToolAnnotations(tool: EngineTool): ToolAnnotations {
  if (tool.annotations) return { ...tool.annotations };
  if (tool.safetyClass === 'read_only') {
    return { readOnlyHint: true, idempotentHint: true };
  }
  if (tool.safetyClass === 'billable_confirm') {
    return { readOnlyHint: false, destructiveHint: true };
  }
  return { readOnlyHint: false };
}

/** 将业务 EngineTool 桥接为 Pi Coding Agent 原生 ToolDefinition（含宽容参数归一化、动态规范与纯 JSON details） */
export function toPiToolDefinition(
  tool: EngineTool,
  onUnlockTools?: (tools: EngineTool[]) => void,
): ToolDefinition {
  const annotations = resolveDefaultToolAnnotations(tool);
  return {
    name: tool.name,
    label: tool.label,
    description: tool.description,
    parameters: tool.parameters as unknown as ToolDefinition['parameters'],
    executionMode: tool.executionMode,
    annotations,
    ...(tool.defaultActive === false ? { defaultActive: false } : {}),
    ...(tool.promptSnippet ? { promptSnippet: tool.promptSnippet } : {}),
    ...(tool.promptGuidelines && tool.promptGuidelines.length > 0
      ? { promptGuidelines: tool.promptGuidelines }
      : {}),
    prepareArguments: (rawArgs: unknown) => {
      const normalized = normalizeLooseToolArgs(rawArgs, tool.parameters);
      return tool.prepareArguments ? tool.prepareArguments(normalized) : normalized;
    },
    execute: async (
      toolCallId,
      params,
      signal,
    ): Promise<AgentToolResult<Record<string, unknown>>> => {
      const normalizedArgs = normalizeLooseToolArgs(params, tool.parameters);
      const finalArgs = tool.prepareArguments ? tool.prepareArguments(normalizedArgs) : normalizedArgs;
      const res = await tool.execute(toolCallId, finalArgs, signal);
      const piContent: Array<TextContent | ImageContent> = res.content.map((block) =>
        block.type === 'image'
          ? { type: 'image', data: block.data, mimeType: block.mimeType }
          : { type: 'text', text: block.text },
      );

      if (res.unlockedTools && res.unlockedTools.length > 0 && onUnlockTools) {
        onUnlockTools(res.unlockedTools);
      }

      const textBlocks = res.content
        .filter((b): b is Extract<EngineContentBlock, { type: 'text' }> => b.type === 'text')
        .map((b) => b.text);
      const mergedRichMedia =
        res.richMedia && res.richMedia.length > 0
          ? res.richMedia
          : extractRichMediaFromToolPayload(res.details, textBlocks);

      const details: Record<string, unknown> = {
        ...(res.details ?? {}),
        ...(res.compactSummary ? { __compactSummary: res.compactSummary } : {}),
        ...(res.persistText !== undefined ? { __persistText: res.persistText } : {}),
        ...(res.sseSummary !== undefined ? { __sseSummary: res.sseSummary } : {}),
        ...(res.suspendSession ? { suspendSession: true } : {}),
        ...(res.haltTurn ? { haltTurn: true } : {}),
        ...(res.questionCard ? { questionCard: res.questionCard } : {}),
        ...(res.nextActions?.length ? { nextActions: res.nextActions } : {}),
        ...(res.unlockedTools?.length
          ? { unlockedToolNames: res.unlockedTools.map((t) => t.name) }
          : {}),
        ...(mergedRichMedia.length > 0 ? { richMedia: mergedRichMedia } : {}),
      };

      return {
        content: piContent,
        details,
        ...(res.isError ? { isError: true } : {}),
      };
    },
  };
}
