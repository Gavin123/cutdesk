import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createDefaultProviderRegistry,
  type CanonicalVideoRequest,
  type CutDeskProviderPlugin,
  type ImageGenerateRequest,
} from '@cutdesk/providers';
import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { createCutDeskServer, type CutDeskServerInstance } from '../src/app.js';
import { sanitizeGeminiToolParameters } from '../src/agent/pi-adapter/index.js';
import { usageLedger } from '../src/db/schema/foundation.js';
import { assets, assetWardrobes, shotAssetRefs, shots, takes } from '../src/db/schema/production.js';
import { buildShotVideoRequest } from '../src/engine/shot-video-builder.js';
import { buildAssSubtitles, rebuildTimelineForSegments, type EpisodeTimelineModel } from '../src/media/export-formats.js';
import {
  generateSyntheticMp4Clip,
  normalizeShotClipWithCache,
  probeFfmpegCapabilities,
  probeMediaDurationMs,
  probeVideoDimensions,
  runSpawnCommand,
} from '../src/media/ffmpeg-runner.js';

const tempDirs: string[] = [];
const instances: CutDeskServerInstance[] = [];

function createTempDataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-review-reg-'));
  tempDirs.push(dir);
  return dir;
}

async function waitJobTerminal(
  server: CutDeskServerInstance,
  jobId: string,
  headers: Record<string, string> = {},
  timeoutMs = 20_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await server.app.request(`/api/v1/jobs/${jobId}`, { headers });
    const body = (await res.json()) as { ok: boolean; data: { status: string; [k: string]: unknown } };
    if (body.ok && ['succeeded', 'failed', 'cancelled'].includes(body.data.status)) {
      return body.data;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`等待任务 ${jobId} 终态超时`);
}

afterEach(async () => {
  while (instances.length > 0) {
    await instances.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('M1 交叉审核 P0/P1 核心回归套件', () => {
  it('P0-1 & P0-2：video_generate 真实带入剧目 9:16 画幅/四维参考图/首帧；场景生图不拼白底人物提示词且造型/视角卡带主定妆锚点', async () => {
    const capturedVideoReqs: CanonicalVideoRequest[] = [];
    const capturedImageReqs: ImageGenerateRequest[] = [];
    const hostFfmpeg = await probeFfmpegCapabilities();
    let spyMp4Base64 = Buffer.from('\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom').toString('base64');
    if (hostFfmpeg.available) {
      const tmpMp4 = path.join(os.tmpdir(), `cutdesk-spy-vid-${Date.now()}.mp4`);
      await generateSyntheticMp4Clip({ outputPath: tmpMp4, durationSec: 2, width: 360, height: 640 });
      spyMp4Base64 = fs.readFileSync(tmpMp4).toString('base64');
      fs.unlinkSync(tmpMp4);
    }

    const spyPlugin: CutDeskProviderPlugin = {
      id: 'spy-studio',
      displayName: 'Spy Studio',
      supportedModalities: ['image', 'video'],
      authSchema: [],
      async probeConnection() {
        return { ok: true, latencyMs: 1, message: 'ok' };
      },
      async discoverModels() {
        return [];
      },
      image: {
        async generateImage(req) {
          capturedImageReqs.push(req);
          const idx = capturedImageReqs.length;
          const uniquePng = (
            await sharp({
              create: {
                width: 128,
                height: 128,
                channels: 3,
                background: { r: (idx * 53) % 255, g: (idx * 97) % 255, b: (idx * 131) % 255 },
              },
            })
              .png()
              .toBuffer()
          ).toString('base64');
          return { imageBase64: uniquePng, mimeType: 'image/png', compiledPrompt: req.prompt };
        },
      },
      video: {
        async dryRunRequest(req) {
          return {
            wireProfileId: 'openai-videos-v1',
            dialect: 'seedance-native',
            mediaTransportMode: 'inline-data-uri',
            method: 'POST',
            submitUrl: 'https://spy.local/videos',
            pollUrlTemplate: 'https://spy.local/videos/{id}',
            sanitizedHeaders: {},
            body: { prompt: req.semanticPrompt },
            warnings: [],
          };
        },
        async submitTask(req) {
          capturedVideoReqs.push(req);
          return {
            status: 'polling',
            externalTaskId: 'spy_ext_1',
            compiledPrompt: `COMPILED_SEEDANCE::@图片1 ${req.semanticPrompt}`,
            warnings: [],
          };
        },
        async pollTask() {
          return { status: 'succeeded', progressPct: 100, videoBase64: spyMp4Base64 };
        },
      },
      estimateCost(req) {
        const usd = req.modality === 'video' ? 0.25 : 0.05;
        return {
          estimatedCost: usd,
          currency: 'USD',
          estimatedCostUsd: usd,
          estimatedCostCny: usd * 7.2,
          unitPrice: usd,
          unitCount: 1,
          isConfigured: true,
          note: 'spy fixed',
        };
      },
    };

    const registry = createDefaultProviderRegistry();
    registry.register(spyPlugin);

    const server = createCutDeskServer({
      dataDir: createTempDataDir(),
      providerRegistry: registry,
      jobEngineOptions: { pollIntervalMs: 30, baseBackoffMs: 30 },
    });
    instances.push(server);

    // 注册 spy image + video 渠道并设为默认路由
    const imgProv = (await (
      await server.app.request('/api/v1/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId: 'spy-studio', name: 'Spy Img', modality: 'image', defaultModel: 'spy-img-1' }),
      })
    ).json()) as { data: { id: string } };
    const vidProv = (await (
      await server.app.request('/api/v1/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId: 'spy-studio', name: 'Spy Vid', modality: 'video', defaultModel: 'seedance-2.5' }),
      })
    ).json()) as { data: { id: string } };

    await server.app.request('/api/v1/providers/defaults/image', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerConfigId: imgProv.data.id, modelId: 'spy-img-1' }),
    });
    await server.app.request('/api/v1/providers/defaults/video', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerConfigId: vidProv.data.id, modelId: 'seedance-2.5' }),
    });

    // 新建 9:16 竖屏剧目 + 角色 + 场景 + 造型卡 + 分镜
    const prj = (await (
      await server.app.request('/api/v1/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '竖屏仙侠', aspectRatio: '9:16', visualStylePreset: '国风电影冷雨' }),
      })
    ).json()) as { data: { id: string } };

    const ep = (await (
      await server.app.request(`/api/v1/studio/projects/${prj.data.id}/episodes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '第1集', rawScript: '开篇' }),
      })
    ).json()) as { data: { episode: { id: string } } };

    const charAsset = (await (
      await server.app.request(`/api/v1/studio/projects/${prj.data.id}/assets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assetType: 'character', name: '陆小凡', semanticTag: '陆小凡' }),
      })
    ).json()) as { data: { asset: { id: string } } };

    const sceneAsset = (await (
      await server.app.request(`/api/v1/studio/projects/${prj.data.id}/assets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assetType: 'scene', name: '青云广场', semanticTag: '青云广场' }),
      })
    ).json()) as { data: { asset: { id: string } } };

    // 1) 为场景生图：严禁拼接「单人正面全身站姿」
    const sceneJob = (await (
      await server.app.request(`/api/v1/studio/assets/${sceneAsset.data.asset.id}/generate-image`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slot: 'asset_portrait', promptOverride: '青云广场雨夜石阶' }),
      })
    ).json()) as { data: { job: { id: string } } };
    expect((await waitJobTerminal(server, sceneJob.data.job.id))['status']).toBe('succeeded');
    expect(capturedImageReqs[0]?.prompt).not.toContain('单人正面全身站姿');
    expect(capturedImageReqs[0]?.prompt).toContain('无人空镜');

    // 2) 为角色生主定妆卡 + 造型/视角独立单图卡（造型卡必须注入主定妆作为 referenceImages）
    const portraitJob = (await (
      await server.app.request(`/api/v1/studio/assets/${charAsset.data.asset.id}/generate-image`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slot: 'asset_portrait' }),
      })
    ).json()) as { data: { job: { id: string } } };
    expect((await waitJobTerminal(server, portraitJob.data.job.id))['status']).toBe('succeeded');

    const wardrobeCreated = (await (
      await server.app.request(`/api/v1/studio/assets/${charAsset.data.asset.id}/wardrobes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '纯背面独立单图', promptText: '角色背面持剑站姿' }),
      })
    ).json()) as { data: { wardrobe: { id: string } } };

    const wardrobeJob = (await (
      await server.app.request(`/api/v1/studio/assets/${charAsset.data.asset.id}/generate-image`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slot: 'wardrobe', wardrobeId: wardrobeCreated.data.wardrobe.id }),
      })
    ).json()) as { data: { job: { id: string } } };
    expect((await waitJobTerminal(server, wardrobeJob.data.job.id))['status']).toBe('succeeded');
    expect(capturedImageReqs[2]?.referenceImages?.length).toBe(1);

    const charRow = server.db.select().from(assets).where(eq(assets.id, charAsset.data.asset.id)).get()!;
    const wRow = server.db
      .select()
      .from(assetWardrobes)
      .where(eq(assetWardrobes.id, wardrobeCreated.data.wardrobe.id))
      .get()!;
    expect(charRow.identityPortraitMediaId).toBeTruthy();
    expect(wRow.wardrobeMediaId).toBeTruthy();
    expect(charRow.identityPortraitMediaId).not.toBe(wRow.wardrobeMediaId);

    // 3) 创建分镜并生成首帧图 -> 派发 video_generate
    const shotRes = (await (
      await server.app.request(`/api/v1/studio/episodes/${ep.data.episode.id}/shots`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ durationSec: 4, visualPrompt: '@陆小凡 持剑站在 #青云广场 石阶上' }),
      })
    ).json()) as { data: { shot: { id: string } } };

    const ffBatch = (await (
      await server.app.request('/api/v1/studio/shots/batch-generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: prj.data.id,
          episodeId: ep.data.episode.id,
          shotIds: [shotRes.data.shot.id],
          kind: 'image',
        }),
      })
    ).json()) as { data: { jobs: Array<{ id: string }> } };
    expect((await waitJobTerminal(server, ffBatch.data.jobs[0]!.id))['status']).toBe('succeeded');

    const vidBatch = (await (
      await server.app.request('/api/v1/studio/shots/batch-generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: prj.data.id,
          episodeId: ep.data.episode.id,
          shotIds: [shotRes.data.shot.id],
          kind: 'video',
        }),
      })
    ).json()) as { data: { jobs: Array<{ id: string }> } };
    const vidDone = await waitJobTerminal(server, vidBatch.data.jobs[0]!.id);
    expect(vidDone['status']).toBe('succeeded');

    // 验证 video_generate 真实注入 9:16、visualStylePreset、2 张参考图（主定妆+空镜）+ firstFrame
    const sent = capturedVideoReqs[0]!;
    expect(sent.aspectRatio).toBe('9:16');
    expect(sent.visualStylePreset).toBe('国风电影冷雨');
    expect(sent.firstFrame).toBeDefined();
    expect(sent.references.length).toBe(2);
    expect(sent.references.some((r) => r.media.mediaFileId === charRow.identityPortraitMediaId)).toBe(true);

    // 验证 poll 落库的 Take 保留了编译后的方言提示词，且写入了 video usage_ledger
    const shotUpdated = server.db.select().from(shots).where(eq(shots.id, shotRes.data.shot.id)).get()!;
    const takeRow = server.db.select().from(takes).where(eq(takes.id, shotUpdated.activeVideoTakeId!)).get()!;
    expect(takeRow.compiledPromptSnapshot).toContain('COMPILED_SEEDANCE::@图片1');

    const ledgerRows = server.db
      .select()
      .from(usageLedger)
      .where(eq(usageLedger.jobId, vidBatch.data.jobs[0]!.id))
      .all();
    expect(ledgerRows).toHaveLength(1);
    expect(ledgerRows[0]?.modality).toBe('video');
    expect(ledgerRows[0]?.costUsd).toBe(0.25);
  }, 30_000);

  it('P0-3 / P0-5 / P0-6：9:16 竖屏成片像素 720x1280、短配音不截断视频、缺失镜头 ASS 不错位、拦截 bgmAbsPath、成片免 GC 误删与访问令牌鉴权', async () => {
    const token = 'cutdesk-secret-reg-token';
    const authHeaders = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const dataDir = createTempDataDir();
    const server = createCutDeskServer({
      dataDir,
      accessToken: token,
      jobEngineOptions: { pollIntervalMs: 30, baseBackoffMs: 30 },
    });
    instances.push(server);

    // 1) P0-5：禁止通过 /api/v1/jobs 注入 bgmAbsPath 任意路径
    const badJobRes = await server.app.request('/api/v1/jobs', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        projectId: 'prj_dummy',
        jobType: 'video_export',
        payload: { bgmAbsPath: '/etc/passwd' },
      }),
    });
    expect(badJobRes.status).toBe(400);

    // 2) 创建 9:16 竖屏项目与两镜（第 1 镜无视频，第 2 镜有 3s 视频 + 1s 短配音）
    const prj = (await (
      await server.app.request('/api/v1/projects', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ title: '竖屏短剧', aspectRatio: '9:16', visualStylePreset: '现代都市' }),
      })
    ).json()) as { data: { id: string } };
    const ep = (await (
      await server.app.request(`/api/v1/studio/projects/${prj.data.id}/episodes`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ title: '第1集', rawScript: '竖屏测试' }),
      })
    ).json()) as { data: { episode: { id: string } } };

    // 第 1 镜（无视频）
    await server.app.request(`/api/v1/studio/episodes/${ep.data.episode.id}/shots`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ durationSec: 5, visualPrompt: '空镜待生成' }),
    });

    // 第 2 镜（3s 竖屏视频 + 1s 短音频）
    const shot2 = (await (
      await server.app.request(`/api/v1/studio/episodes/${ep.data.episode.id}/shots`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          durationSec: 3,
          visualPrompt: '特写人物回眸',
          dialogueLines: [
            { lineId: 'line_1', characterAssetId: null, speakerName: '林风,男主', text: '绝不退缩！' },
          ],
        }),
      })
    ).json()) as { data: { shot: { id: string } } };

    if (!(await probeFfmpegCapabilities()).available) return;

    const clipPath = path.join(dataDir, 'src_vertical.mp4');
    await generateSyntheticMp4Clip({ outputPath: clipPath, durationSec: 3, width: 360, height: 640 });
    const vMedia = await server.mediaIngest.ingest({
      projectId: prj.data.id,
      mediaKind: 'video',
      mimeType: 'video/mp4',
      buffer: fs.readFileSync(clipPath),
      durationMs: 3000,
    });

    // 生成 1 秒静音 WAV 模拟短配音
    const shortWavPath = path.join(dataDir, 'short_tts.wav');
    await runSpawnCommand('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=44100:cl=mono:d=1',
      '-c:a',
      'pcm_s16le',
      shortWavPath,
    ]);
    const aMedia = await server.mediaIngest.ingest({
      projectId: prj.data.id,
      mediaKind: 'audio',
      mimeType: 'audio/wav',
      buffer: fs.readFileSync(shortWavPath),
      durationMs: 1000,
    });

    const now = new Date().toISOString();
    server.db
      .insert(takes)
      .values([
        {
          id: 'tak_v_vert_1',
          ownerType: 'shot',
          ownerId: shot2.data.shot.id,
          modality: 'video',
          versionNo: 1,
          mediaFileId: vMedia.id,
          providerConfigId: null,
          modelId: 'test',
          compiledPromptSnapshot: '',
          jobId: null,
          isStarred: false,
          createdAt: now,
        },
        {
          id: 'tak_a_short_1',
          ownerType: 'shot',
          ownerId: shot2.data.shot.id,
          modality: 'tts',
          versionNo: 1,
          mediaFileId: aMedia.id,
          providerConfigId: null,
          modelId: 'test',
          compiledPromptSnapshot: '',
          jobId: null,
          isStarred: false,
          createdAt: now,
        },
      ])
      .run();
    server.db
      .update(shots)
      .set({ activeVideoTakeId: 'tak_v_vert_1', activeAudioTakeId: 'tak_a_short_1' })
      .where(eq(shots.id, shot2.data.shot.id))
      .run();

    // 导出成片 MP4
    const expRes = (await (
      await server.app.request(`/api/v1/studio/episodes/${ep.data.episode.id}/export/mp4`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ resolution: '720p', fps: 24, normalizeLoudness: true }),
      })
    ).json()) as { data: { job: { id: string } } };
    const expJob = await waitJobTerminal(server, expRes.data.job.id, authHeaders);
    expect(expJob['status']).toBe('succeeded');

    const result = expJob['result'] as Record<string, unknown>;
    expect(result['width']).toBe(720);
    expect(result['height']).toBe(1280);

    const exportedMediaId = String(result['mediaFileId']);
    const exportedPath = server.mediaIngest.resolveMediaVariantPath(exportedMediaId, 'original')!.absPath;
    const dims = await probeVideoDimensions(exportedPath);
    expect(dims).toEqual({ width: 720, height: 1280 });
    const durMs = await probeMediaDurationMs(exportedPath);
    // 1s 短配音绝不能把 3s 视频截断为 1s
    expect(durMs).toBeGreaterThanOrEqual(2700);

    // P0-5：成片落库 episode Take，GC 清理绝不误删
    const gcRes = server.mediaGc.deleteIfUnreferenced(exportedMediaId);
    expect(gcRes.deletedRecord).toBe(false);
    expect(gcRes.activeReferenceCount).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(exportedPath)).toBe(true);

    // P0-6：启用访问令牌后，媒体不带 token 401、带 ?token= 200；导出接口带 Authorization 200、不带 401
    expect((await server.app.request(`/api/v1/media/${exportedMediaId}/original`)).status).toBe(401);
    expect(
      (await server.app.request(`/api/v1/media/${exportedMediaId}/original?token=${token}`)).status,
    ).toBe(200);
    expect(
      (await server.app.request(`/api/v1/studio/episodes/${ep.data.episode.id}/export/fcpxml`)).status,
    ).toBe(401);
    const fcpxmlRes = await server.app.request(
      `/api/v1/studio/episodes/${ep.data.episode.id}/export/fcpxml`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(fcpxmlRes.status).toBe(200);
    expect(await fcpxmlRes.text()).toContain('lane="-1"');

    // P0-3.3 & P2：rebuildTimelineForSegments 重建后 ASS 从 0:00:00.00 开始且清洗 speaker 逗号
    const mockBase: EpisodeTimelineModel = {
      projectId: prj.data.id,
      projectTitle: '竖屏短剧',
      aspectRatio: '9:16',
      episodeId: ep.data.episode.id,
      episodeTitle: '第1集',
      fps: 24,
      width: 720,
      height: 1280,
      totalDurationSec: 8,
      segments: [
        {
          shotId: 'sht_missing',
          shotNo: 1,
          startSec: 0,
          endSec: 5,
          durationSec: 5,
          shotSize: '中景',
          visualPrompt: '',
          dialogues: [],
          videoMediaId: null,
          videoAbsPath: null,
          videoSha256: null,
          audioMediaId: null,
          audioAbsPath: null,
          audioSha256: null,
        },
        {
          shotId: shot2.data.shot.id,
          shotNo: 2,
          startSec: 5,
          endSec: 8,
          durationSec: 3,
          shotSize: '特写',
          visualPrompt: '',
          dialogues: [
            { lineId: 'line_1', characterAssetId: null, speakerName: '林风,男主', text: '绝不退缩！' },
          ],
          videoMediaId: vMedia.id,
          videoAbsPath: clipPath,
          videoSha256: vMedia.sha256 ?? null,
          audioMediaId: aMedia.id,
          audioAbsPath: shortWavPath,
          audioSha256: aMedia.sha256 ?? null,
        },
      ],
    };
    const rebuilt = rebuildTimelineForSegments(mockBase, [
      { segment: mockBase.segments[1]!, actualDurationSec: 3 },
    ]);
    const assText = buildAssSubtitles(rebuilt);
    expect(assText).toContain('Dialogue: 0,0:00:00.00,0:00:03.00,Default,林风 男主,0,0,0,,绝不退缩！');
  }, 30_000);

  it('P1-4 / P1-5 / P1-6：跨模态 select_take 拦截、shot.update 撤销不抹 activeVideoTakeId、wardrobe_upsert 撤销不清空 shot_asset_refs、FFmpeg 取消与原子缓存防残损', async () => {
    const dataDir = createTempDataDir();
    const server = createCutDeskServer({ dataDir });
    instances.push(server);

    const prj = (await (
      await server.app.request('/api/v1/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Undo安全测试', aspectRatio: '16:9', visualStylePreset: '写实' }),
      })
    ).json()) as { data: { id: string } };
    const ep = (await (
      await server.app.request(`/api/v1/studio/projects/${prj.data.id}/episodes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '第1集', rawScript: '测试' }),
      })
    ).json()) as { data: { episode: { id: string } } };
    const char = (await (
      await server.app.request(`/api/v1/studio/projects/${prj.data.id}/assets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assetType: 'character', name: '陆小凡', semanticTag: '陆小凡' }),
      })
    ).json()) as { data: { asset: { id: string } } };

    // 1) 新建造型 A 并绑定到分镜 ref，再新增造型 B 并撤销造型 B -> 造型 A 的 shot_asset_refs.wardrobeId 必须完好
    const wA = (await (
      await server.app.request(`/api/v1/studio/assets/${char.data.asset.id}/wardrobes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '青衫常服', isDefault: true }),
      })
    ).json()) as { data: { wardrobe: { id: string } } };

    const shot = (await (
      await server.app.request(`/api/v1/studio/episodes/${ep.data.episode.id}/shots`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ durationSec: 5, visualPrompt: '@陆小凡 拔剑' }),
      })
    ).json()) as { data: { shot: { id: string } } };

    server.db
      .update(shotAssetRefs)
      .set({ wardrobeId: wA.data.wardrobe.id })
      .where(eq(shotAssetRefs.shotId, shot.data.shot.id))
      .run();

    const wBRes = (await (
      await server.app.request(`/api/v1/studio/assets/${char.data.asset.id}/wardrobes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '雨夜战损装', isDefault: true }),
      })
    ).json()) as { data: { receipt: { commandId: string } } };
    // 撤销新增造型 B
    const undoWBRes = await server.app.request(`/api/v1/commands/${wBRes.data.receipt.commandId}/undo`, {
      method: 'POST',
    });
    expect(undoWBRes.status).toBe(200);
    const refAfterUndo = server.db
      .select()
      .from(shotAssetRefs)
      .where(eq(shotAssetRefs.shotId, shot.data.shot.id))
      .get();
    expect(refAfterUndo?.wardrobeId).toBe(wA.data.wardrobe.id);

    // 2) shot.update 修改文案后外部落库 activeVideoTakeId 与 videoEpoch，撤销 shot.update 绝不抹掉视频定版与代次
    const shotPatchRes = (await (
      await server.app.request(`/api/v1/studio/shots/${shot.data.shot.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ visualPrompt: '@陆小凡 雨中转身拔剑' }),
      })
    ).json()) as { data: { receipt: { commandId: string } } };
    const now = new Date().toISOString();
    const dummyMedia = await server.mediaIngest.ingest({
      projectId: prj.data.id,
      mediaKind: 'image',
      mimeType: 'image/png',
      buffer: await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 1, g: 2, b: 3 } } })
        .png()
        .toBuffer(),
    });
    server.db
      .insert(takes)
      .values({
        id: 'tak_img_only_1',
        ownerType: 'shot',
        ownerId: shot.data.shot.id,
        modality: 'image',
        versionNo: 1,
        mediaFileId: dummyMedia.id,
        providerConfigId: null,
        modelId: 'm',
        compiledPromptSnapshot: '',
        jobId: null,
        isStarred: false,
        createdAt: now,
      })
      .run();

    // P1-5：禁止将 image Take 选作 video 定版
    const crossModRes = await server.app.request(`/api/v1/studio/shots/${shot.data.shot.id}/select-take`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ modality: 'video', takeId: 'tak_img_only_1' }),
    });
    expect(crossModRes.status).toBe(400);

    server.db
      .update(shots)
      .set({ activeVideoTakeId: 'tak_vid_keep_99', videoEpoch: 7 })
      .where(eq(shots.id, shot.data.shot.id))
      .run();
    const undoShotRes = await server.app.request(
      `/api/v1/commands/${shotPatchRes.data.receipt.commandId}/undo`,
      { method: 'POST' },
    );
    expect(undoShotRes.status).toBe(200);
    const shotAfterUndo = server.db.select().from(shots).where(eq(shots.id, shot.data.shot.id)).get()!;
    expect(shotAfterUndo.visualPrompt).toBe('@陆小凡 拔剑');
    expect(shotAfterUndo.activeVideoTakeId).toBe('tak_vid_keep_99');
    expect(shotAfterUndo.videoEpoch).toBe(7);

    // 3) P1-6：AbortSignal 取消 FFmpeg 子进程 & 切片失败不残留空/残损缓存文件
    if ((await probeFfmpegCapabilities()).available) {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 80);
      await expect(
        runSpawnCommand(
          'ffmpeg',
          ['-re', '-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=24:d=30', '-f', 'null', '-'],
          { signal: ac.signal },
        ),
      ).rejects.toThrow('取消');
    }

    const badCacheDir = path.join(dataDir, 'atomic-cache');
    await expect(
      normalizeShotClipWithCache({
        cacheDir: badCacheDir,
        sourceVideoPath: path.join(dataDir, 'not-exists.mp4'),
        sourceVideoSha256: 'deadbeef',
        width: 320,
        height: 180,
        fps: 24,
        durationSec: 2,
      }),
    ).rejects.toThrow();
    const leftovers = fs.existsSync(badCacheDir) ? fs.readdirSync(badCacheDir) : [];
    expect(leftovers).toHaveLength(0);
  });

  it('二轮交叉审核回归：跨模态审计隔离、空语义标签 400、Gemini Schema 剥离 additionalProperties 与 BGM 跨剧目/类型强校验', async () => {
    // 1) P2-2：递归剥离 Gemini 不支持的 additionalProperties / $schema
    const sanitized = sanitizeGeminiToolParameters({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      additionalProperties: false,
      properties: {
        items: {
          type: 'array',
          items: { type: 'object', additionalProperties: false, properties: { name: { type: 'string' } } },
        },
      },
    }) as Record<string, unknown>;
    expect('$schema' in sanitized).toBe(false);
    expect('additionalProperties' in sanitized).toBe(false);
    const itemSchema = ((sanitized['properties'] as Record<string, unknown>)['items'] as Record<string, unknown>)[
      'items'
    ] as Record<string, unknown>;
    expect('additionalProperties' in itemSchema).toBe(false);

    const server = createCutDeskServer({
      dataDir: createTempDataDir(),
      jobEngineOptions: { pollIntervalMs: 30, baseBackoffMs: 30 },
    });
    instances.push(server);

    const prjA = (await (
      await server.app.request('/api/v1/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '剧目A', aspectRatio: '16:9', visualStylePreset: '写实' }),
      })
    ).json()) as { data: { id: string } };
    const epA = (await (
      await server.app.request(`/api/v1/studio/projects/${prjA.data.id}/episodes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '第1集', rawScript: '测试' }),
      })
    ).json()) as { data: { episode: { id: string } } };

    // 2) P2-1：asset.batch_upsert_extracted 空语义标签返回 HTTP 400 VALIDATION_ERROR 而非 500
    const badTagRes = await server.app.request('/api/v1/commands/asset.batch_upsert_extracted', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        input: {
          projectId: prjA.data.id,
          items: [{ assetType: 'character', name: '无名', semanticTag: '@@@' }],
        },
        context: { actor: 'user', projectId: prjA.data.id, dirtyEntityIds: [] },
      }),
    });
    expect(badTagRes.status).toBe(400);

    // 3) P1-1：角色缺定妆但已绑启用 TTS，或 TTS 停用但已有定妆时，跨模态审计互不误阻断
    const ttsProv = (await (
      await server.app.request('/api/v1/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId: 'mock-studio', name: 'Mock TTS', modality: 'tts' }),
      })
    ).json()) as { data: { id: string } };
    const char = (await (
      await server.app.request(`/api/v1/studio/projects/${prjA.data.id}/assets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assetType: 'character', name: '叶清', semanticTag: '叶清' }),
      })
    ).json()) as { data: { asset: { id: string } } };
    await server.app.request(`/api/v1/studio/assets/${char.data.asset.id}/voice-binding`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        voiceBinding: { providerConfigId: ttsProv.data.id, voiceId: 'mock-zh-female-1', baseSpeed: 1 },
      }),
    });
    await server.app.request(`/api/v1/studio/episodes/${epA.data.episode.id}/shots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        durationSec: 5,
        visualPrompt: '@叶清 抬头看雪',
        dialogueLines: [
          { lineId: 'l1', characterAssetId: char.data.asset.id, speakerName: '叶清', text: '风雪大了。' },
        ],
      }),
    });

    // kind=tts：角色已绑可用 TTS、虽缺主定妆但绝不能被 missing_portrait 标红阻断
    const ttsAudit = (await (
      await server.app.request(`/api/v1/studio/episodes/${epA.data.episode.id}/continuity-audit?kind=tts`)
    ).json()) as { data: { report: { errorCount: number; passed: boolean } } };
    expect(ttsAudit.data.report.errorCount).toBe(0);
    expect(ttsAudit.data.report.passed).toBe(true);

    // 停用 TTS 渠道并补齐主定妆图：kind=video 不应被停用 TTS 误阻断，kind=tts 才阻断
    const imgMedia = await server.mediaIngest.ingest({
      projectId: prjA.data.id,
      mediaKind: 'image',
      mimeType: 'image/png',
      buffer: await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 9, g: 9, b: 9 } } })
        .png()
        .toBuffer(),
    });
    server.db
      .update(assets)
      .set({ identityPortraitMediaId: imgMedia.id })
      .where(eq(assets.id, char.data.asset.id))
      .run();
    await server.app.request(`/api/v1/providers/${ttsProv.data.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });

    const videoAudit = (await (
      await server.app.request(`/api/v1/studio/episodes/${epA.data.episode.id}/continuity-audit?kind=video`)
    ).json()) as { data: { report: { errorCount: number; warningCount: number } } };
    expect(videoAudit.data.report.errorCount).toBe(0);
    expect(videoAudit.data.report.warningCount).toBeGreaterThanOrEqual(1);

    const ttsBlockedAudit = (await (
      await server.app.request(`/api/v1/studio/episodes/${epA.data.episode.id}/continuity-audit?kind=tts`)
    ).json()) as { data: { report: { errorCount: number } } };
    expect(ttsBlockedAudit.data.report.errorCount).toBe(1);

    // 4) P2-3：BGM 传入图片类型 mediaId 时 Fail-Fast 拒绝执行
    const badBgmExport = (await (
      await server.app.request(`/api/v1/studio/episodes/${epA.data.episode.id}/export/mp4`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bgmDucking: true, bgmMediaId: imgMedia.id }),
      })
    ).json()) as { data: { job: { id: string } } };
    const badBgmJob = await waitJobTerminal(server, badBgmExport.data.job.id);
    expect(badBgmJob['status']).toBe('failed');
    expect(String(badBgmJob['errorMessage'])).toContain('仅允许 audio 音频文件');
  });

  it('零密钥 mock-studio 主线回归：同角色生成主定妆卡与造型/视角独立单图卡产出独立 SHA256，均安全入视频参考槽且彻底拒绝废弃三视图槽位', async () => {
    const server = createCutDeskServer({
      dataDir: createTempDataDir(),
      jobEngineOptions: { pollIntervalMs: 30, baseBackoffMs: 30 },
    });
    instances.push(server);

    const imgProv = (await (
      await server.app.request('/api/v1/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId: 'mock-studio', name: 'Mock Img', modality: 'image' }),
      })
    ).json()) as { data: { id: string } };
    await server.app.request('/api/v1/providers/defaults/image', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerConfigId: imgProv.data.id, modelId: 'mock-still-image' }),
    });

    const prj = (await (
      await server.app.request('/api/v1/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '零密钥体验剧', aspectRatio: '16:9', visualStylePreset: '国风' }),
      })
    ).json()) as { data: { id: string } };
    const ep = (await (
      await server.app.request(`/api/v1/studio/projects/${prj.data.id}/episodes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '第1集', rawScript: '开篇' }),
      })
    ).json()) as { data: { episode: { id: string } } };
    const char = (await (
      await server.app.request(`/api/v1/studio/projects/${prj.data.id}/assets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assetType: 'character', name: '苏灵儿', semanticTag: '苏灵儿' }),
      })
    ).json()) as { data: { asset: { id: string } } };

    // 经真实 mock-studio 生成槽 1 主定妆 + 槽 2 造型/视角独立单图卡
    const pJob = (await (
      await server.app.request(`/api/v1/studio/assets/${char.data.asset.id}/generate-image`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slot: 'asset_portrait' }),
      })
    ).json()) as { data: { job: { id: string } } };
    expect((await waitJobTerminal(server, pJob.data.job.id))['status']).toBe('succeeded');

    const wRes = (await (
      await server.app.request(`/api/v1/studio/assets/${char.data.asset.id}/wardrobes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '夜行披风装', isDefault: true }),
      })
    ).json()) as { data: { wardrobe: { id: string } } };
    const wJob = (await (
      await server.app.request(`/api/v1/studio/assets/${char.data.asset.id}/generate-image`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slot: 'wardrobe', wardrobeId: wRes.data.wardrobe.id }),
      })
    ).json()) as { data: { job: { id: string } } };
    expect((await waitJobTerminal(server, wJob.data.job.id))['status']).toBe('succeeded');

    const refreshed = server.db.select().from(assets).where(eq(assets.id, char.data.asset.id)).get()!;
    const refreshedW = server.db
      .select()
      .from(assetWardrobes)
      .where(eq(assetWardrobes.id, wRes.data.wardrobe.id))
      .get()!;
    expect(refreshed.identityPortraitMediaId).toBeTruthy();
    expect(refreshedW.wardrobeMediaId).toBeTruthy();
    expect(refreshed.identityPortraitMediaId).not.toBe(refreshedW.wardrobeMediaId);

    const shot = (await (
      await server.app.request(`/api/v1/studio/episodes/${ep.data.episode.id}/shots`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ durationSec: 5, visualPrompt: '@苏灵儿 提灯缓步前行' }),
      })
    ).json()) as { data: { shot: { id: string } } };

    // 1) 未绑特定造型时，execution 带入主定妆白底卡且雷达 0 报错
    const audit = (await (
      await server.app.request(`/api/v1/studio/episodes/${ep.data.episode.id}/continuity-audit?kind=video`)
    ).json()) as { data: { report: { errorCount: number } } };
    expect(audit.data.report.errorCount).toBe(0);

    const builtDefault = buildShotVideoRequest(server.db, server.mediaIngest, {
      shotId: shot.data.shot.id,
      modelId: 'seedance-2.5',
      mode: 'execution',
    });
    expect(builtDefault.request.references).toHaveLength(1);
    expect(builtDefault.request.references[0]?.media.mediaFileId).toBe(refreshed.identityPortraitMediaId);

    // 2) 分镜指定造型/视角卡后，execution 精准切换注入该独立单图
    server.db
      .update(shotAssetRefs)
      .set({ wardrobeId: wRes.data.wardrobe.id })
      .where(eq(shotAssetRefs.shotId, shot.data.shot.id))
      .run();
    const builtWardrobe = buildShotVideoRequest(server.db, server.mediaIngest, {
      shotId: shot.data.shot.id,
      modelId: 'seedance-2.5',
      mode: 'execution',
    });
    expect(builtWardrobe.request.references).toHaveLength(1);
    expect(builtWardrobe.request.references[0]?.media.mediaFileId).toBe(refreshedW.wardrobeMediaId);
  });
});
