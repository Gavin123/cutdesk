import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createFishAudioPlugin,
  createGeminiVertexPlugin,
  type MediaProcessorPort,
  type ProviderRuntimeConfig,
  type SafeHttpClientPort,
} from '@cutdesk/providers';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createCutDeskServer } from '../src/app.js';
import { assets } from '../src/db/schema/index.js';
import { inferCharacterGender } from '../src/engine/voice-matcher.js';
import {
  buildAtempoFilterChain,
  estimateNaturalSpeedForDuration,
  fitAudioBufferToTargetDuration,
} from '../src/media/audio-duration-control.js';
import { probeFfmpegCapabilities, runSpawnCommand } from '../src/media/ffmpeg-runner.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-voice-upgrade-'));
  tempDirs.push(dir);
  return dir;
}

/** 生成指定秒数的真实 16kHz 单声道 16-bit PCM WAV 测试音频 */
function createSineWavBuffer(durationSec: number, sampleRate = 16_000): Buffer {
  const numSamples = Math.round(sampleRate * durationSec);
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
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
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < numSamples; i += 1) {
    const val = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 6000);
    buf.writeInt16LE(val, 44 + i * 2);
  }
  return buf;
}

/** 用真实 ffprobe 测量音频 Buffer 实际时长（秒） */
async function probeDurationViaFfprobe(buffer: Buffer, ext = '.wav'): Promise<number> {
  const caps = await probeFfmpegCapabilities();
  expect(caps.available).toBe(true);
  const dir = createTempDir();
  const filePath = path.join(dir, `probe${ext}`);
  fs.writeFileSync(filePath, buffer);
  const res = await runSpawnCommand(caps.ffprobePath, [
    '-v',
    'error',
    '-show_entries',
    'format=duration',
    '-of',
    'default=noprint_wrappers=1:nokey=1',
    filePath,
  ]);
  return Number(res.stdout.trim());
}

const stubProcessor: MediaProcessorPort = {
  async optimizeImage(input) {
    return { mimeType: 'image/jpeg', byteSize: 1024, base64: `OPT_${input.mediaFileId}` };
  },
  async optimizeVideo(input) {
    return { mimeType: 'video/mp4', byteSize: 4096, base64: `VID_${input.mediaFileId}` };
  },
  async readBase64(input) {
    return { mimeType: input.mimeType, byteSize: input.byteSize, base64: 'QUJD' };
  },
};

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('角色配音三大核心能力升级（实网音色搜索 + 剧本上下文智能默认配音 + FFmpeg 保音高控时）', () => {
  it('1. fish-audio 正确拼接检索查询参数、完整解析音色元数据并组装 [stylePrompt]；gemini-vertex 支持本地过滤', async () => {
    const plugin = createFishAudioPlugin();
    const capturedUrls: string[] = [];
    let synthBody: Record<string, unknown> = {};

    const httpClient: SafeHttpClientPort = {
      async request(req) {
        capturedUrls.push(req.url);
        if (req.url.includes('/model')) {
          return {
            status: 200,
            ok: true,
            headers: {} as Record<string, string>,
            bodyText: JSON.stringify({
              items: [
                {
                  _id: 'fish_sword_01',
                  title: '古风清冷剑客',
                  description: 'A'.repeat(160),
                  tags: ['古风', '男声', '清冷', '侠客', '武侠', '青年', '多余标签7'],
                  languages: ['zh', 'en'],
                  author: { nickname: '配音工坊主' },
                  task_count: 18520,
                  samples: [{ audio: 'https://cdn.fish.audio/samples/sword_01.mp3' }],
                },
              ],
            }),
          };
        }
        synthBody = JSON.parse(req.body ?? '{}') as Record<string, unknown>;
        return {
          status: 200,
          ok: true,
          headers: { 'content-type': 'audio/mpeg' } as Record<string, string>,
          bodyText: '',
          bodyBase64: 'SUQzMOCK==',
        };
      },
    };

    const config: ProviderRuntimeConfig = {
      id: 'cfg_fish_search',
      providerId: 'fish-audio',
      name: 'Fish Audio',
      modality: 'tts',
      baseUrl: 'https://api.fish.audio',
      apiKey: 'fa_test_key',
      isLocalService: false,
      defaultModel: 'speech-1.6',
      relayProfile: null,
      pricingSettings: null,
      budget: null,
      extraConfig: {},
    };

    const voices = await plugin.tts!.listVoices(
      { config, httpClient, mediaProcessor: stubProcessor },
      { keyword: '剑客', tag: '古风', language: 'zh', selfOnly: true, page: 2, pageSize: 15 },
    );

    const parsedUrl = new URL(capturedUrls[0]!);
    expect(parsedUrl.pathname).toBe('/model');
    expect(parsedUrl.searchParams.get('page_size')).toBe('15');
    expect(parsedUrl.searchParams.get('page_number')).toBe('2');
    expect(parsedUrl.searchParams.get('sort_by')).toBe('task_count');
    expect(parsedUrl.searchParams.get('title')).toBe('剑客');
    expect(parsedUrl.searchParams.get('tag')).toBe('古风');
    expect(parsedUrl.searchParams.get('language')).toBe('zh');
    expect(parsedUrl.searchParams.get('self_only')).toBe('true');

    expect(voices).toHaveLength(1);
    expect(voices[0]).toMatchObject({
      voiceId: 'fish_sword_01',
      name: '古风清冷剑客',
      language: 'zh',
      authorName: '配音工坊主',
      taskCount: 18520,
      previewUrl: 'https://cdn.fish.audio/samples/sword_01.mp3',
    });
    expect(voices[0]!.description).toHaveLength(120);
    expect(voices[0]!.tags).toHaveLength(6);

    // language='all' 时不应传递 language 参数
    await plugin.tts!.listVoices(
      { config, httpClient, mediaProcessor: stubProcessor },
      { language: 'all' },
    );
    expect(new URL(capturedUrls[1]!).searchParams.has('language')).toBe(false);

    await plugin.tts!.synthesize(
      {
        modelId: 'speech-1.6',
        voiceId: 'fish_sword_01',
        text: '此剑只护苍生。',
        stylePrompt: '清冷克制',
      },
      { config, httpClient, mediaProcessor: stubProcessor },
    );
    expect(synthBody['text']).toBe('[清冷克制] 此剑只护苍生。');

    // Gemini Vertex TTS 本地关键词与标签过滤
    const gemini = createGeminiVertexPlugin();
    const gemVoices = await gemini.tts!.listVoices(
      { config: { ...config, providerId: 'gemini-vertex' }, httpClient, mediaProcessor: stubProcessor },
      { keyword: '少女', tag: '女声' },
    );
    expect(gemVoices.map((v) => v.voiceId)).toEqual(['Leda']);
    expect(gemVoices[0]?.gender).toBe('female');
  });

  it('2. voice-matcher 防关系宾语污染性别推断准确无误，且同剧多角色自动配音零撞声', () => {
    expect(inferCharacterGender({ name: '沈清晚', continuityBrief: '冷艳干练的女总裁' })).toBe('female');
    expect(inferCharacterGender({ name: '顾影', continuityBrief: '守护失眠少女的冷面侍卫' })).toBe('male');
    expect(inferCharacterGender({ name: '青禾', continuityBrief: '王爷的贴身侍女' })).toBe('female');
    expect(inferCharacterGender({ name: '林妙', continuityBrief: '救治重伤少年的温柔女医' })).toBe('female');
    expect(inferCharacterGender({ name: '萧彻', continuityBrief: '公主的贴身侍卫' })).toBe('male');
    expect(inferCharacterGender({ name: '花木兰', continuityBrief: '沙场女将军' })).toBe('female');
    expect(
      inferCharacterGender({
        name: '苏灵儿',
        continuityBrief: '月白罗裙女剑修',
        portraitGenPrompt: '20岁古风女弟子，淡月白罗裙配青玉腰佩',
      }),
    ).toBe('female');
  });

  it('3. buildAtempoFilterChain 极端倍率级联与真实 FFmpeg fitAudioBufferToTargetDuration 精确控时（误差 <= 0.15s）', async () => {
    expect(buildAtempoFilterChain(2.6)).toBe('atempo=2.0000,atempo=1.3000');
    expect(buildAtempoFilterChain(0.35)).toBe('atempo=0.5000,atempo=0.7000');
    expect(buildAtempoFilterChain(2.4)).toBe('atempo=2.0000,atempo=1.2000');

    expect(estimateNaturalSpeedForDuration({ text: '字'.repeat(42), targetDurationSec: 2, mode: 'fit' })).toBe(1.45);
    expect(estimateNaturalSpeedForDuration({ text: '字'.repeat(42), targetDurationSec: 2, mode: 'stretch' })).toBe(1.65);
    expect(estimateNaturalSpeedForDuration({ text: '你好', targetDurationSec: 10, mode: 'fit' })).toBe(0.75);
    expect(estimateNaturalSpeedForDuration({ text: '你好', targetDurationSec: 10, baseSpeed: 1.15, mode: 'natural' })).toBe(1.15);

    if (!(await probeFfmpegCapabilities()).available) return;

    const src2s = createSineWavBuffer(2.0);

    // 3a. 压缩：2.0s -> 1.2s（保音高 atempo 压缩，不截断尾部台词）
    const compressed = await fitAudioBufferToTargetDuration({
      buffer: src2s,
      mimeType: 'audio/wav',
      targetDurationSec: 1.2,
      mode: 'fit',
    });
    expect(compressed.adjusted).toBe(true);
    const compressedSec = await probeDurationViaFfprobe(compressed.buffer, '.wav');
    expect(Math.abs(compressedSec - 1.2)).toBeLessThanOrEqual(0.15);

    // 3b. fit 模式拉长：2.0s -> 3.5s（轻缓减速 + 静音补齐）
    const fittedLong = await fitAudioBufferToTargetDuration({
      buffer: src2s,
      mimeType: 'audio/wav',
      targetDurationSec: 3.5,
      mode: 'fit',
    });
    expect(fittedLong.adjusted).toBe(true);
    const fittedLongSec = await probeDurationViaFfprobe(fittedLong.buffer, '.wav');
    expect(Math.abs(fittedLongSec - 3.5)).toBeLessThanOrEqual(0.15);

    // 3c. stretch 模式拉长：2.0s -> 3.5s（全程级联 atempo 平滑拉满）
    const stretched = await fitAudioBufferToTargetDuration({
      buffer: src2s,
      mimeType: 'audio/wav',
      targetDurationSec: 3.5,
      mode: 'stretch',
    });
    expect(stretched.adjusted).toBe(true);
    const stretchedSec = await probeDurationViaFfprobe(stretched.buffer, '.wav');
    expect(Math.abs(stretchedSec - 3.5)).toBeLessThanOrEqual(0.15);

    // 3d. natural 模式保持原样
    const natural = await fitAudioBufferToTargetDuration({
      buffer: src2s,
      mimeType: 'audio/wav',
      targetDurationSec: 1.2,
      mode: 'natural',
    });
    expect(natural.adjusted).toBe(false);
    expect(Math.abs(natural.durationMs - 2000)).toBeLessThanOrEqual(20);
  });

  it('4. REST 端到端：实网音色搜索缓存、样本音频代理白名单、智能推荐、全剧防撞声配音、控时试听与新建角色自动绑音色', async () => {
    const dataDir = createTempDir();
    let fishSearchCalls = 0;
    const sampleWavB64 = createSineWavBuffer(1.0).toString('base64');

    const mockHttp: SafeHttpClientPort = {
      async request(req) {
        if (req.url.startsWith('https://api.fish.audio/model')) {
          fishSearchCalls += 1;
          return {
            status: 200,
            ok: true,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              items: [
                {
                  _id: 'fish_male_knight',
                  title: '古风清冷剑客男声',
                  tags: ['男声', '古风', '侠客', '清冷'],
                  languages: ['zh'],
                  task_count: 12000,
                  samples: [{ audio: 'https://cdn.fish.audio/knight.wav' }],
                },
                {
                  _id: 'fish_male_guard',
                  title: '冷峻低沉侍卫男声',
                  tags: ['男声', '冷峻', '反派', '低沉'],
                  languages: ['zh'],
                  task_count: 9000,
                },
                {
                  _id: 'fish_female_boss',
                  title: '清冷御姐女总裁女声',
                  tags: ['女声', '御姐', '清冷', '干练'],
                  languages: ['zh'],
                  task_count: 15000,
                },
                {
                  _id: 'fish_female_maid',
                  title: '温婉古风侍女女声',
                  tags: ['女声', '温婉', '古风', '温柔'],
                  languages: ['zh'],
                  task_count: 8500,
                },
              ],
            }),
          };
        }
        if (req.url === 'https://cdn.fish.audio/knight.wav') {
          return {
            status: 200,
            ok: true,
            headers: { 'content-type': 'audio/wav' },
            bodyText: '',
            bodyBase64: sampleWavB64,
          };
        }
        return { status: 404, ok: false, headers: {} as Record<string, string>, bodyText: 'not found' };
      },
    };

    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      httpClient: mockHttp,
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      // 创建剧目与剧集剧本
      const prjRes = await server.app.request('/api/v1/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '云海暗影', visualStylePreset: '古风仙侠电影质感' }),
      });
      const projectId = ((await prjRes.json()) as { data: { id: string } }).data.id;

      await server.app.request(`/api/v1/studio/projects/${projectId}/episodes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '第一集',
          rawScript:
            '陆沉舟：夜雨未歇，谁敢踏入青云殿半步！\n沈清晚：条件我只说一次，把玉佩交出来。\n青禾：王爷吩咐过，今晚务必守好偏殿。',
        }),
      });

      // 注册 Fish Audio（用于搜索/推荐/防撞声）与 Mock Studio（用于控时试听）
      const fishProvRes = await server.app.request('/api/v1/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'fish-audio',
          name: 'Fish Audio 主力',
          modality: 'tts',
          apiKey: 'fa_test_demo_key',
          defaultModel: 'speech-1.6',
        }),
      });
      const fishCfgId = ((await fishProvRes.json()) as { data: { id: string } }).data.id;
      await server.app.request('/api/v1/providers/defaults/tts', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerConfigId: fishCfgId, modelId: 'speech-1.6' }),
      });

      const mockProvRes = await server.app.request('/api/v1/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'mock-studio',
          name: 'Mock TTS',
          modality: 'tts',
          defaultModel: 'mock-voice-tts',
        }),
      });
      const mockCfgId = ((await mockProvRes.json()) as { data: { id: string } }).data.id;

      // A. GET /tts/voices/search（验证缓存命中与 refresh 强制刷新）
      const search1 = await server.app.request(
        `/api/v1/studio/tts/voices/search?providerConfigId=${fishCfgId}&q=剑客&language=zh&page=1&pageSize=10`,
      );
      expect(search1.status).toBe(200);
      const s1Json = (await search1.json()) as { data: { cached: boolean; voices: unknown[] } };
      expect(s1Json.data.cached).toBe(false);
      expect(s1Json.data.voices).toHaveLength(4);
      const callsAfterFirst = fishSearchCalls;

      const search2 = await server.app.request(
        `/api/v1/studio/tts/voices/search?providerConfigId=${fishCfgId}&q=剑客&language=zh&page=1&pageSize=10`,
      );
      const s2Json = (await search2.json()) as { data: { cached: boolean } };
      expect(s2Json.data.cached).toBe(true);
      expect(fishSearchCalls).toBe(callsAfterFirst);

      const search3 = await server.app.request(
        `/api/v1/studio/tts/voices/search?providerConfigId=${fishCfgId}&q=剑客&language=zh&page=1&pageSize=10&refresh=1`,
      );
      const s3Json = (await search3.json()) as { data: { cached: boolean } };
      expect(s3Json.data.cached).toBe(false);
      expect(fishSearchCalls).toBe(callsAfterFirst + 1);

      // B. GET /tts/sample-audio 白名单校验（拦截非法域名与 http，放行 cdn.fish.audio）
      const badHostRes = await server.app.request(
        '/api/v1/studio/tts/sample-audio?url=https://evil-fish.audio/a.mp3',
      );
      expect(badHostRes.status).toBe(400);
      const okSampleRes = await server.app.request(
        '/api/v1/studio/tts/sample-audio?url=https://cdn.fish.audio/knight.wav',
      );
      expect(okSampleRes.status).toBe(200);
      expect(okSampleRes.headers.get('content-type')).toBe('audio/wav');

      // C. 新建角色自动默认绑定音色（验证新建即带 voiceBinding，且四名角色互不撞声）
      const createChar = async (name: string, continuityBrief: string) => {
        const res = await server.app.request(`/api/v1/studio/projects/${projectId}/assets`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ assetType: 'character', name, continuityBrief }),
        });
        expect(res.status).toBe(201);
        return ((await res.json()) as { data: { asset: { id: string; voiceBinding: { voiceId: string } | null } } })
          .data.asset;
      };

      const knight = await createChar('陆沉舟', '古风清冷剑客');
      const guard = await createChar('顾影', '守护失眠少女的冷面侍卫');
      const bossWoman = await createChar('沈清晚', '冷艳女总裁');
      const maid = await createChar('青禾', '王爷的贴身侍女');

      expect(knight.voiceBinding?.voiceId).toBe('fish_male_knight');
      expect(guard.voiceBinding?.voiceId).toBe('fish_male_guard');
      expect(bossWoman.voiceBinding?.voiceId).toBe('fish_female_boss');
      expect(maid.voiceBinding?.voiceId).toBe('fish_female_maid');

      // D. GET /assets/:id/voice-suggest（验证抽取剧本真实对白作为 sampleText）
      const suggestRes = await server.app.request(`/api/v1/studio/assets/${knight.id}/voice-suggest`);
      expect(suggestRes.status).toBe(200);
      const suggestJson = (await suggestRes.json()) as {
        data: { voiceId: string; archetype: string; gender: string; sampleText: string; stylePrompt: string };
      };
      expect(suggestJson.data.gender).toBe('male');
      expect(suggestJson.data.archetype).toBe('古风清冷侠客');
      expect(suggestJson.data.sampleText).toContain('夜雨未歇');
      expect(suggestJson.data.stylePrompt.length).toBeGreaterThan(4);

      // E. POST /projects/:id/assets/auto-assign-voices（overwriteExisting: false 全跳过；true 全重排且仍零撞声）
      const skipRes = await server.app.request(
        `/api/v1/studio/projects/${projectId}/assets/auto-assign-voices`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ overwriteExisting: false }),
        },
      );
      expect(skipRes.status).toBe(200);
      const skipJson = (await skipRes.json()) as { data: { assignedCount: number; skippedCount: number } };
      expect(skipJson.data.assignedCount).toBe(0);
      expect(skipJson.data.skippedCount).toBe(4);

      const reassignRes = await server.app.request(
        `/api/v1/studio/projects/${projectId}/assets/auto-assign-voices`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ providerConfigId: mockCfgId, overwriteExisting: true }),
        },
      );
      expect(reassignRes.status).toBe(200);
      const reassignJson = (await reassignRes.json()) as {
        data: { assignedCount: number; results: Array<{ voiceId: string }> };
      };
      expect(reassignJson.data.assignedCount).toBe(4);
      const assignedVoiceSet = new Set(reassignJson.data.results.map((r) => r.voiceId));
      expect(assignedVoiceSet.size).toBe(4);

      const dbAssets = server.db.select().from(assets).where(eq(assets.projectId, projectId)).all();
      expect(dbAssets.every((a) => Boolean(a.voiceBindingJson))).toBe(true);

      // F. POST /tts/preview 带 targetDurationSec 精准控时（需宿主机 FFmpeg）
      if (!(await probeFfmpegCapabilities()).available) return;
      const previewRes = await server.app.request('/api/v1/studio/tts/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerConfigId: mockCfgId,
          voiceId: 'mock_hero_male',
          text: '剑气破阵，一剑霜寒十四州！',
          stylePrompt: '清冷克制',
          targetDurationSec: 3.2,
          durationMode: 'fit',
        }),
      });
      expect(previewRes.status).toBe(200);
      const previewJson = (await previewRes.json()) as {
        data: {
          audioBase64: string;
          actualDurationSec: number;
          targetDurationSec: number;
          appliedSpeed: number;
          durationAdjusted: boolean;
        };
      };
      expect(previewJson.data.targetDurationSec).toBe(3.2);
      expect(previewJson.data.durationAdjusted).toBe(true);
      expect(Math.abs(previewJson.data.actualDurationSec - 3.2)).toBeLessThanOrEqual(0.15);
      expect(previewJson.data.appliedSpeed).toBeGreaterThanOrEqual(0.75);
      expect(previewJson.data.appliedSpeed).toBeLessThanOrEqual(1.45);
    } finally {
      server.close();
    }
  });
});
