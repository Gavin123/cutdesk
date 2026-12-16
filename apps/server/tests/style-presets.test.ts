import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BUILTIN_STYLE_PRESETS,
  compileCharacterStudioPrompt,
  compileImageStylePrompt,
  compileVideoPromptPlan,
  compileVideoStylePhrase,
  findBuiltinStylePreset,
  resolveVideoCapabilities,
} from '@cutdesk/providers';
import type { StylePreset, StylePresetCompilePreviewResult } from '@cutdesk/shared';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { createCutDeskServer } from '../src/app.js';
import { assets, episodes, projects, shots, takes } from '../src/db/schema/index.js';
import { buildShotVideoRequest } from '../src/engine/shot-video-builder.js';
import { createStylePresetsRoutes } from '../src/routes/style-presets.js';
import { updateStylePreset } from '../src/styles/style-preset-store.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-styles-test-'));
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
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`任务 ${jobId} 超时未完成`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('影视与视频画风双轨引擎（18 套内置目录 + 三轨角色棚拍 + 全链路 REST 与生成消费）', () => {
  it('18 套内置画风目录完整有序，全部配备 3 色色板与精确 15~28 字纯正向中文视频短语', () => {
    expect(BUILTIN_STYLE_PRESETS).toHaveLength(18);

    const liveAction = BUILTIN_STYLE_PRESETS.filter((p) => p.category === 'live_action');
    const animation = BUILTIN_STYLE_PRESETS.filter((p) => p.category === 'animation');
    const stylized = BUILTIN_STYLE_PRESETS.filter((p) => p.category === 'stylized');
    expect(liveAction).toHaveLength(8);
    expect(animation).toHaveLength(6);
    expect(stylized).toHaveLength(4);

    const slugs = new Set<string>();
    const phrases = new Set<string>();
    const DEFAULT_FALLBACK = '高清电影级镜头质感，统一冷暖光影与自然景深';

    BUILTIN_STYLE_PRESETS.forEach((preset, idx) => {
      expect(preset.sortOrder).toBe(idx + 1);
      expect(preset.isBuiltin).toBe(true);
      expect(preset.isActive).toBe(true);
      expect(preset.isLiveAction).toBe(preset.category === 'live_action');
      expect(preset.paletteColors).toHaveLength(3);
      for (const hex of preset.paletteColors) {
        expect(hex).toMatch(/^#[0-9A-Fa-f]{6}$/);
      }
      expect(preset.imagePrompt.length).toBeGreaterThan(30);
      expect(preset.negativePrompt.length).toBeGreaterThan(10);

      // 每套视频短语严格落在 15~28 字纯正向中文区间，零英文/负向词且不退化为默认句
      expect(preset.videoStylePhrase.length).toBeGreaterThanOrEqual(15);
      expect(preset.videoStylePhrase.length).toBeLessThanOrEqual(28);
      expect(preset.videoStylePhrase).not.toMatch(/[A-Za-z]/);
      expect(preset.videoStylePhrase).not.toMatch(/禁止|不要|避免|无/);
      expect(preset.videoStylePhrase).not.toBe(DEFAULT_FALLBACK);

      slugs.add(preset.slug);
      phrases.add(preset.videoStylePhrase);
    });

    expect(slugs.size).toBe(18);
    expect(phrases.size).toBe(18);
  });

  it('旧文案前缀与别名平滑兼容匹配，且不误伤自由文本画风', () => {
    expect(findBuiltinStylePreset('电影写实 · 自然电影光影与浅景深镜头质感')?.slug).toBe('cinematic-live');
    expect(findBuiltinStylePreset('赛博霓虹 · 暗调雨夜霓虹与高反差青紫光影')?.slug).toBe('cyberpunk-live');
    expect(findBuiltinStylePreset('国风古韵 · 冷月青石与暖色灯笼电影级写实')?.slug).toBe('guofeng-live');
    expect(findBuiltinStylePreset('日漫赛璐璐 · 清透高对比剧场版赛璐璐动画')?.slug).toBe('anime');
    expect(findBuiltinStylePreset('3D 动画电影 · 柔和体积光与精致角色材质')?.slug).toBe('3d');
    expect(findBuiltinStylePreset('胶片文艺 · 35mm 暖调胶片颗粒与柔和逆光')?.slug).toBe('hongkong-retro');
    expect(findBuiltinStylePreset('港风复古胶片')?.slug).toBe('hongkong-retro');
    expect(findBuiltinStylePreset('miniature-clay')?.name).toBe('微缩粘土定格');
    // 自由文本不得被误判为预设
    expect(findBuiltinStylePreset('3D CGI, 赛博朋克2077霓虹雨夜电影光影质感')).toBeUndefined();
  });

  it('角色定妆卡三轨分流：真人棚拍防夜景/CG 污染、微距实拍器物、动漫/风格化单图白底', () => {
    const cyberpunkLive = findBuiltinStylePreset('cyberpunk-live')!;
    const guofengLive = findBuiltinStylePreset('guofeng-live')!;
    const animePreset = findBuiltinStylePreset('anime')!;

    // 轨道 A：赛博实拍人类演员 -> 注入 85mm 纯白底真实肤质棚拍，剥离三视图/turnaround，绝不带入雨夜霓虹场景词
    const trackACyber = compileCharacterStudioPrompt({
      basePrompt: '年轻女侦探，短发黑色风衣，三视图，turnaround sheet，A字站姿',
      preset: cyberpunkLive,
      assetName: '林晚',
    });
    expect(trackACyber.track).toBe('live_human');
    expect(trackACyber.prompt).toContain('85mm');
    expect(trackACyber.prompt).toContain('纯净无缝白底');
    expect(trackACyber.prompt).not.toMatch(/三视图|turnaround|A字站姿|wet asphalt|neon/i);
    expect(trackACyber.negativePrompt).toContain('plastic skin');
    expect(trackACyber.negativePrompt).toContain('neon night background');

    // 轨道 A（古装系）：注入织锦刺绣与汉服布料质感
    const trackAGuofeng = compileCharacterStudioPrompt({
      basePrompt: '清冷女剑客，月白长袍，多视图',
      preset: guofengLive,
      assetName: '沈清秋',
    });
    expect(trackAGuofeng.track).toBe('live_human');
    expect(trackAGuofeng.prompt).toContain('织锦刺绣');
    expect(trackAGuofeng.prompt).not.toContain('多视图');

    // 轨道 B：真人实拍非人生物/微缩器物 -> 100mm 微距实体材质，负向词禁止人类肤质干扰
    const trackB = compileCharacterStudioPrompt({
      basePrompt: '斑驳青铜关节与做旧漆面，立绘拼图',
      preset: findBuiltinStylePreset('cinematic-live')!,
      assetName: '机关木偶',
      continuityBrief: '古旧手工木偶傀儡',
    });
    expect(trackB.track).toBe('live_nonhuman');
    expect(trackB.prompt).toContain('100mm微距');
    expect(trackB.prompt).not.toContain('立绘拼图');
    expect(trackB.negativePrompt).toContain('human skin');

    // 轨道 C：动漫/3D/风格化 -> 沿用 preset.imagePrompt + 纯净白底独立单图
    const trackC = compileCharacterStudioPrompt({
      basePrompt: '元气少女校服，角色设定表',
      preset: animePreset,
      assetName: '星野',
    });
    expect(trackC.track).toBe('stylized');
    expect(trackC.prompt).toContain('cel-shaded anime');
    expect(trackC.prompt).toContain('纯净白底');
    expect(trackC.prompt).not.toContain('角色设定表');
  });

  it('英文生图词预设下，视频通道精准直出各预设 15~28 字纯中文光影短语（绝不退化为统一默认句）', () => {
    const checkedSlugs = ['cinematic-live', 'cyberpunk-live', 'hongkong-retro', 'anime', 'miniature-clay', 'noir'];
    const outputs = checkedSlugs.map((slug) => {
      const preset = findBuiltinStylePreset(slug)!;
      // 确认生图通道确实包含大量英文摄影/美术词
      const imgCompiled = compileImageStylePrompt({ basePrompt: '雨夜回眸', preset });
      expect(imgCompiled.prompt).toMatch(/[A-Za-z]{5,}/);
      expect(imgCompiled.negativePrompt.length).toBeGreaterThan(10);

      // 视频通道同时支持直接传 slug、旧文案或完整 preset
      const bySlug = compileVideoStylePhrase(slug);
      const byPreset = compileVideoStylePhrase(undefined, preset);
      expect(bySlug).toBe(preset.videoStylePhrase);
      expect(byPreset).toBe(preset.videoStylePhrase);
      expect(bySlug.length).toBeGreaterThanOrEqual(15);
      expect(bySlug.length).toBeLessThanOrEqual(28);
      expect(bySlug).not.toMatch(/[A-Za-z]/);
      return bySlug;
    });

    // 6 套画风产出 6 条截然不同的中文短语，绝无退化撞车
    expect(new Set(outputs).size).toBe(checkedSlugs.length);

    // 旧格式文案传入视频通道同样精确映射
    expect(compileVideoStylePhrase('胶片文艺 · 35mm 暖调胶片颗粒与柔和逆光')).toBe(
      findBuiltinStylePreset('hongkong-retro')!.videoStylePhrase,
    );
  });

  it('完整 REST API（CRUD / 启停 / 内置禁删 / 一键还原 / 双通道预览）与真实出图/视频链路联动', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    const styleApp = new Hono();
    styleApp.route('/api/v1/style-presets', createStylePresetsRoutes({ db: server.db }));

    try {
      // 1. GET / 默认返回 18 套已启用官方预设
      const listRes = await styleApp.request('/api/v1/style-presets');
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as { ok: boolean; data: StylePreset[] };
      expect(listJson.ok).toBe(true);
      expect(listJson.data).toHaveLength(18);

      // 2. POST / 新建自定义画风（HTTP 201），重复 slug 返回 409
      const createBody = {
        slug: 'dunhuang-mineral',
        name: '敦煌岩彩壁画',
        category: 'custom',
        isLiveAction: false,
        imagePrompt: 'Dunhuang Mogao cave mineral pigment mural, gilded lapis lazuli and cinnabar texture',
        negativePrompt: 'modern city, neon, 3d cgi',
        videoStylePhrase: '敦煌岩彩壁画质感，青金朱砂鎏金流动光影与古朴颗粒',
        paletteColors: ['#1E3A5F', '#B91C1C', '#D97706'],
        description: '丝路敦煌岩彩重彩与鎏金壁画美学',
      };
      const createRes = await styleApp.request('/api/v1/style-presets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(createBody),
      });
      expect(createRes.status).toBe(201);
      const created = ((await createRes.json()) as { data: StylePreset }).data;
      expect(created.slug).toBe('dunhuang-mineral');
      expect(created.isBuiltin).toBe(false);

      const dupRes = await styleApp.request('/api/v1/style-presets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(createBody),
      });
      expect(dupRes.status).toBe(409);

      // 3. PUT /:id 编辑内置画风 + 停用，校验 GET / vs GET /?all=1
      const customVideoPhrase = '定制赛博雨夜实拍光影，冷青霓虹与柔和胶片景深层次';
      const editBuiltinRes = await styleApp.request('/api/v1/style-presets/style_cyberpunk-live', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ videoStylePhrase: customVideoPhrase, isActive: false }),
      });
      expect(editBuiltinRes.status).toBe(200);
      const editedBuiltin = ((await editBuiltinRes.json()) as { data: StylePreset }).data;
      expect(editedBuiltin.videoStylePhrase).toBe(customVideoPhrase);
      expect(editedBuiltin.isActive).toBe(false);

      const activeList = ((await (await styleApp.request('/api/v1/style-presets')).json()) as { data: StylePreset[] }).data;
      const allList = ((await (await styleApp.request('/api/v1/style-presets?all=1')).json()) as { data: StylePreset[] }).data;
      expect(activeList).toHaveLength(18); // 17 内置 + 1 自定义
      expect(allList).toHaveLength(19); // 含已停用 1 套

      // 4. DELETE /:id 拒绝删除内置画风（HTTP 400），允许删除自定义画风
      const delBuiltinRes = await styleApp.request('/api/v1/style-presets/style_cyberpunk-live', {
        method: 'DELETE',
      });
      expect(delBuiltinRes.status).toBe(400);
      const delBuiltinJson = (await delBuiltinRes.json()) as { ok: boolean; error: { message: string } };
      expect(delBuiltinJson.ok).toBe(false);
      expect(delBuiltinJson.error.message).toContain('停用');

      const delCustomRes = await styleApp.request(`/api/v1/style-presets/${created.id}`, {
        method: 'DELETE',
      });
      expect(delCustomRes.status).toBe(200);

      // 5. POST /:id/reset 一键还原官方默认
      const resetRes = await styleApp.request('/api/v1/style-presets/style_cyberpunk-live/reset', {
        method: 'POST',
      });
      expect(resetRes.status).toBe(200);
      const restored = ((await resetRes.json()) as { data: StylePreset }).data;
      expect(restored.isActive).toBe(true);
      expect(restored.videoStylePhrase).toBe(findBuiltinStylePreset('cyberpunk-live')!.videoStylePhrase);

      // 6. POST /preview-compile 验证双通道与三轨实时预览
      const previewRes = await styleApp.request('/api/v1/style-presets/preview-compile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          visualStylePreset: '国风古韵 · 冷月青石与暖色灯笼电影级写实',
          samplePrompt: '白衣少年执伞立于长桥，三视图',
        }),
      });
      expect(previewRes.status).toBe(200);
      const preview = ((await previewRes.json()) as { data: StylePresetCompilePreviewResult }).data;
      expect(preview.matchedPreset?.slug).toBe('guofeng-live');
      expect(preview.characterStudioTrack).toBe('live_human');
      expect(preview.characterStudioPrompt).toContain('织锦刺绣');
      expect(preview.characterStudioPrompt).not.toContain('三视图');
      expect(preview.videoStylePhrase).toBe(findBuiltinStylePreset('guofeng-live')!.videoStylePhrase);

      // 7. 真实出图与出视频引擎链路消费：覆盖内置短语后立即驱动 shot-video-builder 与 asset-job-handlers
      const overriddenPhrase = '自定义暗夜冷青霓虹电影光影，湿润反光与自然浅景深';
      updateStylePreset(server.db, 'cyberpunk-live', { videoStylePhrase: overriddenPhrase });

      const prjRes = await server.app.request('/api/v1/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '赛博画风链路测试',
          aspectRatio: '16:9',
          visualStylePreset: 'cyberpunk-live',
        }),
      });
      const projectId = ((await prjRes.json()) as { data: { id: string } }).data.id;

      // 绑定 mock-studio image 渠道
      const provRes = await server.app.request('/api/v1/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'mock-studio',
          name: 'Mock Image',
          modality: 'image',
          defaultModel: 'mock-still-image',
        }),
      });
      const provId = ((await provRes.json()) as { data: { id: string } }).data.id;
      await server.app.request('/api/v1/providers/defaults/image', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerConfigId: provId, modelId: 'mock-still-image' }),
      });

      const now = new Date().toISOString();
      const charId = 'ast_01STYLECHAR0001';
      const sceneId = 'ast_01STYLESCENE001';
      server.db
        .insert(assets)
        .values([
          {
            id: charId,
            projectId,
            assetType: 'character',
            name: '陈默',
            semanticTag: '陈默',
            portraitGenPrompt: '冷峻青年侦探，深灰大衣，三视图',
            continuityBrief: '黑色短发与深灰风衣',
            portraitEpoch: 0,
            revision: 0,
            createdAt: now,
            updatedAt: now,
          },
          {
            id: sceneId,
            projectId,
            assetType: 'scene',
            name: '九龙雨夜街口',
            semanticTag: '九龙雨夜街口',
            portraitGenPrompt: '雨夜霓虹招牌林立的旧城街口',
            continuityBrief: '潮湿反光石板路',
            portraitEpoch: 0,
            revision: 0,
            createdAt: now,
            updatedAt: now,
          },
        ])
        .run();

      // 触发角色与场景真实 image_generate 任务
      const charJobRes = await server.app.request(`/api/v1/studio/assets/${charId}/generate-image`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slot: 'asset_portrait' }),
      });
      const charJobId = ((await charJobRes.json()) as { data: { job: { id: string } } }).data.job.id;
      expect((await waitForJobTerminal(server, charJobId))['status']).toBe('succeeded');

      const sceneJobRes = await server.app.request(`/api/v1/studio/assets/${sceneId}/generate-image`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slot: 'asset_portrait' }),
      });
      const sceneJobId = ((await sceneJobRes.json()) as { data: { job: { id: string } } }).data.job.id;
      expect((await waitForJobTerminal(server, sceneJobId))['status']).toBe('succeeded');

      const charTake = server.db.select().from(takes).where(eq(takes.ownerId, charId)).get()!;
      const sceneTake = server.db.select().from(takes).where(eq(takes.ownerId, sceneId)).get()!;
      // 角色走轨道 A 真人棚拍白底，无赛博雨夜背景词且已剥离三视图
      expect(charTake.compiledPromptSnapshot).toContain('85mm');
      expect(charTake.compiledPromptSnapshot).toContain('纯净无缝白底');
      expect(charTake.compiledPromptSnapshot).not.toContain('三视图');
      expect(charTake.compiledPromptSnapshot).not.toContain('wet asphalt');
      // 场景走完整 cyberpunk-live 多维 imagePrompt + 无人空镜
      expect(sceneTake.compiledPromptSnapshot).toContain('电影级无人空镜');
      expect(sceneTake.compiledPromptSnapshot).toContain('wet asphalt');

      // 检验 buildShotVideoRequest + compileVideoPromptPlan 透传用户覆盖后的纯中文视频短语
      const epId = 'ep_01STYLEEP000001';
      const shotId = 'sht_01STYLESHOT001';
      server.db
        .insert(episodes)
        .values({ id: epId, projectId, episodeNo: 1, title: '第一集', createdAt: now, updatedAt: now })
        .run();
      server.db
        .insert(shots)
        .values({
          id: shotId,
          episodeId: epId,
          shotNo: 1,
          visualPrompt: '@陈默 缓步走过 #九龙雨夜街口',
          durationSec: 6,
          createdAt: now,
          updatedAt: now,
        })
        .run();

      const built = buildShotVideoRequest(server.db, server.mediaIngest, {
        shotId,
        modelId: 'seedance-2.5',
        mode: 'preview',
      });
      expect(built.request.visualStylePreset).toBe(overriddenPhrase);

      const plan = compileVideoPromptPlan(built.request, resolveVideoCapabilities({ modelId: 'seedance-2.5' }));
      expect(plan.compiledPrompt).toContain(`画面质感：${overriddenPhrase}。`);
      expect(plan.compiledPrompt).not.toMatch(/ARRI Alexa|wet asphalt/i);

      // 确认项目表自身记录保持干净 slug
      const savedPrj = server.db.select().from(projects).where(eq(projects.id, projectId)).get()!;
      expect(savedPrj.visualStylePreset).toBe('cyberpunk-live');
    } finally {
      server.close();
    }
  });
});
