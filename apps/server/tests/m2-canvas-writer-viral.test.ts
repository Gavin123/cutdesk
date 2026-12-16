import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createCutDeskServer } from '../src/app.js';
import { directorMemories } from '../src/db/schema/agent.js';
import { commandHistory, projects, providerConfigs } from '../src/db/schema/foundation.js';
import { assets, episodes, shots, takes } from '../src/db/schema/production.js';
import {
  detectVideoMimeFromBuffer,
  extractDirectVideoFromHtml,
  importVideoFromUrl,
} from '../src/media/viral-url-importer.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-m2-cwv-'));
  tempDirs.push(dir);
  return dir;
}

async function waitForJobTerminal(
  server: ReturnType<typeof createCutDeskServer>,
  jobId: string,
): Promise<Record<string, unknown>> {
  for (let i = 0; i < 40; i += 1) {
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

describe('M2.3 / M2.4 / M2.5：单源无限画布 PromoteTakeToShot、Writer 四阶段编剧与 Viral FFmpeg 真实拉片', () => {
  it('M2.3 无限画布：自动投影实体、自由节点生图入 takes、PromoteTakeToShot 晋升正式分镜且支持完整 Undo/Redo', async () => {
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

      // 绑定 mock-studio 图像渠道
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

      // 1. 自动投影当前集资产与分镜（静默写入，严禁刷爆 command_history 撤销栈）
      const histCountBeforeSync = server.db
        .select()
        .from(commandHistory)
        .where(eq(commandHistory.projectId, projectId))
        .all().length;
      const syncRes = await server.app.request(`/api/v1/studio/projects/${projectId}/canvas/sync-projections`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ episodeId }),
      });
      expect(syncRes.status).toBe(200);
      const syncJson = (await syncRes.json()) as { data: { createdCount: number } };
      expect(syncJson.data.createdCount).toBeGreaterThan(0);
      const histCountAfterSync = server.db
        .select()
        .from(commandHistory)
        .where(eq(commandHistory.projectId, projectId))
        .all().length;
      expect(histCountAfterSync).toBe(histCountBeforeSync);

      // 2. 新建自由试验节点并触发出图
      const createNodeRes = await server.app.request(`/api/v1/studio/projects/${projectId}/canvas/nodes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          episodeId,
          nodeKind: 'freeform',
          x: 500,
          y: 220,
          freeformPayload: { title: '光影实验 A', prompt: '青橙雨夜特写测试' },
        }),
      });
      expect(createNodeRes.status).toBe(201);
      const nodeId = ((await createNodeRes.json()) as { data: { output: { id: string } } }).data.output.id;

      // 传入已停用或非图像 providerConfigIds 必须 Fail-Fast 返回 400（禁止静默跳过）
      const disabledImg = (await (
        await server.app.request('/api/v1/providers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            providerId: 'mock-studio',
            name: '已停用图渠道',
            modality: 'image',
            defaultModel: 'mock-still-image',
          }),
        })
      ).json()) as { data: { id: string } };
      server.db
        .update(providerConfigs)
        .set({ enabled: false })
        .where(eq(providerConfigs.id, disabledImg.data.id))
        .run();
      const badGenRes = await server.app.request(`/api/v1/studio/canvas/nodes/${nodeId}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: '测试', providerConfigIds: [disabledImg.data.id] }),
      });
      expect(badGenRes.status).toBe(400);

      const genRes = await server.app.request(`/api/v1/studio/canvas/nodes/${nodeId}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: '青橙雨夜特写测试' }),
      });
      expect(genRes.status).toBe(202);
      const jobId = ((await genRes.json()) as { data: { jobs: Array<{ id: string }> } }).data.jobs[0]!.id;
      const doneJob = await waitForJobTerminal(server, jobId);
      expect(doneJob['status']).toBe('succeeded');

      const canvasTakes = server.db.select().from(takes).where(eq(takes.ownerId, nodeId)).all();
      expect(canvasTakes).toHaveLength(1);
      const freeformTakeId = canvasTakes[0]!.id;

      // 3. 一键 PromoteTakeToShot 晋升至正式分镜 #1，并验证 Undo / Redo 精准回滚与重演
      const targetShot = server.db.select().from(shots).where(eq(shots.episodeId, episodeId)).all()[0]!;
      const prevActiveImg = targetShot.activeImageTakeId;

      const promoteRes = await server.app.request('/api/v1/studio/canvas/promote-take', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceTakeId: freeformTakeId, targetShotId: targetShot.id }),
      });
      expect(promoteRes.status).toBe(200);
      const promoteJson = (await promoteRes.json()) as {
        data: { receipt: { commandId: string }; output: { promotedTakeId: string } };
      };
      const promotedTakeId = promoteJson.data.output.promotedTakeId;

      const shotAfterPromote = server.db.select().from(shots).where(eq(shots.id, targetShot.id)).get()!;
      expect(shotAfterPromote.activeImageTakeId).toBe(promotedTakeId);

      // Undo 撤销晋升
      const undoRes = await server.app.request(
        `/api/v1/commands/${promoteJson.data.receipt.commandId}/undo`,
        { method: 'POST' },
      );
      expect(undoRes.status).toBe(200);
      const shotAfterUndo = server.db.select().from(shots).where(eq(shots.id, targetShot.id)).get()!;
      expect(shotAfterUndo.activeImageTakeId).toBe(prevActiveImg);

      // Redo 重做晋升
      const redoRes = await server.app.request(
        `/api/v1/commands/${promoteJson.data.receipt.commandId}/redo`,
        { method: 'POST' },
      );
      expect(redoRes.status).toBe(200);
      const shotAfterRedo = server.db.select().from(shots).where(eq(shots.id, targetShot.id)).get()!;
      expect(shotAfterRedo.activeImageTakeId).toBe(promotedTakeId);
    } finally {
      server.close();
    }
  });

  it('M2.4 Writer Studio 四阶段编剧（灵感 -> 圣经 -> 大纲 -> 剧本 -> 医生诊断）一键转正入集并沉淀长期记忆', async () => {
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

      // 未绑定默认 text 渠道时，Writer 必须 Fail-Fast 返回 HTTP 400（严禁静默落入 Mock）
      const unconfiguredRes = await server.app.request('/api/v1/writer/sparks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idea: '未配置渠道时应当拒绝静默降级' }),
      });
      expect(unconfiguredRes.status).toBe(400);

      // 显式绑定 mock-studio 默认 text 渠道后执行四阶段编剧全链路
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

      const sparksRes = await server.app.request('/api/v1/writer/sparks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idea: '古剑客在暴雨古刹识破冒名顶替阴谋', genre: '武侠悬疑' }),
      });
      expect(sparksRes.status).toBe(200);
      const spark = ((await sparksRes.json()) as { data: { options: Array<Record<string, unknown>> } }).data
        .options[0]!;

      const bibleRes = await server.app.request('/api/v1/writer/story-bible', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ spark, episodeCount: 2 }),
      });
      expect(bibleRes.status).toBe(200);
      const bible = ((await bibleRes.json()) as { data: { bible: Record<string, unknown> } }).data.bible;

      const outlinesRes = await server.app.request('/api/v1/writer/outlines', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bible }),
      });
      expect(outlinesRes.status).toBe(200);
      const outline = ((await outlinesRes.json()) as { data: { outlines: Array<Record<string, unknown>> } })
        .data.outlines[0]!;

      const scriptRes = await server.app.request('/api/v1/writer/script', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bible, outline }),
      });
      expect(scriptRes.status).toBe(200);
      const scriptText = ((await scriptRes.json()) as { data: { scriptText: string } }).data.scriptText;
      expect(scriptText.length).toBeGreaterThan(20);

      const diagRes = await server.app.request('/api/v1/writer/diagnose', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scriptText, bible }),
      });
      expect(diagRes.status).toBe(200);
      const diagScore = ((await diagRes.json()) as { data: { report: { score: number } } }).data.report.score;
      expect(diagScore).toBeGreaterThanOrEqual(50);

      // 一键转入剧集与长期记忆
      const commitRes = await server.app.request(`/api/v1/writer/projects/${projectId}/commit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bible,
          episodeTitle: '编剧工坊转正首集',
          rawScript: scriptText,
          syncToMemories: true,
        }),
      });
      expect(commitRes.status).toBe(201);
      const commitData = ((await commitRes.json()) as { data: { episode: { id: string }; memoriesAdded: number } })
        .data;
      expect(commitData.memoriesAdded).toBeGreaterThan(0);

      const updatedProj = server.db.select().from(projects).where(eq(projects.id, projectId)).get()!;
      expect(updatedProj.storyBibleJson).toContain(String(bible['title']));
      const savedEp = server.db.select().from(episodes).where(eq(episodes.id, commitData.episode.id)).get();
      expect(savedEp?.title).toBe('编剧工坊转正首集');
      const mems = server.db.select().from(directorMemories).where(eq(directorMemories.projectId, projectId)).all();
      expect(mems.length).toBeGreaterThanOrEqual(commitData.memoriesAdded);
    } finally {
      server.close();
    }
  });

  it('M2.5 Viral Studio：受控视频入库 + 真实 FFmpeg 场景切点检测 + 一键套用配方生成新剧分镜骨架', async () => {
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

      // 未上传视频时必须 Fail-Fast 返回 HTTP 400（拒绝伪造 SAMPLE_CUTS）
      const missingMediaViral = await server.app.request('/api/v1/viral/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, sourceLabel: '无视频测试' }),
      });
      expect(missingMediaViral.status).toBe(400);

      // 未绑定默认 text 渠道时，Viral 拉片必须 Fail-Fast 返回 HTTP 400（禁止静默回退 Mock）
      const noTextViral = await server.app.request('/api/v1/viral/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, mediaFileId: 'med_01NOTEXT', sourceLabel: '无文本渠道测试' }),
      });
      expect(noTextViral.status).toBe(400);

      // 显式绑定 mock-studio 默认 text 渠道
      const txtCfg = (await (
        await server.app.request('/api/v1/providers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            providerId: 'mock-studio',
            name: 'Mock Text Viral',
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

      // 用真实 ffmpeg 生成含 3 段强色差切换的 6 秒 MP4（红 2s -> 绿 2s -> 蓝 2s）验证真实切点检测
      const probe = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' });
      let uploadedMediaId: string | undefined;
      if (probe.status === 0) {
        const videoPath = path.join(dataDir, 'test-cuts.mp4');
        const gen = spawnSync(
          'ffmpeg',
          [
            '-y',
            '-f',
            'lavfi',
            '-i',
            'color=c=red:s=160x90:d=2',
            '-f',
            'lavfi',
            '-i',
            'color=c=green:s=160x90:d=2',
            '-f',
            'lavfi',
            '-i',
            'color=c=blue:s=160x90:d=2',
            '-filter_complex',
            '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]',
            '-map',
            '[v]',
            '-c:v',
            'mpeg4',
            '-pix_fmt',
            'yuv420p',
            videoPath,
          ],
          { stdio: 'ignore' },
        );
        if (gen.status === 0 && fs.existsSync(videoPath)) {
          const mediaRef = await server.mediaIngest.ingest({
            projectId,
            mediaKind: 'video',
            mimeType: 'video/mp4',
            buffer: fs.readFileSync(videoPath),
          });
          uploadedMediaId = mediaRef.id;
        }
      }

      if (!uploadedMediaId) {
        const missingRes = await server.app.request('/api/v1/viral/analyze', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ projectId, sourceLabel: '无原片拒伪造切点', threshold: 0.25 }),
        });
        expect(missingRes.status).toBe(400);
        return;
      }

      const analyzeRes = await server.app.request('/api/v1/viral/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId,
          mediaFileId: uploadedMediaId,
          sourceLabel: '三段色差切点测试样片',
          threshold: 0.25,
        }),
      });
      expect(analyzeRes.status).toBe(200);
      const analyzeData = (
        (await analyzeRes.json()) as {
          data: {
            usedFfmpegDetection: boolean;
            report: { segments: Array<{ index: number; durationSec: number }> };
          };
        }
      ).data;

      if (uploadedMediaId) {
        expect(analyzeData.usedFfmpegDetection).toBe(true);
        expect(analyzeData.report.segments.length).toBeGreaterThanOrEqual(2);
      }

      // 一键套用配方生成新剧集与分镜骨架
      const applyRes = await server.app.request(`/api/v1/viral/projects/${projectId}/apply-recipe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          episodeTitle: '拉片复刻测试集',
          newThemePrompt: '暗黑赛博武侠',
          report: analyzeData.report,
        }),
      });
      expect(applyRes.status).toBe(201);
      const applyData = ((await applyRes.json()) as { data: { episodeId: string } }).data;
      const createdShots = server.db
        .select()
        .from(shots)
        .where(eq(shots.episodeId, applyData.episodeId))
        .all();
      expect(createdShots.length).toBe(analyzeData.report.segments.length);
      expect(createdShots[0]!.visualPrompt).toContain('暗黑赛博武侠');

      // P1-4：套用配方新建的场景资产 semanticTag 严禁携带前导 #（杜绝前端 ## 双重符号与失配）
      const projAssets = server.db.select().from(assets).where(eq(assets.projectId, projectId)).all();
      const recipeScene = projAssets.find((a) => a.semanticTag === '复刻主场景');
      expect(recipeScene).toBeDefined();
      expect(projAssets.some((a) => a.semanticTag.startsWith('#'))).toBe(false);
    } finally {
      server.close();
    }
  });

  it('Viral URL 导入器：支持直链 MP4 与网页 og:video 提取，拦截非法协议与伪造二进制并给出友好提示', async () => {
    // 最小合法 MP4 ftyp 头部魔数
    const fakeMp4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00]);
    expect(detectVideoMimeFromBuffer(fakeMp4)).toBe('video/mp4');
    expect(detectVideoMimeFromBuffer(Buffer.from('not-a-video'))).toBeNull();

    const parsedHtml = extractDirectVideoFromHtml(
      '<html><head><title>高燃古风反转样片</title><meta property="og:video" content="/cdn/demo.mp4" /></head></html>',
      'https://videos.example.com/watch/123',
    );
    expect(parsedHtml).toEqual({
      title: '高燃古风反转样片',
      videoUrl: 'https://videos.example.com/cdn/demo.mp4',
    });

    // 1) 直链 MP4 下载成功
    const direct = await importVideoFromUrl({
      rawUrl: 'https://cdn.example.com/clips/rain-fight.mp4',
      allowYtDlp: false,
      fetcher: async () => new Response(fakeMp4, { status: 200, headers: { 'content-type': 'video/mp4' } }),
    });
    expect(direct.resolvedVia).toBe('direct_url');
    expect(direct.mimeType).toBe('video/mp4');
    expect(direct.title).toBe('rain-fight');

    // 2) 网页自动提取 og:video 并拉取直链成功
    const viaPage = await importVideoFromUrl({
      rawUrl: 'https://videos.example.com/watch/123',
      allowYtDlp: false,
      fetcher: async (u) => {
        if (u.endsWith('/watch/123')) {
          return new Response(
            '<html><head><title>高燃古风反转样片</title><meta property="og:video" content="/cdn/demo.mp4" /></head></html>',
            { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
          );
        }
        expect(u).toBe('https://videos.example.com/cdn/demo.mp4');
        return new Response(fakeMp4, { status: 200, headers: { 'content-type': 'video/mp4' } });
      },
    });
    expect(viaPage.resolvedVia).toBe('webpage_extract');
    expect(viaPage.title).toBe('高燃古风反转样片');

    // 3) 非法协议、无直链页面与伪造视频内容均 Fail-Fast 报明确中文错误
    await expect(
      importVideoFromUrl({ rawUrl: 'file:///etc/passwd', allowYtDlp: false }),
    ).rejects.toThrow(/仅允许公开 http\/https/);
    await expect(
      importVideoFromUrl({
        rawUrl: 'https://platform.example.com/share/abc',
        allowYtDlp: false,
        fetcher: async () => new Response('<html><title>平台页</title></html>', { status: 200, headers: { 'content-type': 'text/html' } }),
      }),
    ).rejects.toThrow(/视频直链|yt-dlp/);
    await expect(
      importVideoFromUrl({
        rawUrl: 'https://cdn.example.com/fake.mp4',
        allowYtDlp: false,
        fetcher: async () => new Response('plain text body', { status: 200, headers: { 'content-type': 'application/octet-stream' } }),
      }),
    ).rejects.toThrow(/不是有效视频文件/);
  });
});
