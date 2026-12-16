import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createCutDeskServer } from '../src/app.js';
import { assetWardrobes, assets, takes } from '../src/db/schema/index.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-m13-test-'));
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

describe('M1.3 四维一致性资产工坊：单人双槽出图、Pi 资产提炼与动态精确 TTS 绑定', () => {
  it('主定妆卡与造型/视角独立单图卡入库（含不可变 takes）、拒绝废弃三视图槽位、Pi 提炼资产与动态 TTS 绑定', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      // 载入样片项目 + 配置 mock-studio text / image / tts 默认路由
      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const sample = (await sampleRes.json()) as { data: { projectId: string } };
      const projectId = sample.data.projectId;

      const createAndBind = async (modality: 'text' | 'image' | 'tts', modelId: string) => {
        const p = (await (
          await server.app.request('/api/v1/providers', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              providerId: 'mock-studio',
              name: `Mock ${modality}`,
              modality,
              defaultModel: modelId,
            }),
          })
        ).json()) as { data: { id: string } };
        await server.app.request(`/api/v1/providers/defaults/${modality}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ providerConfigId: p.data.id, modelId }),
        });
        return p.data.id;
      };

      await createAndBind('text', 'mock-director-text');
      const imgCfgId = await createAndBind('image', 'mock-still-image');
      const ttsCfgId = await createAndBind('tts', 'mock-voice-tts');

      // 1. 经 PiTaskRunner + character-and-asset-design 提炼剧本资产
      const extractRes = await server.app.request(`/api/v1/studio/projects/${projectId}/assets/extract`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(extractRes.status).toBe(200);
      const extractJson = (await extractRes.json()) as { data: { digest: { skillId: string } } };
      expect(extractJson.data.digest.skillId).toBe('character-and-asset-design');

      const hero = server.db
        .select()
        .from(assets)
        .where(eq(assets.projectId, projectId))
        .all()
        .find((a) => a.assetType === 'character')!;
      expect(hero).toBeDefined();

      // 2. 生成槽 1（主定妆白底卡）与槽 2（造型/视角独立单图卡），验证产图独立且均写入不可变 takes，并拒绝废弃三视图槽位
      const portraitJobRes = await server.app.request(`/api/v1/studio/assets/${hero.id}/generate-image`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slot: 'asset_portrait' }),
      });
      expect(portraitJobRes.status).toBe(202);
      const portraitJob = (await portraitJobRes.json()) as { data: { job: { id: string } } };
      const donePortrait = await waitForJobTerminal(server, portraitJob.data.job.id);
      expect(donePortrait['status']).toBe('succeeded');

      // 已废止的 asset_turnaround 槽位必须返回 400
      const legacySlotRes = await server.app.request(`/api/v1/studio/assets/${hero.id}/generate-image`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slot: 'asset_turnaround' }),
      });
      expect(legacySlotRes.status).toBe(400);

      // 创建并生成槽 2 造型/独立视角单图卡
      const wardrobeRes = await server.app.request(`/api/v1/studio/assets/${hero.id}/wardrobes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '玄黑战甲·背影独立单图',
          promptText: '单人背影全身，玄黑战甲，纯净白底',
        }),
      });
      expect(wardrobeRes.status).toBe(201);
      const wardrobeData = (await wardrobeRes.json()) as { data: { wardrobe: { id: string } } };
      const wardrobeId = wardrobeData.data.wardrobe.id;
      const wardrobeJobRes = await server.app.request(`/api/v1/studio/assets/${hero.id}/generate-image`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slot: 'wardrobe', wardrobeId }),
      });
      expect(wardrobeJobRes.status).toBe(202);
      const wardrobeJob = (await wardrobeJobRes.json()) as { data: { job: { id: string } } };
      const doneWardrobe = await waitForJobTerminal(server, wardrobeJob.data.job.id);
      expect(doneWardrobe['status']).toBe('succeeded');

      const refreshedHero = server.db.select().from(assets).where(eq(assets.id, hero.id)).get()!;
      const refreshedWardrobe = server.db
        .select()
        .from(assetWardrobes)
        .where(eq(assetWardrobes.id, wardrobeId))
        .get()!;
      expect(refreshedHero.identityPortraitMediaId).toBeTruthy();
      expect(refreshedWardrobe.wardrobeMediaId).toBeTruthy();
      expect(refreshedHero.identityPortraitMediaId).not.toBe(refreshedWardrobe.wardrobeMediaId);
      const heroTakes = server.db.select().from(takes).where(eq(takes.ownerId, hero.id)).all();
      const wardrobeTakes = server.db.select().from(takes).where(eq(takes.ownerId, wardrobeId)).all();
      expect(heroTakes).toHaveLength(1);
      expect(wardrobeTakes).toHaveLength(1);

      // 3. 动态读取已启用 TTS 渠道与音色列表 + 实时试听
      const ttsListRes = await server.app.request('/api/v1/studio/tts/channels');
      expect(ttsListRes.status).toBe(200);
      const ttsListJson = (await ttsListRes.json()) as {
        data: Array<{ providerConfigId: string; voices: Array<{ voiceId: string }> }>;
      };
      expect(ttsListJson.data).toHaveLength(1);
      expect(ttsListJson.data[0]!.voices.length).toBeGreaterThan(0);

      const previewRes = await server.app.request('/api/v1/studio/tts/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerConfigId: ttsCfgId,
          voiceId: ttsListJson.data[0]!.voices[0]!.voiceId,
          text: '剑气破阵！',
        }),
      });
      expect(previewRes.status).toBe(200);
      const previewJson = (await previewRes.json()) as { data: { audioBase64: string } };
      expect(previewJson.data.audioBase64.length).toBeGreaterThan(10);

      // 4. 精确 TTS 渠道绑定：传入 image 渠道 ID 必须 Fail-Fast 拒绝（严禁跨模态串台）
      const wrongBindRes = await server.app.request(`/api/v1/studio/assets/${hero.id}/voice-binding`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          voiceBinding: { providerConfigId: imgCfgId, voiceId: 'alloy', baseSpeed: 1.0 },
        }),
      });
      expect(wrongBindRes.status).toBe(400);

      const okBindRes = await server.app.request(`/api/v1/studio/assets/${hero.id}/voice-binding`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          voiceBinding: {
            providerConfigId: ttsCfgId,
            voiceId: ttsListJson.data[0]!.voices[0]!.voiceId,
            baseSpeed: 1.1,
          },
        }),
      });
      expect(okBindRes.status).toBe(200);
      const boundAsset = server.db.select().from(assets).where(eq(assets.id, hero.id)).get()!;
      expect(boundAsset.voiceBindingJson).toContain(ttsCfgId);
    } finally {
      server.close();
    }
  });
});
