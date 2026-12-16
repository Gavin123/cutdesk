import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DIRECTOR_TOOL_LABELS,
  ID_PREFIXES,
  type ClientUiBeacon,
  type CutDeskSseEvent,
} from '@cutdesk/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createFauxPiRuntime,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  type FauxResponseStep,
} from '../src/agent/pi-adapter/faux-harness.js';
import { createCutDeskServer } from '../src/app.js';
import { createEntityId } from '../src/db/client.js';
import { mcpServers } from '../src/db/schema/agent.js';
import { modalityDefaults, providerConfigs } from '../src/db/schema/foundation.js';
import { assets, shots } from '../src/db/schema/production.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-wave4a-'));
  tempDirs.push(dir);
  return dir;
}

function makeFauxFactory(steps: FauxResponseStep[]) {
  const faux = createFauxPiRuntime();
  faux.setSteps(steps);
  return () => ({
    model: faux.model,
    streamFn: faux.streamFn,
    supportsVision: true,
    isMock: true,
  });
}

function getLoadedToolNames(
  server: ReturnType<typeof createCutDeskServer>,
  sessionId: string,
): string[] {
  const slot = server.directorRegistry['actors'].get(sessionId);
  return slot ? slot.engine.getActiveToolNames() : [];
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
    activeTab: null,
    formSummary: null,
    userActivity: { isComposingOrTyping: false, lastInteractionAgoMs: 5000, followDirectorEnabled: true },
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Wave 4A：高内聚导航三剑客、场景工具瘦身与 settings/marketplace 真实控制工具', () => {
  it('1) navigate_ui / focus_studio_entity / prefill_form 强枚举校验与真实 ACK 闭环', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      expect(DIRECTOR_TOOL_LABELS['navigate_ui']).toBe('切换页面或弹窗视图');
      expect(DIRECTOR_TOOL_LABELS['focus_studio_entity']).toBe('聚焦分镜/资产或画布节点');
      expect(DIRECTOR_TOOL_LABELS['prefill_form']).toBe('安全预填界面表单草稿');

      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const { projectId, episodeId } = ((await sampleRes.json()) as { data: { projectId: string; episodeId: string } }).data;
      const firstShot = server.db.select().from(shots).where(eq(shots.episodeId, episodeId)).get()!;
      const firstAsset = server.db.select().from(assets).where(eq(assets.projectId, projectId)).get()!;

      const choreoEvents: Array<Extract<CutDeskSseEvent['payload'], { type: 'director.choreography' }>['choreography']> = [];
      const sub = server.sseHub.subscribe((evt) => {
        if (evt.payload.type !== 'director.choreography') return;
        const c = evt.payload.choreography;
        choreoEvents.push(c);
        if (!c.actionId) return;
        const status = c.action === 'fill_form' && c.entityId === firstShot.id ? 'dirty_blocked' : 'applied';
        void server.app.request('/api/v1/director/choreography-ack', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            actionId: c.actionId,
            sessionId: evt.payload.sessionId,
            status,
            actualState: {
              surface: c.surface ?? 'pipeline',
              pipelineStage: c.surface === 'pipeline' ? (c.pipelineStage ?? 'storyboard') : null,
              activeTab: c.tab ?? null,
              activeModal: c.controlKey === 'close_modal' ? null : (c.modalId ?? null),
            },
          }),
        });
      });

      try {
        server.directorRegistry.setRuntimeFactoryForTest(
          makeFauxFactory([
            fauxAssistantMessage(
              [
                fauxToolCall('navigate_ui', { settingsSection: 'models' }),
                fauxToolCall('navigate_ui', { settingsSection: 'agent_mcp' }),
                fauxToolCall('navigate_ui', { canvasTab: 'graph' }),
                fauxToolCall('navigate_ui', { modalId: 'colab_compute' }),
                fauxToolCall('navigate_ui', { modalId: 'colab_compute', modalAction: 'close' }),
                fauxToolCall('focus_studio_entity', { entityType: 'shot', entityId: firstShot.id, openInspector: true, refreshView: true }),
                fauxToolCall('focus_studio_entity', { entityType: 'asset', entityId: firstAsset.id }),
                fauxToolCall('prefill_form', { formTarget: 'shot_editor', entityId: firstShot.id, formFields: { shotSize: '特写' } }),
              ],
              { stopReason: 'toolUse' },
            ),
            fauxAssistantMessage([fauxText('导航与聚焦测试完成。')], { stopReason: 'stop' }),
          ]),
        );

        const session = server.directorRegistry.createSession(projectId, '导航三剑客验证');
        const res = await server.directorRegistry.sendMessage(session.id, '测试导航三剑客', {
          beacon: makeBeacon(projectId, episodeId, { dirtyEntityIds: [firstShot.id] }),
        });

        // 8 个调用中第 1 个非法 settingsSection 被拦截，其余 7 个全部发出并收到真实 ACK
        expect(choreoEvents).toHaveLength(7);
        expect(choreoEvents[0]).toMatchObject({ action: 'navigate', surface: 'settings', tab: 'agent_mcp' });
        expect(choreoEvents[1]).toMatchObject({ action: 'navigate', surface: 'canvas', tab: 'graph' });
        expect(choreoEvents[2]).toMatchObject({ action: 'set_control', controlKey: 'open_modal', modalId: 'colab_compute' });
        expect(choreoEvents[3]).toMatchObject({ action: 'set_control', controlKey: 'close_modal', modalId: 'colab_compute' });
        expect(choreoEvents[4]).toMatchObject({ action: 'open_inspector', surface: 'pipeline', pipelineStage: 'storyboard', entityId: firstShot.id, autoRefresh: true });
        expect(choreoEvents[5]).toMatchObject({ action: 'focus_asset', surface: 'pipeline', pipelineStage: 'assets', entityId: firstAsset.id });
        expect(choreoEvents[6]).toMatchObject({ action: 'fill_form', formTarget: 'shot_editor', entityId: firstShot.id });

        const toolResults = res.detail.transcript.turns.flatMap((t) =>
          t.parts.filter((p): p is Extract<typeof p, { kind: 'tool_result' }> => p.kind === 'tool_result'),
        );
        const invalidNav = toolResults.find((r) => r.toolName === 'navigate_ui' && r.isError);
        expect(invalidNav?.text).toContain('ai_models');
        expect(invalidNav?.text).toContain('settingsSection');
        const prefillRes = toolResults.find((r) => r.toolName === 'prefill_form');
        expect(prefillRes?.text).toContain('dirty_blocked');
        expect(prefillRes?.text).toContain('未保存手稿');
      } finally {
        sub.unsubscribe();
      }
    } finally {
      server.close();
    }
  });

  it('2) 场景精准瘦身（零幽灵域 + 无 MCP 时裁剪 call_external_mcp_tool）与 workspace-settings 四大工具闭环', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const { projectId, episodeId } = ((await sampleRes.json()) as { data: { projectId: string; episodeId: string } }).data;

      // 准备一个含加密密钥且启用的 text 渠道、一个停用 text 渠道、一个 video 渠道与一个停用外部 MCP
      const now = new Date().toISOString();
      const secretApiKey = 'sk-super-secret-do-not-leak-998877';
      const createdActiveRes = await server.app.request('/api/v1/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'mock-studio', name: '主力文本渠道', modality: 'text',
          apiKey: secretApiKey, defaultModel: 'mock-director-text', enabled: true, concurrencyLimit: 2,
          budget: { budgetUsd: 100, calibratedSpentUsd: 12.5, calibratedAt: now },
          extraConfig: { enabledModels: ['mock-director-text', 'mock-pro'], availableModels: ['mock-director-text', 'mock-pro', 'mock-lite'] },
        }),
      });
      expect(createdActiveRes.status).toBe(201);
      const activeTextId = ((await createdActiveRes.json()) as { data: { id: string } }).data.id;
      const disabledTextId = createEntityId(ID_PREFIXES.providerConfig);
      const videoCfgId = createEntityId(ID_PREFIXES.providerConfig);
      const mcpId = createEntityId(ID_PREFIXES.mcpServer);

      server.db.insert(providerConfigs).values([
        {
          id: disabledTextId, providerId: 'mock-studio', name: '已停用文本渠道', modality: 'text',
          defaultModel: 'mock-disabled', enabled: false, concurrencyLimit: 1,
          extraConfigJson: '{}', createdAt: now, updatedAt: now,
        },
        {
          id: videoCfgId, providerId: 'mock-studio', name: '主力视频渠道', modality: 'video',
          defaultModel: 'seedance-2.5', enabled: true, concurrencyLimit: 2,
          extraConfigJson: '{}', createdAt: now, updatedAt: now,
        },
      ]).run();
      server.db.insert(modalityDefaults).values({
        modality: 'text', providerConfigId: activeTextId, modelId: 'mock-director-text',
        defaultParamsJson: JSON.stringify({ reasoningEffort: 'low' }), updatedAt: now,
      }).onConflictDoUpdate({
        target: modalityDefaults.modality,
        set: { providerConfigId: activeTextId, modelId: 'mock-director-text', defaultParamsJson: JSON.stringify({ reasoningEffort: 'low' }), updatedAt: now },
      }).run();
      server.db.insert(mcpServers).values({
        id: mcpId, name: '外部测试扩展', transport: 'streamable_http',
        configJson: JSON.stringify({ url: 'https://mcp.example.com', headers: { Authorization: 'Bearer secret-mcp-header' } }),
        enabled: false, createdAt: now, updatedAt: now,
      }).run();

      // 先在 pipeline 页面创建会话：不得包含幽灵域、不得挂载 settings/marketplace 工具、0 启用 MCP 时裁剪 call_external_mcp_tool
      server.directorRegistry.setRuntimeFactoryForTest(
        makeFauxFactory([fauxAssistantMessage([fauxText('ok')], { stopReason: 'stop' })]),
      );
      const idleOtherSession = server.directorRegistry.createSession(projectId, '待刷新空闲会话');
      const rPipe = await server.directorRegistry.sendMessage(idleOtherSession.id, '检查工具集', {
        beacon: makeBeacon(projectId, episodeId, { surface: 'pipeline' }),
      });
      const seenPipelineTools = getLoadedToolNames(server, idleOtherSession.id);
      expect(rPipe.detail.unlockedToolsets).toEqual(['project-setup', 'episode-storyboard', 'episode-assets']);
      expect(seenPipelineTools).toContain('navigate_ui');
      expect(seenPipelineTools).toContain('list_external_mcp_servers');
      expect(seenPipelineTools).not.toContain('call_external_mcp_tool');
      expect(seenPipelineTools).not.toContain('inspect_system_config');
      expect(seenPipelineTools).not.toContain('list_skills_and_marketplace');
      expect(server.directorRegistry.isActorLoaded(idleOtherSession.id)).toBe(true);

      // 捕获 provider.status_changed SSE
      const providerEvents: Array<Extract<CutDeskSseEvent['payload'], { type: 'provider.status_changed' }>> = [];
      const sub = server.sseHub.subscribe((e) => {
        if (e.payload.type === 'provider.status_changed') providerEvents.push(e.payload);
      });

      try {
        // 在 settings 页面创建会话：应精准挂载 workspace-settings 4 个真实系统控制工具
        server.directorRegistry.setRuntimeFactoryForTest(
          makeFauxFactory([
            fauxAssistantMessage(
              [
                fauxToolCall('inspect_system_config', {}),
                fauxToolCall('diagnose_provider_channel', { action: 'probe', providerConfigId: activeTextId }),
                fauxToolCall('diagnose_provider_channel', { action: 'list_models', providerConfigId: activeTextId }),
                fauxToolCall('update_modality_default', { modality: 'text', providerConfigId: disabledTextId, modelId: 'mock-disabled' }),
                fauxToolCall('update_modality_default', { modality: 'text', providerConfigId: videoCfgId, modelId: 'seedance-2.5' }),
                fauxToolCall('update_modality_default', { modality: 'text', providerConfigId: activeTextId, modelId: 'mock-pro', reasoningEffort: 'high' }),
                fauxToolCall('toggle_external_mcp', { serverId: mcpId, enabled: true }),
              ],
              { stopReason: 'toolUse' },
            ),
            fauxAssistantMessage([fauxText('已完成全站系统巡检与路由调整。')], { stopReason: 'stop' }),
          ]),
        );

        const settingsSession = server.directorRegistry.createSession(projectId, '设置中心控制验证');
        const rSet = await server.directorRegistry.sendMessage(settingsSession.id, '帮我巡检设置并调高文本推理等级', {
          beacon: makeBeacon(projectId, episodeId, { surface: 'settings', activeTab: 'ai_models' }),
        });
        const seenSettingsTools = getLoadedToolNames(server, settingsSession.id);

        expect(rSet.detail.unlockedToolsets).toEqual(['workspace-settings', 'project-setup']);
        expect(seenSettingsTools).toContain('inspect_system_config');
        expect(seenSettingsTools).toContain('diagnose_provider_channel');
        expect(seenSettingsTools).toContain('update_modality_default');
        expect(seenSettingsTools).toContain('toggle_external_mcp');

        const results = rSet.detail.transcript.turns.flatMap((t) =>
          t.parts.filter((p): p is Extract<typeof p, { kind: 'tool_result' }> => p.kind === 'tool_result'),
        );

        // inspect_system_config 严格零密钥脱敏 + 包含 reasoningEffort / curatedModelCount / budget / mcp / ffmpeg / colab / grok
        const inspectText = results.find((r) => r.toolName === 'inspect_system_config')!.text;
        expect(inspectText).not.toContain(secretApiKey);
        expect(inspectText).not.toContain('secret-mcp-header');
        const sysCfg = JSON.parse(inspectText) as {
          defaults: Array<{ modality: string; reasoningEffort?: string; defaultParams: Record<string, unknown> }>;
          channels: Array<{ id: string; curatedModelCount: number }>;
          budgets: Array<{ providerConfigId: string; remainingUsd: number }>;
          externalMcpServers: Array<{ id: string; enabled: boolean }>;
          ffmpeg: { available: boolean };
          colabReadiness: { configured: boolean };
          grokReadiness: { state: string };
        };
        const textDef = sysCfg.defaults.find((d) => d.modality === 'text');
        expect(textDef?.defaultParams['reasoningEffort']).toBe('low');
        expect(textDef?.reasoningEffort).toBe('low');
        expect(sysCfg.channels.find((c) => c.id === activeTextId)?.curatedModelCount).toBe(2);
        expect(sysCfg.budgets.find((b) => b.providerConfigId === activeTextId)?.remainingUsd).toBe(87.5);
        expect(sysCfg.externalMcpServers.find((m) => m.id === mcpId)?.enabled).toBe(false);
        expect(typeof sysCfg.ffmpeg.available).toBe('boolean');
        expect(typeof sysCfg.colabReadiness.configured).toBe('boolean');
        expect(sysCfg.grokReadiness.state).toBeTruthy();

        // probe & list_models 成功返回
        const diagResults = results.filter((r) => r.toolName === 'diagnose_provider_channel');
        expect(diagResults).toHaveLength(2);
        expect(diagResults.every((r) => !r.isError)).toBe(true);

        // 停用渠道与模态不匹配渠道均被严格拒绝，有效切换成功写库 + 广播 SSE + 刷新空闲 Actor
        const updateErrors = results.filter((r) => r.toolName === 'update_modality_default' && r.isError);
        expect(updateErrors).toHaveLength(2);
        const savedTextDef = server.db.select().from(modalityDefaults).where(eq(modalityDefaults.modality, 'text')).get()!;
        expect(savedTextDef.modelId).toBe('mock-pro');
        expect(JSON.parse(savedTextDef.defaultParamsJson)).toMatchObject({ reasoningEffort: 'high' });
        expect(providerEvents.length).toBeGreaterThanOrEqual(2);
        // 另一空闲会话已被 invalidateIdleActors 自动驱逐
        expect(server.directorRegistry.isActorLoaded(idleOtherSession.id)).toBe(false);

        // toggle_external_mcp 成功启用，且新水合会话立即重新获得 call_external_mcp_tool
        expect(server.db.select().from(mcpServers).where(eq(mcpServers.id, mcpId)).get()?.enabled).toBe(true);
        server.directorRegistry.setRuntimeFactoryForTest(
          makeFauxFactory([fauxAssistantMessage([fauxText('ok')], { stopReason: 'stop' })]),
        );
        await server.directorRegistry.sendMessage(idleOtherSession.id, '重新水合检查 MCP 工具', {
          beacon: makeBeacon(projectId, episodeId, { surface: 'pipeline' }),
        });
        expect(getLoadedToolNames(server, idleOtherSession.id)).toContain('call_external_mcp_tool');
      } finally {
        sub.unsubscribe();
      }
    } finally {
      server.close();
    }
  });

  it('3) skill-marketplace 工具域：查询技能与算力广场、安全启停技能、硬锁 core-director 并刷新空闲会话', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const { projectId, episodeId } = ((await sampleRes.json()) as { data: { projectId: string; episodeId: string } }).data;

      // 先准备一个已水合的空闲会话用于验证 onInvalidateIdleActors
      server.directorRegistry.setRuntimeFactoryForTest(
        makeFauxFactory([fauxAssistantMessage([fauxText('ok')], { stopReason: 'stop' })]),
      );
      const idleSession = server.directorRegistry.createSession(projectId, '空闲技能缓存会话');
      await server.directorRegistry.sendMessage(idleSession.id, '热身', {
        beacon: makeBeacon(projectId, episodeId, { surface: 'projects' }),
      });
      expect(server.directorRegistry.isActorLoaded(idleSession.id)).toBe(true);

      server.directorRegistry.setRuntimeFactoryForTest(
        makeFauxFactory([
          fauxAssistantMessage(
            [
              fauxToolCall('list_skills_and_marketplace', {}),
              fauxToolCall('toggle_skill_enabled', { skillId: 'core-director', enabled: false }),
              fauxToolCall('toggle_skill_enabled', { skillId: 'video-prompt-dialect', enabled: false }),
            ],
            { stopReason: 'toolUse' },
          ),
          fauxAssistantMessage([fauxText('已核对技能与广场目录并更新技能开关。')], { stopReason: 'stop' }),
        ]),
      );

      const marketSession = server.directorRegistry.createSession(projectId, '广场工具验证');
      const res = await server.directorRegistry.sendMessage(marketSession.id, '看看技能目录和算力广场', {
        beacon: makeBeacon(projectId, episodeId, { surface: 'marketplace' }),
      });
      const seenMarketTools = getLoadedToolNames(server, marketSession.id);

      expect(res.detail.unlockedToolsets).toEqual(['skill-marketplace', 'project-setup']);
      expect(seenMarketTools).toContain('list_skills_and_marketplace');
      expect(seenMarketTools).toContain('toggle_skill_enabled');
      expect(seenMarketTools).not.toContain('inspect_system_config');

      const toolResults = res.detail.transcript.turns.flatMap((t) =>
        t.parts.filter((p): p is Extract<typeof p, { kind: 'tool_result' }> => p.kind === 'tool_result'),
      );
      const marketPayload = JSON.parse(toolResults.find((r) => r.toolName === 'list_skills_and_marketplace')!.text) as {
        skills: Array<{ id: string; enabled: boolean; sourceTier: string }>;
        marketplace: { partnerCount: number; partners: Array<{ id: string }> };
      };
      expect(marketPayload.skills.some((s) => s.id === 'core-director' && s.enabled)).toBe(true);
      expect(marketPayload.marketplace.partnerCount).toBeGreaterThanOrEqual(4);

      // core-director 必须硬锁拒绝停用
      const lockedErr = toolResults.find((r) => r.toolName === 'toggle_skill_enabled' && r.isError);
      expect(lockedErr?.text).toContain('core-director');
      expect(lockedErr?.text).toContain('不可停用');

      // 普通技能停用成功且驱逐空闲会话缓存
      const toggleOk = toolResults.find((r) => r.toolName === 'toggle_skill_enabled' && !r.isError);
      expect(JSON.parse(toggleOk!.text)).toMatchObject({ skillId: 'video-prompt-dialect', enabled: false });
      expect(server.directorRegistry.isActorLoaded(idleSession.id)).toBe(false);
    } finally {
      server.close();
    }
  });
});
