import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { asc, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createCutDeskServer } from '../src/app.js';
import { episodes, shots } from '../src/db/schema/index.js';
import { probeFfmpegCapabilities } from '../src/media/ffmpeg-runner.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-m15-test-'));
  tempDirs.push(dir);
  return dir;
}

async function waitForJobTerminal(
  server: ReturnType<typeof createCutDeskServer>,
  jobId: string,
): Promise<Record<string, unknown>> {
  for (let i = 0; i < 120; i += 1) {
    const res = await server.app.request(`/api/v1/jobs/${jobId}`);
    const json = (await res.json()) as { data: Record<string, unknown> };
    const status = String(json.data['status']);
    if (status === 'succeeded' || status === 'failed' || status === 'cancelled') {
      return json.data;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`任务 ${jobId} 超时未完成`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('M1.5 LGPL 合规硬件加速成片合成、镜头级哈希缓存与多格式工业交付', () => {
  it('导出 FCPXML 1.10 / SRT / ASS / 独立可插拔剪映草稿，并跑通真实 FFmpeg 成片合成与二次切片缓存命中', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
      jobEngineOptions: { pollIntervalMs: 25 },
    });

    try {
      // 1. 探测导出能力与独立可插拔插件
      const capRes = await server.app.request('/api/v1/studio/export/capabilities');
      expect(capRes.status).toBe(200);
      const capJson = (await capRes.json()) as {
        data: {
          ffmpeg: { available: boolean; selectedVideoEncoder: string };
          optionalPlugins: Array<{ id: string }>;
        };
      };
      expect(capJson.data.optionalPlugins.some((p) => p.id === 'jianying-draft')).toBe(true);
      expect(capJson.data.ffmpeg.selectedVideoEncoder).not.toBe('libx264');

      // 2. 载入样片项目并校验 FCPXML / SRT / ASS / 剪映草稿插件导出
      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const sample = (await sampleRes.json()) as { data: { projectId: string } };
      const projectId = sample.data.projectId;
      const ep = server.db.select().from(episodes).where(eq(episodes.projectId, projectId)).get()!;
      const shotList = server.db
        .select()
        .from(shots)
        .where(eq(shots.episodeId, ep.id))
        .orderBy(asc(shots.shotNo))
        .all();

      const srtText = await (await server.app.request(`/api/v1/studio/episodes/${ep.id}/export/srt`)).text();
      expect(srtText).toContain('00:00:');
      expect(srtText).toContain('山门阵眼已破');

      const assText = await (await server.app.request(`/api/v1/studio/episodes/${ep.id}/export/ass`)).text();
      expect(assText).toContain('[V4+ Styles]');
      expect(assText).toContain('Dialogue:');

      const fcpxml = await (await server.app.request(`/api/v1/studio/episodes/${ep.id}/export/fcpxml`)).text();
      expect(fcpxml).toContain('<fcpxml version="1.10">');
      expect(fcpxml).toContain('<asset-clip');

      const jyRes = await server.app.request(
        `/api/v1/studio/episodes/${ep.id}/export/plugin/jianying-draft`,
      );
      expect(jyRes.status).toBe(200);
      const jyJson = (await jyRes.json()) as {
        pluginId: string;
        draftContent: { tracks: unknown[] };
      };
      expect(jyJson.pluginId).toBe('jianying-draft');
      expect(jyJson.draftContent.tracks.length).toBeGreaterThanOrEqual(2);

      // 3. 若宿主机存在 FFmpeg，生成前 2 镜演练视频并跑通真实 MP4 合成 + 二次导出 100% 命中切片缓存
      const hostCaps = await probeFfmpegCapabilities();
      if (!hostCaps.available) return;

      const vidProv = (await (
        await server.app.request('/api/v1/providers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            providerId: 'mock-studio',
            name: 'Mock Video',
            modality: 'video',
            defaultModel: 'mock-seedance-2.5',
          }),
        })
      ).json()) as { data: { id: string } };
      await server.app.request('/api/v1/providers/defaults/video', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerConfigId: vidProv.data.id, modelId: 'mock-seedance-2.5' }),
      });

      const batchGen = (await (
        await server.app.request('/api/v1/studio/shots/batch-generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId,
            episodeId: ep.id,
            shotIds: [shotList[0]!.id, shotList[1]!.id],
            kind: 'video',
          }),
        })
      ).json()) as { data: { jobs: Array<{ id: string }> } };
      for (const j of batchGen.data.jobs) {
        const done = await waitForJobTerminal(server, j.id);
        expect(done['status']).toBe('succeeded');
      }

      // 第一次合成：2 镜均为首次转码（cacheMisses=2, cacheHits=0）
      const exp1Res = await server.app.request(`/api/v1/studio/episodes/${ep.id}/export/mp4`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: '720p', fps: 24, normalizeLoudness: true }),
      });
      expect(exp1Res.status).toBe(202);
      const exp1Job = (await exp1Res.json()) as { data: { job: { id: string } } };
      const exp1Done = await waitForJobTerminal(server, exp1Job.data.job.id);
      expect(exp1Done['status']).toBe('succeeded');
      const exp1Result = exp1Done['result'] as {
        videoUrl: string;
        segmentCount: number;
        cacheHits: number;
        cacheMisses: number;
      };
      expect(exp1Result.segmentCount).toBe(2);
      expect(exp1Result.cacheMisses).toBe(2);
      expect(exp1Result.cacheHits).toBe(0);

      // 校验成片 MP4 支持 HTTP 206 Range 流式播放
      const rangeRes = await server.app.request(exp1Result.videoUrl, {
        headers: { Range: 'bytes=0-1023' },
      });
      expect(rangeRes.status).toBe(206);

      // 第二次重导出：未改动镜头 100% 命中内容哈希归一化切片缓存（cacheHits=2, cacheMisses=0）
      const exp2Res = await server.app.request(`/api/v1/studio/episodes/${ep.id}/export/mp4`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: '720p', fps: 24, normalizeLoudness: true }),
      });
      const exp2Job = (await exp2Res.json()) as { data: { job: { id: string } } };
      const exp2Done = await waitForJobTerminal(server, exp2Job.data.job.id);
      expect(exp2Done['status']).toBe('succeeded');
      const exp2Result = exp2Done['result'] as { cacheHits: number; cacheMisses: number };
      expect(exp2Result.cacheHits).toBe(2);
      expect(exp2Result.cacheMisses).toBe(0);
    } finally {
      server.close();
    }
  }, 30_000);
});
