import { ID_PREFIXES, type DirectorMemoryCategory } from '@cutdesk/shared';
import { eq } from 'drizzle-orm';
import { createEntityId, type CutDeskDb } from '../db/client.js';
import { directorMemories } from '../db/schema/agent.js';
import {
  buildCompactionSummary,
  type CompactionSummarizerFn,
} from './context-compactor.js';
import type {
  DirectorCompactionHookFn,
  DirectorCompactionHookInput,
  DirectorCompactionHookResult,
  EngineTool,
} from './pi-adapter/session-port.js';
import {
  captureGlobalPerceivedWorkspaceState,
  capturePerceivedWorkspaceState,
  computeWorkspaceStateDelta,
  type PerceivedStateSnapshot,
  type SessionUiStateCache,
} from './state-diff-pulse.js';

export interface ContextGovernorState {
  seq: number;
  lastSnapshot: PerceivedStateSnapshot | null;
  lastCheckpointSummary: string | null;
}

/**
 * 上下文治理器（零 Pi SDK 依赖）：
 * 1. computeNextPulseXml：首轮/切窗/压缩后输出 <workspace_baseline>，后续做结构化 Diff——无变化 0 token，有变化输出 <workspace_delta>；
 * 2. buildCompactionFromEntries：高水位或溢出压缩时提炼四段式制片纪要、幂等沉淀项目长期记忆、重置基线并回收冷门工具名。
 */
export class ContextGovernor {
  private readonly state: ContextGovernorState;

  constructor(
    private readonly db: CutDeskDb,
    private readonly uiCache: SessionUiStateCache,
    private readonly params: {
      sessionId: string;
      projectId: string | null;
      scope?: 'global' | 'project';
      getTurnClientInstanceId?: () => string | null;
      initialSnapshot?: PerceivedStateSnapshot | null;
      initialCheckpoint?: string | null;
      onSnapshotPersisted?: (snapshot: PerceivedStateSnapshot, checkpoint: string | null) => void;
      resolveRetainedCoreTools?: () => EngineTool[];
      resolveRetainedCoreToolNames?: () => string[];
      summarizeHistory?: CompactionSummarizerFn;
      resolveRefreshedSystemPrompt?: () => string;
    },
  ) {
    this.state = {
      seq: params.initialSnapshot?.seq ?? 0,
      lastSnapshot: params.initialSnapshot ?? null,
      lastCheckpointSummary: params.initialCheckpoint ?? null,
    };
  }

  getLastSnapshot(): PerceivedStateSnapshot | null {
    return this.state.lastSnapshot;
  }

  getLastCheckpointSummary(): string | null {
    return this.state.lastCheckpointSummary;
  }

  private captureCurrentSnapshot(seq: number): PerceivedStateSnapshot {
    const clientInstanceId = this.params.getTurnClientInstanceId?.() ?? null;
    const winState = this.uiCache.getWindowState({
      sessionId: this.params.sessionId,
      projectId: this.params.projectId,
      clientInstanceId,
    });
    if (this.params.projectId === null || this.params.scope === 'global') {
      return captureGlobalPerceivedWorkspaceState(this.db, {
        beacon: winState.beacon,
        seq,
        clientInstanceId: winState.clientInstanceId ?? clientInstanceId,
        windowOnline: winState.online,
      });
    }
    return capturePerceivedWorkspaceState(this.db, {
      projectId: this.params.projectId,
      beacon: winState.beacon,
      seq,
      clientInstanceId: winState.clientInstanceId ?? clientInstanceId,
      windowOnline: winState.online,
    });
  }

  /** 为本轮计算 Baseline 或 Delta XML（完全无变化返回 null；新窗口/水合重建时强制输出完整基线） */
  computeNextPulseXml(opts?: { forceBaseline?: boolean }): {
    xml: string | null;
    kind: 'baseline' | 'delta' | 'noop';
    snapshot: PerceivedStateSnapshot;
  } {
    const nextSeq = this.state.seq + 1;
    const nextSnapshot = this.captureCurrentSnapshot(nextSeq);
    const switchedWindow = Boolean(
      this.state.lastSnapshot?.clientInstanceId &&
        nextSnapshot.clientInstanceId &&
        this.state.lastSnapshot.clientInstanceId !== nextSnapshot.clientInstanceId,
    );

    if (opts?.forceBaseline || !this.state.lastSnapshot || switchedWindow) {
      this.state.seq = nextSeq;
      this.state.lastSnapshot = nextSnapshot;
      this.params.onSnapshotPersisted?.(nextSnapshot, this.state.lastCheckpointSummary);
      return {
        xml: nextSnapshot.baseline.renderedXml,
        kind: 'baseline',
        snapshot: nextSnapshot,
      };
    }

    const delta = computeWorkspaceStateDelta(this.state.lastSnapshot, nextSnapshot);
    if (!delta) {
      return { xml: null, kind: 'noop', snapshot: this.state.lastSnapshot };
    }

    this.state.seq = nextSeq;
    this.state.lastSnapshot = nextSnapshot;
    this.params.onSnapshotPersisted?.(nextSnapshot, this.state.lastCheckpointSummary);
    return {
      xml: delta.renderedXml,
      kind: 'delta',
      snapshot: nextSnapshot,
    };
  }

  /** 将 Pi Extension 收集的待归档历史条目提炼为四段式制片纪要，并完成记忆沉淀、基线重置与工具回收 */
  async buildCompactionFromEntries(
    input: DirectorCompactionHookInput,
  ): Promise<DirectorCompactionHookResult> {
    const userGoals = input.olderPlain
      .filter((r) => r.role === 'user')
      .slice(-6)
      .map((r) => r.text.replace(/<workspace_[\s\S]*$/m, '').trim())
      .filter(Boolean);
    const extractedRules = this.params.projectId ? this.extractAndPersistMemories(userGoals) : [];

    const summary = await buildCompactionSummary({
      olderPlain: input.olderPlain,
      previousSummary: input.previousSummary,
      allEntityIds: input.allEntityIds,
      effectivePromptTokens: input.effectivePromptTokens,
      contextWindow: input.contextWindow,
      extractedRules,
      summarizeHistory: this.params.summarizeHistory,
      signal: input.signal,
    });

    const refreshedSystemPrompt = this.params.resolveRefreshedSystemPrompt?.();

    const nextSeq = this.state.seq + 1;
    const fresh = this.captureCurrentSnapshot(nextSeq);
    this.state.seq = nextSeq;
    this.state.lastSnapshot = fresh;
    this.state.lastCheckpointSummary = summary;
    this.params.onSnapshotPersisted?.(fresh, summary);

    const retainedToolNames =
      this.params.resolveRetainedCoreToolNames?.() ??
      this.params.resolveRetainedCoreTools?.().map((t) => t.name);

    return {
      summary,
      workspaceBaselineXml: fresh.baseline.renderedXml,
      ...(refreshedSystemPrompt ? { refreshedSystemPrompt } : {}),
      ...(retainedToolNames ? { retainedToolNames } : {}),
    };
  }

  /** 返回供 createCutDeskAgentSession.onCompactContext 使用的压缩钩子函数 */
  createCompactionHook(): DirectorCompactionHookFn {
    return (input) => this.buildCompactionFromEntries(input);
  }

  /** 从已归档对话中识别画风/人设/节奏规则并幂等写入 director_memories（仅限项目会话） */
  private extractAndPersistMemories(userTexts: string[]): string[] {
    const projectId = this.params.projectId;
    if (!projectId) return [];
    const rulePattern = /(统一采用|固定画风|严禁出现|保持.+风格|所有镜头必须|记住[:：]?|人设要求)/;
    const candidates = userTexts
      .map((t) => t.trim())
      .filter((t) => t.length >= 6 && rulePattern.test(t))
      .slice(0, 3);
    if (candidates.length === 0) return [];

    const existing = this.db
      .select()
      .from(directorMemories)
      .where(eq(directorMemories.projectId, projectId))
      .all();
    const existingSet = new Set(existing.map((e) => e.content.trim()));
    const saved: string[] = [];
    const now = new Date().toISOString();

    for (const content of candidates) {
      const normalized = content.slice(0, 400);
      if (existingSet.has(normalized)) continue;
      const category: DirectorMemoryCategory = /人设|角色/.test(normalized)
        ? 'character_arc'
        : /画风|风格|色调/.test(normalized)
          ? 'style_decree'
          : 'world_rule';
      this.db
        .insert(directorMemories)
        .values({
          id: createEntityId(ID_PREFIXES.directorMemory),
          projectId,
          category,
          content: normalized,
          source: 'auto_extracted',
          enabled: true,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      existingSet.add(normalized);
      saved.push(normalized.slice(0, 80));
    }
    return saved;
  }
}
