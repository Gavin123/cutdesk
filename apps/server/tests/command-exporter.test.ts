import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ApprovalTokenStore } from '../src/agent/safety-gate.js';
import { createCutDeskServer } from '../src/app.js';
import { projects, proposedDiffs } from '../src/db/schema/foundation.js';
import { CommandDispatcher } from '../src/engine/command-dispatcher.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-cmd-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('CommandDispatcher 统一命令内核与 UnifiedToolExporter 三端导出', () => {
  it('支持 A 类修改 Undo/Redo、命中脏草稿或 revision 冲突自动降级落库 proposed_diffs 零覆写', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      const now = new Date().toISOString();
      const projectId = 'prj_01CMDTEST1';
      server.db
        .insert(projects)
        .values({
          id: projectId,
          title: '原始剧名',
          aspectRatio: '16:9',
          visualStylePreset: '国风电影',
          storyBibleJson: '{}',
          isSample: false,
          revision: 1,
          createdAt: now,
          updatedAt: now,
        })
        .run();

      const publishedEvents: Array<{ type: string; rationale?: string }> = [];
      server.sseHub.subscribe((evt) => {
        if (evt.payload.type === 'director.proposed_diff') {
          publishedEvents.push({ type: evt.payload.type, rationale: evt.payload.diff.rationale });
        } else {
          publishedEvents.push({ type: evt.payload.type });
        }
      });

      // 1. 命中前端未保存手稿 dirtyEntityIds -> 绝不覆写原实体，自动降级为 proposed_diffs
      const dirtyRes = await server.commandDispatcher.dispatch(
        'project.update',
        { projectId, title: '导演建议的新剧名' },
        {
          actor: 'director',
          projectId,
          directorSessionId: 'dir_01SES001',
          dirtyEntityIds: [projectId],
        },
      );
      expect(dirtyRes.receipt.status).toBe('proposed_diff');
      expect(dirtyRes.receipt.proposedDiffId).toMatch(/^dif_/);
      expect(
        publishedEvents.some(
          (e) => e.type === 'director.proposed_diff' && e.rationale?.includes('未保存手稿'),
        ),
      ).toBe(true);

      const unchanged = server.db.select().from(projects).where(eq(projects.id, projectId)).get()!;
      expect(unchanged.title).toBe('原始剧名');
      const diffs = server.db.select().from(proposedDiffs).all();
      expect(diffs).toHaveLength(1);
      expect(diffs[0]?.status).toBe('pending');

      // 2. revision 并发失配同样自动降级为 proposed_diffs
      const revConflictRes = await server.commandDispatcher.dispatch(
        'project.update',
        { projectId, title: '旧版本修改' },
        {
          actor: 'director',
          projectId,
          expectedRevision: 0,
        },
      );
      expect(revConflictRes.receipt.status).toBe('proposed_diff');

      // 3. 无冲突正常执行 + 单步 Undo + Redo
      const applied = await server.commandDispatcher.dispatch(
        'project.update',
        { projectId, title: '定稿剧名' },
        { actor: 'user', projectId, expectedRevision: 1 },
      );
      expect(applied.receipt.status).toBe('applied');
      expect(applied.receipt.canUndo).toBe(true);
      expect(
        server.db.select().from(projects).where(eq(projects.id, projectId)).get()?.title,
      ).toBe('定稿剧名');

      await server.commandDispatcher.undo(applied.receipt.commandId!);
      expect(
        server.db.select().from(projects).where(eq(projects.id, projectId)).get()?.title,
      ).toBe('原始剧名');

      await server.commandDispatcher.redo(applied.receipt.commandId!);
      expect(
        server.db.select().from(projects).where(eq(projects.id, projectId)).get()?.title,
      ).toBe('定稿剧名');
      expect(publishedEvents.some((e) => e.type === 'command.redone')).toBe(true);
    } finally {
      server.close();
    }
  });

  it('B 类计费命令缺少审批令牌时拦截，且 1 份 Zod 定义自动导出 REST / Pi Tool / MCP Tool 三端契约', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      server.commandDispatcher.register({
        definition: {
          type: 'shot.batch_generate_video',
          toolName: 'batch_generate_video',
          label: '批量生成分镜视频',
          description: '按选定镜头批量提交视频生成任务（B 类计费操作）。',
          toolset: 'episode-storyboard',
          safetyClass: 'billable_confirm',
          executionMode: 'sequential',
          undoScope: 'none',
          inputSchema: z.object({
            shotIds: z.array(z.string().min(1)).min(1),
            durationSec: z.number().int().positive().default(6),
          }),
        },
        execute: () => ({
          beforeSnapshot: {},
          afterSnapshot: { queued: true },
          affectedEntities: [],
          output: { queued: true },
        }),
      });

      const blocked = await server.commandDispatcher.dispatch(
        'shot.batch_generate_video',
        { shotIds: ['sht_01A'] },
        { actor: 'director', projectId: 'prj_01CMDTEST2', directorSessionId: 'dir_01SES002' },
      );
      expect(blocked.receipt.status).toBe('requires_approval');

      const token = server.approvalStore.issueApprovalToken('dir_01SES002', 'shot.batch_generate_video');
      const approved = await server.commandDispatcher.dispatch(
        'shot.batch_generate_video',
        { shotIds: ['sht_01A'] },
        {
          actor: 'director',
          projectId: 'prj_01CMDTEST2',
          directorSessionId: 'dir_01SES002',
          approvalToken: token,
        },
      );
      expect(approved.receipt.status).toBe('applied');

      // 校验一次性令牌防重放
      const replayed = await server.commandDispatcher.dispatch(
        'shot.batch_generate_video',
        { shotIds: ['sht_01A'] },
        {
          actor: 'director',
          projectId: 'prj_01CMDTEST2',
          directorSessionId: 'dir_01SES002',
          approvalToken: token,
        },
      );
      expect(replayed.receipt.status).toBe('requires_approval');

      // 三端同源导出验证
      const restDefs = server.toolExporter.exportRestCommands();
      const piDefs = server.toolExporter.exportPiTools(['episode-storyboard']);
      const mcpDefs = server.toolExporter.exportMcpTools();

      expect(restDefs.some((d) => d.commandType === 'shot.batch_generate_video')).toBe(true);
      const batchTool = piDefs.find((d) => d.name === 'batch_generate_video');
      expect(batchTool).toBeDefined();
      expect(batchTool?.parameters['required']).toEqual(['shotIds']);
      expect(mcpDefs.some((d) => d.name === 'update_project')).toBe(true);
      expect(mcpDefs.some((d) => d.name === 'batch_generate_video')).toBe(true);

      // 验证批次限额自愈最多 1 轮封顶
      const healStore = new ApprovalTokenStore();
      const healToken = healStore.issueAutoHealGrant('batch_01', {
        enabled: true,
        maxRetryShots: 3,
        maxBudgetUsd: 1.5,
        maxRounds: 1,
      });
      expect(healStore.consumeAutoHealRound(healToken, 'batch_01', 2, 0.8).allowed).toBe(true);
      expect(healStore.consumeAutoHealRound(healToken, 'batch_01', 1, 0.2).allowed).toBe(false);

      // 未注入 approvalVerifier 的独立 CommandDispatcher 默认拒绝任意 B 类令牌
      const strictDispatcher = new CommandDispatcher(server.db, server.sseHub);
      strictDispatcher.register(server.commandDispatcher.getHandler('shot.batch_generate_video')!);
      const deniedWithoutVerifier = await strictDispatcher.dispatch(
        'shot.batch_generate_video',
        { shotIds: ['sht_01A'] },
        { actor: 'director', projectId: 'prj_01CMDTEST2', approvalToken: 'fake_any_token' },
      );
      expect(deniedWithoutVerifier.receipt.status).toBe('requires_approval');
    } finally {
      server.close();
    }
  });
});
