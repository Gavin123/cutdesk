import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ClientUiBeacon } from '@cutdesk/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createCutDeskServer } from '../src/app.js';
import {
  createFauxPiRuntime,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
} from '../src/agent/pi-adapter/faux-harness.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-stage-d-ack-'));
  tempDirs.push(dir);
  return dir;
}

function makeBeacon(projectId: string, surface: ClientUiBeacon['surface'], activeTab: string | null = null): ClientUiBeacon {
  return {
    surface,
    activeIds: { projectId, episodeId: null, pipelineStage: surface === 'pipeline' ? 'storyboard' : null },
    selection: { shotIds: [], assetIds: [], canvasNodeIds: [], activeTakeId: null },
    viewport: {},
    dirtyEntityIds: [],
    recentClientError: null,
    activeTab,
    activeModal: null,
    formSummary: null,
    pageContextSummary: null,
    userActivity: { isComposingOrTyping: false, lastInteractionAgoMs: 5000, followDirectorEnabled: true },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('CD-001 阶段 D 服务端：统一编排分发器与 /choreography-ack 严格归属校验（T08）', () => {
  it('错误会话、重复、过期与未注册 actionId 回执均返回 matched=false 且绝不覆写 uiStateCache，忽略未声明的裸 projectId', async () => {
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
      const sesA = server.directorRegistry.createSession(projectId, '会话 A');
      const sesB = server.directorRegistry.createSession(projectId, '会话 B');

      // 上报当前正常信标：位于 pipeline/storyboard
      await server.app.request('/api/v1/director/beacon', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: sesA.id, projectId, beacon: makeBeacon(projectId, 'pipeline') }),
      });

      // 1) 伪造未注册的 actionId + 裸 projectId，不得修改 uiStateCache
      const unmatchedRes = await server.app.request('/api/v1/director/choreography-ack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          actionId: 'act_unknown_fake',
          sessionId: sesA.id,
          projectId,
          status: 'applied',
          actualState: { surface: 'settings', pipelineStage: null, activeTab: 'agent_mcp', activeModal: null },
        }),
      });
      expect(unmatchedRes.status).toBe(200);
      expect(((await unmatchedRes.json()) as { data: { matched: boolean } }).data.matched).toBe(false);

      // 确认信标未被污染
      const radarBefore = await server.app.request(`/api/v1/director/state-radar?projectId=${projectId}&sessionId=${sesA.id}`);
      expect(((await radarBefore.json()) as { data: { surface: string } }).data.surface).toBe('pipeline');

      // 2) 通过新旧工具（navigate_ui）真实触发编排：先送错误会话 B 的 ACK（被拒绝），再送正确会话 A 的 queued_by_user_lock，再送迟到重复 ACK（被拒绝不覆盖）
      const faux = createFauxPiRuntime();
      faux.setSteps([
        fauxAssistantMessage([fauxToolCall('navigate_ui', { surface: 'split_dual' })], { stopReason: 'toolUse' }),
        fauxAssistantMessage([fauxText('已暂存等待确认。')], { stopReason: 'stop' }),
      ]);
      server.directorRegistry.setRuntimeFactoryForTest(() => ({
        model: faux.model,
        streamFn: faux.streamFn,
        supportsVision: true,
        isMock: true,
      }));

      let capturedActionId = '';
      let wrongSessionMatched: boolean | null = null;
      let validMatched: boolean | null = null;
      const sub = server.sseHub.subscribe(
        (evt) => {
          if (evt.payload.type !== 'director.choreography' || !evt.payload.choreography.actionId) return;
          capturedActionId = evt.payload.choreography.actionId;
          void (async () => {
            // 先故意发错误会话 sesB 的 ACK -> 必须 matched=false 且不唤醒 sesA
            const bad = await server.app.request('/api/v1/director/choreography-ack', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                actionId: capturedActionId,
                sessionId: sesB.id,
                status: 'applied',
                actualState: { surface: 'settings', pipelineStage: null, activeTab: 'skills', activeModal: null },
              }),
            });
            wrongSessionMatched = ((await bad.json()) as { data: { matched: boolean } }).data.matched;

            // 再发正确会话 sesA 的 queued_by_user_lock -> 必须 matched=true 并唤醒模型等待
            const good = await server.app.request('/api/v1/director/choreography-ack', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                actionId: capturedActionId,
                sessionId: sesA.id,
                status: 'queued_by_user_lock',
                actualState: { surface: 'pipeline', pipelineStage: 'storyboard', activeTab: null, activeModal: null },
              }),
            });
            validMatched = ((await good.json()) as { data: { matched: boolean } }).data.matched;
          })();
        },
        { projectId },
      );

      try {
        await server.directorRegistry.sendMessage(sesA.id, '切换到双栏画布', {
          beacon: makeBeacon(projectId, 'pipeline'),
          waitForTurn: true,
        });
      } finally {
        sub.unsubscribe();
      }

      expect(capturedActionId).toBeTruthy();
      expect(wrongSessionMatched).toBe(false);
      expect(validMatched).toBe(true);

      // 3) 用户稍后放行产生迟到的二次 ACK：因为原等待已结束，matched=false 且不会覆写最新正常信标
      await server.app.request('/api/v1/director/beacon', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: sesA.id, projectId, beacon: makeBeacon(projectId, 'writer') }),
      });
      const lateRes = await server.app.request('/api/v1/director/choreography-ack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          actionId: capturedActionId,
          sessionId: sesA.id,
          status: 'applied',
          actualState: { surface: 'split_dual', pipelineStage: null, activeTab: 'split_dual', activeModal: null },
        }),
      });
      expect(((await lateRes.json()) as { data: { matched: boolean } }).data.matched).toBe(false);

      // 信标必须保持在最新正常上报的 writer，未被迟到旧 ACK 覆写为 split_dual
      const radarAfter = await server.app.request(`/api/v1/director/state-radar?projectId=${projectId}&sessionId=${sesA.id}`);
      expect(((await radarAfter.json()) as { data: { surface: string } }).data.surface).toBe('writer');
    } finally {
      server.close();
    }
  });

  it('跨页面/跨作用域 navigate_ui 触发前端 workspaceId 合法推进后，同窗口回执仍精确命中不误报 window_mismatch', async () => {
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
      const ses = server.directorRegistry.createSession(projectId, '跨页导航回归');
      const clientInstanceId = 'win_cross_nav_01';

      const originBeacon: ClientUiBeacon = {
        ...makeBeacon(projectId, 'pipeline'),
        workspace: {
          version: 1,
          clientInstanceId,
          workspaceId: `ws_pipeline_${projectId}`,
          seq: 1,
          scope: { scope: 'project', projectId },
          focus: { kind: 'generic' },
        },
      };
      await server.app.request('/api/v1/director/beacon', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: ses.id, projectId, beacon: originBeacon }),
      });

      const faux = createFauxPiRuntime();
      faux.setSteps([
        fauxAssistantMessage(
          [fauxToolCall('navigate_ui', { surface: 'settings', settingsSection: 'agent_mcp' })],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage([fauxText('已带你切换到设置中心的 Agent 与 MCP 分区。')], { stopReason: 'stop' }),
      ]);
      server.directorRegistry.setRuntimeFactoryForTest(() => ({
        model: faux.model,
        streamFn: faux.streamFn,
        supportsVision: true,
        isMock: true,
      }));

      let crossAckMatched: boolean | null = null;
      const sub = server.sseHub.subscribe(
        (evt) => {
          if (evt.payload.type !== 'director.choreography' || !evt.payload.choreography.actionId) return;
          const actionId = evt.payload.choreography.actionId;
          void (async () => {
            // 模拟前端跳至 /settings 后 workspaceId 推进为 ws_settings_global 再发送 ACK
            const ackRes = await server.app.request('/api/v1/director/choreography-ack', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                actionId,
                sessionId: ses.id,
                clientInstanceId,
                workspaceId: 'ws_settings_global',
                status: 'applied',
                actualState: {
                  surface: 'settings',
                  pipelineStage: null,
                  activeTab: 'agent_mcp',
                  activeModal: null,
                  routeFullPath: '/settings?section=agent_mcp',
                },
              }),
            });
            crossAckMatched = ((await ackRes.json()) as { data: { matched: boolean } }).data.matched;
          })();
        },
        { projectId, clientInstanceId },
      );

      let resultText = '';
      try {
        const res = await server.directorRegistry.sendMessage(ses.id, '带我去设置中心 MCP', {
          beacon: originBeacon,
          waitForTurn: true,
        });
        const toolTurn = res.detail.transcript.turns.find((t) => t.role === 'tool_result');
        const tr = toolTurn?.parts.find((p) => p.kind === 'tool_result');
        resultText = tr && tr.kind === 'tool_result' ? tr.text : '';
      } finally {
        sub.unsubscribe();
      }

      expect(crossAckMatched).toBe(true);
      expect(resultText).toContain('前端已真实执行并确认落位');
      expect(resultText).not.toContain('timeout');
    } finally {
      server.close();
    }
  });
});
