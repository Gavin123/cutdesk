import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CanonicalTurnRecord } from '@cutdesk/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createFauxPiRuntime,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  migrateLegacyEnvelopeToJsonl,
  projectSessionFileToCanonical,
  repairSessionJsonlOnStartup,
} from '../src/agent/pi-adapter/index.js';
import { ApprovalTokenStore } from '../src/agent/safety-gate.js';
import { DirectorSessionRegistry } from '../src/agent/session-actor.js';
import { INTERRUPTED_USER_TEXT } from '../src/agent/session-actor-ops.js';
import { SkillRuntime } from '../src/agent/skill-runtime.js';
import { SessionUiStateCache } from '../src/agent/state-diff-pulse.js';
import { VisionQaService } from '../src/agent/vision-qa.js';
import { createCutDeskServer } from '../src/app.js';
import { directorSessions } from '../src/db/schema/agent.js';
import { jobs } from '../src/db/schema/foundation.js';
import { shots } from '../src/db/schema/production.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-m2-hardening-'));
  tempDirs.push(dir);
  return dir;
}

async function waitForCondition(
  check: () => boolean,
  describeState: () => string,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`等待异步条件超时：${describeState()}`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('M2 总导演会话管理层加固回归（协议配对、重启恢复、互斥锁、KV Cache 冻结与 Fork）', () => {
  it('1. Pi JSONL 协议配对修复：悬空 tool_call 自动补插错误回执、保留 checkpoint 角色与连续 turnIndex', () => {
    const dir = createTempDir();
    const now = '2026-01-01T00:00:00.000Z';
    const brokenTurns: CanonicalTurnRecord[] = [
      {
        turnId: 'trn_chk',
        turnIndex: 0,
        role: 'checkpoint',
        parts: [
          {
            kind: 'text',
            text: '[会话阶段检查点摘要]\n<session_checkpoint compacted_from_tokens="80000" context_window="128000">\n总结\n</session_checkpoint>',
          },
        ],
        createdAt: now,
      },
      {
        turnId: 'trn_u1',
        turnIndex: 1,
        role: 'user',
        parts: [{ kind: 'text', text: '帮我查一下镜头 1 和镜头 2' }],
        createdAt: now,
      },
      // 并行发起两个 tool_call，但只有 tc_1 有回执，tc_2 悬空缺失
      {
        turnId: 'trn_a1',
        turnIndex: 2,
        role: 'assistant',
        parts: [
          { kind: 'tool_call', toolCallId: 'tc_1', toolName: 'read_shot_detail', args: { shotId: 'sht_1' } },
          { kind: 'tool_call', toolCallId: 'tc_2', toolName: 'read_shot_detail', args: { shotId: 'sht_2' } },
        ],
        createdAt: now,
      },
      {
        turnId: 'trn_r1',
        turnIndex: 3,
        role: 'tool_result',
        parts: [
          {
            kind: 'tool_result',
            toolCallId: 'tc_1',
            toolName: 'read_shot_detail',
            isError: false,
            text: '镜头1详情',
            mediaFileIds: [],
          },
        ],
        createdAt: now,
      },
    ];

    const migrated = migrateLegacyEnvelopeToJsonl({
      cwd: dir,
      sessionDir: path.join(dir, 'sessions'),
      sessionId: 'dir_01REPAIR',
      envelope: { schemaVersion: 1, turns: brokenTurns },
    });
    const repairRes = repairSessionJsonlOnStartup(migrated.sessionFileAbs);
    expect(repairRes.repaired).toBe(true);

    const projected = projectSessionFileToCanonical(migrated.sessionFileAbs);
    expect(projected.envelope.turns[0]!.role).toBe('checkpoint');
    const resultTurns = projected.envelope.turns.filter((t) => t.role === 'tool_result');
    expect(resultTurns).toHaveLength(2);
    const tc2Part = resultTurns[1]!.parts[0];
    expect(tc2Part?.kind).toBe('tool_result');
    if (tc2Part?.kind === 'tool_result') {
      expect(tc2Part.toolCallId).toBe('tc_2');
      expect(tc2Part.isError).toBe(true);
      expect(tc2Part.text).toContain('系统恢复');
    }
    expect(projected.envelope.turns.map((t) => t.turnIndex)).toEqual(
      projected.envelope.turns.map((_, idx) => idx),
    );
  });

  it('2. 崩溃重启恢复：running 会话同步修复归位 idle，watching_batch 进行中批次在重启完片后自动唤醒挂标准档确认卡', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const { projectId, episodeId } = (
        (await sampleRes.json()) as { data: { projectId: string; episodeId: string } }
      ).data;
      const firstShot = server.db.select().from(shots).where(eq(shots.episodeId, episodeId)).all()[0]!;
      const now = new Date().toISOString();

      // 预置崩溃残留会话 A：status = 'running' 且尾部停在未闭合 user + 悬空 tool_call
      const runningSessId = 'dir_01CRASHRUN';
      server.db
        .insert(directorSessions)
        .values({
          id: runningSessId,
          projectId,
          title: '崩溃前运行中会话',
          status: 'running',
          unlockedToolsetsJson: '[]',
          activeSkillIdsJson: '[]',
          transcriptJson: JSON.stringify({
            schemaVersion: 1,
            turns: [
              {
                turnId: 'trn_0',
                turnIndex: 0,
                role: 'user',
                parts: [{ kind: 'text', text: '崩溃时刚发出的指令' }],
                createdAt: now,
              },
            ],
          }),
          createdAt: now,
          updatedAt: now,
        })
        .run();

      // 预置重启前正在盯批的会话 B：status = 'watching_batch'，且对应 batch 尚在 running 中
      const watchingSessId = 'dir_01CRASHWATCH';
      const activeBatchId = 'bat_01INFLIGHT';
      server.db
        .insert(jobs)
        .values({
          id: 'job_01INFLIGHT',
          projectId,
          episodeId,
          jobType: 'image_generate',
          status: 'running',
          initiator: 'director',
          directorSessionId: watchingSessId,
          batchId: activeBatchId,
          targetEntityType: 'shot',
          targetEntityId: firstShot.id,
          expectedEpoch: 1,
          progressPct: 30,
          payloadJson: '{}',
          createdAt: now,
          updatedAt: now,
        })
        .run();
      server.db
        .insert(directorSessions)
        .values({
          id: watchingSessId,
          projectId,
          title: '崩溃前盯批会话',
          status: 'watching_batch',
          activeBatchId,
          unlockedToolsetsJson: '[]',
          activeSkillIdsJson: '[]',
          transcriptJson: JSON.stringify({ schemaVersion: 1, turns: [] }),
          createdAt: now,
          updatedAt: now,
        })
        .run();

      // 模拟进程重启：构造新的 DirectorSessionRegistry
      server.directorRegistry.close();
      const rebooted = new DirectorSessionRegistry({
        db: server.db,
        masterKey: Buffer.alloc(32, 9),
        httpClient: { request: async () => ({ status: 200, ok: true, headers: {}, bodyText: '{}' }) },
        sseHub: server.sseHub,
        batchBarrier: server.batchBarrier,
        jobEngine: server.jobEngine,
        commandDispatcher: server.commandDispatcher,
        toolExporter: server.toolExporter,
        approvalStore: new ApprovalTokenStore(),
        skillRuntime: new SkillRuntime(dataDir),
        visionQa: new VisionQaService(server.db, server.mediaIngest),
        uiCache: new SessionUiStateCache(),
      });

      try {
        // 1) running 会话必须已同步归位 idle 且末尾悬空 user 已闭合
        const recoveredA = rebooted.getSessionDetail(runningSessId);
        expect(recoveredA.status).toBe('idle');
        expect(recoveredA.transcript.turns).toHaveLength(2);
        expect(recoveredA.transcript.turns[1]!.role).toBe('assistant');
        expect(recoveredA.transcript.turns[1]!.parts[0]).toEqual({
          kind: 'text',
          text: INTERRUPTED_USER_TEXT,
        });

        // 2) watching_batch 会话仍在监听，随后模拟该批次任务失败完片触发 JobBatchBarrier
        expect(rebooted.getSessionDetail(watchingSessId).status).toBe('watching_batch');
        server.db
          .update(jobs)
          .set({ status: 'failed', errorMessage: '重启后续跑失败', progressPct: 100 })
          .where(eq(jobs.id, 'job_01INFLIGHT'))
          .run();
        server.batchBarrier.notifyJobTerminal(activeBatchId);

        await waitForCondition(
          () => {
            const d = rebooted.getSessionDetail(watchingSessId);
            return d.status === 'awaiting_approval' && d.pendingApproval?.title.includes('精准补拍') === true;
          },
          () => JSON.stringify(rebooted.getSessionDetail(watchingSessId)),
        );
        // 重启后严禁自动二次扣费，jobs 仍只有最初 1 条
        expect(server.db.select().from(jobs).where(eq(jobs.projectId, projectId)).all()).toHaveLength(1);
      } finally {
        rebooted.close();
      }
    } finally {
      server.close();
    }
  });

  it('3. 单会话并发互斥 + 拒绝审批写入 assistant 取消确认并驱逐旧内存缓存 + waitForTurn:false 穿透 steer 与快速删除', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const { projectId } = ((await sampleRes.json()) as { data: { projectId: string } }).data;

      // 绑定 mock-studio 文本与图像渠道
      const bindMock = async (modality: 'text' | 'image', modelId: string) => {
        const res = (await (
          await server.app.request('/api/v1/providers', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ providerId: 'mock-studio', name: `M ${modality}`, modality, defaultModel: modelId }),
          })
        ).json()) as { data: { id: string } };
        await server.app.request(`/api/v1/providers/defaults/${modality}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ providerConfigId: res.data.id, modelId }),
        });
      };
      await bindMock('text', 'mock-director-text');
      await bindMock('image', 'mock-still-image');

      const sessRes = await server.app.request('/api/v1/director/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, title: '并发互斥与拒绝入史测试' }),
      });
      const sessionId = ((await sessRes.json()) as { data: { id: string } }).data.id;

      // 生成待审批卡
      await server.app.request(`/api/v1/director/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '批量生成第一集首帧图片' }),
      });

      // 场景 A：并发双击拒绝审批 -> 仅 1 次成功、另 1 次冲突 409，且拒绝写入 assistant 取消确认帧并驱逐内存缓存
      const [rej1, rej2] = await Promise.all([
        server.app.request(`/api/v1/director/sessions/${sessionId}/approve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ approved: false }),
        }),
        server.app.request(`/api/v1/director/sessions/${sessionId}/approve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ approved: false }),
        }),
      ]);
      const statuses = [rej1.status, rej2.status].sort();
      expect(statuses).toEqual([200, 409]);

      // 内存缓存已被驱逐，且持久化历史末尾为 assistant 取消确认（保持 tool_result -> assistant -> user 交替）
      expect(server.directorRegistry.isActorLoaded(sessionId)).toBe(false);
      const afterReject = server.directorRegistry.getSessionDetail(sessionId);
      expect(afterReject.status).toBe('idle');
      const lastTurn = afterReject.transcript.turns[afterReject.transcript.turns.length - 1]!;
      expect(lastTurn.role).toBe('assistant');
      expect(JSON.stringify(lastTurn.parts)).toContain('用户已取消本次批量生成计划');

      // 下一轮继续对话不会丢失刚才的拒绝记录
      const nextMsg = await server.app.request(`/api/v1/director/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '好的，先只帮我检查节奏' }),
      });
      expect(nextMsg.status).toBe(200);
      const afterNext = server.directorRegistry.getSessionDetail(sessionId);
      expect(JSON.stringify(afterNext.transcript.turns)).toContain('用户已取消本次批量生成计划');

      // 场景 B：waitForTurn: false 后立刻穿透 steer，再调用 DELETE 锁外中止 + 锁内安全删库不卡死
      const slowFaux = createFauxPiRuntime();
      server.directorRegistry.evictActor(sessionId);
      server.directorRegistry.setRuntimeFactoryForTest(() => ({
        model: slowFaux.model,
        streamFn: (model, ctx, opts) => {
          slowFaux.setSteps([fauxAssistantMessage([fauxText('慢速回复完成')], { stopReason: 'stop' })]);
          return slowFaux.streamFn(model, ctx, opts);
        },
        supportsVision: true,
        isMock: true,
      }));
      const detachedRes = await server.app.request(`/api/v1/director/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '后台发起长推理', waitForTurn: false }),
      });
      expect(detachedRes.status).toBe(200);

      const delRes = await server.app.request(`/api/v1/director/sessions/${sessionId}`, {
        method: 'DELETE',
      });
      expect(delRes.status).toBe(200);
      const afterDel = await server.app.request(`/api/v1/director/sessions/${sessionId}`);
      expect(afterDel.status).toBe(404);
    } finally {
      server.close();
    }
  });

  it('4. KV Cache 前缀冻结端到端单测：同一 Turn 内工具修改分镜后，第 2 跳传给 streamFn 的历史 user 消息与第 1 跳字节级完全一致', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const { projectId, episodeId } = (
        (await sampleRes.json()) as { data: { projectId: string; episodeId: string } }
      ).data;
      const targetShot = server.db.select().from(shots).where(eq(shots.episodeId, episodeId)).all()[0]!;

      const sessRes = await server.app.request('/api/v1/director/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, title: 'KV Cache 字节冻结验证' }),
      });
      const sessionId = ((await sessRes.json()) as { data: { id: string } }).data.id;

      // 捕获同一 Turn 两跳传给底层 LLM streamFn 的历史 user 消息原文
      const capturedUserPayloads: string[] = [];
      const faux = createFauxPiRuntime();
      faux.setSteps([
        fauxAssistantMessage(
          [
            fauxToolCall('update_shot', {
              shotId: targetShot.id,
              visualPrompt: '已修改分镜触发工作区状态变化',
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage([fauxText('已完成修改且未破坏历史前缀缓存。')], { stopReason: 'stop' }),
      ]);

      server.directorRegistry.setRuntimeFactoryForTest(() => ({
        model: faux.model,
        streamFn: (model, ctx, opts) => {
          const userMsg = ctx.messages.find((m) => m.role === 'user');
          capturedUserPayloads.push(JSON.stringify(userMsg?.content ?? null));
          return faux.streamFn(model, ctx, opts);
        },
        supportsVision: true,
        isMock: true,
      }));

      const msgRes = await server.app.request(`/api/v1/director/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '帮我修改第 1 镜画面提示词' }),
      });
      expect(msgRes.status).toBe(200);
      expect(capturedUserPayloads).toHaveLength(2);
      // 核心不变量：第 2 跳收到的历史 user 消息必须与第 1 跳字节级 100% 一致（绝无回头追加 <workspace_delta>）
      expect(capturedUserPayloads[1]).toBe(capturedUserPayloads[0]);
      expect(capturedUserPayloads[0]).toContain('<workspace_baseline');
      expect(capturedUserPayloads[1]).not.toContain('<workspace_delta');
    } finally {
      server.close();
    }
  });

  it('5. Fork 分支新会话：截断在 tool_call 中间自动闭合配对、重置 checkpointSummary、源会话零污染、越界返回 400', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const { projectId } = ((await sampleRes.json()) as { data: { projectId: string } }).data;
      const now = new Date().toISOString();

      const sourceId = 'dir_01FORKSRC';
      const sourceTurns: CanonicalTurnRecord[] = [
        {
          turnId: 'trn_0',
          turnIndex: 0,
          role: 'user',
          parts: [{ kind: 'text', text: '方向 A：暗黑写实风格' }],
          createdAt: now,
        },
        {
          turnId: 'trn_1',
          turnIndex: 1,
          role: 'assistant',
          parts: [
            { kind: 'tool_call', toolCallId: 'tc_fork_1', toolName: 'read_shot_detail', args: {} },
          ],
          createdAt: now,
        },
        {
          turnId: 'trn_2',
          turnIndex: 2,
          role: 'tool_result',
          parts: [
            {
              kind: 'tool_result',
              toolCallId: 'tc_fork_1',
              toolName: 'read_shot_detail',
              isError: false,
              text: '读取完成',
              mediaFileIds: [],
            },
          ],
          createdAt: now,
        },
        {
          turnId: 'trn_3',
          turnIndex: 3,
          role: 'assistant',
          parts: [{ kind: 'text', text: '已完成方向 A 调整' }],
          createdAt: now,
        },
      ];

      server.db
        .insert(directorSessions)
        .values({
          id: sourceId,
          projectId,
          title: '主线导演会话',
          status: 'idle',
          unlockedToolsetsJson: '["core-orchestrator","episode-assets"]',
          activeSkillIdsJson: '["video-prompt-dialect"]',
          checkpointSummary: '仅适用于后期轮次的旧检查点摘要',
          transcriptJson: JSON.stringify({ schemaVersion: 1, turns: sourceTurns }),
          createdAt: now,
          updatedAt: now,
        })
        .run();

      // 故意从 turnIndex=1（assistant tool_call，未含 tool_result）处分支
      const forkRes = await server.app.request(`/api/v1/director/sessions/${sourceId}/fork`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fromTurnIndex: 1, title: '赛博霓虹实验分支' }),
      });
      expect(forkRes.status).toBe(201);
      const forked = (
        (await forkRes.json()) as {
          data: {
            id: string;
            title: string;
            status: string;
            checkpointSummary: string | null;
            activeSkillIds: string[];
            transcript: { turns: CanonicalTurnRecord[] };
          };
        }
      ).data;

      expect(forked.id).not.toBe(sourceId);
      expect(forked.title).toBe('赛博霓虹实验分支');
      expect(forked.status).toBe('idle');
      expect(forked.activeSkillIds).toContain('video-prompt-dialect');
      // 截断范围不含 checkpoint 轮次，绝不可把未来摘要污染回早期分支
      expect(forked.checkpointSummary).toBeNull();
      // 截断处悬空 tool_call 已被自动补插中止回执闭合，turnIndex 严格连续 0,1,2
      expect(forked.transcript.turns).toHaveLength(3);
      expect(forked.transcript.turns[2]!.role).toBe('tool_result');
      expect(forked.transcript.turns.map((t) => t.turnIndex)).toEqual([0, 1, 2]);

      // 源会话保持 100% 原始完整不受影响
      const sourceAfter = server.directorRegistry.getSessionDetail(sourceId);
      expect(sourceAfter.transcript.turns).toHaveLength(4);
      expect(sourceAfter.checkpointSummary).toBe('仅适用于后期轮次的旧检查点摘要');

      // 越界 fromTurnIndex 必须返回 400
      const badFork = await server.app.request(`/api/v1/director/sessions/${sourceId}/fork`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fromTurnIndex: 99 }),
      });
      expect(badFork.status).toBe(400);
    } finally {
      server.close();
    }
  });

  it('7. 15 分钟 LRU 淘汰 / 服务重启水合零失忆：重载后即使 UI 无变化仍强制补齐最新 <workspace_baseline>，后续无变化回归 0 token noop', async () => {
    const dataDir = createTempDir();
    const faux = createFauxPiRuntime();
    faux.setSteps([
      fauxAssistantMessage([fauxText('第 1 轮已感知项目基线')], { stopReason: 'stop' }),
      fauxAssistantMessage([fauxText('重载水合后依然看见完整基线')], { stopReason: 'stop' }),
      fauxAssistantMessage([fauxText('第 3 轮无变化走 0 token noop')], { stopReason: 'stop' }),
    ]);

    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const { projectId } = ((await sampleRes.json()) as { data: { projectId: string } }).data;
      server.directorRegistry.setRuntimeFactoryForTest(() => ({
        model: faux.model,
        streamFn: faux.streamFn,
        supportsVision: true,
        isMock: true,
      }));

      const session = server.directorRegistry.createSession({ scope: 'project', projectId, title: '重载零失忆会话' });

      // 第 1 轮：首次对话注入完整 <workspace_baseline>
      await server.directorRegistry.sendMessage(session.id, '帮我看看当前项目概况');
      const turn1UserTexts = faux.recordedContexts[0]!.messages
        .filter((m) => m.role === 'user')
        .map((m) => (typeof m.content === 'string' ? m.content : m.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n')))
        .join('\n');
      expect(turn1UserTexts).toContain('<workspace_baseline ');

      // 模拟 15 分钟 LRU 淘汰 / 服务重启：彻底驱逐内存 Actor，但 SQLite last_perceived_state_json 仍保留旧快照
      server.directorRegistry.evictActor(session.id);

      // 第 2 轮：UI 零变化条件下续聊，重载后内存中无 baseline，必须强制重建注入 <workspace_baseline>
      await server.directorRegistry.sendMessage(session.id, '继续刚才的节奏分析');
      const turn2UserTexts = faux.recordedContexts[1]!.messages
        .filter((m) => m.role === 'user')
        .map((m) => (typeof m.content === 'string' ? m.content : m.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n')))
        .join('\n');
      expect(turn2UserTexts).toContain('<workspace_baseline ');

      // 第 3 轮：当前内存会话内已存在第 2 轮的 baseline 且界面无变化 -> 最新一条 user 消息零冗余注入（0 token noop）
      await server.directorRegistry.sendMessage(session.id, '再确认一下第一场气氛');
      const turn3Users = faux.recordedContexts[2]!.messages.filter((m) => m.role === 'user');
      const latestTurn3User = turn3Users[turn3Users.length - 1]!;
      const latestTurn3Text = typeof latestTurn3User.content === 'string'
        ? latestTurn3User.content
        : latestTurn3User.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
      expect(latestTurn3Text).not.toContain('<workspace_baseline ');
      expect(latestTurn3Text).not.toContain('<workspace_delta ');
    } finally {
      server.close();
    }
  });

  it('8. [回归#2] 压缩后按可见轮次创建分支（0=摘要 / 1=新问题 / 2=新回答、两次压缩、追加新消息、并行工具截断与重载续聊上下文零污染）', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    const extractTurnTexts = (turns: CanonicalTurnRecord[]): string[] =>
      turns.map((t) =>
        t.parts
          .map((p) => (p.kind === 'text' ? p.text : p.kind === 'tool_result' ? `${p.toolName}:${p.text}` : p.kind))
          .join(' '),
      );

    const readTextFromMsgContent = (content: unknown): string => {
      if (typeof content === 'string') return content;
      if (!Array.isArray(content)) return '';
      return content
        .filter((b): b is { type: string; text?: string } => Boolean(b && typeof b === 'object' && 'type' in b))
        .filter((b) => b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text!)
        .join('\n');
    };

    try {
      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const { projectId } = ((await sampleRes.json()) as { data: { projectId: string } }).data;

      const faux = createFauxPiRuntime();
      server.directorRegistry.setRuntimeFactoryForTest(() => ({
        model: faux.model,
        streamFn: faux.streamFn,
        supportsVision: true,
        isMock: false,
      }));

      const src = server.directorRegistry.createSession({ scope: 'project', projectId, title: '压缩分支源会话' });

      // 写入两轮问答：旧轮次(OLD_Q1/OLD_A1) + 保留轮次(NEW_Q2/NEW_A2)
      faux.setSteps([
        fauxAssistantMessage([fauxText('旧回答_OLD_A1_不应复活')], { stopReason: 'stop' }),
        fauxAssistantMessage([fauxText('新回答_NEW_A2_保留内容')], { stopReason: 'stop' }),
      ]);
      await server.directorRegistry.sendMessage(src.id, '旧问题_OLD_Q1_不应复活');
      await server.directorRegistry.sendMessage(src.id, '新问题_NEW_Q2_保留内容');

      // 触发真实 Pi 原生压缩（保留第 2 轮，压缩第 1 轮，compaction 条目追加在 JSONL 尾部）
      const activeSlot = (server.directorRegistry as unknown as {
        actors: Map<string, { engine: { compact: () => Promise<{ summary: string }> } }>;
      }).actors.get(src.id)!;
      faux.setSteps([fauxAssistantMessage([fauxText('阶段摘要_COMPACT_V1')], { stopReason: 'stop' })]);
      await activeSlot.engine.compact();

      // 源会话可见轮次应精确为 [0: checkpoint, 1: NEW_Q2, 2: NEW_A2]
      const srcAfterCompact = server.directorRegistry.getSessionDetail(src.id);
      expect(srcAfterCompact.transcript.turns.map((t) => t.role)).toEqual(['checkpoint', 'user', 'assistant']);

      // 验收表 0 · 摘要：仅含摘要，不含新问题/新回答/旧消息
      const fork0 = await server.directorRegistry.forkSession(src.id, 0, '分支0_仅摘要');
      expect(fork0.transcript.turns.map((t) => t.role)).toEqual(['checkpoint']);
      expect(fork0.checkpointSummary).toBeTruthy();
      expect(fork0.turnCount).toBe(1);
      expect(JSON.stringify(fork0.transcript)).not.toContain('OLD_Q1');
      expect(JSON.stringify(fork0.transcript)).not.toContain('NEW_Q2');

      // 验收表 1 · 新问题：含摘要 + 新问题，不含旧消息与新回答
      const fork1 = await server.directorRegistry.forkSession(src.id, 1, '分支1_摘要与新问题');
      expect(fork1.transcript.turns.map((t) => t.role)).toEqual(['checkpoint', 'user']);
      expect(fork1.turnCount).toBe(2);
      const fork1Texts = extractTurnTexts(fork1.transcript.turns).join('\n');
      expect(fork1Texts).toContain('阶段摘要_COMPACT_V1');
      expect(fork1Texts).toContain('NEW_Q2');
      expect(fork1Texts).not.toContain('OLD_Q1');
      expect(fork1Texts).not.toContain('OLD_A1');
      expect(fork1Texts).not.toContain('NEW_A2');

      // 验收表 2 · 新回答：含摘要 + 新问题 + 新回答，不含旧消息
      const fork2 = await server.directorRegistry.forkSession(src.id, 2, '分支2_摘要与完整保留轮');
      expect(fork2.transcript.turns.map((t) => t.role)).toEqual(['checkpoint', 'user', 'assistant']);
      expect(fork2.turnCount).toBe(3);
      const fork2Texts = extractTurnTexts(fork2.transcript.turns).join('\n');
      expect(fork2Texts).toContain('阶段摘要_COMPACT_V1');
      expect(fork2Texts).toContain('NEW_Q2');
      expect(fork2Texts).toContain('NEW_A2');
      expect(fork2Texts).not.toContain('OLD_Q1');
      expect(fork2Texts).not.toContain('OLD_A1');

      // 验证分支 0 和分支 2 重载后续聊：模型真实收到的上下文中旧消息 0 出现，摘要仅出现 1 次且不伪装成普通用户发言
      for (const targetFork of [fork0, fork2]) {
        const ctxIdxBefore = faux.recordedContexts.length;
        faux.setSteps([fauxAssistantMessage([fauxText('分支续聊回答_OK')], { stopReason: 'stop' })]);
        await server.directorRegistry.sendMessage(targetFork.id, '分支续聊追问_FOLLOWUP');
        const sentCtx = faux.recordedContexts[ctxIdxBefore]!;
        const allSentText = sentCtx.messages.map((m) => readTextFromMsgContent(m.content)).join('\n');
        expect(allSentText).not.toContain('OLD_Q1');
        expect(allSentText).not.toContain('OLD_A1');
        const summaryHits = allSentText.match(/阶段摘要_COMPACT_V1/g) ?? [];
        expect(summaryHits).toHaveLength(1);
        // 摘要由 Pi 原生 compactionSummary 承载，绝不可把展示前缀 [会话阶段检查点摘要] 伪装为用户发言
        expect(allSentText).not.toContain('[会话阶段检查点摘要]');
      }

      // 压缩后追加新消息（含并行工具调用）+ 第二次压缩 + 并行工具调用中途截断
      faux.setSteps([
        fauxAssistantMessage(
          [
            fauxToolCall('read_episode_shots', {}),
            fauxToolCall('read_project_assets', {}),
          ],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage([fauxText('并行读取后回复_POST_COMPACT_A3')], { stopReason: 'stop' }),
      ]);
      await server.directorRegistry.sendMessage(src.id, '压缩后新问题_POST_Q3');

      // 截断在并行工具调用第 1 个 tool_result 处（第 2 个 toolCall 尚未返回结果 -> 必须自动补齐闭合配对）
      const srcBeforeSecondCompact = server.directorRegistry.getSessionDetail(src.id);
      const firstParallelToolResultIdx = srcBeforeSecondCompact.transcript.turns.findIndex((t) => t.role === 'tool_result');
      expect(firstParallelToolResultIdx).toBeGreaterThan(2);
      const forkMidParallel = await server.directorRegistry.forkSession(src.id, firstParallelToolResultIdx, '并行中途截断分支');
      const parallelToolResults = forkMidParallel.transcript.turns
        .flatMap((t) => t.parts)
        .filter((p) => p.kind === 'tool_result');
      expect(parallelToolResults).toHaveLength(2);
      expect(parallelToolResults.some((r) => r.isError && r.text.includes('分支截断'))).toBe(true);
      expect(JSON.stringify(forkMidParallel.transcript)).not.toContain('OLD_Q1');

      // 连续第二次压缩后再创建分支：摘要仅出现 1 次（最新 V2），旧消息与旧摘要 V1 正文不再重复进入模型上下文
      faux.setSteps([fauxAssistantMessage([fauxText('二次压缩摘要_COMPACT_V2')], { stopReason: 'stop' })]);
      await activeSlot.engine.compact();
      const srcAfterSecond = server.directorRegistry.getSessionDetail(src.id);
      expect(srcAfterSecond.transcript.turns[0]?.role).toBe('checkpoint');

      const forkAfterDouble = await server.directorRegistry.forkSession(src.id, srcAfterSecond.transcript.turns.length - 1, '二次压缩分支');
      const doubleCheckpoints = forkAfterDouble.transcript.turns.filter((t) => t.role === 'checkpoint');
      expect(doubleCheckpoints).toHaveLength(1);
      expect(JSON.stringify(doubleCheckpoints[0])).toContain('二次压缩摘要_COMPACT_V2');
      expect(JSON.stringify(forkAfterDouble.transcript)).not.toContain('OLD_Q1');

      const ctxIdxDouble = faux.recordedContexts.length;
      faux.setSteps([fauxAssistantMessage([fauxText('二次压缩分支续聊完成')], { stopReason: 'stop' })]);
      await server.directorRegistry.sendMessage(forkAfterDouble.id, '继续推进第二幕');
      const doubleSentText = faux.recordedContexts[ctxIdxDouble]!.messages
        .map((m) => readTextFromMsgContent(m.content))
        .join('\n');
      expect(doubleSentText).not.toContain('OLD_Q1');
      expect((doubleSentText.match(/二次压缩摘要_COMPACT_V2/g) ?? [])).toHaveLength(1);

      // 源会话 100% 完好，可继续正常对话
      faux.setSteps([fauxAssistantMessage([fauxText('源会话依然正常续聊')], { stopReason: 'stop' })]);
      const srcContinue = await server.directorRegistry.sendMessage(src.id, '源会话最后一句');
      expect(JSON.stringify(srcContinue.detail.transcript.turns)).toContain('源会话依然正常续聊');
    } finally {
      server.close();
    }
  });
});
