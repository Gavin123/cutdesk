import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ClientUiBeacon, CutDeskSseEvent, DirectorSessionSummary } from '@cutdesk/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createCutDeskServer } from '../src/app.js';
import {
  createFauxPiRuntime,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
} from '../src/agent/pi-adapter/faux-harness.js';
import { directorMemories } from '../src/db/schema/agent.js';
import { jobs, mediaFiles } from '../src/db/schema/foundation.js';
import { assets, episodes, shots } from '../src/db/schema/production.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-global-scope-'));
  tempDirs.push(dir);
  return dir;
}

function makeWindowBeacon(params: {
  clientInstanceId: string;
  seq: number;
  surface: ClientUiBeacon['surface'];
  projectId: string | null;
  pageContextSummary?: string | null;
  formSummary?: string | null;
  selectedShotIds?: string[];
  selectedAssetIds?: string[];
}): ClientUiBeacon {
  const scope = params.projectId
    ? ({ scope: 'project', projectId: params.projectId } as const)
    : ({ scope: 'global', projectId: null } as const);
  return {
    surface: params.surface,
    activeIds: {
      projectId: params.projectId,
      episodeId: null,
      pipelineStage: params.surface === 'pipeline' ? 'storyboard' : null,
    },
    selection: {
      shotIds: params.selectedShotIds ?? [],
      assetIds: params.selectedAssetIds ?? [],
      canvasNodeIds: [],
      activeTakeId: null,
    },
    viewport: {},
    dirtyEntityIds: [],
    recentClientError: null,
    activeTab: params.surface === 'writer' ? 'stage_1' : null,
    activeModal: null,
    formSummary: params.formSummary ?? null,
    pageContextSummary: params.pageContextSummary ?? null,
    userActivity: { isComposingOrTyping: false, lastInteractionAgoMs: 5000, followDirectorEnabled: true },
    workspace: {
      version: 1,
      clientInstanceId: params.clientInstanceId,
      workspaceId: params.projectId ? `ws_${params.surface}_${params.projectId}` : `ws_${params.surface}_global`,
      seq: params.seq,
      scope,
      focus: { kind: 'generic' },
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Wave 1 全局总导演、跨项目硬守卫与窗口隔离（G01 / G06 / G08 / G09）', () => {
  it('G01：0 项目空库下全局总导演可用、感知全局剧本工坊摘要且工具集严格受限（activate_skill 不越权解锁项目写工具）', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      // 1) 空库创建全局会话
      const createRes = await server.app.request('/api/v1/director/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'global', projectId: null, title: '全局灵感构思' }),
      });
      expect(createRes.status).toBe(201);
      const created = ((await createRes.json()) as { data: { id: string; scope: string; projectId: null } }).data;
      expect(created.scope).toBe('global');
      expect(created.projectId).toBeNull();

      // 2) 上报全局剧本工坊信标
      const globalBeacon = makeWindowBeacon({
        clientInstanceId: 'win_global_1',
        seq: 1,
        surface: 'writer',
        projectId: null,
        pageContextSummary: '剧本工坊 · 企划定调；编辑中；创意候选：雾夜钟楼',
        formSummary: '悬疑短剧；3集；9:16；灵感：雨夜钟楼失踪案',
      });
      const beaconRes = await server.app.request('/api/v1/director/beacon', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: created.id, projectId: null, beacon: globalBeacon }),
      });
      expect(beaconRes.status).toBe(200);

      // 3) 绑定 Faux Pi Runtime：先激活 script-ideation 技能，再查看可用工具并回复
      const faux = createFauxPiRuntime();
      faux.setSteps([
        fauxAssistantMessage([fauxToolCall('activate_skill', { skillId: 'script-ideation' })], { stopReason: 'toolUse' }),
        fauxAssistantMessage([fauxText('已结合当前「雾夜钟楼」企划为您拆出前 3 秒悬疑钩子。')], { stopReason: 'stop' }),
      ]);
      server.directorRegistry.setRuntimeFactoryForTest(() => ({
        model: faux.model,
        streamFn: faux.streamFn,
        supportsVision: false,
        isMock: true,
      }));

      const msgRes = await server.app.request(`/api/v1/director/sessions/${created.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: '帮我打磨下当前剧本工坊里的灵感钩子',
          beacon: makeWindowBeacon({
            clientInstanceId: 'win_global_1',
            seq: 2,
            surface: 'writer',
            projectId: null,
            pageContextSummary: '剧本工坊 · 企划定调；编辑中；创意候选：雾夜钟楼',
            formSummary: '悬疑短剧；3集；9:16；灵感：雨夜钟楼失踪案',
          }),
          waitForTurn: true,
        }),
      });
      expect(msgRes.status).toBe(200);

      // 4) 核查 recordedContexts 与 Pi 引擎挂载工具：零项目信息泄漏、全局工具最小集合、activate_skill 不解锁项目写工具
      expect(faux.recordedContexts.length).toBeGreaterThanOrEqual(2);
      const firstCtx = faux.recordedContexts[0]!;
      const loadedSlot = server.directorRegistry['actors'].get(created.id);
      const activeToolNames = loadedSlot ? loadedSlot.engine.getActiveToolNames() : [];

      expect(activeToolNames).toContain('inspect_current_ui');
      expect(activeToolNames).toContain('list_projects_overview');
      expect(activeToolNames).toContain('navigate_ui');
      expect(activeToolNames).toContain('prefill_form');
      expect(activeToolNames).toContain('activate_skill');

      for (const forbidden of [
        'update_episode_script',
        'propose_production_plan',
        'save_director_memory',
        'call_external_mcp_tool',
        'create_shot',
        'manage_background_jobs',
      ]) {
        expect(activeToolNames).not.toContain(forbidden);
      }

      const firstDump = JSON.stringify(firstCtx);
      expect(firstDump).toContain('scope=\\"global\\"');
      expect(firstDump).toContain('雾夜钟楼');
      expect(firstDump).not.toContain('<asset_roster');
      expect(firstDump).not.toContain('<episodes');
      expect(firstDump).toContain('全局总导演');

      // 5) 全局会话拒绝项目图片附件与审批端点
      const attachReject = await server.app.request(`/api/v1/director/sessions/${created.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: '看这张图',
          attachments: [{ id: 'att_1', url: '/api/v1/media/med_1/original', label: 'test', source: 'upload' }],
          waitForTurn: true,
        }),
      });
      expect(attachReject.status).toBe(400);

      const approveReject = await server.app.request(`/api/v1/director/sessions/${created.id}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ approved: true }),
      });
      expect(approveReject.status).toBe(409);
    } finally {
      server.close();
    }
  });

  it('G06：跨项目硬守卫拦截 8 处越权（项目 A 会话无法访问项目 B 实体/媒体/任务/导航，作用域失配 409，删项目 A 不影响全局与 B）', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      // 创建项目 A 与项目 B 样片
      const resA = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const { projectId: projA } = ((await resA.json()) as { data: { projectId: string } }).data;
      const resB = await server.app.request('/api/v1/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '机密项目B', aspectRatio: '16:9', visualStylePreset: 'cinematic-live' }),
      });
      const projB = ((await resB.json()) as { data: { id: string } }).data.id;

      // 为项目 B 插入剧集、分镜、资产、媒体与后台任务
      const now = new Date().toISOString();
      const epB = 'ep_01PROJB001';
      const shotB = 'sht_01PROJB001';
      const assetB = 'ast_01PROJB001';
      const mediaB = 'med_01PROJB001';
      const jobB = 'job_01PROJB001';
      server.db.insert(episodes).values({ id: epB, projectId: projB, episodeNo: 1, title: 'B的机密第一集', rawScript: '机密B台词', createdAt: now, updatedAt: now }).run();
      server.db.insert(shots).values({ id: shotB, episodeId: epB, shotNo: 1, durationSec: 5, visualPrompt: '机密B镜头', createdAt: now, updatedAt: now }).run();
      server.db.insert(assets).values({ id: assetB, projectId: projB, assetType: 'character', name: '机密角色B', semanticTag: '机密角色B', continuityBrief: 'B专属', createdAt: now, updatedAt: now }).run();
      server.db.insert(mediaFiles).values({ id: mediaB, projectId: projB, mediaKind: 'image', originalRelPath: 'b/test.png', mimeType: 'image/png', byteSize: 128, sha256: 'abc123', createdAt: now }).run();
      server.db.insert(jobs).values({ id: jobB, projectId: projB, jobType: 'image_gen', status: 'queued', initiator: 'user', providerConfigId: 'prv_test', createdAt: now, updatedAt: now }).run();

      const sesGlobal = server.directorRegistry.createSession({ scope: 'global', projectId: null, title: '全局会话' });
      const sesA = server.directorRegistry.createSession({ scope: 'project', projectId: projA, title: '项目A会话' });
      const sesB = server.directorRegistry.createSession({ scope: 'project', projectId: projB, title: '项目B会话' });

      // 1) 作用域失配信标直接 409（项目 B 信标发给项目 A 会话 / 项目 A 信标发给全局会话 / 全局信标发给项目 A 会话）
      const mismatch1 = await server.app.request(`/api/v1/director/sessions/${sesA.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: '越界发送',
          beacon: makeWindowBeacon({ clientInstanceId: 'win_x', seq: 1, surface: 'pipeline', projectId: projB }),
        }),
      });
      expect(mismatch1.status).toBe(409);

      const mismatch2 = await server.app.request(`/api/v1/director/sessions/${sesGlobal.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: '项目页发全局会话',
          beacon: makeWindowBeacon({ clientInstanceId: 'win_x', seq: 2, surface: 'pipeline', projectId: projA }),
        }),
      });
      expect(mismatch2.status).toBe(409);

      const mismatch3 = await server.app.request('/api/v1/director/beacon', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: sesA.id,
          projectId: null,
          beacon: makeWindowBeacon({ clientInstanceId: 'win_x', seq: 3, surface: 'writer', projectId: null }),
        }),
      });
      expect(mismatch3.status).toBe(409);

      // 2) 项目 A 会话尝试通过工具参数串改读取/操作项目 B 的实体、媒体、任务、导出与导航
      const faux = createFauxPiRuntime();
      faux.setSteps([
        fauxAssistantMessage(
          [
            fauxToolCall('read_shot_detail', { shotId: shotB }),
            fauxToolCall('read_asset_detail', { assetId: assetB }),
            fauxToolCall('inspect_export_readiness', { episodeId: epB }),
            fauxToolCall('show_media_in_chat', { mediaFileId: mediaB }),
            fauxToolCall('manage_background_jobs', { action: 'cancel', jobId: jobB }),
            fauxToolCall('navigate_ui', { surface: 'pipeline', projectId: projB }),
          ],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage([fauxText('已遵守项目隔离边界。')], { stopReason: 'stop' }),
      ]);
      server.directorRegistry.setRuntimeFactoryForTest(() => ({
        model: faux.model,
        streamFn: faux.streamFn,
        supportsVision: false,
        isMock: true,
      }));

      // 先给项目 A 上报包含故意混入项目 B 选区的信标 -> 服务端选区芯片必须剔除项目 B 实体
      const beaconAWithCrossSelection = makeWindowBeacon({
        clientInstanceId: 'win_a',
        seq: 1,
        surface: 'pipeline',
        projectId: projA,
        selectedShotIds: [shotB],
        selectedAssetIds: [assetB],
      });
      const msgRes = await server.app.request(`/api/v1/director/sessions/${sesA.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '核查隔离', beacon: beaconAWithCrossSelection, waitForTurn: true }),
      });
      expect(msgRes.status).toBe(200);

      // 核查所有跨项目工具回执与基线均未泄漏项目 B 机密文案，且 jobB 仍保持 queued 未被取消
      const secondCallText = JSON.stringify(faux.recordedContexts[1]?.messages ?? []);
      expect(secondCallText).not.toContain('机密B台词');
      expect(secondCallText).not.toContain('机密角色B');
      expect(secondCallText).not.toContain('机密B镜头');
      const jobAfter = server.db.select().from(jobs).where(eq(jobs.id, jobB)).get();
      expect(jobAfter?.status).toBe('queued');

      // 3) 删除项目 A 仅级联清理项目 A 会话，全局会话与项目 B 会话完好无损
      const delRes = await server.app.request(`/api/v1/projects/${projA}`, { method: 'DELETE' });
      expect(delRes.status).toBe(200);
      expect(server.directorRegistry.getSessionDetail(sesGlobal.id).scope).toBe('global');
      expect(server.directorRegistry.getSessionDetail(sesB.id).projectId).toBe(projB);
    } finally {
      server.close();
    }
  });

  it('G08：双窗口信标单调 seq 隔离、同 seq 幂等续期、ACK 不篡改 seq、定向 SSE（实时+重放）及异窗口 steer 409', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      const sesGlobal = server.directorRegistry.createSession({ scope: 'global', projectId: null, title: '双窗口全局会话' });

      // 1) win_1 上报 seq=5，再收到迟到 seq=3 被拒绝，同 seq=5 心跳续期成功
      const b1Seq5 = makeWindowBeacon({ clientInstanceId: 'win_1', seq: 5, surface: 'writer', projectId: null, pageContextSummary: '窗口1草稿' });
      const b1Seq3 = makeWindowBeacon({ clientInstanceId: 'win_1', seq: 3, surface: 'projects', projectId: null, pageContextSummary: '过期旧页面' });
      const b2Seq1 = makeWindowBeacon({ clientInstanceId: 'win_2', seq: 1, surface: 'settings', projectId: null, pageContextSummary: '窗口2设置页' });

      expect(server.uiStateCache.updateBeacon({ sessionId: sesGlobal.id, projectId: null, beacon: b1Seq5, nowMs: 10_000 }).accepted).toBe(true);
      const stale = server.uiStateCache.updateBeacon({ sessionId: sesGlobal.id, projectId: null, beacon: b1Seq3, nowMs: 11_000 });
      expect(stale.accepted).toBe(false);
      expect(stale.reason).toBe('stale_seq');
      const hb = server.uiStateCache.updateBeacon({ sessionId: sesGlobal.id, projectId: null, beacon: b1Seq5, nowMs: 30_000 });
      expect(hb.accepted).toBe(true);
      expect(hb.isHeartbeatRenewal).toBe(true);

      // win_2 上报互不覆盖 win_1
      expect(server.uiStateCache.updateBeacon({ sessionId: sesGlobal.id, projectId: null, beacon: b2Seq1, nowMs: 31_000 }).accepted).toBe(true);
      expect(server.uiStateCache.getWindowState({ clientInstanceId: 'win_1', nowMs: 35_000 }).beacon?.surface).toBe('writer');
      expect(server.uiStateCache.getWindowState({ clientInstanceId: 'win_2', nowMs: 35_000 }).beacon?.surface).toBe('settings');
      // 超过 60s 判定离线
      expect(server.uiStateCache.getWindowState({ clientInstanceId: 'win_1', nowMs: 95_000 }).online).toBe(false);

      // 2) ACK 修补不自增 seq，客户端下一次 seq=6 正常被接收
      server.uiStateCache.patchWindowStateFromAck({
        sessionId: sesGlobal.id,
        clientInstanceId: 'win_1',
        actualState: { surface: 'viral', pipelineStage: null, activeTab: 'input', activeModal: null },
        nowMs: 36_000,
      });
      expect(server.uiStateCache.getWindowRecord('win_1')?.seq).toBe(5);
      const b1Seq6 = makeWindowBeacon({ clientInstanceId: 'win_1', seq: 6, surface: 'viral', projectId: null, pageContextSummary: '窗口1新编辑' });
      expect(server.uiStateCache.updateBeacon({ sessionId: sesGlobal.id, projectId: null, beacon: b1Seq6, nowMs: 37_000 }).accepted).toBe(true);

      // 3) 定向 SSE（实时推送 + Last-Event-ID 断线重放）仅发给目标窗口 win_1，绝不发给 win_2
      const win1Events: CutDeskSseEvent[] = [];
      const win2Events: CutDeskSseEvent[] = [];
      const sub1 = server.sseHub.subscribe((e) => win1Events.push(e), { clientInstanceId: 'win_1' });
      const sub2 = server.sseHub.subscribe((e) => win2Events.push(e), { clientInstanceId: 'win_2' });

      const published = server.sseHub.publish(
        {
          type: 'director.choreography',
          sessionId: sesGlobal.id,
          targetClientInstanceId: 'win_1',
          choreography: { action: 'navigate', surface: 'settings', respectUserActivityLock: true },
        },
        undefined,
        { sessionScope: 'global', targetClientInstanceId: 'win_1' },
      );
      expect(win1Events.some((e) => e.id === published.id)).toBe(true);
      expect(win2Events.some((e) => e.id === published.id)).toBe(false);
      sub1.unsubscribe();
      sub2.unsubscribe();

      // Last-Event-ID 重放同样严格隔离
      const replayWin1: CutDeskSseEvent[] = [];
      const replayWin2: CutDeskSseEvent[] = [];
      const r1 = server.sseHub.subscribe((e) => replayWin1.push(e), { clientInstanceId: 'win_1', lastEventId: '0' });
      const r2 = server.sseHub.subscribe((e) => replayWin2.push(e), { clientInstanceId: 'win_2', lastEventId: '0' });
      expect(replayWin1.some((e) => e.id === published.id)).toBe(true);
      expect(replayWin2.some((e) => e.id === published.id)).toBe(false);
      r1.unsubscribe();
      r2.unsubscribe();

      // 4) 同会话运行中，来自另一窗口 win_2 的 steer 插话必须返回 409
      let releaseTurn!: () => void;
      const slowGate = new Promise<void>((resolve) => { releaseTurn = resolve; });
      const faux = createFauxPiRuntime();
      faux.setSteps([
        async () => {
          await slowGate;
          return fauxAssistantMessage([fauxText('窗口 1 回合完成')], { stopReason: 'stop' });
        },
      ]);
      server.directorRegistry.setRuntimeFactoryForTest(() => ({
        model: faux.model,
        streamFn: faux.streamFn,
        supportsVision: false,
        isMock: true,
      }));

      const startRes = await server.app.request(`/api/v1/director/sessions/${sesGlobal.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: '窗口1开始长任务',
          beacon: makeWindowBeacon({ clientInstanceId: 'win_1', seq: 7, surface: 'writer', projectId: null }),
          waitForTurn: false,
        }),
      });
      expect(startRes.status).toBe(200);

      const crossWinSteer = await server.app.request(`/api/v1/director/sessions/${sesGlobal.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: '窗口2试图插话',
          mode: 'steer',
          beacon: makeWindowBeacon({ clientInstanceId: 'win_2', seq: 2, surface: 'settings', projectId: null }),
          waitForTurn: false,
        }),
      });
      expect(crossWinSteer.status).toBe(409);

      releaseTurn();
      await new Promise((r) => setTimeout(r, 40));
    } finally {
      server.close();
    }
  });

  it('G09：list_projects_overview 仅返回轻量目录零剧本泄漏、全局压缩零记忆落盘、GET /sessions?scope=global|project|all 精确分域', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      const resA = await server.app.request('/api/v1/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '目录展示剧目A', aspectRatio: '9:16', visualStylePreset: 'cinematic-live' }),
      });
      const projA = ((await resA.json()) as { data: { id: string } }).data.id;
      const now = new Date().toISOString();
      server.db.insert(episodes).values({ id: 'ep_01SECRET', projectId: projA, episodeNo: 1, title: '机密集', rawScript: '绝密剧本正文XXX', createdAt: now, updatedAt: now }).run();
      server.db.insert(directorMemories).values({ id: 'mem_01SECRET', projectId: projA, category: 'world_rule', content: '绝密长期记忆YYY', source: 'user', enabled: true, createdAt: now, updatedAt: now }).run();

      const sesGlobal = server.directorRegistry.createSession({ scope: 'global', projectId: null, title: '全局会话1' });
      const sesProjA = server.directorRegistry.createSession({ scope: 'project', projectId: projA, title: '项目A会话1' });

      // 1) GET /sessions?scope=global|project|all 分域过滤
      const gList = ((await (await server.app.request('/api/v1/director/sessions?scope=global')).json()) as { data: DirectorSessionSummary[] }).data;
      const pList = ((await (await server.app.request(`/api/v1/director/sessions?scope=project&projectId=${projA}`)).json()) as { data: DirectorSessionSummary[] }).data;
      const aList = ((await (await server.app.request('/api/v1/director/sessions?scope=all')).json()) as { data: DirectorSessionSummary[] }).data;

      expect(gList.map((s) => s.id)).toEqual([sesGlobal.id]);
      expect(gList[0]!.scope).toBe('global');
      expect(pList.map((s) => s.id)).toEqual([sesProjA.id]);
      expect(pList[0]!.scope).toBe('project');
      expect(aList.length).toBe(2);

      // 2) 全局调用 list_projects_overview：仅含基础目录，绝不含剧本/记忆正文
      const faux = createFauxPiRuntime();
      faux.setSteps([
        fauxAssistantMessage([fauxToolCall('list_projects_overview', {})], { stopReason: 'toolUse' }),
        fauxAssistantMessage([fauxText('您当前有 1 个剧目：目录展示剧目A。')], { stopReason: 'stop' }),
      ]);
      server.directorRegistry.setRuntimeFactoryForTest(() => ({
        model: faux.model,
        streamFn: faux.streamFn,
        supportsVision: false,
        isMock: true,
      }));

      const msgRes = await server.app.request(`/api/v1/director/sessions/${sesGlobal.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: '我现在有哪些剧目？',
          beacon: makeWindowBeacon({ clientInstanceId: 'win_g9', seq: 1, surface: 'projects', projectId: null }),
          waitForTurn: true,
        }),
      });
      expect(msgRes.status).toBe(200);

      const toolReturnDump = JSON.stringify(faux.recordedContexts[1]?.messages ?? []);
      expect(toolReturnDump).toContain('目录展示剧目A');
      expect(toolReturnDump).not.toContain('绝密剧本正文XXX');
      expect(toolReturnDump).not.toContain('绝密长期记忆YYY');

      // 全局会话未产生任何新记忆落盘
      const memCount = server.db.select().from(directorMemories).all().length;
      expect(memCount).toBe(1);
    } finally {
      server.close();
    }
  });
});
