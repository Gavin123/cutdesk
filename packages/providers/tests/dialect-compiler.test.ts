import { describe, expect, it } from 'vitest';
import {
  compileImageStylePrompt,
  compileVideoPromptPlan,
  compileVideoStylePhrase,
  ProviderError,
  resolveVideoCapabilities,
  type CanonicalVideoRequest,
  type LocalMediaDescriptor,
} from '../src/index.js';

function makeMedia(id: string, mediaKind: 'image' | 'video' | 'audio' = 'image'): LocalMediaDescriptor {
  return {
    mediaFileId: id,
    mediaKind,
    mimeType: mediaKind === 'image' ? 'image/png' : mediaKind === 'audio' ? 'audio/wav' : 'video/mp4',
    byteSize: 256 * 1024,
    storageKey: `media/${id}`,
  };
}

describe('L2 一致性提示词方言编译与画风分流', () => {
  it('Seedance 2.5：生成 @图片N 槽位声明头、剥离冲突外貌词，并把首尾帧去重并轨至参考图末尾', () => {
    const cap = resolveVideoCapabilities({ modelId: 'seedance-2.5' });
    const sceneMedia = makeMedia('med_01SCENE001');
    const charMedia = makeMedia('med_01CHAR0001');
    const tailFrameMedia = makeMedia('med_01TAIL0001');

    const req: CanonicalVideoRequest = {
      modelId: 'seedance-2.5',
      semanticPrompt: '@陆小凡 黑发白衣持剑立于 #青云大殿 门前，缓步向前',
      aspectRatio: '16:9',
      durationSec: 8,
      visualStylePreset: '古风仙侠电影光影，冷暖对比强烈，negative prompt: bad anatomy, extra fingers, lowres',
      references: [
        { role: 'scene_env', label: '青云大殿', semanticTag: '青云大殿', media: sceneMedia },
        {
          role: 'character_look',
          characterSlot: 'identity_portrait',
          label: '陆小凡',
          semanticTag: '陆小凡',
          continuityBrief: '青年剑客',
          appearanceOverridesToStrip: ['黑发白衣'],
          media: charMedia,
        },
      ],
      firstFrame: tailFrameMedia,
      lastFrame: tailFrameMedia, // 与首帧同文件，应自动去重复用 @图片3
    };

    const plan = compileVideoPromptPlan(req, cap);
    expect(plan.dialect).toBe('seedance-native');
    // 禁止混发 first_frame：首尾帧应并入 orderedImageRefs 末尾且去重后共 3 张
    expect(plan.firstFrame).toBeUndefined();
    expect(plan.lastFrame).toBeUndefined();
    expect(plan.orderedImageRefs).toHaveLength(3);
    expect(plan.orderedImageRefs[2]?.media.mediaFileId).toBe('med_01TAIL0001');

    expect(plan.compiledPrompt).toContain('场景「青云大殿」环境空间与光影参考@图片1');
    expect(plan.compiledPrompt).toContain('角色「陆小凡」五官外貌与服装严格参考@图片2');
    expect(plan.compiledPrompt).toContain('陆小凡（@图片2）');
    expect(plan.compiledPrompt).not.toContain('黑发白衣');
    expect(plan.compiledPrompt).toContain('首帧画面严格承接@图片3');
    expect(plan.compiledPrompt).toContain('尾帧画面自然收束至@图片3');
    // 视频画风严禁残留英文生图负向词
    expect(plan.compiledPrompt).not.toMatch(/bad anatomy|extra fingers|lowres/i);
  });

  it('Wan 家族编译为 图1/图2，Veo 家族降级为 pure-frame-i2v 并剥离多图索引标签', () => {
    const wanCap = resolveVideoCapabilities({ modelId: 'wan-2.1-vace' });
    const baseReq: CanonicalVideoRequest = {
      modelId: 'wan-2.1-vace',
      semanticPrompt: '@陆小凡 在 #青云大殿 回眸',
      aspectRatio: '16:9',
      durationSec: 6,
      references: [
        { role: 'scene_env', label: '青云大殿', semanticTag: '青云大殿', media: makeMedia('med_01S') },
        {
          role: 'character_look',
          characterSlot: 'wardrobe',
          label: '陆小凡',
          semanticTag: '陆小凡',
          continuityBrief: '黑衣剑客',
          media: makeMedia('med_01C'),
        },
      ],
      firstFrame: makeMedia('med_01F'),
    };

    const wanPlan = compileVideoPromptPlan(baseReq, wanCap);
    expect(wanPlan.dialect).toBe('wan-native');
    expect(wanPlan.compiledPrompt).toContain('陆小凡（图2）');
    expect(wanPlan.firstFrame?.mediaFileId).toBe('med_01F');

    const veoCap = resolveVideoCapabilities({ modelId: 'veo-3' });
    const veoPlan = compileVideoPromptPlan({ ...baseReq, modelId: 'veo-3' }, veoCap);
    expect(veoPlan.dialect).toBe('pure-frame-i2v');
    expect(veoPlan.orderedImageRefs).toHaveLength(0);
    expect(veoPlan.compiledPrompt).not.toContain('@图片');
    expect(veoPlan.compiledPrompt).toContain('陆小凡（黑衣剑客）');
    expect(veoPlan.firstFrame?.mediaFileId).toBe('med_01F');
  });

  it('硬断言拦截：强行塞入非法/历史 turnaround_sheet 拼图槽必须立刻抛出 INVALID_VIDEO_REF_SLOT', () => {
    const cap = resolveVideoCapabilities({ modelId: 'seedance-2.5' });
    const maliciousReq = {
      modelId: 'seedance-2.5',
      semanticPrompt: '@陆小凡 登场',
      aspectRatio: '16:9',
      durationSec: 5,
      references: [
        {
          role: 'character_look',
          characterSlot: 'turnaround_sheet',
          label: '陆小凡',
          semanticTag: '陆小凡',
          media: makeMedia('med_01TURN'),
        },
      ],
    } as unknown as CanonicalVideoRequest;

    expect(() => compileVideoPromptPlan(maliciousReq, cap)).toThrow(ProviderError);
    try {
      compileVideoPromptPlan(maliciousReq, cap);
    } catch (err) {
      expect((err as ProviderError).code).toBe('INVALID_VIDEO_REF_SLOT');
    }
  });

  it('画风分流器：生图保留负向词，生视频净化为 15~28 字纯正向中文短语', () => {
    const img = compileImageStylePrompt({
      basePrompt: '古风少女立像',
      visualStylePreset: '国漫厚涂',
      negativePrompt: 'bad anatomy, extra fingers',
    });
    expect(img.negativePrompt).toBe('bad anatomy, extra fingers');

    const videoStyle = compileVideoStylePhrase('masterpiece, 8k uhd, bad anatomy, 赛博霓虹雨夜冷调光影，禁止模糊');
    expect(videoStyle).not.toMatch(/masterpiece|bad anatomy|禁止/i);
    expect(videoStyle.length).toBeGreaterThanOrEqual(15);
    expect(videoStyle.length).toBeLessThanOrEqual(28);

    // 保留 2077 年代数字，同时过滤 3D CGI 短英文噪声
    const cyberStyle = compileVideoStylePhrase('3D CGI, 赛博朋克2077霓虹雨夜电影光影质感');
    expect(cyberStyle).toContain('2077');
    expect(cyberStyle).not.toMatch(/3D|CGI/i);
  });

  it('超长提示词截断优先保全头部槽位声明、首尾帧承接与画风短语，且不截断令牌内部', () => {
    const cap = {
      ...resolveVideoCapabilities({ modelId: 'seedance-2.5' }),
      maxPromptChars: 190,
    };
    const plan = compileVideoPromptPlan(
      {
        modelId: 'seedance-2.5',
        semanticPrompt: `${'镜头缓缓推进展现山门雾气翻涌与石阶光影流转，'.repeat(8)}@陆小凡 拔剑出鞘`,
        aspectRatio: '16:9',
        durationSec: 8,
        generateAudio: true,
        references: [
          {
            role: 'character_look',
            characterSlot: 'identity_portrait',
            label: '陆小凡',
            semanticTag: '陆小凡',
            media: makeMedia('med_01CHAR_T'),
          },
        ],
        firstFrame: makeMedia('med_01FIRST_T'),
      },
      cap,
    );
    expect(plan.compiledPrompt.length).toBeLessThanOrEqual(190);
    expect(plan.compiledPrompt).toContain('参考设定：角色「陆小凡」五官外貌与服装严格参考@图片1。');
    expect(plan.compiledPrompt).toContain('首帧画面严格承接@图片2。');
    expect(plan.compiledPrompt).toContain('画面质感：');
    expect(plan.resolvedGenerateAudio).toBe(true);
    expect(plan.warnings.some((w) => w.includes('优先保全槽位与首尾帧声明'))).toBe(true);

    // pure-frame-i2v 中文紧邻未引用标签应剥离 # 且原生音频不支持时自动忽略并告警
    const wanCap = resolveVideoCapabilities({ modelId: 'wan-2.1' });
    const wanPlan = compileVideoPromptPlan(
      {
        modelId: 'wan-2.1',
        semanticPrompt: '角色站在#无图大殿 内',
        aspectRatio: '16:9',
        durationSec: 5,
        generateAudio: true,
        references: [],
      },
      { ...wanCap, mode: 'frame_i2v', maxRefImages: 0 },
    );
    expect(wanPlan.compiledPrompt).toContain('角色站在无图大殿 内');
    expect(wanPlan.resolvedGenerateAudio).toBeUndefined();
    expect(wanPlan.warnings.some((w) => w.includes('不支持原生声画同步'))).toBe(true);
  });

  it('存在前缀包含关系的角色语义标签时按最长标签优先替换，避免误伤', () => {
    const cap = resolveVideoCapabilities({ modelId: 'seedance-2.5' });
    const plan = compileVideoPromptPlan(
      {
        modelId: 'seedance-2.5',
        semanticPrompt: '@陆小凡 与 @陆小凡师妹 并肩出剑',
        aspectRatio: '16:9',
        durationSec: 6,
        references: [
          {
            role: 'character_look',
            characterSlot: 'identity_portrait',
            label: '陆小凡',
            semanticTag: '陆小凡',
            media: makeMedia('med_01A'),
          },
          {
            role: 'character_look',
            characterSlot: 'identity_portrait',
            label: '陆小凡师妹',
            semanticTag: '陆小凡师妹',
            media: makeMedia('med_01B'),
          },
        ],
      },
      cap,
    );
    expect(plan.compiledPrompt).toContain('陆小凡（@图片1） 与 陆小凡师妹（@图片2）');
  });
});
