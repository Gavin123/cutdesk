import { ProviderError, type TtsVoiceItem } from '@cutdesk/providers';
import { TtsDurationModeSchema, type TtsDurationMode } from '@cutdesk/shared';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { providerConfigs } from '../db/schema/foundation.js';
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
import { toRuntimeProviderConfig } from './provider-mapper.js';
import type { CutDeskAppDeps } from './types.js';

const VOICE_SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;
const VOICE_SEARCH_CACHE_MAX_ENTRIES = 200;

const TtsPreviewSchema = z.object({
  providerConfigId: z.string().min(1),
  voiceId: z.string().trim().min(1),
  text: z.string().trim().min(1).max(300),
  speed: z.number().min(0.5).max(2.0).default(1.0),
  modelId: z.string().min(1).optional(),
  stylePrompt: z.string().max(200).optional(),
  targetDurationSec: z.number().min(0.5).max(60).nullable().optional(),
  durationMode: TtsDurationModeSchema.optional(),
});

const AutoAssignVoicesSchema = z.object({
  providerConfigId: z.string().min(1).optional(),
  overwriteExisting: z.boolean().optional(),
});

function parseBoolQuery(raw: string | undefined): boolean {
  return raw === '1' || raw === 'true';
}

function parsePositiveInt(raw: string | undefined, fallback: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(max, Math.floor(n));
}

function assertAllowedSampleAudioUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ProviderError('VALIDATION_ERROR', '样本音频 URL 格式不合法。');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new ProviderError('SSRF_BLOCKED', '仅允许经 HTTPS 代理官方样本音频。');
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== 'fish.audio' && !host.endsWith('.fish.audio')) {
    throw new ProviderError('SSRF_BLOCKED', `样本音频代理拒绝非白名单域名：${host}`);
  }
  return parsed;
}

/** 动态 TTS 渠道/实网音色搜索、官方样本音频代理、保音高控时试听与剧本上下文智能配音路由 */
export function createStudioTtsRoutes(deps: CutDeskAppDeps): Hono {
  const router = new Hono();
  const gcpAuthProvider = createGcpAuthProvider(deps.httpClient);
  const searchCache = new Map<string, { expiresAt: number; voices: TtsVoiceItem[] }>();

  const buildProviderCtx = (row: typeof providerConfigs.$inferSelect) => ({
    config: toRuntimeProviderConfig(row, deps.masterKey),
    httpClient: deps.httpClient,
    mediaProcessor: deps.mediaProcessor,
    s3Staging: deps.s3Staging,
    gcpAuthProvider,
  });

  /** 列出全部已启用 TTS 渠道及其音色列表（支持可选 keyword 透传） */
  router.get('/tts/channels', async (c) => {
    const keyword = c.req.query('keyword')?.trim() || undefined;
    const rows = deps.db.select().from(providerConfigs).where(eq(providerConfigs.modality, 'tts')).all().filter((r) => r.enabled);

    const channels = await Promise.all(
      rows.map(async (row) => {
        const plugin = deps.providerRegistry.get(row.providerId);
        let voices: TtsVoiceItem[] = [];
        let error: string | null = null;
        if (plugin.tts?.listVoices) {
          try {
            voices = await plugin.tts.listVoices(buildProviderCtx(row), keyword ? { keyword } : undefined);
          } catch (err) {
            error = err instanceof Error ? err.message : '拉取音色列表失败';
          }
        }
        return { providerConfigId: row.id, providerId: row.providerId, name: row.name, defaultModel: row.defaultModel, voices, error };
      }),
    );
    return c.json({ ok: true, data: channels });
  });

  /** 实网/本地音色多条件搜索（内置 10 分钟内存 TTL 缓存） */
  router.get('/tts/voices/search', async (c) => {
    const providerConfigId = c.req.query('providerConfigId')?.trim() || undefined;
    const q = c.req.query('q')?.trim() || undefined;
    const language = c.req.query('language')?.trim() || undefined;
    const tag = c.req.query('tag')?.trim() || undefined;
    const selfOnly = parseBoolQuery(c.req.query('selfOnly'));
    const page = parsePositiveInt(c.req.query('page'), 1, 100);
    const pageSize = parsePositiveInt(c.req.query('pageSize'), 20, 50);
    const refresh = parseBoolQuery(c.req.query('refresh'));

    const row = resolveTargetTtsProviderRow(deps.db, providerConfigId);
    const cacheKey = `${row.id}|${q ?? ''}|${language ?? ''}|${tag ?? ''}|${selfOnly ? '1' : '0'}|${page}|${pageSize}`;
    const now = Date.now();
    const hit = !refresh ? searchCache.get(cacheKey) : undefined;
    let voices: TtsVoiceItem[];
    let cached = false;

    if (hit && hit.expiresAt > now) {
      voices = hit.voices;
      cached = true;
    } else {
      const plugin = deps.providerRegistry.getForModality(row.providerId, 'tts');
      voices = await plugin.tts!.listVoices(buildProviderCtx(row), {
        keyword: q,
        language,
        tag,
        selfOnly,
        page,
        pageSize,
      });
      if (searchCache.size >= VOICE_SEARCH_CACHE_MAX_ENTRIES) {
        const oldestKey = searchCache.keys().next().value;
        if (oldestKey) searchCache.delete(oldestKey);
      }
      searchCache.set(cacheKey, { expiresAt: now + VOICE_SEARCH_CACHE_TTL_MS, voices });
    }

    return c.json({
      ok: true,
      data: {
        providerConfigId: row.id,
        providerId: row.providerId,
        channelName: row.name,
        page,
        pageSize,
        cached,
        voices,
      },
    });
  });

  /** 白名单代理试听官方样本音频（严格限定 fish.audio HTTPS 且经 SSRF 防护与 audio/* 校验） */
  router.get('/tts/sample-audio', async (c) => {
    const rawUrl = c.req.query('url')?.trim();
    if (!rawUrl) {
      return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: '缺少样本音频 url 参数。' } }, 400);
    }
    const targetUrl = assertAllowedSampleAudioUrl(rawUrl);
    const res = await deps.httpClient.request({
      url: targetUrl.toString(),
      method: 'GET',
      allowLocalService: false,
      timeoutMs: 15_000,
    });
    if (!res.ok) {
      throw new ProviderError('PROVIDER_UPSTREAM_ERROR', `拉取官方样本音频失败（HTTP ${res.status}）。`);
    }
    const contentType = (res.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    if (!contentType.startsWith('audio/') || !res.bodyBase64) {
      throw new ProviderError('VALIDATION_ERROR', '目标地址未返回合法音频流（Content-Type 非 audio/*）。');
    }

    const audioBytes = Buffer.from(res.bodyBase64, 'base64');
    return new Response(audioBytes, {
      status: 200,
      headers: { 'Content-Type': contentType, 'Cache-Control': 'public, max-age=3600' },
    });
  });

  /** 实时角色配音试听（支持情感语气词、前置语速估算与 FFmpeg 保音高精准控时） */
  router.post('/tts/preview', async (c) => {
    const parsed = TtsPreviewSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '试听参数非法' } },
        400,
      );
    }

    const row = resolveTargetTtsProviderRow(deps.db, parsed.data.providerConfigId);
    const targetDurationSec = parsed.data.targetDurationSec ?? null;
    const durationMode: TtsDurationMode = parsed.data.durationMode ?? (targetDurationSec ? 'fit' : 'natural');
    const appliedSpeed =
      targetDurationSec && durationMode !== 'natural'
        ? estimateNaturalSpeedForDuration({
            text: parsed.data.text,
            targetDurationSec,
            baseSpeed: parsed.data.speed,
            mode: durationMode,
          })
        : parsed.data.speed;

    const plugin = deps.providerRegistry.getForModality(row.providerId, 'tts');
    const audio = await plugin.tts!.synthesize(
      {
        modelId: parsed.data.modelId ?? row.defaultModel ?? 'tts-1',
        voiceId: parsed.data.voiceId,
        text: parsed.data.text,
        speed: appliedSpeed,
        format: 'mp3',
        stylePrompt: parsed.data.stylePrompt,
      },
      buildProviderCtx(row),
    );

    const rawBuffer = Buffer.from(audio.audioBase64, 'base64');
    let finalBuffer = rawBuffer;
    let finalMimeType = audio.mimeType;
    let durationMs = audio.durationMs ?? 0;
    let durationAdjusted = false;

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
        const probedSec = await probeAudioDurationSec(rawBuffer, audio.mimeType);
        durationMs = Math.round(probedSec * 1000);
      } catch (err) {
        deps.logger.warn({ err, providerConfigId: row.id }, '试听音频探测真实时长失败，沿用插件返回时长');
      }
    }

    return c.json({
      ok: true,
      data: {
        audioBase64: finalBuffer.toString('base64'),
        mimeType: finalMimeType,
        durationMs,
        actualDurationSec: Number((durationMs / 1000).toFixed(3)),
        targetDurationSec,
        appliedSpeed,
        durationAdjusted,
      },
    });
  });

  /** 基于角色人设与剧本语境为单个角色推荐最佳配音方案 */
  router.get('/assets/:assetId/voice-suggest', async (c) => {
    const assetId = c.req.param('assetId');
    const providerConfigId = c.req.query('providerConfigId')?.trim() || undefined;
    const refresh = parseBoolQuery(c.req.query('refresh'));
    const suggestion = await suggestVoiceForCharacterAsset(deps, { assetId, providerConfigId, refresh });
    return c.json({ ok: true, data: suggestion });
  });

  /** 一键串行为全剧角色分配不撞声的剧本上下文默认配音 */
  router.post('/projects/:projectId/assets/auto-assign-voices', async (c) => {
    const projectId = c.req.param('projectId');
    const rawText = await c.req.text();
    const parsed = AutoAssignVoicesSchema.parse(rawText.trim() ? JSON.parse(rawText) : {});
    const result = await autoAssignProjectCharacterVoices(deps, {
      projectId,
      providerConfigId: parsed.providerConfigId,
      overwriteExisting: parsed.overwriteExisting,
    });
    return c.json({ ok: true, data: result });
  });

  return router;
}
