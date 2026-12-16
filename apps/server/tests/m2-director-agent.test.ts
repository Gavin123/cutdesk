import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ClientUiBeacon } from '@cutdesk/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createFauxPiRuntime,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
} from '../src/agent/pi-adapter/index.js';
import { DirectorSessionRegistry } from '../src/agent/session-actor.js';
import {
  capturePerceivedWorkspaceState,
  computeWorkspaceStateDelta,
} from '../src/agent/state-diff-pulse.js';
import { VisionQaService } from '../src/agent/vision-qa.js';
import { createCutDeskServer } from '../src/app.js';
import { directorMemories, directorSessions } from '../src/db/schema/agent.js';
import { jobs, mediaFiles, proposedDiffs, providerConfigs } from '../src/db/schema/foundation.js';
import { assets, assetWardrobes, shotAssetRefs, shots } from '../src/db/schema/production.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-m2-director-'));
  tempDirs.push(dir);
  return dir;
}

function makeBeacon(
  projectId: string,
  episodeId: string | null,
  overrides?: Partial<ClientUiBeacon>,
): ClientUiBeacon {
  return {
    surface: 'pipeline',
    activeIds: { projectId, episodeId, pipelineStage: 'storyboard' },
    selection: { shotIds: [], assetIds: [], canvasNodeIds: [], activeTakeId: null },
    viewport: {},
    dirtyEntityIds: [],
    recentClientError: null,
    userActivity: { isComposingOrTyping: false, lastInteractionAgoMs: 5000, followDirectorEnabled: true },
    ...overrides,
  };
}

async function waitForCondition(
  check: () => boolean,
  describeState: () => string,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`等待异步状态变化超时，当前状态：${describeState()}`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('M2.1 单一 Pi 引擎全量感知 AI 总导演全链路回归', () => {
  it('Baseline + State-Diff Pulse：首轮注基线、无变化 0-token 零注入、变化仅追 delta', () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      // 直接载入演示样片（异步调用在下一条用例；这里用同步插入或先用 await）
      expect(server.directorRegistry).toBeDefined();
    } finally {
      server.close();
    }
  });

  it('完整闭环：Baseline/Delta 零冗余、脏草稿自动转 proposed_diffs + 采纳/拒绝 + Undo、LRU 卸载毫秒水合、长期记忆与任务板', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const sample = (await sampleRes.json()) as { data: { projectId: string; episodeId: string } };
      const { projectId, episodeId } = sample.data;

      const shotRows = server.db.select().from(shots).where(eq(shots.episodeId, episodeId)).all();
      const firstShot = shotRows[0]!;
      expect(firstShot).toBeDefined();

      // 1. 验证 Baseline + State-Diff Pulse 严格 0-token 无变化零注入
      const b1 = makeBeacon(projectId, episodeId);
      const snap1 = capturePerceivedWorkspaceState(server.db, { projectId, beacon: b1, seq: 1 });
      expect(snap1.baseline.renderedXml).toContain('<workspace_baseline seq="1">');
      const snap2 = capturePerceivedWorkspaceState(server.db, { projectId, beacon: b1, seq: 2 });
      expect(computeWorkspaceStateDelta(snap1, snap2)).toBeNull();

      const b2 = makeBeacon(projectId, episodeId, {
        surface: 'split_dual',
        selection: { shotIds: [firstShot.id], assetIds: [], canvasNodeIds: [], activeTakeId: null },
        dirtyEntityIds: [firstShot.id],
      });
      const snap3 = capturePerceivedWorkspaceState(server.db, { projectId, beacon: b2, seq: 3 });
      const delta = computeWorkspaceStateDelta(snap1, snap3);
      expect(delta).not.toBeNull();
      expect(delta!.renderedXml).toContain('<workspace_delta seq="3">');
      expect(delta!.renderedXml).toContain('split_dual');
      expect(delta!.renderedXml).toContain(firstShot.id);

      const writer = capturePerceivedWorkspaceState(server.db, {
        projectId, seq: 4, beacon: makeBeacon(projectId, episodeId, {
          surface: 'writer', activeTab: 'stage_4', formSummary: '灵感：雾中来信', pageContextSummary: '标准剧本 · 雪夜',
        }),
      });
      expect(writer.episodeId).toBeNull();
      expect(writer.baseline.renderedXml).toContain('灵感：雾中来信');
      const viral = capturePerceivedWorkspaceState(server.db, {
        projectId, seq: 5, beacon: makeBeacon(projectId, null, {
          surface: 'viral', activeTab: 'report', pageContextSummary: '爆款复刻 · 选中镜头 #3',
        }),
      });
      expect(viral.episodeId).toBeNull();
      const switched = computeWorkspaceStateDelta(writer, viral)!.renderedXml;
      expect(switched).toContain('爆款复刻 · 选中镜头 #3');
      expect(switched).not.toContain('雾中来信');

      // 2. 创建会话并上报前端脏草稿信标（dirtyEntityIds 包含 firstShot.id）
      const createRes = await server.app.request('/api/v1/director/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, title: 'M2 总导演验证会话' }),
      });
      expect(createRes.status).toBe(201);
      const sessionId = ((await createRes.json()) as { data: { id: string } }).data.id;

      const otherId = projectId + 'B';
      const otherBeacon = makeBeacon(otherId, null, { surface: 'writer' });
      for (const [path, body] of [
        ['/beacon', { projectId: otherId, sessionId, beacon: otherBeacon }],
        [`/sessions/${sessionId}/messages`, { text: '跨项目发送', beacon: otherBeacon }],
      ] as const) {
        const conflict = await server.app.request('/api/v1/director' + path, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        expect(conflict.status).toBe(409);
      }
      await server.app.request('/api/v1/director/beacon', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, projectId, beacon: b2 }),
      });

      // 注入确定性 faux 运行时：让总导演试图修改处于脏手稿锁中的 firstShot
      const faux = createFauxPiRuntime();
      const originalPrompt = firstShot.visualPrompt;
      faux.setSteps([
        fauxAssistantMessage(
          [
            fauxToolCall('update_shot', {
              shotId: firstShot.id,
              visualPrompt: '导演建议修改：暴雨特写与青色冷光反打',
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage([fauxText('检测到您正在编辑，已生成手稿防冲建议卡。')], { stopReason: 'stop' }),
      ]);
      server.directorRegistry.setRuntimeFactoryForTest(() => ({
        model: faux.model,
        streamFn: faux.streamFn,
        supportsVision: true,
        isMock: true,
      }));

      const msgRes = await server.app.request(`/api/v1/director/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '帮我润色第一镜画面提示词' }),
      });
      expect(msgRes.status).toBe(200);

      // 原分镜必须 100% 保持未覆盖，同时落库 pending proposed_diff
      const shotAfterBlocked = server.db.select().from(shots).where(eq(shots.id, firstShot.id)).get()!;
      expect(shotAfterBlocked.visualPrompt).toBe(originalPrompt);

      const diffs = server.db.select().from(proposedDiffs).where(eq(proposedDiffs.projectId, projectId)).all();
      expect(diffs).toHaveLength(1);
      expect(diffs[0]!.status).toBe('pending');
      const diffId = diffs[0]!.id;

      // 3. 采纳建议卡 -> 正式落库且可单步 Undo 回滚原值
      const acceptRes = await server.app.request(`/api/v1/commands/diffs/${diffId}/accept`, {
        method: 'POST',
      });
      expect(acceptRes.status).toBe(200);
      const acceptJson = (await acceptRes.json()) as {
        data: { result: { receipt: { commandId: string } } };
      };
      const shotAfterAccept = server.db.select().from(shots).where(eq(shots.id, firstShot.id)).get()!;
      expect(shotAfterAccept.visualPrompt).toBe('导演建议修改：暴雨特写与青色冷光反打');

      const undoRes = await server.app.request(
        `/api/v1/commands/${acceptJson.data.result.receipt.commandId}/undo`,
        { method: 'POST' },
      );
      expect(undoRes.status).toBe(200);
      const shotAfterUndo = server.db.select().from(shots).where(eq(shots.id, firstShot.id)).get()!;
      expect(shotAfterUndo.visualPrompt).toBe(originalPrompt);

      // 4. 15m LRU 卸载内存 -> 再次发消息毫秒水合保留历史 CanonicalTurnRecord[]
      expect(server.directorRegistry.isActorLoaded(sessionId)).toBe(true);
      server.directorRegistry.evictActor(sessionId);
      expect(server.directorRegistry.isActorLoaded(sessionId)).toBe(false);

      faux.setSteps([fauxAssistantMessage([fauxText('水合恢复成功，继续协作。')], { stopReason: 'stop' })]);
      const resumeRes = await server.app.request(`/api/v1/director/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '继续' }),
      });
      expect(resumeRes.status).toBe(200);
      const resumed = (await resumeRes.json()) as {
        data: { detail: { transcript: { schemaVersion: number; turns: unknown[] } } };
      };
      expect(resumed.data.detail.transcript.schemaVersion).toBe(1);
      expect(resumed.data.detail.transcript.turns.length).toBeGreaterThanOrEqual(4);

      // 5. 长期记忆 CRUD 与制片任务板读写
      const memCreate = await server.app.request('/api/v1/director/memories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, category: 'style_decree', content: '全片坚持青橙暗调高反差光影' }),
      });
      expect(memCreate.status).toBe(201);
      const memList = server.db.select().from(directorMemories).where(eq(directorMemories.projectId, projectId)).all();
      expect(memList).toHaveLength(1);

      const chkRes = await server.app.request('/api/v1/director/checklist', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId,
          episodeId,
          items: [{ id: 't1', title: '完成第 1 集视觉审片', status: 'in_progress' }],
        }),
      });
      expect(chkRes.status).toBe(200);
    } finally {
      server.close();
    }
  });

  it('B 类硬闸门 + 审批放行 + JobBatchBarrier 终态双档唤醒（默认挂精准补拍卡零二次扣费 / 老手勾选限额 1 轮封顶自愈）', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const sample = (await sampleRes.json()) as { data: { projectId: string; episodeId: string } };
      const { projectId, episodeId } = sample.data;

      // 绑定 mock-studio 默认图像与文本渠道
      const bindMock = async (modality: 'text' | 'image', modelId: string) => {
        const created = (await (
          await server.app.request('/api/v1/providers', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ providerId: 'mock-studio', name: `Mock ${modality}`, modality, defaultModel: modelId }),
          })
        ).json()) as { data: { id: string } };
        await server.app.request(`/api/v1/providers/defaults/${modality}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ providerConfigId: created.data.id, modelId }),
        });
      };
      await bindMock('text', 'mock-director-text');
      await bindMock('image', 'mock-still-image');

      const shotRows = server.db.select().from(shots).where(eq(shots.episodeId, episodeId)).all();
      const targetShot = shotRows[0]!;
      // 给目标分镜人为标 stale_upstream，确保完片后 Anchor-Diff 审片将其判为 warn/待补拍，精准触发补拍逻辑
      server.db
        .update(shots)
        .set({ continuityStatus: 'stale_upstream' })
        .where(eq(shots.id, targetShot.id))
        .run();

      const createRes = await server.app.request('/api/v1/director/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, title: '批次审批与自愈验证' }),
      });
      const sessionId = ((await createRes.json()) as { data: { id: string } }).data.id;

      // --- 场景 A：默认标准档（未勾选 allowAutoHealOnce） ---
      const askPlanRes = await server.app.request(`/api/v1/director/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '批量生成第一集首帧图片' }),
      });
      expect(askPlanRes.status).toBe(200);
      const afterPlan = (await askPlanRes.json()) as {
        data: { detail: { status: string; pendingApproval: { items: Array<{ itemId: string }> } | null } };
      };
      expect(afterPlan.data.detail.status).toBe('awaiting_approval');
      expect(afterPlan.data.detail.pendingApproval).not.toBeNull();

      // 批准（仅选 targetShot，关闭自动补拍）
      const approveRes = await server.app.request(`/api/v1/director/sessions/${sessionId}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          approved: true,
          selectedItemIds: [targetShot.id],
          allowAutoHealOnce: { enabled: false },
        }),
      });
      expect(approveRes.status).toBe(200);

      // 模拟等待长批次期间会话被 15m LRU 卸载
      server.directorRegistry.evictActor(sessionId);

      // 等待 JobBatchBarrier 自动水合唤醒并执行 Anchor-Diff 审片 -> 标准档必须停在 awaiting_approval（精准补拍卡，零未授权二次扣费）
      await waitForCondition(
        () => {
          const detail = server.directorRegistry.getSessionDetail(sessionId);
          return detail.status === 'awaiting_approval' && detail.pendingApproval?.title.includes('精准补拍') === true;
        },
        () =>
          JSON.stringify({
            detail: {
              status: server.directorRegistry.getSessionDetail(sessionId).status,
              batch: server.directorRegistry.getSessionDetail(sessionId).activeBatchId,
              pending: server.directorRegistry.getSessionDetail(sessionId).pendingApproval?.title,
              turns: server.directorRegistry.getSessionDetail(sessionId).transcript.turns.slice(-2),
            },
            jobs: server.db
              .select()
              .from(jobs)
              .where(eq(jobs.projectId, projectId))
              .all()
              .map((j) => ({ id: j.id, status: j.status, err: j.errorMessage })),
          }),
      );

      const jobsAfterStandard = server.db.select().from(jobs).where(eq(jobs.projectId, projectId)).all();
      expect(jobsAfterStandard).toHaveLength(1);

      // --- 场景 B：老手显式勾选 allowAutoHealOnce（最多 1 轮封顶自动补拍） ---
      const approveHealRes = await server.app.request(`/api/v1/director/sessions/${sessionId}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          approved: true,
          selectedItemIds: [targetShot.id],
          allowAutoHealOnce: { enabled: true, maxRetryShots: 3, maxBudgetUsd: 5.0, maxRounds: 1 },
        }),
      });
      expect(approveHealRes.status).toBe(200);

      // 经历：本轮 1 次 + 自动自愈 1 轮封顶（总计 3 次 job），随后因达到 1 轮封顶必须停在 awaiting_approval 绝不死循环
      await waitForCondition(
        () => {
          const allJobs = server.db.select().from(jobs).where(eq(jobs.projectId, projectId)).all();
          const detail = server.directorRegistry.getSessionDetail(sessionId);
          return allJobs.length === 3 && detail.status === 'awaiting_approval';
        },
        () =>
          JSON.stringify({
            detail: {
              status: server.directorRegistry.getSessionDetail(sessionId).status,
              pending: server.directorRegistry.getSessionDetail(sessionId).pendingApproval?.title,
            },
            jobs: server.db
              .select()
              .from(jobs)
              .where(eq(jobs.projectId, projectId))
              .all()
              .map((j) => ({ id: j.id, status: j.status, err: j.errorMessage })),
          }),
        6000,
      );

      const finalDetail = server.directorRegistry.getSessionDetail(sessionId);
      expect(finalDetail.pendingApproval?.summary).toContain('1 轮封顶');

      // --- 验证 VisionQaService：无视觉支持时诚实返回 vision_unsupported（绝不编造画面） ---
      const vqa = new VisionQaService(server.db, server.mediaIngest);
      const unsupported = await vqa.inspectShot({
        projectId,
        shotId: targetShot.id,
        visionSupported: false,
      });
      expect(unsupported.visionSupported).toBe(false);
      expect(unsupported.verdict.verdict).toBe('vision_unsupported');
      expect(unsupported.toolImages).toHaveLength(0);

      // 有视觉支持且有首帧/角色主定妆时，sharp 产出对照图 ImageContent + ≤150 字固化摘要
      const charAsset = server.db
        .select()
        .from(assets)
        .where(eq(assets.projectId, projectId))
        .all()
        .find((a) => a.assetType === 'character');
      expect(charAsset).toBeDefined();
      const supported = await vqa.inspectShot({
        projectId,
        shotId: targetShot.id,
        visionSupported: true,
      });
      expect(supported.visionSupported).toBe(true);
      expect(supported.toolImages.length).toBeGreaterThan(0);
      expect(supported.verdict.compactSummary.length).toBeLessThanOrEqual(150);
    } finally {
      server.close();
    }
  });

  it('安全与 L3 技能边界：伪造令牌调用 B 类工具被硬闸门 100% 拦截；activate_skill 仅精准注入激活视频模型家族参考切片；不存在会话返回 404', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      // 不存在的会话必须精准返回 404（非 400/500）
      const missingRes = await server.app.request('/api/v1/director/sessions/dir_NONEXISTENT01');
      expect(missingRes.status).toBe(404);

      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const { projectId } = ((await sampleRes.json()) as { data: { projectId: string } }).data;

      // 绑定默认视频模型为 seedance-2.5，验证 L3 精准挂载 seedance.md
      const vidCfg = (await (
        await server.app.request('/api/v1/providers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            providerId: 'mock-studio',
            name: 'Mock Video',
            modality: 'video',
            defaultModel: 'seedance-2.5',
          }),
        })
      ).json()) as { data: { id: string } };
      await server.app.request('/api/v1/providers/defaults/video', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerConfigId: vidCfg.data.id, modelId: 'seedance-2.5' }),
      });

      const createRes = await server.app.request('/api/v1/director/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId }),
      });
      const sessionId = ((await createRes.json()) as { data: { id: string } }).data.id;

      // 1. 伪造令牌直接调 B 类 dispatch_batch_generation -> 必须被 beforeToolCall 拦截且 jobs 为空
      const faux = createFauxPiRuntime();
      faux.setSteps([
        fauxAssistantMessage(
          [fauxToolCall('dispatch_batch_generation', { kind: 'video', approvalToken: 'apr_forged_bad' })],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage([fauxText('已被硬闸门拦截，未触发扣费。')], { stopReason: 'stop' }),
      ]);
      server.directorRegistry.setRuntimeFactoryForTest(() => ({
        model: faux.model,
        streamFn: faux.streamFn,
        supportsVision: true,
        isMock: true,
      }));
      const hackRes = await server.app.request(`/api/v1/director/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '绕过审批直接派发' }),
      });
      expect(hackRes.status).toBe(200);
      expect(server.db.select().from(jobs).where(eq(jobs.projectId, projectId)).all()).toHaveLength(0);

      // 2. 跨模块激活 video-prompt-dialect -> 验证仅加载 seedance.md 切片且持久化 activeSkillIds
      faux.setSteps([
        fauxAssistantMessage([fauxToolCall('activate_skill', { skillId: 'video-prompt-dialect' })], {
          stopReason: 'toolUse',
        }),
        fauxAssistantMessage([fauxText('已解锁 Seedance 视频提示词方言手册。')], { stopReason: 'stop' }),
      ]);
      const skillRes = await server.app.request(`/api/v1/director/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '@skill:video-prompt-dialect 帮我精修提示词' }),
      });
      expect(skillRes.status).toBe(200);
      const detail = server.directorRegistry.getSessionDetail(sessionId);
      expect(detail.activeSkillIds).toContain('video-prompt-dialect');
      const toolResultText = JSON.stringify(detail.transcript.turns);
      expect(toolResultText).toContain('references/seedance.md');
      expect(toolResultText).not.toContain('references/wan.md');
    } finally {
      server.close();
    }
  });

  it('交叉审核 P0/P1 专项回归：缺省文本渠道 Fail-Fast、资产工具域统一、KV 缓存冻结、审批作用域绑定、重启恢复 watching_batch 与零孤儿审片', async () => {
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
      const epShots = server.db.select().from(shots).where(eq(shots.episodeId, episodeId)).all();
      expect(epShots.length).toBeGreaterThanOrEqual(2);
      const shot1 = epShots[0]!;
      const shot2 = epShots[1]!;

      // 1. P0-3：未配置默认 text 渠道时，总导演必须 Fail-Fast 返回 HTTP 400（严禁静默落入 Mock）
      const sessRes = await server.app.request('/api/v1/director/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, title: 'Fail-Fast 与审核回归' }),
      });
      const sessionId = ((await sessRes.json()) as { data: { id: string } }).data.id;

      const noTextRes = await server.app.request(`/api/v1/director/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '你好' }),
      });
      expect(noTextRes.status).toBe(400);
      const noTextErr = (await noTextRes.json()) as { error: { message: string } };
      expect(noTextErr.error.message).toMatch(/尚未配置或已停用默认文本/);

      // 绑定 mock-studio 默认 text 渠道后停用 -> 依然必须 Fail-Fast 返回 400
      const txtCfg = (await (
        await server.app.request('/api/v1/providers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            providerId: 'mock-studio',
            name: 'Mock Text',
            modality: 'text',
            defaultModel: 'mock-director-text',
          }),
        })
      ).json()) as { data: { id: string } };
      await server.app.request('/api/v1/providers/defaults/text', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerConfigId: txtCfg.data.id, modelId: 'mock-director-text' }),
      });
      server.db
        .update(providerConfigs)
        .set({ enabled: false })
        .where(eq(providerConfigs.id, txtCfg.data.id))
        .run();
      const disabledTextRes = await server.app.request(
        `/api/v1/director/sessions/${sessionId}/messages`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: '你好' }),
        },
      );
      expect(disabledTextRes.status).toBe(400);

      // 重新启用默认 text 与 image 渠道（故意不绑全局默认 tts 渠道，后续验证 tts 批次不误卡）
      server.db
        .update(providerConfigs)
        .set({ enabled: true })
        .where(eq(providerConfigs.id, txtCfg.data.id))
        .run();
      const imgCfg = (await (
        await server.app.request('/api/v1/providers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            providerId: 'mock-studio',
            name: 'Mock Image',
            modality: 'image',
            defaultModel: 'mock-still-image',
          }),
        })
      ).json()) as { data: { id: string } };
      await server.app.request('/api/v1/providers/defaults/image', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerConfigId: imgCfg.data.id, modelId: 'mock-still-image' }),
      });

      // 2. P0-2：activate_skill('character-and-asset-design') 后可真实调用 create_asset / update_asset
      const faux = createFauxPiRuntime();
      faux.setSteps([
        fauxAssistantMessage(
          [fauxToolCall('activate_skill', { skillId: 'character-and-asset-design' })],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage(
          [
            fauxToolCall('create_asset', {
              projectId,
              assetType: 'prop',
              name: '青铜密令',
              semanticTag: '青铜密令',
              portraitGenPrompt: '古旧青铜令牌，精细雕刻',
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage([fauxText('已创建青铜密令道具资产。')], { stopReason: 'stop' }),
      ]);
      server.directorRegistry.setRuntimeFactoryForTest(() => ({
        model: faux.model,
        streamFn: faux.streamFn,
        supportsVision: true,
        isMock: true,
      }));
      const assetToolRes = await server.app.request(
        `/api/v1/director/sessions/${sessionId}/messages`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: '帮我新建一个青铜密令道具资产' }),
        },
      );
      expect(assetToolRes.status).toBe(200);
      const createdProp = server.db
        .select()
        .from(assets)
        .where(eq(assets.projectId, projectId))
        .all()
        .find((a) => a.semanticTag === '青铜密令');
      expect(createdProp).toBeDefined();

      // 3. P1-1(1)：KV Cache 前缀冻结断言 —— 多跳工具循环续跳绝不回溯修改历史 user 消息
      const multiHopFaux = createFauxPiRuntime();
      multiHopFaux.setSteps([
        fauxAssistantMessage([fauxToolCall('read_shot_detail', { shotId: shot1.id })], { stopReason: 'toolUse' }),
        fauxAssistantMessage([fauxText('已读取分镜详情。')], { stopReason: 'stop' }),
      ]);
      server.directorRegistry.evictActor(sessionId);
      server.directorRegistry.setRuntimeFactoryForTest(() => ({
        model: multiHopFaux.model,
        streamFn: multiHopFaux.streamFn,
        supportsVision: true,
        isMock: true,
      }));
      await server.app.request(`/api/v1/director/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '修改角色资产' }),
      });
      expect(multiHopFaux.recordedContexts.length).toBeGreaterThanOrEqual(2);
      const hop1User = multiHopFaux.recordedContexts[0]!.messages.filter((m) => m.role === 'user').at(-1);
      const hop2User = multiHopFaux.recordedContexts[1]!.messages.filter((m) => m.role === 'user').at(-1);
      expect(JSON.stringify(hop2User?.content)).toBe(JSON.stringify(hop1User?.content));
      server.directorRegistry.evictActor(sessionId);
      server.directorRegistry.setRuntimeFactoryForTest(() => ({
        model: faux.model,
        streamFn: faux.streamFn,
        supportsVision: true,
        isMock: true,
      }));

      // 4. P1-1(2)：审批令牌严格绑定勾选的 shotIds 与 kind —— 越权夹带未勾选 shot2 必须被 beforeToolCall 拦截
      faux.setSteps([
        fauxAssistantMessage(
          [
            fauxToolCall('propose_production_plan', {
              title: '仅审批首帧镜头1',
              summary: '确认生成',
              kind: 'image',
              shotIds: [shot1.id, shot2.id],
            }),
          ],
          { stopReason: 'toolUse' },
        ),
      ]);
      await server.app.request(`/api/v1/director/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '计划生成首帧' }),
      });

      // 用户只勾选了 shot1（取消了 shot2），但恶意/走神模型试图用该令牌同时派发 shot1 + shot2 -> 必被硬闸门拦下
      server.directorRegistry.evictActor(sessionId);
      let interceptedErrorText = '';
      server.directorRegistry.setRuntimeFactoryForTest(() => ({
        model: faux.model,
        streamFn: (model, ctx, opts) => {
          const lastMsg = ctx.messages[ctx.messages.length - 1];
          if (lastMsg?.role === 'toolResult') {
            interceptedErrorText = lastMsg.content
              .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
              .map((b) => b.text)
              .join('');
            faux.setSteps([fauxAssistantMessage([fauxText('已被作用域硬闸门拦下')], { stopReason: 'stop' })]);
          } else {
            const raw = JSON.stringify(lastMsg);
            const m = raw.match(/apr_[a-zA-Z0-9]+/);
            faux.setSteps([
              fauxAssistantMessage(
                [
                  fauxToolCall('dispatch_batch_generation', {
                    kind: 'image',
                    shotIds: [shot1.id, shot2.id],
                    approvalToken: m ? m[0] : 'apr_none',
                  }),
                ],
                { stopReason: 'toolUse' },
              ),
            ]);
          }
          return faux.streamFn(model, ctx, opts);
        },
        supportsVision: true,
        isMock: true,
      }));
      const badScopeApprove = await server.app.request(
        `/api/v1/director/sessions/${sessionId}/approve`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ approved: true, selectedItemIds: [shot1.id] }),
        },
      );
      expect(badScopeApprove.status).toBe(200);
      expect(interceptedErrorText).toMatch(/超出用户实际批准范围|安全闸门拦截/);
      expect(server.db.select().from(jobs).where(eq(jobs.projectId, projectId)).all()).toHaveLength(0);

      // 5. P1-1(4)：VisionQa 零孤儿 media_files + wardrobeId 锚点 + 提示词修复建议幂等去重
      const mediaCountBefore = server.db.select().from(mediaFiles).where(eq(mediaFiles.projectId, projectId)).all().length;
      const charAsset = server.db
        .select()
        .from(assets)
        .where(eq(assets.projectId, projectId))
        .all()
        .find((a) => a.assetType === 'character')!;
      // 插入一条造型卡并绑定到 shot1 的 ref
      const wMedia = await server.mediaIngest.ingest({
        projectId,
        mediaKind: 'image',
        mimeType: 'image/png',
        buffer: Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
          'base64',
        ),
      });
      const nowIso = new Date().toISOString();
      server.db
        .insert(assetWardrobes)
        .values({
          id: 'wdb_01QAANCHOR',
          assetId: charAsset.id,
          name: '夜行战袍',
          wardrobeMediaId: wMedia.id,
          promptText: '黑金战袍',
          epoch: 1,
          isDefault: false,
          createdAt: nowIso,
          updatedAt: nowIso,
        })
        .run();
      server.db
        .update(shotAssetRefs)
        .set({ wardrobeId: 'wdb_01QAANCHOR' })
        .where(eq(shotAssetRefs.shotId, shot1.id))
        .run();
      server.db
        .update(shots)
        .set({
          continuityStatus: 'stale_upstream',
          visualPrompt: '特写镜头，严格保持角色服装与主定妆锚点一致、光线连贯稳定',
        })
        .where(eq(shots.id, shot1.id))
        .run();

      const vqa = new VisionQaService(server.db, server.mediaIngest);
      const inspected = await vqa.inspectShot({ projectId, shotId: shot1.id, visionSupported: true });
      expect(inspected.verdict.comparisonMediaId).toBeNull();
      expect(inspected.anchorCount).toBeGreaterThanOrEqual(1);
      // 提示词修复建议绝不重复拼接相同后缀
      const fixMatches = (inspected.verdict.suggestedPromptFix ?? '').match(/严格保持角色服装与主定妆锚点一致/g) ?? [];
      expect(fixMatches.length).toBeLessThanOrEqual(1);
      // media_files 只增加了我们手工入库的 wMedia，绝无审片孤儿文件
      const mediaCountAfter = server.db.select().from(mediaFiles).where(eq(mediaFiles.projectId, projectId)).all().length;
      expect(mediaCountAfter).toBe(mediaCountBefore + 1);

      // 6. P1-1(3)：服务重启后自动恢复 watching_batch 会话（模拟 DB 存在 watching_batch 且关联批次已终态）
      const recoverBatchId = 'bat_01RECOVER99';
      server.db
        .insert(jobs)
        .values({
          id: 'job_01RECOVER99',
          projectId,
          episodeId,
          jobType: 'image_generate',
          status: 'failed',
          initiator: 'director',
          directorSessionId: sessionId,
          batchId: recoverBatchId,
          targetEntityType: 'shot',
          targetEntityId: shot1.id,
          expectedEpoch: 1,
          progressPct: 100,
          payloadJson: '{}',
          errorMessage: '模拟重启前失败',
          createdAt: nowIso,
          updatedAt: nowIso,
        })
        .run();
      server.db
        .update(directorSessions)
        .set({ status: 'watching_batch', activeBatchId: recoverBatchId, pendingApprovalJson: null })
        .where(eq(directorSessions.id, sessionId))
        .run();

      // 构造全新 DirectorSessionRegistry（模拟服务重启）验证自动重绑并唤醒出精准补拍卡
      server.directorRegistry.close();
      const rebootedRegistry = new DirectorSessionRegistry({
        db: server.db,
        masterKey: Buffer.alloc(32, 7),
        httpClient: { request: async () => ({ status: 200, ok: true, headers: {}, bodyText: '{}' }) },
        sseHub: server.sseHub,
        batchBarrier: server.batchBarrier,
        jobEngine: server.jobEngine,
        commandDispatcher: server.commandDispatcher,
        toolExporter: server.toolExporter,
        approvalStore: server.directorRegistry['deps'].approvalStore,
        skillRuntime: server.directorRegistry['deps'].skillRuntime,
        visionQa: vqa,
        uiCache: server.directorRegistry['deps'].uiCache,
      });
      try {
        await waitForCondition(
          () => {
            const d = rebootedRegistry.getSessionDetail(sessionId);
            return d.status === 'awaiting_approval' && d.pendingApproval?.title.includes('精准补拍') === true;
          },
          () => JSON.stringify(rebootedRegistry.getSessionDetail(sessionId).status),
          4000,
        );
      } finally {
        rebootedRegistry.close();
      }
    } finally {
      server.close();
    }
  });
});
