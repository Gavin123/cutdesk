import type { DirectorRichMediaItem, VoiceBinding } from '@cutdesk/shared';
import { and, asc, desc, eq, inArray, or } from 'drizzle-orm';
import { canvasEdges, canvasNodes } from '../db/schema/agent.js';
import { mediaFiles } from '../db/schema/foundation.js';
import { assetRelations, assets, assetWardrobes, takes } from '../db/schema/production.js';
import type { DirectorToolBuildDeps } from './director-tools.js';
import type { EngineTool } from './pi-adapter/session-port.js';
import {
  collectAssetRichMedia,
  dedupeRichMediaItems,
  mediaRowToRichMediaItem,
} from './rich-media-helper.js';

function parseVoiceBinding(raw: string | null): VoiceBinding | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as VoiceBinding;
  } catch {
    return null;
  }
}

/** 构建资产图谱与无限画布只读感知工具集（支持自动附带富媒体缩略/画廊回显） */
export function buildDirectorAssetAndCanvasReadTools(deps: DirectorToolBuildDeps): EngineTool[] {
  const listProjectAssets: EngineTool = {
    name: 'list_project_assets',
    label: '列出剧目资产档案',
    description: '列出当前剧目全部或指定类型（character/scene/prop）资产摘要，并默认附带最多 8 张主定妆/空镜缩略图供前端回显。',
    safetyClass: 'read_only',
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      properties: {
        assetType: { type: 'string', enum: ['character', 'scene', 'prop'], description: '可选资产类型筛选' },
        includeMedia: { type: 'boolean', description: '是否附带最多 8 张主定妆/空镜图，默认 true' },
      },
    },
    execute: async (_callId, params) => {
      const filterType = typeof params['assetType'] === 'string' ? params['assetType'].trim() : '';
      const includeMedia = params['includeMedia'] !== false;
      const allAssets = deps.db
        .select()
        .from(assets)
        .where(eq(assets.projectId, deps.projectId))
        .orderBy(asc(assets.assetType), asc(assets.createdAt))
        .all();
      const filtered = filterType ? allAssets.filter((a) => a.assetType === filterType) : allAssets;
      const assetIds = filtered.map((a) => a.id);
      const wardrobeRows =
        assetIds.length > 0
          ? deps.db.select().from(assetWardrobes).where(inArray(assetWardrobes.assetId, assetIds)).all()
          : [];
      const wardrobeCountByAsset = new Map<string, number>();
      for (const w of wardrobeRows) {
        wardrobeCountByAsset.set(w.assetId, (wardrobeCountByAsset.get(w.assetId) ?? 0) + 1);
      }

      const items = filtered.map((a) => {
        const vb = parseVoiceBinding(a.voiceBindingJson);
        return {
          id: a.id,
          name: a.name,
          semanticTag: a.semanticTag,
          assetType: a.assetType,
          continuityBrief: a.continuityBrief.slice(0, 140),
          hasPortrait: Boolean(a.identityPortraitMediaId),
          hasVoiceBinding: Boolean(vb?.voiceId),
          voiceName: vb?.voiceName ?? null,
          wardrobeCount: wardrobeCountByAsset.get(a.id) ?? 0,
        };
      });

      const richMedia: DirectorRichMediaItem[] = [];
      if (includeMedia) {
        const mediaIds = filtered
          .map((a) => a.identityPortraitMediaId)
          .filter((id): id is string => Boolean(id))
          .slice(0, 8);
        if (mediaIds.length > 0) {
          const mediaRows = deps.db.select().from(mediaFiles).where(inArray(mediaFiles.id, mediaIds)).all();
          const mediaMap = new Map(mediaRows.map((m) => [m.id, m]));
          for (const a of filtered) {
            if (!a.identityPortraitMediaId || richMedia.length >= 8) continue;
            const media = mediaMap.get(a.identityPortraitMediaId);
            if (!media) continue;
            richMedia.push(
              mediaRowToRichMediaItem(media, {
                id: `rm_asset_${a.id}_primary`,
                label: `${a.name} (${a.semanticTag})`,
                prompt: a.portraitGenPrompt || undefined,
                entityType: 'asset',
                entityId: a.id,
              }),
            );
          }
        }
      }

      return {
        content: [{ type: 'text', text: JSON.stringify({ total: items.length, assets: items, richMedia }) }],
        richMedia,
        compactSummary: `[已老化资产列表] 剧目资产共 ${items.length} 个（含图 ${items.filter((i) => i.hasPortrait).length} 个）。`,
      };
    },
  };

  const readAssetDetail: EngineTool = {
    name: 'read_asset_detail',
    label: '读取单个资产详情',
    description: '读取指定资产完整人设/提示词、全部造型卡、人物关系与音色绑定，并自动返回主定妆图与造型单图富媒体画廊。',
    safetyClass: 'read_only',
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      properties: {
        assetId: { type: 'string', description: '资产 ID（ast_ 开头）' },
        name: { type: 'string', description: '若未知 ID，可按资产名称精确匹配' },
      },
    },
    execute: async (_callId, params) => {
      const assetId = typeof params['assetId'] === 'string' ? params['assetId'].trim() : '';
      const name = typeof params['name'] === 'string' ? params['name'].trim() : '';
      let asset = assetId
        ? deps.db
            .select()
            .from(assets)
            .where(and(eq(assets.id, assetId), eq(assets.projectId, deps.projectId)))
            .get()
        : undefined;
      if (assetId && !asset) {
        return {
          isError: true,
          content: [{ type: 'text', text: `资产 "${assetId}" 不存在或不属于当前剧目，已拒绝跨项目访问。` }],
        };
      }
      if (!asset && name) {
        const all = deps.db.select().from(assets).where(eq(assets.projectId, deps.projectId)).all();
        asset = all.find((a) => a.name === name || a.semanticTag === name || a.semanticTag === `@${name}`);
      }
      if (!asset) {
        return { content: [{ type: 'text', text: `未找到目标资产（assetId=${assetId || '未传'}，name=${name || '未传'}）。` }] };
      }

      const wardrobes = deps.db
        .select()
        .from(assetWardrobes)
        .where(eq(assetWardrobes.assetId, asset.id))
        .orderBy(asc(assetWardrobes.createdAt))
        .all();
      const relRows = deps.db
        .select()
        .from(assetRelations)
        .where(or(eq(assetRelations.sourceAssetId, asset.id), eq(assetRelations.targetAssetId, asset.id)))
        .all();
      const peerIds = Array.from(
        new Set(relRows.flatMap((r) => [r.sourceAssetId, r.targetAssetId]).filter((id) => id !== asset.id)),
      );
      const peerRows =
        peerIds.length > 0 ? deps.db.select().from(assets).where(inArray(assets.id, peerIds)).all() : [];
      const peerNameMap = new Map(peerRows.map((p) => [p.id, p.name]));

      const richMedia = collectAssetRichMedia(deps.db, asset, wardrobes);
      const payload = {
        id: asset.id,
        name: asset.name,
        semanticTag: asset.semanticTag,
        assetType: asset.assetType,
        portraitGenPrompt: asset.portraitGenPrompt,
        continuityBrief: asset.continuityBrief,
        identityPortraitMediaId: asset.identityPortraitMediaId,
        voiceBinding: parseVoiceBinding(asset.voiceBindingJson),
        meta: JSON.parse(asset.metaJson || '{}') as Record<string, unknown>,
        revision: asset.revision,
        wardrobes: wardrobes.map((w) => ({
          id: w.id,
          name: w.name,
          isDefault: w.isDefault,
          hasMedia: Boolean(w.wardrobeMediaId),
          wardrobeMediaId: w.wardrobeMediaId,
          promptText: w.promptText,
        })),
        relations: relRows.map((r) => ({
          id: r.id,
          direction: r.sourceAssetId === asset.id ? 'outgoing' : 'incoming',
          peerAssetId: r.sourceAssetId === asset.id ? r.targetAssetId : r.sourceAssetId,
          peerAssetName:
            peerNameMap.get(r.sourceAssetId === asset.id ? r.targetAssetId : r.sourceAssetId) ?? '未知资产',
          relationLabel: r.relationLabel,
        })),
        richMedia,
      };

      return {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        richMedia,
        compactSummary: `[已老化资产详情] ${asset.name}(${asset.id}, ${asset.assetType})，造型 ${wardrobes.length} 套，关系 ${relRows.length} 条，图片 ${richMedia.length} 张。`,
      };
    },
  };

  const readCanvasState: EngineTool = {
    name: 'read_canvas_state',
    label: '读取无限画布状态',
    description: '读取项目无限画布的全部节点、连线与自由节点最新产出 Takes，并附带最多 6 张节点产出富媒体预览。',
    safetyClass: 'read_only',
    executionMode: 'parallel',
    defaultActive: false,
    toolset: 'studio-canvas',
    promptGuidelines: ['修改画布节点或连线前先调 read_canvas_state 核查现有坐标与连线，避免节点重叠或悬空边。'],
    parameters: {
      type: 'object',
      properties: {
        episodeId: { type: 'string', description: '可选剧集 ID 筛选' },
      },
    },
    execute: async (_callId, params) => {
      const epFilter = typeof params['episodeId'] === 'string' ? params['episodeId'].trim() : '';
      const allNodes = deps.db
        .select()
        .from(canvasNodes)
        .where(eq(canvasNodes.projectId, deps.projectId))
        .all();
      const filteredNodes = epFilter
        ? allNodes.filter((n) => n.episodeId === null || n.episodeId === epFilter)
        : allNodes;
      const nodeIdSet = new Set(filteredNodes.map((n) => n.id));
      const edges = deps.db
        .select()
        .from(canvasEdges)
        .where(eq(canvasEdges.projectId, deps.projectId))
        .all()
        .filter((e) => nodeIdSet.has(e.sourceNodeId) && nodeIdSet.has(e.targetNodeId));

      const freeformIds = filteredNodes.filter((n) => n.nodeKind === 'freeform').map((n) => n.id);
      const takeRows =
        freeformIds.length > 0
          ? deps.db
              .select()
              .from(takes)
              .where(inArray(takes.ownerId, freeformIds))
              .orderBy(desc(takes.versionNo))
              .all()
          : [];

      const takesByNode = new Map<string, Array<typeof takes.$inferSelect>>();
      for (const t of takeRows) {
        const list = takesByNode.get(t.ownerId) ?? [];
        if (list.length < 4) list.push(t);
        takesByNode.set(t.ownerId, list);
      }

      const latestTakes = Array.from(takesByNode.values())
        .map((list) => list[0])
        .filter((t): t is typeof takes.$inferSelect => Boolean(t))
        .slice(0, 6);
      const mediaIds = Array.from(new Set(latestTakes.map((t) => t.mediaFileId)));
      const mediaRows =
        mediaIds.length > 0
          ? deps.db.select().from(mediaFiles).where(inArray(mediaFiles.id, mediaIds)).all()
          : [];
      const mediaMap = new Map(mediaRows.map((m) => [m.id, m]));

      const richMedia = dedupeRichMediaItems(
        latestTakes
          .map((t) => {
            const media = mediaMap.get(t.mediaFileId);
            if (!media) return null;
            return mediaRowToRichMediaItem(media, {
              id: `rm_canvas_${t.ownerId}_${t.id}`,
              label: `画布节点产出 (v${t.versionNo})`,
              prompt: t.compiledPromptSnapshot || undefined,
              model: t.modelId ?? undefined,
              entityType: 'canvas_node',
              entityId: t.ownerId,
            });
          })
          .filter((item): item is DirectorRichMediaItem => item !== null),
      );

      const payload = {
        nodeCount: filteredNodes.length,
        edgeCount: edges.length,
        nodes: filteredNodes.map((n) => ({
          id: n.id,
          nodeKind: n.nodeKind,
          refEntityType: n.refEntityType,
          refEntityId: n.refEntityId,
          episodeId: n.episodeId,
          x: n.x,
          y: n.y,
          collapsed: n.collapsed,
          freeformPayload: n.freeformPayloadJson ? JSON.parse(n.freeformPayloadJson) : null,
          latestTakes: (takesByNode.get(n.id) ?? []).map((t) => ({
            id: t.id,
            modality: t.modality,
            versionNo: t.versionNo,
            mediaFileId: t.mediaFileId,
            modelId: t.modelId,
          })),
        })),
        edges: edges.map((e) => ({
          id: e.id,
          sourceNodeId: e.sourceNodeId,
          targetNodeId: e.targetNodeId,
          edgeLabel: e.edgeLabel,
        })),
        richMedia,
      };

      return {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        richMedia,
        compactSummary: `[已老化画布状态] 节点 ${filteredNodes.length} 个、连线 ${edges.length} 条、自由节点产出预览 ${richMedia.length} 项。`,
      };
    },
  };

  return [listProjectAssets, readAssetDetail, readCanvasState];
}
