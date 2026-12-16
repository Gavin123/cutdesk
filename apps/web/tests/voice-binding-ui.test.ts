import type { DialogueLine } from '@cutdesk/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setApiAccessToken } from '../src/api/http.js';
import assetAutoVoiceBtnSrc from '../src/features/studio-pipeline/AssetAutoVoiceButton.vue?raw';
import assetStageSrc from '../src/features/studio-pipeline/AssetStage.vue?raw';
import shotDialogueEditorSrc from '../src/features/studio-pipeline/ShotDialogueEditor.vue?raw';
import shotInspectorPanelSrc from '../src/features/studio-pipeline/ShotInspectorPanel.vue?raw';
import voiceBindingDrawerSrc from '../src/features/studio-pipeline/VoiceBindingDrawer.vue?raw';
import voiceSearchPickerSrc from '../src/features/studio-pipeline/VoiceSearchPicker.vue?raw';
import {
  applyShotDurationToDialogue,
  autoAssignProjectVoices,
  buildSampleAudioUrl,
  buildVoiceBindingPayload,
  fetchCharacterVoiceSuggest,
  fetchTtsChannels,
  isFishCloneVoiceId,
  previewTtsVoice,
  sanitizeDialogueLines,
  saveAssetVoiceBinding,
  searchTtsVoices,
} from '../src/features/studio-pipeline/voice-tts-api.js';
import voiceTtsApiSrc from '../src/features/studio-pipeline/voice-tts-api.ts?raw';

interface CapturedFetch {
  url: string;
  method: string;
  rawBody: string | undefined;
}

describe('角色配音检索、智能配音与台词控时前端契约测试', () => {
  const originalFetch = globalThis.fetch;
  const captured: CapturedFetch[] = [];

  beforeEach(() => {
    captured.length = 0;
    setApiAccessToken('');

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const rawBody = typeof init?.body === 'string' ? init.body : undefined;
      captured.push({ url, method, rawBody });

      let data: unknown = {};
      if (url.includes('/api/v1/studio/tts/channels')) {
        data = [];
      } else if (url.includes('/api/v1/studio/tts/voices/search')) {
        data = {
          providerConfigId: 'prv_01TTS',
          providerId: 'fish-audio',
          channelName: 'Fish Audio',
          page: 1,
          pageSize: 12,
          cached: false,
          voices: [],
        };
      } else if (url.includes('/api/v1/studio/tts/preview')) {
        data = {
          audioBase64: 'SUQz',
          mimeType: 'audio/mpeg',
          durationMs: 5000,
          actualDurationSec: 5,
          targetDurationSec: 5,
          appliedSpeed: 1.05,
          durationAdjusted: true,
        };
      } else if (url.includes('/voice-suggest')) {
        data = {
          providerConfigId: 'prv_01TTS',
          providerId: 'fish-audio',
          channelName: 'Fish Audio',
          voiceId: '0123456789abcdef0123456789abcdef',
          voiceName: '清冷侠客',
          baseSpeed: 0.98,
          stylePrompt: '清冷克制',
          sampleText: '剑锋未出，风已先至。',
          archetype: '古风清冷侠客',
          gender: 'male',
          reason: '结合剧本对白并避开同剧已用音色。',
          candidates: [],
        };
      } else if (url.includes('/assets/auto-assign-voices')) {
        data = { assignedCount: 2, skippedCount: 1, results: [] };
      }

      return new Response(JSON.stringify({ ok: true, data }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
  });

  afterEach(() => {
    setApiAccessToken('');
    globalThis.fetch = originalFetch;
  });

  it('全部 TTS 读写接口以纯 JS 对象传参（绝无双重 JSON.stringify）且精确拼接路由与参数', async () => {
    await fetchTtsChannels();
    await searchTtsVoices({
      providerConfigId: 'prv_01TTS',
      q: '御姐',
      language: 'zh',
      tag: '古风',
      selfOnly: true,
      page: 2,
      pageSize: 12,
      refresh: true,
    });
    await previewTtsVoice({
      providerConfigId: 'prv_01TTS',
      voiceId: '0123456789abcdef0123456789abcdef',
      text: '这一战你不可独行！',
      speed: 1.0,
      stylePrompt: '冷静克制',
      targetDurationSec: 5,
      durationMode: 'fit',
    });
    await fetchCharacterVoiceSuggest('ast_01HERO', { providerConfigId: 'prv_01TTS', refresh: true });
    await autoAssignProjectVoices('prj_01DRAMA', { overwriteExisting: false });
    await saveAssetVoiceBinding(
      'ast_01HERO',
      buildVoiceBindingPayload({
        providerConfigId: 'prv_01TTS',
        voiceId: '0123456789abcdef0123456789abcdef',
        voiceName: '清冷侠客',
        baseSpeed: 0.98,
        stylePrompt: '冷静克制',
        targetDurationSec: 5,
        durationMode: 'fit',
      }),
    );

    expect(captured).toHaveLength(6);
    expect(captured[0]!.url).toBe('/api/v1/studio/tts/channels');
    expect(captured[1]!.url).toContain('/api/v1/studio/tts/voices/search?');
    expect(captured[1]!.url).toContain('providerConfigId=prv_01TTS');
    expect(captured[1]!.url).toContain('selfOnly=1');
    expect(captured[1]!.url).toContain('refresh=1');
    expect(captured[3]!.url).toBe('/api/v1/studio/assets/ast_01HERO/voice-suggest?providerConfigId=prv_01TTS&refresh=1');
    expect(captured[4]!.url).toBe('/api/v1/studio/projects/prj_01DRAMA/assets/auto-assign-voices');
    expect(captured[5]!.url).toBe('/api/v1/studio/assets/ast_01HERO/voice-binding');

    const writeCalls = captured.filter((c) => c.method !== 'GET');
    expect(writeCalls).toHaveLength(3);
    for (const call of writeCalls) {
      expect(call.rawBody).toBeDefined();
      const parsed: unknown = JSON.parse(call.rawBody!);
      expect(typeof parsed).toBe('object');
      expect(parsed).not.toBeNull();
      expect(Array.isArray(parsed)).toBe(false);
    }

    const previewBody = JSON.parse(captured[2]!.rawBody!) as Record<string, unknown>;
    expect(previewBody['targetDurationSec']).toBe(5);
    expect(previewBody['durationMode']).toBe('fit');
    expect(previewBody['stylePrompt']).toBe('冷静克制');

    const saveBody = JSON.parse(captured[5]!.rawBody!) as { voiceBinding: Record<string, unknown> };
    expect(saveBody.voiceBinding['voiceName']).toBe('清冷侠客');
    expect(saveBody.voiceBinding['targetDurationSec']).toBe(5);
    expect(saveBody.voiceBinding['durationMode']).toBe('fit');
  });

  it('buildSampleAudioUrl 正确经 withMediaAuthToken 附加访问令牌，且 isFishCloneVoiceId 精准识别 24~40 位十六进制 ID', () => {
    const rawPreview = 'https://public-cdn.fish.audio/sample.mp3?v=1';
    expect(buildSampleAudioUrl(rawPreview)).toBe(
      `/api/v1/studio/tts/sample-audio?url=${encodeURIComponent(rawPreview)}`,
    );

    setApiAccessToken('secret-token-123');
    expect(buildSampleAudioUrl(rawPreview)).toBe(
      `/api/v1/studio/tts/sample-audio?url=${encodeURIComponent(rawPreview)}&token=secret-token-123`,
    );

    expect(isFishCloneVoiceId('7f92f8afb8ec43bf81429cc1c9199cb1')).toBe(true);
    expect(isFishCloneVoiceId('0123456789abcdef01234567')).toBe(true);
    expect(isFishCloneVoiceId('short-id')).toBe(false);
    expect(isFishCloneVoiceId('zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz')).toBe(false);
  });

  it('buildVoiceBindingPayload 在自然模式清除目标时长，在控时模式保留合法时长并拦截越界值', () => {
    const naturalBinding = buildVoiceBindingPayload({
      providerConfigId: 'prv_01TTS',
      voiceId: 'voice_a',
      voiceName: '清冷女声',
      baseSpeed: 1.0,
      targetDurationSec: 8,
      durationMode: 'natural',
    });
    expect(naturalBinding.durationMode).toBe('natural');
    expect(naturalBinding.targetDurationSec).toBeNull();

    const fitBinding = buildVoiceBindingPayload({
      providerConfigId: 'prv_01TTS',
      voiceId: 'voice_a',
      voiceName: '清冷女声',
      baseSpeed: 1.05,
      stylePrompt: '温柔细腻',
      targetDurationSec: 6.5,
      durationMode: 'fit',
    });
    expect(fitBinding.durationMode).toBe('fit');
    expect(fitBinding.targetDurationSec).toBe(6.5);
    expect(fitBinding.stylePrompt).toBe('温柔细腻');

    const invalidFallback = buildVoiceBindingPayload({
      providerConfigId: 'prv_01TTS',
      voiceId: 'voice_a',
      baseSpeed: 1.0,
      targetDurationSec: 120,
      durationMode: 'stretch',
    });
    expect(invalidFallback.durationMode).toBe('natural');
    expect(invalidFallback.targetDurationSec).toBeNull();
  });

  it('applyShotDurationToDialogue 与 sanitizeDialogueLines 正确对齐镜长并保留合法控时字段', () => {
    const line1: DialogueLine = {
      lineId: 'line_1',
      characterAssetId: 'ast_01HERO',
      speakerName: '陆小凡',
      text: '  山门阵眼已破！  ',
      emotion: '紧张',
    };
    applyShotDurationToDialogue(line1, 7.5);
    expect(line1.targetDurationSec).toBe(7.5);
    expect(line1.durationMode).toBe('fit');

    const line2: DialogueLine = {
      lineId: 'line_2',
      characterAssetId: null,
      speakerName: '旁白',
      text: '暴雨如注。',
      targetDurationSec: 4,
      durationMode: 'stretch',
    };
    const line3: DialogueLine = {
      lineId: 'line_3',
      characterAssetId: null,
      speakerName: '旁白',
      text: '无效时长行',
      targetDurationSec: 0.1,
      durationMode: 'fit',
    };
    const emptyLine: DialogueLine = {
      lineId: 'line_4',
      characterAssetId: null,
      speakerName: '旁白',
      text: '   ',
      targetDurationSec: 5,
      durationMode: 'fit',
    };

    const sanitized = sanitizeDialogueLines([line1, line2, line3, emptyLine]);
    expect(sanitized).toHaveLength(3);
    expect(sanitized[0]).toMatchObject({
      lineId: 'line_1',
      text: '山门阵眼已破！',
      emotion: '紧张',
      targetDurationSec: 7.5,
      durationMode: 'fit',
    });
    expect(sanitized[1]).toMatchObject({
      lineId: 'line_2',
      targetDurationSec: 4,
      durationMode: 'stretch',
    });
    expect(sanitized[2]!.targetDurationSec).toBeUndefined();
    expect(sanitized[2]!.durationMode).toBeUndefined();
  });

  it('全部配音与台词组件严格满足行数上限、零 JSON.stringify 误传与零内联 if 语法红线', () => {
    const targets = [
      { file: 'VoiceSearchPicker.vue', content: voiceSearchPickerSrc, maxLines: 270 },
      { file: 'VoiceBindingDrawer.vue', content: voiceBindingDrawerSrc, maxLines: 360 },
      { file: 'AssetAutoVoiceButton.vue', content: assetAutoVoiceBtnSrc, maxLines: 130 },
      { file: 'AssetStage.vue', content: assetStageSrc, maxLines: 396 },
      { file: 'ShotDialogueEditor.vue', content: shotDialogueEditorSrc, maxLines: 180 },
      { file: 'ShotInspectorPanel.vue', content: shotInspectorPanelSrc, maxLines: 385 },
      { file: 'voice-tts-api.ts', content: voiceTtsApiSrc, maxLines: 320 },
    ];

    for (const { file, content, maxLines } of targets) {
      const lineCount = content.trimEnd().split(/\r?\n/).length;
      expect(lineCount, `${file} 超出行数预算`).toBeLessThanOrEqual(maxLines);
      expect(content, `${file} 严禁手动向 apiRequest 传 JSON.stringify`).not.toMatch(/body:\s*JSON\.stringify\(/);
      expect(content, `${file} 严禁在 Vue 内联事件中写 if (...)`).not.toMatch(/@[a-z.-]+="[^"]*\bif\s*\(/);
    }

    expect(voiceSearchPickerSrc).toContain('useImeSafeEnter');
    expect(voiceSearchPickerSrc).toContain('onUnmounted');
    expect(voiceSearchPickerSrc).toContain('stopExclusiveSampleAudio');
    expect(voiceBindingDrawerSrc).toContain('useImeSafeEnter');
    expect(voiceBindingDrawerSrc).toContain('onUnmounted');
    expect(assetAutoVoiceBtnSrc).toContain('onUnmounted');
  });
});
