import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { asc, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createCutDeskServer } from '../src/app.js';
import { episodes, shots, takes } from '../src/db/schema/index.js';
import { probeFfmpegCapabilities } from '../src/media/ffmpeg-runner.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-m14-test-'));
  tempDirs.push(dir);
  return dir;
}

async function waitForJobTerminal(
  server: ReturnType<typeof createCutDeskServer>,
  jobId: string,
): Promise<Record<string, unknown>> {
  for (let i = 0; i < 80; i += 1) {
    const res = await server.app.request(`/api/v1/jobs/${jobId}`);
    const json = (await res.json()) as { data: Record<string, unknown> };
    const status = String(json.data['status']);
    if (status === 'succeeded' || status === 'failed' || status === 'cancelled') {
      return json.data;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`任务 ${jobId} 超时未完成`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('M1.4 虚拟滚动分镜表后端引擎：Pre-Flight 一致性雷达、方言预览、多 Take 切换标脏与尾帧抽帧', () => {
  it('完整闭环：雷达检出缺定妆与超时长 -> 实时方言编译 -> 批量视频落 Take -> 上游切 Take 标脏下游 -> 尾帧抽帧解除标脏', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
      jobEngineOptions: { pollIntervalMs: 30 },
    });

    try {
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
      const shot1 = shotList[0]!;
      const shot2 = shotList[1]!;

      // 配置 mock-studio 默认视频渠道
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

      // 1. Pre-Flight 一致性雷达应检出角色缺少主定妆白底卡与缺少 TTS 绑定
      const auditRes = await server.app.request(
        `/api/v1/studio/episodes/${ep.id}/continuity-audit?modelId=veo-3`,
      );
      expect(auditRes.status).toBe(200);
      const auditJson = (await auditRes.json()) as {
        data: { report: { passed: boolean; issues: Array<{ code: string }> } };
      };
      expect(auditJson.data.report.passed).toBe(false);
      expect(auditJson.data.report.issues.some((i) => i.code === 'missing_portrait')).toBe(true);
      expect(auditJson.data.report.issues.some((i) => i.code === 'missing_tts_binding')).toBe(true);

      // 2. 实时方言编译预览：将 @陆小凡 / #青云大殿广场 编译为 seedance-native @图片N 槽位
      const previewRes = await server.app.request(`/api/v1/studio/shots/${shot1.id}/compile-preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelId: 'seedance-2.5' }),
      });
      expect(previewRes.status).toBe(200);
      const previewJson = (await previewRes.json()) as {
        data: { dialect: string; compiledPrompt: string; orderedImageSlots: unknown[] };
      };
      expect(previewJson.data.dialect).toBe('seedance-native');
      expect(previewJson.data.compiledPrompt).toContain('@图片1');
      expect(previewJson.data.orderedImageSlots.length).toBeGreaterThanOrEqual(2);

      // 3. 若宿主机存在 FFmpeg，为第 1 镜连续生成 2 个演练视频 Take，验证不可变历史、下游标脏与尾帧抽帧解脏
      if (!(await probeFfmpegCapabilities()).available) return;
      const gen1 = (await (
        await server.app.request('/api/v1/studio/shots/batch-generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ projectId, episodeId: ep.id, shotIds: [shot1.id], kind: 'video' }),
        })
      ).json()) as { data: { jobs: Array<{ id: string }> } };
      const done1 = await waitForJobTerminal(server, gen1.data.jobs[0]!.id);
      expect(done1['status']).toBe('succeeded');

      const gen2 = (await (
        await server.app.request('/api/v1/studio/shots/batch-generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ projectId, episodeId: ep.id, shotIds: [shot1.id], kind: 'video' }),
        })
      ).json()) as { data: { jobs: Array<{ id: string }> } };
      const done2 = await waitForJobTerminal(server, gen2.data.jobs[0]!.id);
      expect(done2['status']).toBe('succeeded');

      const shot1Takes = server.db.select().from(takes).where(eq(takes.ownerId, shot1.id)).all();
      expect(shot1Takes).toHaveLength(2);
      const shot2AfterGen = server.db.select().from(shots).where(eq(shots.id, shot2.id)).get()!;
      expect(shot2AfterGen.continuityStatus).toBe('stale_upstream');

      // 4. 为第 2 镜执行尾帧抽帧任务，验证成功落盘首帧 Take 并清除 stale_upstream 标脏
      const tailRes = await server.app.request(`/api/v1/studio/shots/${shot2.id}/extract-tail-frame`, {
        method: 'POST',
      });
      expect(tailRes.status).toBe(202);
      const tailJob = (await tailRes.json()) as { data: { job: { id: string } } };
      const tailDone = await waitForJobTerminal(server, tailJob.data.job.id);
      expect(tailDone['status']).toBe('succeeded');

      const shot2AfterTail = server.db.select().from(shots).where(eq(shots.id, shot2.id)).get()!;
      expect(shot2AfterTail.continuityStatus).toBe('ok');
      expect(shot2AfterTail.activeImageTakeId).toBeTruthy();

      // 5. 切换第 1 镜回 v1 视频 Take -> 再次自动标脏第 2 镜 -> Undo 还原第 2 镜回 ok
      const switchRes = await server.app.request(`/api/v1/studio/shots/${shot1.id}/select-take`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modality: 'video', takeId: shot1Takes[0]!.id }),
      });
      expect(switchRes.status).toBe(200);
      const switchJson = (await switchRes.json()) as { data: { receipt: { commandId: string } } };
      expect(
        server.db.select().from(shots).where(eq(shots.id, shot2.id)).get()!.continuityStatus,
      ).toBe('stale_upstream');

      await server.app.request(`/api/v1/commands/${switchJson.data.receipt.commandId}/undo`, {
        method: 'POST',
      });
      expect(
        server.db.select().from(shots).where(eq(shots.id, shot2.id)).get()!.continuityStatus,
      ).toBe('ok');
    } finally {
      server.close();
    }
  });
});
