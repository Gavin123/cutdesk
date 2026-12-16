import type { Database as BetterSqlite3Database } from 'better-sqlite3';
import {
  CommandContextSchema,
  ID_PREFIXES,
  type AffectedEntity,
  type CommandContext,
  type DomainCommandDefinition,
  type MutationReceipt,
  type ProposedDiffCard,
} from '@cutdesk/shared';
import { desc, eq } from 'drizzle-orm';
import type { z } from 'zod';
import { createEntityId, type CutDeskDb } from '../db/client.js';
import { commandHistory, proposedDiffs } from '../db/schema/foundation.js';
import {
  runInternalSyncCommand,
  type InternalSyncCommandHandler,
} from './command-sync-runner.js';
import type { SseHub } from './sse-hub.js';

export type { InternalSyncCommandHandler };

/** 命令冲突目标描述（供脏草稿锁与并发版本校验） */
export interface CommandConflictTarget {
  entityType: ProposedDiffCard['entityType'];
  entityId: string;
  currentRevision: number;
  currentPayload: Record<string, unknown>;
  proposedPayload: Record<string, unknown>;
  rationale: string;
}

export interface CommandApplyResult {
  beforeSnapshot: Record<string, unknown>;
  afterSnapshot: Record<string, unknown>;
  affectedEntities: AffectedEntity[];
  output?: unknown;
}

export interface RegisteredCommandHandler<TInput extends z.ZodType = z.ZodType> {
  definition: DomainCommandDefinition<TInput>;
  /** 可选冲突检查钩子：返回待写目标状态以触发 dirtyEntityIds / revision 保护 */
  inspectConflictTarget?: (input: z.infer<TInput>, ctx: CommandContext) => CommandConflictTarget | null;
  execute: (input: z.infer<TInput>, ctx: CommandContext) => Promise<CommandApplyResult> | CommandApplyResult;
  undo?: (beforeSnapshot: Record<string, unknown>, afterSnapshot: Record<string, unknown>) => Promise<void> | void;
  redo?: (beforeSnapshot: Record<string, unknown>, afterSnapshot: Record<string, unknown>) => Promise<void> | void;
}

export interface ApprovalTokenVerifier {
  verifyAndConsume(sessionId: string | undefined, token: string, commandType: string): boolean;
}

export class CommandExecutionError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'CommandExecutionError';
    this.code = code;
  }
}

/** 统一命令内核：Zod 校验 -> B 类守卫 -> 脏草稿/版本冲突落库 proposed_diffs -> Undo 快照与 SSE Delta */
export class CommandDispatcher {
  private readonly handlers = new Map<string, RegisteredCommandHandler>();
  private readonly internalSyncHandlers = new Map<string, InternalSyncCommandHandler>();

  constructor(
    private readonly db: CutDeskDb,
    private readonly sseHub: SseHub,
    private readonly approvalVerifier?: ApprovalTokenVerifier,
    private readonly sqlite?: BetterSqlite3Database,
  ) {}

  register<TInput extends z.ZodType>(handler: RegisteredCommandHandler<TInput>): void {
    this.handlers.set(handler.definition.type, handler as unknown as RegisteredCommandHandler);
  }

  /** 注册仅服务端受控调用点可见的内部同步事务命令（不进入 listDefinitions、工具导出器或公开 REST 命令入口） */
  registerInternalSync<TInput extends z.ZodType>(handler: InternalSyncCommandHandler<TInput>): void {
    this.internalSyncHandlers.set(handler.definition.type, handler as unknown as InternalSyncCommandHandler);
  }

  /** 在单个 SQLite 同步事务内原子执行内部同步命令并写入历史，提交成功后再广播事件 */
  dispatchInternalSync<TOutput = unknown>(
    commandType: string,
    rawInput: unknown,
    rawContext: unknown,
  ): { receipt: MutationReceipt; output: TOutput } {
    return runInternalSyncCommand<TOutput>({
      db: this.db,
      sseHub: this.sseHub,
      sqlite: this.sqlite,
      handler: this.internalSyncHandlers.get(commandType),
      commandType,
      rawInput,
      rawContext,
    });
  }

  listDefinitions(): DomainCommandDefinition[] {
    return Array.from(this.handlers.values()).map((h) => h.definition);
  }

  getHandler(commandType: string): RegisteredCommandHandler | undefined {
    return this.handlers.get(commandType);
  }

  async dispatch(
    commandType: string,
    rawInput: unknown,
    rawContext: unknown,
  ): Promise<{ receipt: MutationReceipt; output?: unknown }> {
    const handler = this.handlers.get(commandType);
    if (!handler) {
      throw new CommandExecutionError('NOT_FOUND', `未注册的领域命令 "${commandType}"。`);
    }

    const parsedCtx = CommandContextSchema.safeParse(rawContext);
    if (!parsedCtx.success) {
      throw new CommandExecutionError(
        'VALIDATION_ERROR',
        `命令上下文校验失败：${parsedCtx.error.issues[0]?.message ?? '格式非法'}`,
      );
    }
    const ctx = parsedCtx.data;

    const parsedInput = handler.definition.inputSchema.safeParse(rawInput);
    if (!parsedInput.success) {
      throw new CommandExecutionError(
        'VALIDATION_ERROR',
        `命令 "${commandType}" 入参校验失败：${parsedInput.error.issues[0]?.message ?? '格式非法'}`,
      );
    }

    // 1. B 类计费/高危命令守卫：缺少有效审批令牌或未注入校验器一律阻断
    if (handler.definition.safetyClass === 'billable_confirm') {
      const token = ctx.approvalToken;
      const valid =
        Boolean(token) &&
        Boolean(this.approvalVerifier) &&
        this.approvalVerifier!.verifyAndConsume(ctx.directorSessionId, token!, commandType);

      if (!valid) {
        return {
          receipt: {
            status: 'requires_approval',
            commandId: null,
            commandType,
            label: handler.definition.label,
            affectedEntities: [],
            canUndo: false,
          },
        };
      }
    }

    // 2. 脏草稿防冲与并发 revision 冲突降级协议（绝不静默覆盖用户手稿）
    if (handler.inspectConflictTarget) {
      const target = handler.inspectConflictTarget(parsedInput.data, ctx);
      if (target) {
        const hitDirtyDraft = ctx.dirtyEntityIds.includes(target.entityId);
        const hitRevisionConflict =
          ctx.expectedRevision !== undefined && ctx.expectedRevision !== target.currentRevision;

        if (hitDirtyDraft || hitRevisionConflict) {
          const diffId = createEntityId(ID_PREFIXES.proposedDiff);
          const now = new Date().toISOString();
          const rationale = hitDirtyDraft
            ? `检测到用户正在编辑未保存手稿，已自动降级为对比建议卡：${target.rationale}`
            : `检测到版本并发冲突（预期 rev=${ctx.expectedRevision}，当前 rev=${target.currentRevision}），已自动降级为对比建议卡：${target.rationale}`;
          this.db
            .insert(proposedDiffs)
            .values({
              id: diffId,
              projectId: ctx.projectId,
              directorSessionId: ctx.directorSessionId ?? null,
              entityType: target.entityType,
              entityId: target.entityId,
              baseRevision: target.currentRevision,
              beforePayloadJson: JSON.stringify(target.currentPayload),
              proposedPayloadJson: JSON.stringify(target.proposedPayload),
              rationale,
              status: 'pending',
              createdAt: now,
            })
            .run();

          const diffCard: ProposedDiffCard = {
            id: diffId,
            projectId: ctx.projectId,
            directorSessionId: ctx.directorSessionId ?? null,
            entityType: target.entityType,
            entityId: target.entityId,
            baseRevision: target.currentRevision,
            beforePayload: target.currentPayload,
            proposedPayload: target.proposedPayload,
            rationale,
            status: 'pending',
            createdAt: now,
          };

          if (ctx.directorSessionId) {
            this.sseHub.publish(
              {
                type: 'director.proposed_diff',
                sessionId: ctx.directorSessionId,
                diff: diffCard,
              },
              ctx.projectId,
            );
          }

          this.sseHub.publish(
            {
              type: 'entity.updated',
              projectId: ctx.projectId,
              entityType: 'proposed_diff',
              entityId: diffId,
              operation: 'created',
              patch: { targetEntityId: target.entityId, status: 'pending' },
            },
            ctx.projectId,
          );

          return {
            receipt: {
              status: 'proposed_diff',
              commandId: null,
              commandType,
              label: handler.definition.label,
              affectedEntities: [{ entityType: target.entityType, entityId: target.entityId }],
              proposedDiffId: diffId,
              canUndo: false,
            },
          };
        }
      }
    }

    // 3. 正式执行并记录操作级 Undo 快照
    const applyRes = await handler.execute(parsedInput.data, ctx);
    const canUndo = handler.definition.undoScope !== 'none' && typeof handler.undo === 'function';
    let commandId: string | null = null;

    if (handler.definition.safetyClass !== 'read_only') {
      commandId = createEntityId(ID_PREFIXES.command);
      this.db
        .insert(commandHistory)
        .values({
          id: commandId,
          projectId: ctx.projectId,
          episodeId: ctx.episodeId ?? null,
          actor: ctx.actor,
          directorSessionId: ctx.directorSessionId ?? null,
          commandType,
          undoScope: handler.definition.undoScope,
          label: handler.definition.label,
          beforeSnapshotJson: JSON.stringify(applyRes.beforeSnapshot),
          afterSnapshotJson: JSON.stringify(applyRes.afterSnapshot),
          isUndone: false,
          createdAt: new Date().toISOString(),
        })
        .run();

      this.sseHub.publish(
        {
          type: 'command.executed',
          commandId,
          projectId: ctx.projectId,
          commandType,
          label: handler.definition.label,
          canUndo,
        },
        ctx.projectId,
      );
    }

    for (const affected of applyRes.affectedEntities) {
      if (affected.entityType === 'take') continue;
      this.sseHub.publish(
        {
          type: 'entity.updated',
          projectId: ctx.projectId,
          entityType: affected.entityType,
          entityId: affected.entityId,
          operation: 'patched',
          revision: affected.newRevision,
          patch: applyRes.afterSnapshot,
        },
        ctx.projectId,
      );
    }

    return {
      receipt: {
        status: 'applied',
        commandId,
        commandType,
        label: handler.definition.label,
        affectedEntities: applyRes.affectedEntities,
        canUndo,
      },
      output: applyRes.output,
    };
  }

  /** 执行单步精确撤销 */
  async undo(commandId: string): Promise<{ commandId: string; label: string }> {
    const row = this.db.select().from(commandHistory).where(eq(commandHistory.id, commandId)).get();
    if (!row) {
      throw new CommandExecutionError('NOT_FOUND', `历史命令 "${commandId}" 不存在。`);
    }
    if (row.isUndone) {
      throw new CommandExecutionError('CONFLICT', `命令 "${row.label}" 已被撤销，无需重复操作。`);
    }
    const handler = this.handlers.get(row.commandType);
    if (!handler?.undo) {
      throw new CommandExecutionError('CONFLICT', `命令 "${row.label}" 不支持撤销回滚。`);
    }

    const before = JSON.parse(row.beforeSnapshotJson) as Record<string, unknown>;
    const after = JSON.parse(row.afterSnapshotJson) as Record<string, unknown>;
    await handler.undo(before, after);

    this.db
      .update(commandHistory)
      .set({ isUndone: true })
      .where(eq(commandHistory.id, commandId))
      .run();

    this.sseHub.publish(
      {
        type: 'command.undone',
        commandId: row.id,
        projectId: row.projectId,
        label: row.label,
      },
      row.projectId,
    );

    return { commandId: row.id, label: row.label };
  }

  /** 重做已撤销的命令 */
  async redo(commandId: string): Promise<{ commandId: string; label: string }> {
    const row = this.db.select().from(commandHistory).where(eq(commandHistory.id, commandId)).get();
    if (!row) {
      throw new CommandExecutionError('NOT_FOUND', `历史命令 "${commandId}" 不存在。`);
    }
    if (!row.isUndone) {
      throw new CommandExecutionError('CONFLICT', `命令 "${row.label}" 当前处于生效状态，无需重做。`);
    }
    const handler = this.handlers.get(row.commandType);
    if (!handler?.redo) {
      throw new CommandExecutionError('CONFLICT', `命令 "${row.label}" 不支持重做。`);
    }

    const before = JSON.parse(row.beforeSnapshotJson) as Record<string, unknown>;
    const after = JSON.parse(row.afterSnapshotJson) as Record<string, unknown>;
    await handler.redo(before, after);

    this.db
      .update(commandHistory)
      .set({ isUndone: false })
      .where(eq(commandHistory.id, commandId))
      .run();

    this.sseHub.publish(
      {
        type: 'command.redone',
        commandId: row.id,
        projectId: row.projectId,
        label: row.label,
      },
      row.projectId,
    );

    return { commandId: row.id, label: row.label };
  }

  listHistory(projectId: string, limit = 50) {
    return this.db
      .select()
      .from(commandHistory)
      .where(eq(commandHistory.projectId, projectId))
      .orderBy(desc(commandHistory.createdAt))
      .limit(limit)
      .all();
  }
}
