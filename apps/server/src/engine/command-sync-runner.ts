import type { Database as BetterSqlite3Database } from 'better-sqlite3';
import {
  CommandContextSchema,
  ID_PREFIXES,
  type CommandContext,
  type DomainCommandDefinition,
  type MutationReceipt,
} from '@cutdesk/shared';
import type { z } from 'zod';
import { createEntityId, type CutDeskDb } from '../db/client.js';
import { commandHistory } from '../db/schema/foundation.js';
import {
  CommandExecutionError,
  type CommandApplyResult,
} from './command-dispatcher.js';
import type { SseHub } from './sse-hub.js';

/** 仅服务端内部受控入口可调用的同步事务命令（绝不暴露给 listDefinitions / MCP / 通用 REST 命令路由） */
export interface InternalSyncCommandHandler<TInput extends z.ZodType = z.ZodType> {
  definition: DomainCommandDefinition<TInput>;
  /** 是否写入 command_history 撤销栈（默认 true；画布静默投影补建设为 false 避免污染用户 ⌘Z 栈） */
  recordHistory?: boolean;
  executeSync: (input: z.infer<TInput>, ctx: CommandContext) => CommandApplyResult;
  /** 可选自定义事务提交后的轻量 SSE 通知，避免大批量节点把整批快照广播到每个 patch */
  emitAfterCommit?: (result: CommandApplyResult, ctx: CommandContext, sseHub: SseHub) => void;
}

/** 在单个 SQLite 同步事务内原子执行内部同步命令并写入历史，提交成功后再广播事件 */
export function runInternalSyncCommand<TOutput = unknown>(params: {
  db: CutDeskDb;
  sseHub: SseHub;
  sqlite?: BetterSqlite3Database;
  handler: InternalSyncCommandHandler | undefined;
  commandType: string;
  rawInput: unknown;
  rawContext: unknown;
}): { receipt: MutationReceipt; output: TOutput } {
  const { db, sseHub, sqlite, handler, commandType, rawInput, rawContext } = params;
  if (!handler) {
    throw new CommandExecutionError('NOT_FOUND', `未注册的内部同步命令 "${commandType}"。`);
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

  let applyRes!: CommandApplyResult;
  let commandId: string | null = null;
  const shouldRecordHistory = handler.recordHistory !== false && handler.definition.safetyClass !== 'read_only';
  const runAtomic = () => {
    applyRes = handler.executeSync(parsedInput.data, ctx);
    if (shouldRecordHistory && applyRes.affectedEntities.length > 0) {
      commandId = createEntityId(ID_PREFIXES.command);
      db.insert(commandHistory)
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
    }
  };

  if (sqlite) sqlite.transaction(runAtomic)();
  else runAtomic();

  if (commandId) {
    sseHub.publish(
      {
        type: 'command.executed',
        commandId,
        projectId: ctx.projectId,
        commandType,
        label: handler.definition.label,
        canUndo: false,
      },
      ctx.projectId,
    );
  }
  if (applyRes.affectedEntities.length > 0) {
    if (handler.emitAfterCommit) {
      handler.emitAfterCommit(applyRes, ctx, sseHub);
    } else {
      for (const affected of applyRes.affectedEntities) {
        if (affected.entityType === 'take') continue;
        sseHub.publish(
          {
            type: 'entity.updated',
            projectId: ctx.projectId,
            entityType: affected.entityType,
            entityId: affected.entityId,
            operation: 'created',
          },
          ctx.projectId,
        );
      }
    }
  }

  return {
    receipt: {
      status: 'applied',
      commandId,
      commandType,
      label: handler.definition.label,
      affectedEntities: applyRes.affectedEntities,
      canUndo: false,
    },
    output: applyRes.output as TOutput,
  };
}
