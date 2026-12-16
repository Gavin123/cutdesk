import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createGeminiVertexPlugin,
  createMockStudioPlugin,
  createOpenAiCompatPlugin,
  grokBuildPlugin,
  type LocalMediaDescriptor,
  type MediaProcessorPort,
  type ProviderContext,
  type SafeHttpRequest,
} from '@cutdesk/providers';
import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { createCutDeskServer } from '../src/app.js';
import { assets, assetWardrobes, episodes, shots, takes } from '../src/db/schema/index.js';
import { canvasNodes } from '../src/db/schema/agent.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-img-edit-test-'));
  tempDirs.push(dir);
  return dir;
}

async function makeValidPngBuffer(rgb: { r: number; g: number; b: number }): Promise<Buffer> {
  return sharp({
    create: { width: 8, height: 8, channels: 3, background: rgb },
  })
    .png()
    .toBuffer();
}

function makeMediaDescriptor(id: string, mimeType = 'image/png'): LocalMediaDescriptor {
  return {
    mediaFileId: id,
    mediaKind: 'image',
    mimeType,
    byteSize: 128,
    storageKey: `media/${id}.png`,
  };
}

function createFakeMediaProcessor(payloadMap: Record<string, string>): MediaProcessorPort {
  return {
    async readBase64(input) {
      const b64 = payloadMap[input.mediaFileId] ?? Buffer.from(`raw:${input.mediaFileId}`).toString('base64');
      return { mimeType: input.mimeType, byteSize: 64, base64: b64 };
    },
    async optimizeImage(input) {
      const b64 = payloadMap[input.mediaFileId] ?? Buffer.from(`opt:${input.mediaFileId}`).toString('base64');
      return { mimeType: 'image/jpeg', byteSize: 64, base64: b64, width: 512, height: 512 };
    },
    async optimizeVideo(input) {
      return { mimeType: input.mimeType, byteSize: 64, base64: '' };
    },
  };
}

async function waitForJobTerminal(
  server: ReturnType<typeof createCutDeskServer>,
  jobId: string,
): Promise<Record<string, unknown>> {
  for (let i = 0; i < 60; i += 1) {
    const res = await server.app.request(`/api/v1/jobs/${jobId}`);
    const json = (await res.json()) as { data: Record<string, unknown> };
    const status = String(json.data['status']);
    if (status === 'succeeded' || status === 'failed' || status === 'cancelled') {
      return json.data;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`任务 ${jobId} 超时未完成`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('四家图像插件二次编辑协议适配', () => {
  it('gemini-vertex：Nano Banana / Gemini 3 携带 sourceImage + maskImage + 附加参考图走 global 端点且按序推入 inlineData，Imagen 模型 Fail-Fast 拒绝', async () => {
    const plugin = createGeminiVertexPlugin();
    const captured: SafeHttpRequest[] = [];
    const ctx: ProviderContext = {
      config: {
        id: 'cfg_gemini',
        providerId: 'gemini-vertex',
        name: 'Vertex AI',
        modality: 'image',
        baseUrl: 'https://us-central1-aiplatform.googleapis.com/v1/projects/demo-proj/locations/us-central1/publishers/google',
        apiKey: 'ya29.test-token',
        isLocalService: false,
        defaultModel: 'gemini-3-pro-image-preview',
        relayProfile: null,
        pricingSettings: null,
        budget: null,
        extraConfig: {},
      },
      httpClient: {
        async request(req) {
          captured.push(req);
          return {
            status: 200,
            ok: true,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'AQID' } }] } }],
            }),
          };
        },
      },
      mediaProcessor: createFakeMediaProcessor({
        med_src: 'U1JD',
        med_mask: 'TUFTSw==',
        med_ref1: 'UkVGMQ==',
      }),
    };

    const res = await plugin.image!.generateImage(
      {
        modelId: 'gemini-3-pro-image-preview',
        prompt: '将背景改为雨夜霓虹街道',
        aspectRatio: '16:9',
        size: '2K',
        sourceImage: makeMediaDescriptor('med_src'),
        maskImage: makeMediaDescriptor('med_mask'),
        referenceImages: [makeMediaDescriptor('med_ref1')],
        editMode: 'inpaint',
      },
      ctx,
    );

    expect(res.imageBase64).toBe('AQID');
    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toContain('/locations/global/publishers/google/models/gemini-3-pro-image-preview:generateContent');
    const body = JSON.parse(captured[0]!.body!) as {
      contents: Array<{ parts: Array<{ inlineData?: { data: string }; text?: string }> }>;
      generationConfig: { imageConfig: { aspectRatio: string; imageSize: string } };
    };
    const parts = body.contents[0]!.parts;
    expect(parts).toHaveLength(4);
    expect(parts[0]!.inlineData?.data).toBe('U1JD');
    expect(parts[1]!.inlineData?.data).toBe('TUFTSw==');
    expect(parts[2]!.inlineData?.data).toBe('UkVGMQ==');
    expect(parts[3]!.text).toContain('第 1 张为原图');
    expect(parts[3]!.text).toContain('第 2 张黑白遮罩');
    expect(parts[3]!.text).toContain('将背景改为雨夜霓虹街道');
    expect(body.generationConfig.imageConfig).toEqual({ aspectRatio: '16:9', imageSize: '2K' });

    // Imagen 分支收到 sourceImage 必须直接 Fail-Fast 抛 VALIDATION_ERROR
    await expect(
      plugin.image!.generateImage(
        {
          modelId: 'imagen-3.0-generate-002',
          prompt: '把外套换成白色',
          aspectRatio: '16:9',
          sourceImage: makeMediaDescriptor('med_src'),
        },
        ctx,
      ),
    ).rejects.toMatchObject({
      name: 'ProviderError',
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining('不支持原图二次编辑'),
    });
    expect(captured).toHaveLength(1);
  });

  it('grok-build：sourceImage 排首位、总图上限 5 张、走 /v1/images/edits，含 maskImage 仅附注 prompt 且不发送未定义 mask 字段', async () => {
    const captured: SafeHttpRequest[] = [];
    const ctx: ProviderContext = {
      config: {
        id: 'cfg_grok',
        providerId: 'grok-build',
        name: 'Grok Build',
        modality: 'image',
        baseUrl: 'https://api.x.ai/v1',
        apiKey: '',
        isLocalService: false,
        defaultModel: 'grok-imagine-image-2.0',
        relayProfile: null,
        pricingSettings: null,
        budget: null,
        extraConfig: {},
      },
      grokAuthProvider: {
        async getAccessToken() {
          return { accessToken: 'xai-oauth-token', email: 'test@example.com' };
        },
      },
      httpClient: {
        async request(req) {
          captured.push(req);
          return {
            status: 200,
            ok: true,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({ data: [{ b64_json: 'R1JPSw==' }] }),
          };
        },
      },
      mediaProcessor: createFakeMediaProcessor({
        med_src: 'U1JD',
        med_r1: 'UjE=',
        med_r2: 'UjI=',
        med_r3: 'UjM=',
        med_r4: 'UjQ=',
        med_r5: 'UjU=',
      }),
    };

    const res = await grokBuildPlugin.image!.generateImage(
      {
        modelId: 'grok-imagine-image-2.0',
        prompt: '只把角色头发改为银白色',
        aspectRatio: '16:9',
        sourceImage: makeMediaDescriptor('med_src'),
        maskImage: makeMediaDescriptor('med_mask'),
        referenceImages: [
          makeMediaDescriptor('med_r1'),
          makeMediaDescriptor('med_r2'),
          makeMediaDescriptor('med_r3'),
          makeMediaDescriptor('med_r4'),
          makeMediaDescriptor('med_r5'),
        ],
      },
      ctx,
    );

    expect(res.imageBase64).toBe('R1JPSw==');
    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe('https://api.x.ai/v1/images/edits');
    const body = JSON.parse(captured[0]!.body!) as {
      prompt: string;
      images?: Array<{ url: string; type: string }>;
      mask?: unknown;
    };
    expect(body.mask).toBeUndefined();
    expect(body.prompt).toContain('局部精细编辑');
    expect(body.images).toHaveLength(5);
    expect(body.images![0]!.url).toBe('data:image/jpeg;base64,U1JD');
    expect(body.images![4]!.url).toBe('data:image/jpeg;base64,UjQ=');
  });

  it('openai-compat：有 sourceImage 走 /v1/images/edits multipart 且无 JSON Content-Type 冲突，无 sourceImage 保持 /v1/images/generations', async () => {
    const plugin = createOpenAiCompatPlugin();
    const captured: SafeHttpRequest[] = [];
    const ctx: ProviderContext = {
      config: {
        id: 'cfg_oai',
        providerId: 'openai-compat',
        name: 'OpenAI Relay',
        modality: 'image',
        baseUrl: 'https://relay.example.com',
        apiKey: 'sk-test-123',
        isLocalService: false,
        defaultModel: 'gpt-image-1',
        relayProfile: null,
        pricingSettings: null,
        budget: null,
        extraConfig: {},
      },
      httpClient: {
        async request(req) {
          captured.push(req);
          return {
            status: 200,
            ok: true,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({ data: [{ b64_json: 'T0FJ' }] }),
          };
        },
      },
      mediaProcessor: createFakeMediaProcessor({
        med_src: 'U1JD',
        med_mask: 'TUFTSw==',
      }),
    };

    const editRes = await plugin.image!.generateImage(
      {
        modelId: 'gpt-image-1',
        prompt: '把天空改为黄昏晚霞',
        aspectRatio: '16:9',
        size: '1536x1024',
        sourceImage: makeMediaDescriptor('med_src', 'image/webp'),
        maskImage: makeMediaDescriptor('med_mask', 'image/png'),
      },
      ctx,
    );
    expect(editRes.imageBase64).toBe('T0FJ');

    const editReq = captured[0]!;
    expect(editReq.url).toBe('https://relay.example.com/v1/images/edits');
    expect(editReq.body).toBeUndefined();
    expect(editReq.headers?.['Authorization']).toBe('Bearer sk-test-123');
    expect(
      Object.keys(editReq.headers ?? {}).some((k) => k.toLowerCase() === 'content-type'),
    ).toBe(false);
    expect(editReq.multipart).toEqual([
      { kind: 'text', name: 'model', value: 'gpt-image-1' },
      { kind: 'text', name: 'prompt', value: '把天空改为黄昏晚霞' },
      { kind: 'text', name: 'response_format', value: 'b64_json' },
      { kind: 'text', name: 'size', value: '1536x1024' },
      { kind: 'file', name: 'image', filename: 'source.webp', mimeType: 'image/webp', dataBase64: 'U1JD' },
      { kind: 'file', name: 'mask', filename: 'mask.png', mimeType: 'image/png', dataBase64: 'TUFTSw==' },
    ]);

    // 无 sourceImage 仍走 /v1/images/generations JSON
    await plugin.image!.generateImage(
      { modelId: 'gpt-image-1', prompt: '古风青瓦小巷', aspectRatio: '16:9' },
      ctx,
    );
    const genReq = captured[1]!;
    expect(genReq.url).toBe('https://relay.example.com/v1/images/generations');
    expect(genReq.multipart).toBeUndefined();
    expect(genReq.headers?.['Content-Type']).toBe('application/json');
  });

  it('mock-studio：二次编辑将 sourceImage/maskImage/prompt 混入种子产出不同 SHA256 的合法 PNG', async () => {
    const plugin = createMockStudioPlugin();
    const dummyCtx = {} as ProviderContext;
    const base = await plugin.image!.generateImage(
      { modelId: 'mock-still-image', prompt: '基础画面', aspectRatio: '16:9' },
      dummyCtx,
    );
    const edited = await plugin.image!.generateImage(
      {
        modelId: 'mock-still-image',
        prompt: '加入飞雪特效',
        aspectRatio: '16:9',
        sourceImage: makeMediaDescriptor('med_src'),
        maskImage: makeMediaDescriptor('med_mask'),
      },
      dummyCtx,
    );
    const bufA = Buffer.from(base.imageBase64!, 'base64');
    const bufB = Buffer.from(edited.imageBase64!, 'base64');
    const shaA = crypto.createHash('sha256').update(bufA).digest('hex');
    const shaB = crypto.createHash('sha256').update(bufB).digest('hex');
    expect(shaA).not.toBe(shaB);
    const meta = await sharp(bufB).metadata();
    expect(meta.format).toBe('png');
  });
});

describe('全站 AI 图片二次编辑工作台与资产本地上传换图 REST API 闭环', () => {
  it('覆盖 images/edit（autoAdopt=false 不覆盖原主图 + 创建 v2 + 清理临时 mask）、adopt-take 与跨实体拦截、images/history 与 upload-image', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const { data: sample } = (await sampleRes.json()) as { data: { projectId: string } };
      const projectId = sample.projectId;

      // 绑定 mock-studio 默认图像渠道
      const pRes = await server.app.request('/api/v1/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'mock-studio',
          name: 'Mock Image',
          modality: 'image',
          defaultModel: 'mock-still-image',
        }),
      });
      const { data: provider } = (await pRes.json()) as { data: { id: string } };
      await server.app.request('/api/v1/providers/defaults/image', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerConfigId: provider.id, modelId: 'mock-still-image' }),
      });

      const projectAssets = server.db.select().from(assets).where(eq(assets.projectId, projectId)).all();
      expect(projectAssets.length).toBeGreaterThanOrEqual(2);
      const hero = projectAssets[0]!;
      const otherAsset = projectAssets[1]!;

      // 1. 先生成 v1 主定妆图
      const genV1Res = await server.app.request(`/api/v1/studio/assets/${hero.id}/generate-image`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slot: 'asset_portrait' }),
      });
      expect(genV1Res.status).toBe(202);
      const genV1Job = (await genV1Res.json()) as { data: { job: { id: string } } };
      const doneV1 = await waitForJobTerminal(server, genV1Job.data.job.id);
      expect(doneV1['status']).toBe('succeeded');

      // 为 otherAsset 生成一张可用作附加参考图的图
      const otherGenRes = await server.app.request(`/api/v1/studio/assets/${otherAsset.id}/generate-image`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slot: 'asset_portrait' }),
      });
      const otherGenJob = (await otherGenRes.json()) as { data: { job: { id: string } } };
      await waitForJobTerminal(server, otherGenJob.data.job.id);
      const otherRefreshed = server.db.select().from(assets).where(eq(assets.id, otherAsset.id)).get()!;
      const otherTake = server.db.select().from(takes).where(eq(takes.ownerId, otherAsset.id)).get()!;

      const heroBeforeEdit = server.db.select().from(assets).where(eq(assets.id, hero.id)).get()!;
      const originalMediaId = heroBeforeEdit.identityPortraitMediaId!;
      const epochBeforeEdit = heroBeforeEdit.portraitEpoch;
      expect(originalMediaId).toBeTruthy();

      // 2. 发起二次编辑（autoAdopt=false + 带 data:image/png;base64, 遮罩 + 附加参考图）
      const maskPng = await makeValidPngBuffer({ r: 255, g: 255, b: 255 });
      const editRes = await server.app.request('/api/v1/studio/images/edit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId,
          slot: 'asset_portrait',
          targetEntityId: hero.id,
          sourceMediaId: originalMediaId,
          prompt: '将角色长袍改为暗金色刺绣战袍，保留面部五官与站姿',
          maskDataBase64: `data:image/png;base64,${maskPng.toString('base64')}`,
          referenceMediaIds: [otherRefreshed.identityPortraitMediaId!],
          autoAdopt: false,
        }),
      });
      expect(editRes.status).toBe(202);
      const editJobPayload = (await editRes.json()) as {
        data: { job: { id: string; payload: { maskRelPath?: string } } };
      };
      const maskRelPath = editJobPayload.data.job.payload.maskRelPath!;
      expect(maskRelPath).toMatch(/^tmp\/edit-masks\/msk_/);

      const doneEdit = await waitForJobTerminal(server, editJobPayload.data.job.id);
      expect(doneEdit['status']).toBe('succeeded');
      const editResult = doneEdit['result'] as Record<string, unknown>;
      expect(editResult['autoAdopt']).toBe(false);
      expect(editResult['casApplied']).toBe(false);
      expect(editResult['versionNo']).toBe(2);
      expect(editResult['sourceMediaId']).toBe(originalMediaId);
      const v2TakeId = String(editResult['takeId']);
      const v2MediaId = String(editResult['mediaFileId']);
      expect(v2MediaId).not.toBe(originalMediaId);

      // 临时遮罩文件已被自动清理
      expect(fs.existsSync(path.join(dataDir, maskRelPath))).toBe(false);

      // 原主定妆槽位与 portraitEpoch 绝不被 autoAdopt=false 篡改
      const heroAfterEdit = server.db.select().from(assets).where(eq(assets.id, hero.id)).get()!;
      expect(heroAfterEdit.identityPortraitMediaId).toBe(originalMediaId);
      expect(heroAfterEdit.portraitEpoch).toBe(epochBeforeEdit);

      // 3. 查询不可变历史版本列表（按 versionNo DESC 排序）
      const histRes = await server.app.request(
        `/api/v1/studio/images/history?ownerType=asset&ownerId=${encodeURIComponent(hero.id)}`,
      );
      expect(histRes.status).toBe(200);
      const histJson = (await histRes.json()) as {
        data: { takes: Array<{ id: string; versionNo: number; mediaFileId: string }>; media: unknown[] };
      };
      expect(histJson.data.takes.map((t) => t.versionNo)).toEqual([2, 1]);
      expect(histJson.data.takes[0]!.id).toBe(v2TakeId);
      expect(histJson.data.media.length).toBeGreaterThanOrEqual(2);

      // 4. 跨实体采纳拦截（把 otherAsset 的 take 采纳给 hero 必须返回 400）
      const crossAdoptRes = await server.app.request('/api/v1/studio/images/adopt-take', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId,
          slot: 'asset_portrait',
          targetEntityId: hero.id,
          takeId: otherTake.id,
        }),
      });
      expect(crossAdoptRes.status).toBe(400);

      // 5. 合法采纳 v2 Take：更新活跃槽位并递增 portraitEpoch + 推送 SSE
      const sseEvents: unknown[] = [];
      const sub = server.sseHub.subscribe((evt) => sseEvents.push(evt.payload), { projectId });
      const adoptRes = await server.app.request('/api/v1/studio/images/adopt-take', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId,
          slot: 'asset_portrait',
          targetEntityId: hero.id,
          takeId: v2TakeId,
        }),
      });
      sub.unsubscribe();
      expect(adoptRes.status).toBe(200);
      const adoptJson = (await adoptRes.json()) as {
        data: { adopted: boolean; takeId: string; mediaFileId: string };
      };
      expect(adoptJson.data).toEqual({ adopted: true, takeId: v2TakeId, mediaFileId: v2MediaId });

      const heroAfterAdopt = server.db.select().from(assets).where(eq(assets.id, hero.id)).get()!;
      expect(heroAfterAdopt.identityPortraitMediaId).toBe(v2MediaId);
      expect(heroAfterAdopt.portraitEpoch).toBe(epochBeforeEdit + 1);
      expect(
        sseEvents.some(
          (e) =>
            (e as { type?: string; entityId?: string }).type === 'entity.updated' &&
            (e as { entityId?: string }).entityId === hero.id,
        ),
      ).toBe(true);

      // 6. 验证画布自由节点二次编辑（默认 autoAdopt=true，追加 takeIds 并更新 activeTakeId）
      const ep = server.db.select().from(episodes).where(eq(episodes.projectId, projectId)).get()!;
      const createNodeRes = await server.app.request(`/api/v1/studio/projects/${projectId}/canvas/nodes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          episodeId: ep.id,
          nodeKind: 'freeform',
          x: 100,
          y: 120,
          freeformPayload: { title: '概念草图', prompt: '初版概念图', takeIds: [] },
        }),
      });
      const createNodeJson = (await createNodeRes.json()) as { data: { output: { id: string } } };
      const freeNodeId = createNodeJson.data.output.id;
      const freeEditRes = await server.app.request('/api/v1/studio/images/edit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId,
          slot: 'canvas_freeform',
          targetEntityId: freeNodeId,
          sourceMediaId: v2MediaId,
          prompt: '强化胶片颗粒质感',
        }),
      });
      expect(freeEditRes.status).toBe(202);
      const freeEditJob = (await freeEditRes.json()) as { data: { job: { id: string } } };
      const doneFree = await waitForJobTerminal(server, freeEditJob.data.job.id);
      expect(doneFree['status']).toBe('succeeded');
      const freeTakeId = String((doneFree['result'] as Record<string, unknown>)['takeId']);
      const nodeRow = server.db.select().from(canvasNodes).where(eq(canvasNodes.id, freeNodeId)).get()!;
      const parsedPayload = JSON.parse(nodeRow.freeformPayloadJson!) as {
        takeIds: string[];
        activeTakeId: string;
      };
      expect(parsedPayload.takeIds).toContain(freeTakeId);
      expect(parsedPayload.activeTakeId).toBe(freeTakeId);

      // 验证分镜首帧 autoAdopt=true 自动更新 activeImageTakeId
      const shotRow = server.db.select().from(shots).where(eq(shots.episodeId, ep.id)).get()!;
      const shotEditRes = await server.app.request('/api/v1/studio/images/edit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId,
          slot: 'shot_first_frame',
          targetEntityId: shotRow.id,
          sourceMediaId: v2MediaId,
          prompt: '拉远为全景并增加雾气层次',
          autoAdopt: true,
        }),
      });
      expect(shotEditRes.status).toBe(202);
      const shotEditJob = (await shotEditRes.json()) as { data: { job: { id: string } } };
      const doneShot = await waitForJobTerminal(server, shotEditJob.data.job.id);
      expect(doneShot['status']).toBe('succeeded');
      const shotTakeId = String((doneShot['result'] as Record<string, unknown>)['takeId']);
      const shotAfter = server.db.select().from(shots).where(eq(shots.id, shotRow.id)).get()!;
      expect(shotAfter.activeImageTakeId).toBe(shotTakeId);

      // 7. 资产本地上传换图（主定妆 + 造型卡 + 非法 MIME 拦截）
      const uploadPng = await makeValidPngBuffer({ r: 12, g: 180, b: 95 });
      const badMimeRes = await server.app.request(`/api/v1/studio/assets/${hero.id}/upload-image`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slot: 'asset_portrait',
          mimeType: 'image/gif',
          dataBase64: uploadPng.toString('base64'),
        }),
      });
      expect(badMimeRes.status).toBe(400);

      const uploadPortraitRes = await server.app.request(`/api/v1/studio/assets/${hero.id}/upload-image`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slot: 'asset_portrait',
          mimeType: 'image/png',
          dataBase64: `data:image/png;base64,${uploadPng.toString('base64')}`,
        }),
      });
      expect(uploadPortraitRes.status).toBe(201);
      const uploadPortraitJson = (await uploadPortraitRes.json()) as {
        data: { take: { id: string; modelId: string; versionNo: number }; media: { id: string } };
      };
      expect(uploadPortraitJson.data.take.modelId).toBe('local-upload');
      expect(uploadPortraitJson.data.take.versionNo).toBe(3);
      const heroAfterUpload = server.db.select().from(assets).where(eq(assets.id, hero.id)).get()!;
      expect(heroAfterUpload.identityPortraitMediaId).toBe(uploadPortraitJson.data.media.id);
      expect(heroAfterUpload.portraitEpoch).toBe(heroAfterAdopt.portraitEpoch + 1);

      // 造型卡本地上传与跨资产拦截
      const wRes = await server.app.request(`/api/v1/studio/assets/${hero.id}/wardrobes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '本地上传造型', promptText: '单人白底' }),
      });
      const { data: wData } = (await wRes.json()) as { data: { wardrobe: { id: string } } };
      const wrongOwnerUpload = await server.app.request(`/api/v1/studio/assets/${otherAsset.id}/upload-image`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slot: 'wardrobe',
          wardrobeId: wData.wardrobe.id,
          mimeType: 'image/png',
          dataBase64: uploadPng.toString('base64'),
        }),
      });
      expect(wrongOwnerUpload.status).toBe(404);

      const uploadWardrobePng = await makeValidPngBuffer({ r: 220, g: 40, b: 60 });
      const uploadWardrobeRes = await server.app.request(`/api/v1/studio/assets/${hero.id}/upload-image`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slot: 'wardrobe',
          wardrobeId: wData.wardrobe.id,
          mimeType: 'image/png',
          dataBase64: uploadWardrobePng.toString('base64'),
        }),
      });
      expect(uploadWardrobeRes.status).toBe(201);
      const uploadWardrobeJson = (await uploadWardrobeRes.json()) as {
        data: { take: { modelId: string }; media: { id: string } };
      };
      expect(uploadWardrobeJson.data.take.modelId).toBe('local-upload');
      const wRowAfter = server.db.select().from(assetWardrobes).where(eq(assetWardrobes.id, wData.wardrobe.id)).get()!;
      expect(wRowAfter.wardrobeMediaId).toBe(uploadWardrobeJson.data.media.id);
      expect(wRowAfter.epoch).toBe(1);
    } finally {
      server.close();
    }
  });
});
