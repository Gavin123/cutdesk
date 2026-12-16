import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SafeHttpClientPort } from '@cutdesk/providers';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createCutDeskServer } from '../src/app.js';
import { assets, scenes, shotAssetRefs, shots } from '../src/db/schema/index.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-m12-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('M1.2 剧本管理、PiTaskRunner + @cutdesk/skills 同源拆镜与一键撤销重做', () => {
  it('零密钥 mock-studio 文本路由完整走通 PiTaskRunner 拆场拆镜、纯净 @/# 入库与 Undo/Redo 原子回滚', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      // 1. 创建剧目并配置默认 mock-studio text 渠道
      const prjRes = await server.app.request('/api/v1/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '云海剑影', aspectRatio: '16:9' }),
      });
      const prj = (await prjRes.json()) as { data: { id: string } };
      const projectId = prj.data.id;

      const provRes = await server.app.request('/api/v1/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'mock-studio',
          name: '本地演练编剧通道',
          modality: 'text',
          defaultModel: 'mock-director-text',
        }),
      });
      const prov = (await provRes.json()) as { data: { id: string } };
      await server.app.request('/api/v1/providers/defaults/text', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerConfigId: prov.data.id, modelId: 'mock-director-text' }),
      });

      // 2. 新建剧集并验证脏草稿保护
      const epRes = await server.app.request(`/api/v1/studio/projects/${projectId}/episodes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '第 1 集 · 雨夜破阵',
          rawScript: [
            '【第一场 外 · 听雨亭 · 雨夜】',
            '暴雨倾盆，@顾青河 撑伞立于亭边，@沈星遥 疾步踏水而来。',
            '沈星遥：阵眼已破，快随我退回内殿！',
            '【第二场 内 · 藏剑阁 · 室内】',
            '@顾青河 反手推开木门，抽出寒霜长剑。',
          ].join('\n'),
        }),
      });
      expect(epRes.status).toBe(201);
      const epData = (await epRes.json()) as { data: { episode: { id: string; revision: number } } };
      const episodeId = epData.data.episode.id;

      const dirtyRes = await server.app.request(`/api/v1/studio/episodes/${episodeId}/script`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rawScript: 'AI 试图覆写未保存手稿',
          dirtyEntityIds: [episodeId],
        }),
      });
      const dirtyJson = (await dirtyRes.json()) as { data: { receipt: { status: string } } };
      expect(dirtyJson.data.receipt.status).toBe('proposed_diff');

      // 3. 执行 PiTaskRunner + storyboard-cinematography 智能拆场拆镜
      const bdRes = await server.app.request(`/api/v1/studio/episodes/${episodeId}/breakdown`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ maxShotDurationSec: 10 }),
      });
      expect(bdRes.status).toBe(200);
      const bdJson = (await bdRes.json()) as {
        data: {
          digest: { skillId: string; status: string };
          receipt: { commandId: string };
          breakdown: { sceneCount: number; shotCount: number; createdAssetCount: number };
        };
      };
      expect(bdJson.data.digest.skillId).toBe('storyboard-cinematography');
      expect(bdJson.data.digest.status).toBe('succeeded');
      expect(bdJson.data.breakdown.sceneCount).toBe(2);
      expect(bdJson.data.breakdown.shotCount).toBeGreaterThanOrEqual(2);
      const breakdownCommandId = bdJson.data.receipt.commandId;

      // 校验生产图谱单源接口返回完整数据且无 @图片N 方言污染
      const graphRes = await server.app.request(`/api/v1/studio/projects/${projectId}/graph`);
      expect(graphRes.status).toBe(200);
      const graphJson = (await graphRes.json()) as {
        data: {
          scenes: Array<{ id: string; timeOfDay: string }>;
          shots: Array<{ id: string; visualPrompt: string; spatialBlocking: string }>;
          shotAssetRefs: unknown[];
          assets: Array<{ semanticTag: string }>;
        };
      };
      expect(graphJson.data.scenes).toHaveLength(2);
      expect(graphJson.data.scenes[0]?.timeOfDay).toBe('rain_night');
      expect(graphJson.data.shots.every((s) => !/@图片\d+/.test(s.visualPrompt))).toBe(true);
      expect(graphJson.data.shots.some((s) => s.spatialBlocking.includes('@顾青河'))).toBe(true);
      expect(graphJson.data.shotAssetRefs.length).toBeGreaterThan(0);

      // 4. 一键 Undo 整集拆镜，验证场次、分镜、关联边与新资产全部原子回滚
      const undoRes = await server.app.request(`/api/v1/commands/${breakdownCommandId}/undo`, {
        method: 'POST',
      });
      expect(undoRes.status).toBe(200);
      expect(server.db.select().from(scenes).where(eq(scenes.episodeId, episodeId)).all()).toHaveLength(0);
      expect(server.db.select().from(shots).where(eq(shots.episodeId, episodeId)).all()).toHaveLength(0);
      expect(server.db.select().from(assets).where(eq(assets.projectId, projectId)).all()).toHaveLength(0);
      expect(server.db.select().from(shotAssetRefs).all()).toHaveLength(0);

      // 5. Redo 恢复整集拆镜结果
      const redoRes = await server.app.request(`/api/v1/commands/${breakdownCommandId}/redo`, {
        method: 'POST',
      });
      expect(redoRes.status).toBe(200);
      expect(server.db.select().from(scenes).where(eq(scenes.episodeId, episodeId)).all()).toHaveLength(2);
      expect(server.db.select().from(shots).where(eq(shots.episodeId, episodeId)).all().length).toBeGreaterThanOrEqual(2);
    } finally {
      server.close();
    }
  });

  it('严禁向分镜表落库 @图片1 模型方言标记，且真实 OpenAI 兼容文本通道通过 SafeHttpClientPort 走通工具循环', async () => {
    const dataDir = createTempDir();
    let callStep = 0;
    const stubHttp: SafeHttpClientPort = {
      async request() {
        callStep += 1;
        if (callStep === 1) {
          return {
            status: 200,
            ok: true,
            headers: {},
            bodyText: JSON.stringify({
              choices: [
                {
                  finish_reason: 'tool_calls',
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: 'tc_live_1',
                        type: 'function',
                        function: {
                          name: 'apply_episode_breakdown',
                          arguments: JSON.stringify({
                            episodeId: 'placeholder',
                            scenes: [
                              {
                                sceneNo: 1,
                                title: '第一场 · 客栈大堂',
                                sceneTag: '客栈大堂',
                                timeOfDay: 'indoor',
                                lightingMood: '暖黄油灯',
                              },
                            ],
                            shots: [
                              {
                                sceneNo: 1,
                                shotNo: 1,
                                durationSec: 6,
                                shotSize: '中景',
                                cameraMove: '缓推',
                                spatialBlocking: '居中 @林风',
                                visualPrompt: '在 #客栈大堂，@林风 举杯望向窗外细雨',
                                dialogueLines: [],
                                continuityMode: 'independent',
                              },
                            ],
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 120, completion_tokens: 80, total_tokens: 200 },
            }),
          };
        }
        return {
          status: 200,
          ok: true,
          headers: {},
          bodyText: JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: { content: '已完成实时 OpenAI 兼容模型拆镜落盘。' },
              },
            ],
            usage: { prompt_tokens: 180, completion_tokens: 24, total_tokens: 204 },
          }),
        };
      },
    };

    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      httpClient: stubHttp,
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      const prj = (await (
        await server.app.request('/api/v1/projects', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: '江湖夜雨' }),
        })
      ).json()) as { data: { id: string } };

      const ep = (await (
        await server.app.request(`/api/v1/studio/projects/${prj.data.id}/episodes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: '第 1 集', rawScript: '客栈内 @林风 举杯望雨。' }),
        })
      ).json()) as { data: { episode: { id: string } } };

      // 尝试落库含 @图片1 污染标记的拆镜必须被拦截
      await expect(
        server.commandDispatcher.dispatch(
          'episode.apply_breakdown',
          {
            episodeId: ep.data.episode.id,
            scenes: [{ sceneNo: 1, title: '场1', sceneTag: '客栈', timeOfDay: 'indoor', lightingMood: '' }],
            shots: [
              {
                sceneNo: 1,
                shotNo: 1,
                durationSec: 5,
                visualPrompt: '参考 @图片1 角色拔剑',
                dialogueLines: [],
                continuityMode: 'independent',
              },
            ],
          },
          { actor: 'user', projectId: prj.data.id, dirtyEntityIds: [] },
        ),
      ).rejects.toThrow('@图片1');

      // 创建真实 openai-compat 文本通道并跑通 SafeHttpClientPort -> PiTaskRunner 完整工具调用
      const prov = (await (
        await server.app.request('/api/v1/providers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            providerId: 'openai-compat',
            name: '真实 GPT 文本路由',
            modality: 'text',
            baseUrl: 'https://llm.example.com/v1',
            apiKey: 'sk-live-test',
            defaultModel: 'gpt-4o',
          }),
        })
      ).json()) as { data: { id: string } };

      const liveRes = await server.app.request(`/api/v1/studio/episodes/${ep.data.episode.id}/breakdown`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerConfigId: prov.data.id }),
      });
      expect(liveRes.status).toBe(200);
      expect(callStep).toBe(2);
      expect(server.db.select().from(shots).where(eq(shots.episodeId, ep.data.episode.id)).all()).toHaveLength(1);
    } finally {
      server.close();
    }
  });
});
