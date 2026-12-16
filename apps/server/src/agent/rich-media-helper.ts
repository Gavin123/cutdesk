import { DirectorRichMediaItemSchema, type DirectorRichMediaItem } from '@cutdesk/shared';
import { eq, inArray } from 'drizzle-orm';
import type { CutDeskDb } from '../db/client.js';
import { mediaFiles } from '../db/schema/foundation.js';
import { assetWardrobes, takes, type assets, type shots } from '../db/schema/production.js';

/** 将 media_files 数据库行映射为前端可直接渲染/播放的富媒体条目 */
export function mediaRowToRichMediaItem(
  row: typeof mediaFiles.$inferSelect,
  meta: {
    id?: string;
    label: string;
    prompt?: string;
    aspectRatio?: string;
    model?: string;
    provider?: string;
    voiceName?: string;
    entityType?: DirectorRichMediaItem['entityType'];
    entityId?: string;
  },
): DirectorRichMediaItem {
  const kind =
    row.mediaKind === 'video' ? 'video' : row.mediaKind === 'audio' ? 'audio' : 'image';
  const url =
    kind === 'image' && row.previewRelPath
      ? `/api/v1/media/${row.id}/preview`
      : `/api/v1/media/${row.id}/original`;
  const thumbUrl = row.thumbRelPath ? `/api/v1/media/${row.id}/thumb` : null;
  const durationSec =
    typeof row.durationMs === 'number' && row.durationMs > 0
      ? Number((row.durationMs / 1000).toFixed(2))
      : undefined;

  return {
    id: meta.id ?? `rm_${row.id}`,
    kind,
    url,
    thumbUrl,
    mediaFileId: row.id,
    label: meta.label,
    ...(meta.prompt ? { prompt: meta.prompt } : {}),
    ...(meta.aspectRatio ? { aspectRatio: meta.aspectRatio } : {}),
    ...(durationSec !== undefined ? { durationSec } : {}),
    ...(meta.model ? { model: meta.model } : {}),
    ...(meta.provider ? { provider: meta.provider } : {}),
    ...(meta.voiceName ? { voiceName: meta.voiceName } : {}),
    ...(meta.entityType ? { entityType: meta.entityType } : {}),
    ...(meta.entityId ? { entityId: meta.entityId } : {}),
    status: 'completed',
  };
}

/** 收集单个分镜当前定版首帧图、定版视频与定版配音富媒体条目 */
export function collectShotRichMedia(
  db: CutDeskDb,
  shot: typeof shots.$inferSelect,
): DirectorRichMediaItem[] {
  const takeIds = [shot.activeImageTakeId, shot.activeVideoTakeId, shot.activeAudioTakeId].filter(
    (id): id is string => Boolean(id),
  );
  if (takeIds.length === 0) return [];

  const takeRows = db.select().from(takes).where(inArray(takes.id, takeIds)).all();
  const takeMap = new Map(takeRows.map((t) => [t.id, t]));
  const mediaIds = Array.from(new Set(takeRows.map((t) => t.mediaFileId)));
  if (mediaIds.length === 0) return [];

  const mediaRows = db.select().from(mediaFiles).where(inArray(mediaFiles.id, mediaIds)).all();
  const mediaMap = new Map(mediaRows.map((m) => [m.id, m]));
  const items: DirectorRichMediaItem[] = [];

  const specs: Array<{ takeId: string | null; suffix: string }> = [
    { takeId: shot.activeImageTakeId, suffix: '首帧图' },
    { takeId: shot.activeVideoTakeId, suffix: '定版视频' },
    { takeId: shot.activeAudioTakeId, suffix: '定版配音' },
  ];

  for (const spec of specs) {
    if (!spec.takeId) continue;
    const take = takeMap.get(spec.takeId);
    const media = take ? mediaMap.get(take.mediaFileId) : undefined;
    if (!take || !media) continue;
    items.push(
      mediaRowToRichMediaItem(media, {
        id: `rm_shot_${shot.id}_${take.id}`,
        label: `镜头 #${shot.shotNo} · ${spec.suffix} (v${take.versionNo})`,
        prompt: take.compiledPromptSnapshot || shot.visualPrompt || undefined,
        model: take.modelId ?? undefined,
        entityType: 'shot',
        entityId: shot.id,
      }),
    );
  }
  return items;
}

/** 收集单个资产的主定妆/空镜图及全部造型单图富媒体画廊 */
export function collectAssetRichMedia(
  db: CutDeskDb,
  asset: typeof assets.$inferSelect,
  wardrobeRows?: ReadonlyArray<typeof assetWardrobes.$inferSelect>,
): DirectorRichMediaItem[] {
  const resolvedWardrobes =
    wardrobeRows ?? db.select().from(assetWardrobes).where(eq(assetWardrobes.assetId, asset.id)).all();
  const mediaIds = [
    asset.identityPortraitMediaId,
    ...resolvedWardrobes.map((w) => w.wardrobeMediaId),
  ].filter((id): id is string => Boolean(id));
  if (mediaIds.length === 0) return [];

  const mediaRows = db.select().from(mediaFiles).where(inArray(mediaFiles.id, mediaIds)).all();
  const mediaMap = new Map(mediaRows.map((m) => [m.id, m]));
  const items: DirectorRichMediaItem[] = [];

  if (asset.identityPortraitMediaId) {
    const media = mediaMap.get(asset.identityPortraitMediaId);
    if (media) {
      const roleLabel =
        asset.assetType === 'character' ? '主定妆卡' : asset.assetType === 'scene' ? '场景空镜' : '道具参考';
      items.push(
        mediaRowToRichMediaItem(media, {
          id: `rm_asset_${asset.id}_primary`,
          label: `${asset.name} · ${roleLabel}`,
          prompt: asset.portraitGenPrompt || undefined,
          entityType: 'asset',
          entityId: asset.id,
        }),
      );
    }
  }

  for (const w of resolvedWardrobes) {
    if (!w.wardrobeMediaId) continue;
    const media = mediaMap.get(w.wardrobeMediaId);
    if (!media) continue;
    items.push(
      mediaRowToRichMediaItem(media, {
        id: `rm_wardrobe_${w.id}`,
        label: `${asset.name} · 造型「${w.name}」`,
        prompt: w.promptText || undefined,
        entityType: 'asset',
        entityId: asset.id,
      }),
    );
  }
  return items;
}

/** 对富媒体列表按 id 与 mediaFileId+kind 去重并保持顺序 */
export function dedupeRichMediaItems(
  items: readonly DirectorRichMediaItem[],
): DirectorRichMediaItem[] {
  const seenIds = new Set<string>();
  const seenMedia = new Set<string>();
  const result: DirectorRichMediaItem[] = [];
  for (const item of items) {
    const mediaKey = item.mediaFileId ? `${item.kind}:${item.mediaFileId}` : `${item.kind}:${item.url}`;
    if (seenIds.has(item.id) || seenMedia.has(mediaKey)) continue;
    seenIds.add(item.id);
    seenMedia.add(mediaKey);
    result.push(item);
  }
  return result;
}

/** 从工具执行结果的 details 或 JSON 文本中抽取并校验合法的 richMedia 条目 */
export function extractRichMediaFromToolPayload(
  details: Record<string, unknown> | undefined,
  textBlocks?: readonly string[],
): DirectorRichMediaItem[] {
  const rawCandidates: unknown[] = [];
  const collect = (value: unknown) => {
    if (Array.isArray(value)) rawCandidates.push(...value);
  };

  if (details) {
    collect(details['__richMedia']);
    collect(details['richMedia']);
  }

  if (rawCandidates.length === 0 && textBlocks) {
    for (const text of textBlocks) {
      const trimmed = text.trim();
      if (!trimmed.startsWith('{') || !trimmed.includes('"richMedia"')) continue;
      try {
        const parsed = JSON.parse(trimmed) as { richMedia?: unknown };
        collect(parsed.richMedia);
      } catch {
        // 非 JSON 文本忽略
      }
    }
  }

  const valid: DirectorRichMediaItem[] = [];
  for (const candidate of rawCandidates) {
    const parsed = DirectorRichMediaItemSchema.safeParse(candidate);
    if (parsed.success) valid.push(parsed.data);
  }
  return dedupeRichMediaItems(valid);
}
