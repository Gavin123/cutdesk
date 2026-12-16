import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CutDeskSseEvent } from '@cutdesk/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { buildDirectorMediaAndCanvasTools } from '../src/agent/director-media-canvas-tools.js';
import { buildDirectorSettingsTools } from '../src/agent/director-settings-tools.js';
import { createCutDeskServer } from '../src/app.js';
import { canvasNodes } from '../src/db/schema/agent.js';
import { commandHistory, modalityDefaults } from '../src/db/schema/foundation.js';
import { CANVAS_SYNC_PROJECTIONS_COMMAND } from '../src/engine/commands/canvas-sync-command.js';
import { loadOrCreateSecretKey } from '../src/security/crypto.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-stage-e-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('CD-001 阶段 E：画布投影同步（T09）与默认模型设置（T10）同源验证', () => {
  it('T09：页面与总导演同源同步画布投影、保留人工坐标、拒绝跨项目、事务中断零残留、不扩大公开工具面且不误撤销', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      // 1) 未扩大公开工具面：listDefinitions / MCP 导出 / 通用 REST 命令入口均不含内部命令
      expect(server.commandDispatcher.listDefinitions().some((d) => d.type === CANVAS_SYNC_PROJECTIONS_COMMAND)).toBe(false);
      expect(server.toolExporter.exportMcpTools().some((t) => t.name.includes('sync_canvas_projections'))).toBe(false);
      const restDirectInternal = await server.app.request(`/api/v1/commands/${CANVAS_SYNC_PROJECTIONS_COMMAND}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: { projectId: 'prj_01FAKE' }, context: { actor: 'user', projectId: 'prj_01FAKE', dirtyEntityIds: [] } }),
      });
      expect(restDirectInternal.status).toBe(404);

      // 2) 创建两个独立剧目 A（样例剧目）与 B（独立新建剧目+独立剧集，用于跨项目拦截测试）
      const sampleA = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const { projectId: projA, episodeId: epA } = ((await sampleA.json()) as { data: { projectId: string; episodeId: string } }).data;
      const createB = await server.app.request('/api/v1/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '独立剧目 B', aspectRatio: '16:9' }),
      });
      const projB = ((await createB.json()) as { data: { id: string } }).data.id;
      const createEpB = await server.commandDispatcher.dispatch(
        'episode.create',
        { projectId: projB, episodeNo: 1, title: '剧目 B 第一集' },
        { actor: 'user', projectId: projB, dirtyEntityIds: [] },
      );
      const epB = (createEpB.output as { id: string }).id;

      // 3) 跨项目输入必须拒绝（把 projB 的 epB 传给 projA 同步）
      const crossRest = await server.app.request(`/api/v1/studio/projects/${projA}/canvas/sync-projections`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ episodeId: epB }),
      });
      expect(crossRest.status).toBe(400);
      expect(server.db.select().from(canvasNodes).where(eq(canvasNodes.projectId, projA)).all()).toHaveLength(0);

      // 4) 事务中途失败必须原子回滚，不残留半批节点和孤立历史
      server.sqlite.exec(`
        CREATE TRIGGER fail_third_canvas_node
        BEFORE INSERT ON canvas_nodes
        WHEN (SELECT COUNT(*) FROM canvas_nodes WHERE project_id = NEW.project_id) >= 2
        BEGIN
          SELECT RAISE(ABORT, 'simulated_mid_tx_failure');
        END;
      `);
      expect(() =>
        server.commandDispatcher.dispatchInternalSync(
          CANVAS_SYNC_PROJECTIONS_COMMAND,
          { projectId: projA, episodeId: epA },
          { actor: 'user', projectId: projA, episodeId: epA, dirtyEntityIds: [] },
        ),
      ).toThrow(/simulated_mid_tx_failure/);
      expect(server.db.select().from(canvasNodes).where(eq(canvasNodes.projectId, projA)).all()).toHaveLength(0);
      expect(
        server.db.select().from(commandHistory).where(eq(commandHistory.commandType, CANVAS_SYNC_PROJECTIONS_COMMAND)).all(),
      ).toHaveLength(0);
      server.sqlite.exec('DROP TRIGGER fail_third_canvas_node;');

      // 5) 项目 A 经页面 REST 同步，项目 B 经总导演工具同步 -> 节点数量与相对坐标完全一致
      const sseEventsA: CutDeskSseEvent['payload'][] = [];
      const sub = server.sseHub.subscribe((e) => sseEventsA.push(e.payload), { projectId: projA });

      const syncRestA = await server.app.request(`/api/v1/studio/projects/${projA}/canvas/sync-projections`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ episodeId: epA }),
      });
      expect(syncRestA.status).toBe(200);
      const dataA = ((await syncRestA.json()) as { data: { createdCount: number; created: Array<{ id: string; refEntityType: string; refEntityId: string; x: number; y: number }> } }).data;
      expect(dataA.createdCount).toBeGreaterThan(0);

      // 人为移动第一个节点坐标后重复执行 -> 必须新增 0 个、保留人工坐标、不发虚假写入事件
      const movedNode = dataA.created[0]!;
      server.db.update(canvasNodes).set({ x: 999, y: 777 }).where(eq(canvasNodes.id, movedNode.id)).run();
      const eventsBeforeRepeat = sseEventsA.length;

      const repeatA = await server.app.request(`/api/v1/studio/projects/${projA}/canvas/sync-projections`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ episodeId: epA }),
      });
      const repeatData = ((await repeatA.json()) as { data: { createdCount: number } }).data;
      expect(repeatData.createdCount).toBe(0);
      expect(sseEventsA.length).toBe(eventsBeforeRepeat);
      const reloadedMoved = server.db.select().from(canvasNodes).where(eq(canvasNodes.id, movedNode.id)).get()!;
      expect(reloadedMoved.x).toBe(999);
      expect(reloadedMoved.y).toBe(777);
      sub.unsubscribe();

      // 投影同步绝不污染用户 ⌘Z command_history 撤销栈（canUndo=false，无错误撤销风险）
      expect(
        server.db.select().from(commandHistory).where(eq(commandHistory.commandType, CANVAS_SYNC_PROJECTIONS_COMMAND)).all(),
      ).toHaveLength(0);

      // 清理 projA 画布后，通过总导演工具对同一项目 projA 再次同步 -> 验证页面与总导演产出完全一致的节点数与坐标序列
      server.db.delete(canvasNodes).where(eq(canvasNodes.projectId, projA)).run();
      const mediaCanvasTools = buildDirectorMediaAndCanvasTools({
        db: server.db,
        masterKey: loadOrCreateSecretKey(dataDir),
        httpClient: { request: async () => ({ ok: true, status: 200, headers: {}, bodyText: '{}' }) },
        projectId: projA,
        sessionId: 'dir_01CANVAS',
        commandDispatcher: server.commandDispatcher,
        sseHub: server.sseHub,
        uiCache: server.uiStateCache,
      } as never);
      const syncTool = mediaCanvasTools.find((t) => t.name === 'sync_and_manage_canvas')!;
      const toolRes = await syncTool.execute('c_sync', { action: 'sync_projections', episodeId: epA });
      const toolJson = JSON.parse((toolRes.content[0] as { text: string }).text) as { createdCount: number };
      expect(toolJson.createdCount).toBe(dataA.createdCount);

      const nodesByTool = server.db.select().from(canvasNodes).where(eq(canvasNodes.projectId, projA)).all();
      const byRef = (list: Array<{ t: string | null; id: string | null; x: number; y: number }>) =>
        [...list].sort((a, b) => `${a.t}:${a.id}`.localeCompare(`${b.t}:${b.id}`));
      expect(byRef(nodesByTool.map((n) => ({ t: n.refEntityType, id: n.refEntityId, x: n.x, y: n.y })))).toEqual(
        byRef(dataA.created.map((n) => ({ t: n.refEntityType, id: n.refEntityId, x: n.x, y: n.y }))),
      );

      // 回归验证：画布先存在占据 (40, 40) 的自由节点时，再同步投影必须自动避让，与自由节点零重叠
      server.db.delete(canvasNodes).where(eq(canvasNodes.projectId, projA)).run();
      await server.commandDispatcher.dispatch(
        'canvas.node_upsert',
        { projectId: projA, episodeId: epA, nodeKind: 'freeform', x: 40, y: 40, width: 320, freeformPayload: { prompt: '自由概念图' } },
        { actor: 'user', projectId: projA, dirtyEntityIds: [] },
      );
      const syncWithFreeform = await server.app.request(`/api/v1/studio/projects/${projA}/canvas/sync-projections`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ episodeId: epA }),
      });
      expect(syncWithFreeform.status).toBe(200);
      const createdAfterFreeform = ((await syncWithFreeform.json()) as {
        data: { created: Array<{ x: number; y: number; width: number }> };
      }).data.created;
      expect(createdAfterFreeform.length).toBeGreaterThan(0);
      for (const node of createdAfterFreeform) {
        const overlapsOriginFreeform =
          node.x < 40 + 320 + 24 && node.x + node.width + 24 > 40 && node.y < 40 + 360 + 24 && node.y + 220 + 24 > 40;
        expect(overlapsOriginFreeform).toBe(false);
      }
    } finally {
      server.close();
    }
  });

  it('T10：默认模型设置 REST 全量写入与导演工具局部调推理等级同源，停用/错模态零写入，仅触发一次空闲会话失效', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      const createProvider = async (payload: Record<string, unknown>) => {
        const res = await server.app.request('/api/v1/providers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        expect(res.status).toBe(201);
        return ((await res.json()) as { data: { id: string } }).data.id;
      };

      const textA = await createProvider({ providerId: 'mock-studio', name: '文本 A', modality: 'text', defaultModel: 'mock-a', enabled: true });
      const textDisabled = await createProvider({ providerId: 'mock-studio', name: '停用文本', modality: 'text', defaultModel: 'mock-off', enabled: false });
      const imgCfg = await createProvider({ providerId: 'mock-studio', name: '生图渠道', modality: 'image', defaultModel: 'mock-img', enabled: true });

      // 1) REST 全量写入（携带自定义 defaultParams）
      const putRes = await server.app.request('/api/v1/providers/defaults/text', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerConfigId: textA,
          modelId: 'mock-a-v2',
          defaultParams: { temperature: 0.3, reasoningEffort: 'low' },
        }),
      });
      expect(putRes.status).toBe(200);

      // 2) REST 拒绝停用渠道与错模态渠道 -> 零写入，原值保持不变
      const badDisabled = await server.app.request('/api/v1/providers/defaults/text', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerConfigId: textDisabled, modelId: 'mock-off', defaultParams: {} }),
      });
      expect(badDisabled.status).toBe(400);
      const badModality = await server.app.request('/api/v1/providers/defaults/text', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerConfigId: imgCfg, modelId: 'mock-img', defaultParams: {} }),
      });
      expect(badModality.status).toBe(400);

      const afterRejected = server.db.select().from(modalityDefaults).where(eq(modalityDefaults.modality, 'text')).get()!;
      expect(afterRejected.providerConfigId).toBe(textA);
      expect(afterRejected.modelId).toBe('mock-a-v2');

      // 3) 总导演工具仅调整 reasoningEffort：不换渠道、不丢 temperature=0.3、仅触发一次空闲失效与一次状态广播
      let invalidateCount = 0;
      const statusEvents: CutDeskSseEvent['payload'][] = [];
      const sub = server.sseHub.subscribe((e) => {
        if (e.payload.type === 'provider.status_changed') statusEvents.push(e.payload);
      });
      const settingsTools = buildDirectorSettingsTools({
        db: server.db,
        masterKey: loadOrCreateSecretKey(dataDir),
        httpClient: { request: async () => ({ ok: true, status: 200, headers: {}, bodyText: '{}' }) },
        sseHub: server.sseHub,
        mediaIngest: server.mediaIngest,
        skillRuntime: { getDataDir: () => dataDir },
        onInvalidateIdleActors: () => { invalidateCount += 1; },
      } as never);
      const updateTool = settingsTools.find((t) => t.name === 'update_modality_default')!;
      const toolOut = await updateTool.execute('c_upd', { modality: 'text', reasoningEffort: 'high' });
      sub.unsubscribe();

      expect(toolOut.isError).toBeFalsy();
      expect(invalidateCount).toBe(1);
      expect(statusEvents).toHaveLength(1);

      // 页面 GET /api/v1/providers/defaults 立即读到新值，且保留原 temperature 与原渠道
      const getRes = await server.app.request('/api/v1/providers/defaults');
      const defaultsList = ((await getRes.json()) as { data: Array<{ modality: string; providerConfigId: string; modelId: string; defaultParams: Record<string, unknown> }> }).data;
      const textDef = defaultsList.find((d) => d.modality === 'text')!;
      expect(textDef.providerConfigId).toBe(textA);
      expect(textDef.modelId).toBe('mock-a-v2');
      expect(textDef.defaultParams).toEqual({ temperature: 0.3, reasoningEffort: 'high' });
    } finally {
      server.close();
    }
  });
});
