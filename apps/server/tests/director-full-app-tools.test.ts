import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DIRECTOR_TOOL_LABELS,
  ID_PREFIXES,
  type ClientUiBeacon,
  type CutDeskSseEvent,
  type DirectorSessionDetail,
} from '@cutdesk/shared';
import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createFauxPiRuntime,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  type FauxResponseStep,
} from '../src/agent/pi-adapter/faux-harness.js';

function makeFauxDirectorFactory(steps: FauxResponseStep[]) {
  const faux = createFauxPiRuntime();
  faux.setSteps(steps);
  return () => ({
    model: faux.model,
    streamFn: faux.streamFn,
    supportsVision: true,
    isMock: true,
  });
}
import { capturePerceivedWorkspaceState, computeWorkspaceStateDelta } from '../src/agent/state-diff-pulse.js';
import { createCutDeskServer } from '../src/app.js';
import { createEntityId } from '../src/db/client.js';
import { canvasNodes } from '../src/db/schema/agent.js';
import { modalityDefaults, providerConfigs } from '../src/db/schema/foundation.js';
import { assets, episodes, shots, takes } from '../src/db/schema/production.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-director-full-app-'));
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
    activeTab: null,
    formSummary: null,
    userActivity: { isComposingOrTyping: false, lastInteractionAgoMs: 5000, followDirectorEnabled: true },
    ...overrides,
  };
}

/** 构造合法 0.3s 16kHz PCM RIFF WAV，供音轨入库与播放回显测试 */
function createTinyWavBuffer(): Buffer {
  const sampleRate = 16000;
  const numSamples = 4800;
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('总导演全应用工具链、全态感知、协同填表与富媒体持久化回显', () => {
  it('1) project.update 工具域已对齐 project-setup，且跨页 surface（pipeline → canvas → settings）单调补齐工具域', async () => {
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

      // 校验统一中文工具名映射导出完整
      expect(DIRECTOR_TOOL_LABELS['update_project']).toBe('修改剧目基础设定');
      expect(DIRECTOR_TOOL_LABELS['fill_ui_form']).toBe('安全预填界面表单草稿');
      expect(DIRECTOR_TOOL_LABELS['show_media_in_chat']).toBe('聊天流富媒体展示');

      // 校验 project-setup 工具域已包含 update_project
      const setupTools = server.toolExporter.exportPiTools(['project-setup']);
      expect(setupTools.map((t) => t.name)).toContain('update_project');

      server.directorRegistry.setRuntimeFactoryForTest(
        makeFauxDirectorFactory([
          fauxAssistantMessage([fauxText('第 1 轮已就绪')], { stopReason: 'stop' }),
          fauxAssistantMessage([fauxText('第 2 轮已切至画布')], { stopReason: 'stop' }),
          fauxAssistantMessage([fauxText('第 3 轮已切至设置')], { stopReason: 'stop' }),
        ]),
      );

      const session = server.directorRegistry.createSession(projectId, '跨页解锁回归');

      // pipeline 首轮即包含 project-setup（update_project）但不含 studio-canvas
      const r1 = await server.directorRegistry.sendMessage(session.id, '检查当前剧目', {
        beacon: makeBeacon(projectId, episodeId, { surface: 'pipeline' }),
      });
      expect(r1.detail.unlockedToolsets).toContain('project-setup');
      expect(r1.detail.unlockedToolsets).toContain('episode-storyboard');
      expect(r1.detail.unlockedToolsets).not.toContain('studio-canvas');

      // 切至 canvas：单调追加 studio-canvas，绝不删旧 toolsets
      const r2 = await server.directorRegistry.sendMessage(session.id, '查看画布', {
        beacon: makeBeacon(projectId, episodeId, { surface: 'canvas' }),
      });
      expect(r2.detail.unlockedToolsets).toContain('studio-canvas');
      expect(r2.detail.unlockedToolsets).toContain('project-setup');
      expect(r2.detail.unlockedToolsets).toContain('episode-assets');

      // 切至 settings：单调追加 workspace-settings，同时保留之前所有 toolsets
      const r3 = await server.directorRegistry.sendMessage(session.id, '打开设置', {
        beacon: makeBeacon(projectId, episodeId, { surface: 'settings', activeTab: 'ai_models' }),
      });
      expect(r3.detail.unlockedToolsets).toContain('workspace-settings');
      expect(r3.detail.unlockedToolsets).toContain('studio-canvas');
      expect(r3.detail.unlockedToolsets).toContain('project-setup');
    } finally {
      server.close();
    }
  });

  it('2) 全态感知基线注入 <episodes> / <asset_roster> / activeTab / formSummary 及画布/Take 框选芯片', async () => {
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

      const shot = server.db.select().from(shots).where(eq(shots.episodeId, episodeId)).get()!;
      const imgBuf = await sharp({
        create: { width: 64, height: 64, channels: 3, background: { r: 40, g: 120, b: 200 } },
      }).png().toBuffer();
      const media = await server.mediaIngest.ingest({
        projectId,
        mediaKind: 'image',
        mimeType: 'image/png',
        buffer: imgBuf,
      });

      const takeId = createEntityId(ID_PREFIXES.take);
      const nodeId = createEntityId(ID_PREFIXES.canvasNode);
      const now = new Date().toISOString();
      server.db.insert(takes).values({
        id: takeId,
        ownerType: 'shot',
        ownerId: shot.id,
        modality: 'image',
        versionNo: 1,
        mediaFileId: media.id,
        compiledPromptSnapshot: 'test',
        isStarred: false,
        createdAt: now,
      }).run();
      server.db.insert(canvasNodes).values({
        id: nodeId,
        projectId,
        episodeId,
        nodeKind: 'freeform',
        x: 100,
        y: 120,
        width: 280,
        collapsed: false,
        freeformPayloadJson: JSON.stringify({ prompt: '霓虹雨夜概念图' }),
        createdAt: now,
        updatedAt: now,
      }).run();

      const b1 = makeBeacon(projectId, episodeId, {
        surface: 'canvas',
        activeTab: 'graph',
        activeModal: 'colab_compute',
        formSummary: '正在编辑角色音色绑定',
        pageContextSummary: '画布共 4 个节点，已关联第 1 集',
        selection: { shotIds: [shot.id], assetIds: [], canvasNodeIds: [nodeId], activeTakeId: takeId },
      });
      const snap1 = capturePerceivedWorkspaceState(server.db, { projectId, beacon: b1, seq: 1 });
      expect(snap1.baseline.renderedXml).toContain('<episodes ');
      expect(snap1.baseline.renderedXml).toContain('<asset_roster ');
      expect(snap1.baseline.renderedXml).toContain('当前视图：canvas/tab:graph');
      expect(snap1.baseline.renderedXml).not.toContain('canvas/storyboard');
      expect(snap1.baseline.renderedXml).toContain('colab_compute');
      expect(snap1.baseline.renderedXml).toContain('画布共 4 个节点，已关联第 1 集');
      expect(snap1.baseline.renderedXml).toContain('正在编辑角色音色绑定');
      expect(snap1.baseline.selectionChips.some((c) => c.entityType === 'canvas_node' && c.entityId === nodeId)).toBe(true);
      expect(snap1.baseline.selectionChips.some((c) => c.entityType === 'take' && c.entityId === takeId)).toBe(true);

      // 无变化严格 0-token 返回 null
      const snap2 = capturePerceivedWorkspaceState(server.db, { projectId, beacon: b1, seq: 2 });
      expect(computeWorkspaceStateDelta(snap1, snap2)).toBeNull();

      // activeTab / activeModal / pageContextSummary 变化触发精准 delta，且 settings 绝不拼入残留 pipelineStage
      const b2 = makeBeacon(projectId, episodeId, {
        surface: 'settings',
        activeTab: 'styles',
        activeModal: null,
        formSummary: '新建自定义画风',
        pageContextSummary: '已加载 18 套内置画风预设',
      });
      const snap3 = capturePerceivedWorkspaceState(server.db, { projectId, beacon: b2, seq: 3 });
      expect(snap3.baseline.renderedXml).toContain('当前视图：settings/tab:styles');
      expect(snap3.baseline.renderedXml).not.toContain('settings/storyboard');
      const delta = computeWorkspaceStateDelta(snap1, snap3);
      expect(delta).not.toBeNull();
      expect(delta!.renderedXml).toContain('settings/tab:styles');
      expect(delta!.renderedXml).not.toContain('settings/storyboard');
      expect(delta!.renderedXml).toContain('已加载 18 套内置画风预设');
      expect(delta!.renderedXml).toContain('新建自定义画风');
    } finally {
      server.close();
    }
  });

  it('3) 全套只读/业务/配音/画布/导出工具返回真实数据，且 richMedia 实时 SSE 广播并持久化到 transcript', async () => {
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

      // 准备一张真实资产主定妆图 + 一张分镜首帧图 + 一段音频 Take + Mock TTS 渠道
      const pngBuf = await sharp({
        create: { width: 96, height: 96, channels: 3, background: { r: 220, g: 80, b: 120 } },
      }).png().toBuffer();
      const portraitMedia = await server.mediaIngest.ingest({
        projectId,
        mediaKind: 'image',
        mimeType: 'image/png',
        buffer: pngBuf,
      });
      const shotImgBuf = await sharp({
        create: { width: 128, height: 72, channels: 3, background: { r: 20, g: 160, b: 140 } },
      }).png().toBuffer();
      const shotImgMedia = await server.mediaIngest.ingest({
        projectId,
        mediaKind: 'image',
        mimeType: 'image/png',
        buffer: shotImgBuf,
      });
      const audioMedia = await server.mediaIngest.ingest({
        projectId,
        mediaKind: 'audio',
        mimeType: 'audio/wav',
        buffer: createTinyWavBuffer(),
        durationMs: 300,
      });

      const firstChar = server.db
        .select()
        .from(assets)
        .where(eq(assets.projectId, projectId))
        .all()
        .find((a) => a.assetType === 'character')!;
      const firstShot = server.db.select().from(shots).where(eq(shots.episodeId, episodeId)).get()!;
      const now = new Date().toISOString();

      server.db
        .update(assets)
        .set({ identityPortraitMediaId: portraitMedia.id, updatedAt: now })
        .where(eq(assets.id, firstChar.id))
        .run();

      const imgTakeId = createEntityId(ID_PREFIXES.take);
      const audioTakeId = createEntityId(ID_PREFIXES.take);
      server.db.insert(takes).values([
        {
          id: imgTakeId,
          ownerType: 'shot',
          ownerId: firstShot.id,
          modality: 'image',
          versionNo: 1,
          mediaFileId: shotImgMedia.id,
          modelId: 'mock-image',
          compiledPromptSnapshot: firstShot.visualPrompt,
          isStarred: false,
          createdAt: now,
        },
        {
          id: audioTakeId,
          ownerType: 'shot',
          ownerId: firstShot.id,
          modality: 'tts',
          versionNo: 1,
          mediaFileId: audioMedia.id,
          modelId: 'mock-tts',
          compiledPromptSnapshot: '你好世界',
          isStarred: false,
          createdAt: now,
        },
      ]).run();
      server.db
        .update(shots)
        .set({ activeImageTakeId: imgTakeId, activeAudioTakeId: audioTakeId, updatedAt: now })
        .where(eq(shots.id, firstShot.id))
        .run();

      // 确保存在启用中的 mock-studio TTS 渠道供 voice_studio_tool 测试
      const existingTts = server.db
        .select()
        .from(providerConfigs)
        .where(eq(providerConfigs.modality, 'tts'))
        .get();
      if (!existingTts) {
        const ttsCfgId = createEntityId(ID_PREFIXES.providerConfig);
        server.db.insert(providerConfigs).values({
          id: ttsCfgId,
          providerId: 'mock-studio',
          name: 'Mock TTS',
          modality: 'tts',
          defaultModel: 'mock-tts-v1',
          enabled: true,
          concurrencyLimit: 2,
          extraConfigJson: '{}',
          createdAt: now,
          updatedAt: now,
        }).run();
        server.db.insert(modalityDefaults).values({
          modality: 'tts',
          providerConfigId: ttsCfgId,
          modelId: 'mock-tts-v1',
          defaultParamsJson: '{}',
          updatedAt: now,
        }).onConflictDoNothing().run();
      }

      // 捕获全链路 SSE 事件
      const sseEvents: CutDeskSseEvent[] = [];
      const sub = server.sseHub.subscribe((evt) => sseEvents.push(evt));

      try {
        server.directorRegistry.setRuntimeFactoryForTest(
          makeFauxDirectorFactory([
            // 第 1 跳：批量并行调用只读与业务查询工具
            fauxAssistantMessage(
              [
                fauxToolCall('inspect_workspace', {}),
                fauxToolCall('read_episode_script', { episodeId }),
                fauxToolCall('list_project_assets', { includeMedia: true }),
                fauxToolCall('read_asset_detail', { assetId: firstChar.id }),
                fauxToolCall('read_shot_detail', { shotId: firstShot.id }),
                fauxToolCall('read_canvas_state', { episodeId }),
                fauxToolCall('get_continuity_audit', { episodeId, kind: 'video' }),
                fauxToolCall('inspect_export_readiness', { episodeId }),
                fauxToolCall('list_styles_and_models', {}),
                fauxToolCall('show_media_in_chat', { assetIds: [firstChar.id], shotIds: [firstShot.id] }),
              ],
              { stopReason: 'toolUse' },
            ),
            // 第 2 跳：调用 voice_studio_tool search + suggest + auto_assign + preview 与画布同步
            fauxAssistantMessage(
              [
                fauxToolCall('voice_studio_tool', { action: 'search', keyword: '女' }),
                fauxToolCall('voice_studio_tool', { action: 'suggest', assetId: firstChar.id }),
                fauxToolCall('voice_studio_tool', { action: 'auto_assign', overwriteExisting: true }),
                fauxToolCall('voice_studio_tool', {
                  action: 'preview',
                  assetId: firstChar.id,
                  text: '雨夜霓虹下，我们终于见面了。',
                }),
                fauxToolCall('sync_and_manage_canvas', { action: 'sync_projections', episodeId }),
                fauxToolCall('manage_background_jobs', { action: 'list' }),
              ],
              { stopReason: 'toolUse' },
            ),
            fauxAssistantMessage([fauxText('已全面核查工作台、资产、分镜、配音试听与导出状态。')], {
              stopReason: 'stop',
            }),
          ]),
        );

        const session = server.directorRegistry.createSession(projectId, '全工具与富媒体回显');
        await server.directorRegistry.sendMessage(session.id, '帮我做一次全站体检并展示角色和首镜媒体', {
          beacon: makeBeacon(projectId, episodeId),
        });

        // 校验实时 SSE 推送了 director.rich_media（含图片与音频）
        const richMediaEvents = sseEvents
          .map((e) => e.payload)
          .filter((p): p is Extract<typeof p, { type: 'director.rich_media' }> => p.type === 'director.rich_media');
        expect(richMediaEvents.length).toBeGreaterThanOrEqual(4);
        const allBroadcastItems = richMediaEvents.flatMap((e) => e.items);
        expect(allBroadcastItems.some((m) => m.kind === 'image' && m.mediaFileId === portraitMedia.id)).toBe(true);
        expect(allBroadcastItems.some((m) => m.kind === 'image' && m.mediaFileId === shotImgMedia.id)).toBe(true);
        expect(allBroadcastItems.some((m) => m.kind === 'audio')).toBe(true);

        // 模拟关闭重启 / LRU 驱逐后重新通过 REST GET /api/v1/director/sessions/:id 读取，校验 rich_media 持久化回显
        server.directorRegistry.evictActor(session.id);
        const res = await server.app.request(`/api/v1/director/sessions/${session.id}`);
        expect(res.status).toBe(200);
        const body = (await res.json()) as { ok: boolean; data: DirectorSessionDetail };
        expect(body.ok).toBe(true);

        const toolResults = body.data.transcript.turns.flatMap((t) =>
          t.parts.filter((p): p is Extract<typeof p, { kind: 'tool_result' }> => p.kind === 'tool_result'),
        );
        const byTool = new Map(toolResults.map((r) => [r.toolName, r]));

        expect(byTool.get('inspect_workspace')?.isError).toBe(false);
        expect(JSON.parse(byTool.get('inspect_workspace')!.text).assetStats.total).toBeGreaterThan(0);
        expect(JSON.parse(byTool.get('read_episode_script')!.text).episodeId).toBe(episodeId);
        expect(JSON.parse(byTool.get('list_project_assets')!.text).total).toBeGreaterThan(0);
        expect(JSON.parse(byTool.get('read_asset_detail')!.text).richMedia.length).toBeGreaterThan(0);
        expect(JSON.parse(byTool.get('read_shot_detail')!.text).activeAudioTakeId).toBe(audioTakeId);
        expect(JSON.parse(byTool.get('read_canvas_state')!.text).nodeCount).toBeGreaterThanOrEqual(0);
        expect(JSON.parse(byTool.get('get_continuity_audit')!.text).episodeId).toBe(episodeId);
        expect(JSON.parse(byTool.get('inspect_export_readiness')!.text).supportedFormats).toContain('mp4');
        expect(JSON.parse(byTool.get('list_styles_and_models')!.text).styleCount).toBeGreaterThanOrEqual(18);
        expect(JSON.parse(byTool.get('show_media_in_chat')!.text).richMedia.length).toBeGreaterThanOrEqual(2);

        // 校验 assistant turn 中持久化存在 kind === 'rich_media'
        const assistantRichParts = body.data.transcript.turns
          .filter((t) => t.role === 'assistant')
          .flatMap((t) => t.parts)
          .filter((p): p is Extract<typeof p, { kind: 'rich_media' }> => p.kind === 'rich_media');
        expect(assistantRichParts.length).toBeGreaterThan(0);
        const persistedItems = assistantRichParts.flatMap((p) => p.items);
        expect(persistedItems.some((i) => i.mediaFileId === portraitMedia.id)).toBe(true);
        expect(persistedItems.some((i) => i.mediaFileId === shotImgMedia.id)).toBe(true);
        expect(persistedItems.some((i) => i.kind === 'audio')).toBe(true);
      } finally {
        sub.unsubscribe();
      }
    } finally {
      server.close();
    }
  });

  it('4) prefill_form 与合并版 navigate_ui 经 SSE 广播并严格透传 pipelineStage / tab / formTarget / formFields / respectUserActivityLock', async () => {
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

      const sseEvents: CutDeskSseEvent[] = [];
      const sub = server.sseHub.subscribe((evt) => {
        sseEvents.push(evt);
        if (evt.payload.type === 'director.choreography' && evt.payload.choreography.actionId) {
          const c = evt.payload.choreography;
          void server.app.request('/api/v1/director/choreography-ack', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              actionId: c.actionId,
              sessionId: evt.payload.sessionId,
              status: c.action === 'fill_form' ? 'queued_by_user_lock' : 'applied',
              actualState: {
                surface: c.surface ?? 'pipeline',
                pipelineStage: c.surface === 'pipeline' ? (c.pipelineStage ?? 'storyboard') : null,
                activeTab: c.tab ?? null,
                activeModal: c.modalId ?? null,
              },
            }),
          });
        }
      });

      try {
        server.directorRegistry.setRuntimeFactoryForTest(
          makeFauxDirectorFactory([
            fauxAssistantMessage(
              [
                // 非法旧设置分区必须被严格前置拦截，绝不推送 SSE
                fauxToolCall('navigate_ui', {
                  surface: 'settings',
                  settingsSection: 'models',
                }),
                fauxToolCall('navigate_ui', {
                  surface: 'settings',
                  settingsSection: 'ai_models',
                  label: '打开模型设置页',
                  respectUserActivityLock: true,
                }),
                fauxToolCall('prefill_form', {
                  formTarget: 'shot_editor',
                  formFields: {
                    shotSize: '特写',
                    cameraMove: '缓慢推镜',
                    visualPrompt: '@林晚 在霓虹雨夜回眸',
                  },
                  respectUserActivityLock: true,
                }),
              ],
              { stopReason: 'toolUse' },
            ),
            fauxAssistantMessage([fauxText('已推送页面导航与分镜表单预填。')], { stopReason: 'stop' }),
          ]),
        );

        const session = server.directorRegistry.createSession(projectId, '协同导航与表单预填');
        const msgRes = await server.directorRegistry.sendMessage(session.id, '帮我打开设置并预填分镜', {
          beacon: makeBeacon(projectId, episodeId),
        });

        const choreoEvents = sseEvents
          .map((e) => e.payload)
          .filter((p): p is Extract<typeof p, { type: 'director.choreography' }> => p.type === 'director.choreography')
          .map((p) => p.choreography);

        expect(choreoEvents.length).toBe(2);
        const navEvt = choreoEvents.find((c) => c.action === 'navigate');
        expect(navEvt).toMatchObject({
          action: 'navigate',
          surface: 'settings',
          tab: 'ai_models',
          respectUserActivityLock: true,
        });
        expect(navEvt?.actionId).toBeTruthy();

        const formEvt = choreoEvents.find((c) => c.action === 'fill_form');
        expect(formEvt).toMatchObject({
          action: 'fill_form',
          surface: 'pipeline',
          pipelineStage: 'storyboard',
          formTarget: 'shot_editor',
          respectUserActivityLock: true,
        });
        expect(formEvt?.actionId).toBeTruthy();
        expect(formEvt?.formFields).toMatchObject({
          shotSize: '特写',
          cameraMove: '缓慢推镜',
        });

        // 校验非法 tab 报错反馈与 ACK 诚实反馈（applied + queued_by_user_lock）
        const toolResults = msgRes.detail.transcript.turns.flatMap((t) =>
          t.parts.filter((p): p is Extract<typeof p, { kind: 'tool_result' }> => p.kind === 'tool_result'),
        );
        const rejectedRes = toolResults.find((r) => r.toolName === 'navigate_ui' && r.isError);
        expect(rejectedRes?.text).toContain('ai_models');
        const appliedRes = toolResults.find((r) => r.toolName === 'navigate_ui' && !r.isError);
        expect(appliedRes?.text).toContain('前端已真实执行并确认落位');
        expect(appliedRes?.text).toContain('settings/tab:ai_models');
        const queuedRes = toolResults.find((r) => r.toolName === 'prefill_form');
        expect(queuedRes?.text).toContain('暂存到页面顶部确认条');

        // 校验 ACK 顺手同步修正了已有 uiStateCache 信标
        const updatedBeacon = server.uiStateCache.getBeacon({ sessionId: session.id, projectId });
        expect(updatedBeacon?.surface).toBe('pipeline');
        expect(updatedBeacon?.activeIds.pipelineStage).toBe('storyboard');

        // 同步验证 manage_project(action='create') 创建新剧目并自动建第 1 集 + 派发导航
        server.directorRegistry.setRuntimeFactoryForTest(
          makeFauxDirectorFactory([
            fauxAssistantMessage(
              [
                fauxToolCall('manage_project', {
                  action: 'create',
                  title: '导演新建赛博短剧',
                  aspectRatio: '9:16',
                  visualStylePreset: 'cyberpunk-neon',
                  autoNavigate: true,
                }),
              ],
              { stopReason: 'toolUse' },
            ),
            fauxAssistantMessage([fauxText('已为您创建新剧目。')], { stopReason: 'stop' }),
          ]),
        );
        server.directorRegistry.evictActor(session.id);
        await server.directorRegistry.sendMessage(session.id, '新建一部赛博竖屏短剧', {
          beacon: makeBeacon(projectId, episodeId),
        });

        const createdEps = server.db.select().from(episodes).all();
        expect(createdEps.length).toBeGreaterThanOrEqual(2);
        const navToNewProject = sseEvents
          .map((e) => e.payload)
          .filter((p): p is Extract<typeof p, { type: 'director.choreography' }> => p.type === 'director.choreography')
          .map((p) => p.choreography)
          .find((c) => c.action === 'navigate' && c.projectId !== projectId);
        expect(navToNewProject?.pipelineStage).toBe('script');

        // 校验未命中 actionId 的 ACK 返回 { accepted: true, matched: false } 且对无信标会话绝不盲造假信标
        const orphanAckRes = await server.app.request('/api/v1/director/choreography-ack', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            actionId: 'act_unmatched_001',
            sessionId: 'dir_NO_BEACON_SESSION',
            status: 'applied',
            actualState: { surface: 'settings', pipelineStage: null, activeTab: 'agent_mcp', activeModal: null },
          }),
        });
        expect(orphanAckRes.status).toBe(200);
        const orphanBody = (await orphanAckRes.json()) as { data: { accepted: boolean; matched: boolean } };
        expect(orphanBody.data).toEqual({ accepted: true, matched: false });
        expect(server.uiStateCache.getBeacon({ sessionId: 'dir_NO_BEACON_SESSION' })).toBeNull();
      } finally {
        sub.unsubscribe();
      }
    } finally {
      server.close();
    }
  });

  it('5) mock-studio 确定性演练桩支持「展示资产」「填充表单」「打开设置」三大新触发分支', async () => {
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

      const sseEvents: CutDeskSseEvent[] = [];
      const sub = server.sseHub.subscribe((evt) => {
        sseEvents.push(evt);
        if (evt.payload.type === 'director.choreography' && evt.payload.choreography.actionId) {
          const c = evt.payload.choreography;
          void server.app.request('/api/v1/director/choreography-ack', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              actionId: c.actionId,
              sessionId: evt.payload.sessionId,
              status: 'applied',
              actualState: {
                surface: c.surface ?? 'pipeline',
                pipelineStage: c.surface === 'pipeline' ? (c.pipelineStage ?? 'storyboard') : null,
                activeTab: c.tab ?? null,
                activeModal: c.modalId ?? null,
              },
            }),
          });
        }
      });

      const now = new Date().toISOString();
      const textCfgId = createEntityId(ID_PREFIXES.providerConfig);
      server.db.insert(providerConfigs).values({
        id: textCfgId,
        providerId: 'mock-studio',
        name: 'Mock Studio Text',
        modality: 'text',
        defaultModel: 'mock-director-text',
        enabled: true,
        concurrencyLimit: 2,
        extraConfigJson: '{}',
        createdAt: now,
        updatedAt: now,
      }).run();
      server.db.insert(modalityDefaults).values({
        modality: 'text',
        providerConfigId: textCfgId,
        modelId: 'mock-director-text',
        defaultParamsJson: '{}',
        updatedAt: now,
      }).onConflictDoUpdate({
        target: modalityDefaults.modality,
        set: { providerConfigId: textCfgId, modelId: 'mock-director-text', updatedAt: now },
      }).run();

      try {
        const session = server.directorRegistry.createSession(projectId, 'Mock 演练桩验证');

        const r1 = await server.directorRegistry.sendMessage(session.id, '帮我填一下新建角色表单', {
          beacon: makeBeacon(projectId, episodeId),
        });
        expect(r1.detail.transcript.turns.length).toBeGreaterThan(0);

        await server.directorRegistry.sendMessage(session.id, '打开设置看看模型配置', {
          beacon: makeBeacon(projectId, episodeId),
        });

        await server.directorRegistry.sendMessage(session.id, '打开设置页看看 MCP 扩展', {
          beacon: makeBeacon(projectId, episodeId),
        });

        await server.directorRegistry.sendMessage(session.id, '展示资产列表看看', {
          beacon: makeBeacon(projectId, episodeId),
        });

        const choreos = sseEvents
          .map((e) => e.payload)
          .filter((p): p is Extract<typeof p, { type: 'director.choreography' }> => p.type === 'director.choreography')
          .map((p) => p.choreography);
        expect(choreos.some((c) => c.action === 'fill_form' && c.formTarget === 'asset_create')).toBe(true);
        expect(choreos.some((c) => c.action === 'navigate' && c.surface === 'settings' && c.tab === 'ai_models')).toBe(true);
        expect(choreos.some((c) => c.action === 'navigate' && c.surface === 'settings' && c.tab === 'agent_mcp')).toBe(true);
      } finally {
        sub.unsubscribe();
      }
    } finally {
      server.close();
    }
  });
});
