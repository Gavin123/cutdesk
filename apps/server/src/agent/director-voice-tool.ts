import { createDefaultProviderRegistry, ProviderError } from '@cutdesk/providers';
import {
  TtsDurationModeSchema,
  type DirectorRichMediaItem,
  type TtsDurationMode,
  type VoiceBinding,
} from '@cutdesk/shared';
import { eq } from 'drizzle-orm';
import { assets } from '../db/schema/production.js';
import {
  autoAssignProjectCharacterVoices,
  resolveTargetTtsProviderRow,
  suggestVoiceForCharacterAsset,
} from '../engine/voice-matcher.js';
import {
  estimateNaturalSpeedForDuration,
  fitAudioBufferToTargetDuration,
  probeAudioDurationSec,
} from '../media/audio-duration-control.js';
import { createGcpAuthProvider } from '../providers/gcp-vertex-auth.js';
import { toRuntimeProviderConfig } from '../routes/provider-mapper.js';
import type { CutDeskAppDeps } from '../routes/types.js';
import type { DirectorToolBuildDeps } from './director-tools.js';
import type { EngineTool } from './pi-adapter/session-port.js';

function buildVoiceMatcherDeps(deps: DirectorToolBuildDeps): CutDeskAppDeps {
  const providerRegistry = deps.providerRegistry ?? createDefaultProviderRegistry();
  const logger = deps.logger ?? ({ warn: () => undefined, info: () => undefined } as unknown as CutDeskAppDeps['logger']);
  return {
    db: deps.db,
    masterKey: deps.masterKey,
    httpClient: deps.httpClient,
    providerRegistry,
    mediaProcessor: deps.mediaProcessor!,
    s3Staging: deps.s3Staging!,
    sseHub: deps.sseHub,
    logger,
  } as CutDeskAppDeps;
}

/** 构建配音工坊全能工具（search / suggest / auto_assign / preview，试听自动入库并通过 richMedia 回显可播放音轨） */
export function buildDirectorVoiceTool(deps: DirectorToolBuildDeps): EngineTool {
  return {
    name: 'voice_studio_tool',
    label: '配音工坊（搜音/推荐/试听）',
    description:
      '支持搜索音色库（search）、按剧本上下文为角色推荐默认音色（suggest）、一键全剧角色不撞声分配音色（auto_assign）及按目标时长合成试听音频（preview，自动在聊天区回显可播放音轨）。',
    safetyClass: 'reversible_mutation',
    executionMode: 'sequential',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['search', 'suggest', 'auto_assign', 'preview'] },
        providerConfigId: { type: 'string', description: '可选 TTS 渠道 ID，省略则取默认或首个启用 TTS 渠道' },
        keyword: { type: 'string', description: 'search 关键词' },
        tag: { type: 'string', description: 'search 风格/性别标签' },
        language: { type: 'string', description: 'search 语种，如 zh / en' },
        pageSize: { type: 'number', description: 'search 返回数量上限（默认 12）' },
        assetId: { type: 'string', description: 'suggest 或 preview 的角色资产 ID' },
        overwriteExisting: { type: 'boolean', description: 'auto_assign 是否覆盖已有音色绑定' },
        voiceId: { type: 'string', description: 'preview 音色 ID（若提供 assetId 且已绑音色可省略）' },
        text: { type: 'string', description: 'preview 试听台词文本' },
        speed: { type: 'number', description: 'preview 语速（0.5-2.0，默认 1.0）' },
        stylePrompt: { type: 'string', description: 'preview 情绪/语气提示' },
        targetDurationSec: { type: 'number', description: 'preview 目标时长（秒），配合 durationMode 精准控时' },
        durationMode: { type: 'string', enum: ['natural', 'fit', 'stretch'], description: 'preview 控时模式' },
      },
      required: ['action'],
    },
    execute: async (callId, params, signal) => {
      const action = String(params['action'] ?? '').trim();
      const explicitProviderId =
        typeof params['providerConfigId'] === 'string' && params['providerConfigId'].trim()
          ? params['providerConfigId'].trim()
          : undefined;
      const matcherDeps = buildVoiceMatcherDeps(deps);
      const providerRegistry = matcherDeps.providerRegistry;

      if (action === 'search') {
        const provRow = resolveTargetTtsProviderRow(deps.db, explicitProviderId);
        const plugin = providerRegistry.getForModality(provRow.providerId, 'tts');
        const ctx = {
          config: toRuntimeProviderConfig(provRow, deps.masterKey),
          httpClient: deps.httpClient,
          mediaProcessor: deps.mediaProcessor!,
          s3Staging: deps.s3Staging!,
          gcpAuthProvider: createGcpAuthProvider(deps.httpClient),
        };
        const pageSize =
          typeof params['pageSize'] === 'number' && params['pageSize'] > 0
            ? Math.min(30, Math.floor(params['pageSize']))
            : 12;
        const voices = await plugin.tts!.listVoices(ctx, {
          keyword: typeof params['keyword'] === 'string' ? params['keyword'].trim() || undefined : undefined,
          tag: typeof params['tag'] === 'string' ? params['tag'].trim() || undefined : undefined,
          language: typeof params['language'] === 'string' ? params['language'].trim() || undefined : undefined,
          pageSize,
        });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                action,
                providerConfigId: provRow.id,
                channelName: provRow.name,
                count: voices.length,
                voices: voices.slice(0, pageSize),
              }),
            },
          ],
          compactSummary: `[配音搜音] 渠道「${provRow.name}」返回 ${voices.length} 个候选音色。`,
        };
      }

      if (action === 'suggest') {
        const assetId = typeof params['assetId'] === 'string' ? params['assetId'].trim() : '';
        if (!assetId) throw new ProviderError('VALIDATION_ERROR', 'action=suggest 必须提供角色 assetId。');
        const suggestion = await suggestVoiceForCharacterAsset(matcherDeps, {
          assetId,
          providerConfigId: explicitProviderId,
        });
        return {
          content: [{ type: 'text', text: JSON.stringify({ action, suggestion }) }],
          compactSummary: `[配音推荐] 推荐音色「${suggestion.voiceName}」(${suggestion.archetype})。`,
        };
      }

      if (action === 'auto_assign') {
        const result = await autoAssignProjectCharacterVoices(matcherDeps, {
          projectId: deps.projectId,
          providerConfigId: explicitProviderId,
          overwriteExisting: params['overwriteExisting'] === true,
        });
        return {
          content: [{ type: 'text', text: JSON.stringify({ action, ...result }) }],
          compactSummary: `[一键配音分配] 已分配 ${result.assignedCount} 名角色，跳过 ${result.skippedCount} 名。`,
        };
      }

      if (action === 'preview') {
        if (!deps.mediaIngest) {
          throw new ProviderError('INTERNAL_ERROR', '当前服务未注入 mediaIngest，无法落盘试听音频。');
        }
        const text = typeof params['text'] === 'string' ? params['text'].trim() : '';
        if (!text) throw new ProviderError('VALIDATION_ERROR', 'action=preview 必须提供试听台词 text。');

        const assetId = typeof params['assetId'] === 'string' ? params['assetId'].trim() : '';
        const assetRow = assetId ? deps.db.select().from(assets).where(eq(assets.id, assetId)).get() : undefined;
        const binding = assetRow?.voiceBindingJson
          ? (JSON.parse(assetRow.voiceBindingJson) as VoiceBinding)
          : null;
        const provRow = resolveTargetTtsProviderRow(
          deps.db,
          explicitProviderId ?? binding?.providerConfigId,
        );
        const voiceId =
          (typeof params['voiceId'] === 'string' && params['voiceId'].trim()) || binding?.voiceId || '';
        if (!voiceId) {
          throw new ProviderError('VALIDATION_ERROR', '请提供 voiceId，或先为目标角色绑定默认音色。');
        }

        const baseSpeed =
          typeof params['speed'] === 'number' && params['speed'] >= 0.5 && params['speed'] <= 2.0
            ? params['speed']
            : (binding?.baseSpeed ?? 1.0);
        const targetDurationSec =
          typeof params['targetDurationSec'] === 'number' && params['targetDurationSec'] > 0
            ? params['targetDurationSec']
            : null;
        const parsedMode = params['durationMode'] ? TtsDurationModeSchema.safeParse(params['durationMode']) : null;
        const durationMode: TtsDurationMode = parsedMode?.success
          ? parsedMode.data
          : targetDurationSec
            ? 'fit'
            : 'natural';
        const appliedSpeed =
          targetDurationSec && durationMode !== 'natural'
            ? estimateNaturalSpeedForDuration({ text, targetDurationSec, baseSpeed, mode: durationMode })
            : baseSpeed;

        const modelId = provRow.defaultModel ?? 'tts-1';
        const voiceName = binding?.voiceName ?? voiceId;
        const previewLabel = assetRow ? `${assetRow.name} · 配音试听（${voiceName}）` : `配音试听（${voiceName}）`;
        const placeholderId = `drm_tts_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const placeholderItem: DirectorRichMediaItem = {
          id: placeholderId,
          kind: 'audio',
          url: 'pending://audio',
          thumbUrl: null,
          mediaFileId: null,
          label: previewLabel,
          prompt: text,
          model: modelId,
          provider: provRow.name,
          voiceName,
          ...(assetRow ? { entityType: 'asset', entityId: assetRow.id } : {}),
          status: 'processing',
        };
        deps.emitRichMedia?.([placeholderItem], callId);

        const plugin = providerRegistry.getForModality(provRow.providerId, 'tts');
        let ingested;
        let actualDurationSec: number;
        let durationAdjusted = false;
        try {
          const audio = await plugin.tts!.synthesize(
            {
              modelId,
              voiceId,
              text,
              speed: appliedSpeed,
              format: 'mp3',
              stylePrompt:
                typeof params['stylePrompt'] === 'string' ? params['stylePrompt'] : binding?.stylePrompt,
            },
            {
              config: toRuntimeProviderConfig(provRow, deps.masterKey),
              httpClient: deps.httpClient,
              mediaProcessor: deps.mediaProcessor!,
              s3Staging: deps.s3Staging!,
              gcpAuthProvider: createGcpAuthProvider(deps.httpClient),
            },
          );

          const rawBuffer = Buffer.from(audio.audioBase64, 'base64');
          let finalBuffer = rawBuffer;
          let finalMimeType = audio.mimeType;
          let durationMs = audio.durationMs ?? 0;

          if (targetDurationSec && durationMode !== 'natural') {
            const fitted = await fitAudioBufferToTargetDuration({
              buffer: rawBuffer,
              mimeType: audio.mimeType,
              targetDurationSec,
              mode: durationMode,
            });
            finalBuffer = fitted.buffer;
            finalMimeType = fitted.mimeType;
            durationMs = fitted.durationMs;
            durationAdjusted = fitted.adjusted;
          } else {
            try {
              durationMs = Math.round((await probeAudioDurationSec(rawBuffer, audio.mimeType)) * 1000);
            } catch {
              // 探测失败保留插件上报时长
            }
          }

          ingested = await deps.mediaIngest.ingest({
            projectId: deps.projectId,
            mediaKind: 'audio',
            mimeType: finalMimeType,
            buffer: finalBuffer,
            durationMs: durationMs || null,
          });
          actualDurationSec = Number((durationMs / 1000).toFixed(2));
        } catch (err) {
          if (!signal?.aborted) {
            deps.emitRichMedia?.(
              [{ ...placeholderItem, status: 'failed', error: err instanceof Error ? err.message : '配音合成失败' }],
              callId,
            );
          }
          throw err;
        }

        const richMedia: DirectorRichMediaItem[] = [
          {
            ...placeholderItem,
            url: ingested.originalUrl,
            mediaFileId: ingested.id,
            durationSec: actualDurationSec,
            status: 'completed',
          },
        ];
        deps.emitRichMedia?.(richMedia, callId);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                action,
                mediaFileId: ingested.id,
                url: ingested.originalUrl,
                actualDurationSec,
                targetDurationSec,
                appliedSpeed,
                durationAdjusted,
                voiceName,
                richMedia,
              }),
            },
          ],
          richMedia,
          compactSummary: `[配音试听] 已生成 ${actualDurationSec}s 音轨（${voiceName}）。`,
        };
      }

      throw new ProviderError('VALIDATION_ERROR', `不支持的 voice_studio_tool action: ${action}`);
    },
  };
}
