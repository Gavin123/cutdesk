import type { DialogueLine, Modality } from '@cutdesk/shared';
import { asc, desc, eq, inArray } from 'drizzle-orm';
import { jobs, modalityDefaults, projects, providerConfigs } from '../db/schema/foundation.js';
import { assets, episodes, scenes, shotAssetRefs, shots, takes } from '../db/schema/production.js';
import { auditEpisodeContinuity } from '../engine/continuity-auditor.js';
import { buildDirectorAssetAndCanvasReadTools } from './director-asset-read-tools.js';
import { buildDirectorUiInspectTool } from './director-ui-inspect-tool.js';
import type { DirectorToolBuildDeps } from './director-tools.js';
import type { EngineTool } from './pi-adapter/session-port.js';
import { collectShotRichMedia } from './rich-media-helper.js';
import { assertEpisodeInProject, assertShotInProject } from './scope-guard.js';

const MODALITIES: readonly Modality[] = ['text', 'image', 'video', 'tts'];
const MAX_SCRIPT_READ_CHARS = 16_000;

/** 解析当前剧目活跃剧集 ID（优先显式参数并强制校验剧目归属，其次前端信标，其次首集） */
export function resolveDirectorEpisodeId(
  deps: DirectorToolBuildDeps,
  explicitEpisodeId?: unknown,
): string | null {
  if (typeof explicitEpisodeId === 'string' && explicitEpisodeId.trim()) {
    const ep = assertEpisodeInProject(deps.db, deps.projectId, explicitEpisodeId.trim());
    return ep.id;
  }
  const beaconEp = deps.uiCache.getBeacon({
    sessionId: deps.sessionId,
    projectId: deps.projectId,
    clientInstanceId: deps.getTurnContext?.()?.clientInstanceId ?? null,
  })?.activeIds.episodeId;
  if (beaconEp) {
    const ep = deps.db
      .select({ id: episodes.id })
      .from(episodes)
      .where(eq(episodes.id, beaconEp))
      .get();
    if (ep) {
      const owned = deps.db
        .select({ id: episodes.id, projectId: episodes.projectId })
        .from(episodes)
        .where(eq(episodes.id, beaconEp))
        .get();
      if (owned && owned.projectId === deps.projectId) return owned.id;
    }
  }
  const first = deps.db
    .select()
    .from(episodes)
    .where(eq(episodes.projectId, deps.projectId))
    .orderBy(asc(episodes.episodeNo))
    .limit(1)
    .get();
  return first?.id ?? null;
}

/** 构建总导演读并行（executionMode: 'parallel'）全态感知与多模态审片工具集 */
export function buildDirectorReadTools(deps: DirectorToolBuildDeps): EngineTool[] {
  const inspectWorkspace: EngineTool = {
    name: 'inspect_workspace',
    label: '全站工作台总览',
    description: '返回全站剧目列表（最多 12 个）、当前剧目全部剧集、资产缺图/缺音色统计、活跃与失败任务数、四模态默认模型及已启用技能数。',
    safetyClass: 'read_only',
    executionMode: 'parallel',
    parameters: { type: 'object', properties: {} },
    execute: async () => {
      const allProjects = deps.db
        .select()
        .from(projects)
        .orderBy(desc(projects.updatedAt))
        .limit(12)
        .all();
      const epRows = deps.db
        .select()
        .from(episodes)
        .where(eq(episodes.projectId, deps.projectId))
        .orderBy(asc(episodes.episodeNo))
        .all();
      const projAssets = deps.db.select().from(assets).where(eq(assets.projectId, deps.projectId)).all();
      const characters = projAssets.filter((a) => a.assetType === 'character');
      const projJobs = deps.db.select().from(jobs).where(eq(jobs.projectId, deps.projectId)).all();
      const activeJobCount = projJobs.filter((j) =>
        j.status === 'queued' || j.status === 'running' || j.status === 'polling',
      ).length;
      const recentFailedJobCount = projJobs.filter((j) => j.status === 'failed').length;

      const defaultModels = MODALITIES.map((modality) => {
        const def = deps.db.select().from(modalityDefaults).where(eq(modalityDefaults.modality, modality)).get();
        const cfg = def
          ? deps.db.select().from(providerConfigs).where(eq(providerConfigs.id, def.providerConfigId)).get()
          : undefined;
        return {
          modality,
          providerConfigId: cfg?.id ?? null,
          providerId: cfg?.providerId ?? null,
          channelName: cfg?.name ?? null,
          modelId: def?.modelId ?? cfg?.defaultModel ?? null,
          healthy: Boolean(cfg?.enabled),
        };
      });

      const enabledSkillCount = deps.skillRuntime.listCatalog(deps.projectId).length;
      const payload = {
        currentProjectId: deps.projectId,
        projects: allProjects.map((p) => ({
          id: p.id,
          title: p.title,
          aspectRatio: p.aspectRatio,
          visualStylePreset: p.visualStylePreset,
          isSample: p.isSample,
          updatedAt: p.updatedAt,
        })),
        episodes: epRows.map((e) => ({
          id: e.id,
          episodeNo: e.episodeNo,
          title: e.title,
          status: e.status,
          rawScriptChars: e.rawScript.length,
        })),
        assetStats: {
          total: projAssets.length,
          characterCount: characters.length,
          sceneCount: projAssets.filter((a) => a.assetType === 'scene').length,
          propCount: projAssets.filter((a) => a.assetType === 'prop').length,
          missingPortraitCount: projAssets.filter((a) => !a.identityPortraitMediaId).length,
          missingVoiceCount: characters.filter((a) => !a.voiceBindingJson).length,
        },
        jobStats: { activeJobCount, recentFailedJobCount, totalJobCount: projJobs.length },
        defaultModels,
        enabledSkillCount,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        compactSummary: `[已老化工作台总览] 剧目 ${allProjects.length} 个，当前集数 ${epRows.length}，资产 ${projAssets.length} 个，活跃任务 ${activeJobCount} 个。`,
      };
    },
  };

  const getEpisodeOverview: EngineTool = {
    name: 'get_episode_overview',
    label: '查询剧集与分镜全貌',
    description: '读取指定剧集的分场、分镜列表、剧本字数、资产完备度、视频成片数与一致性病灶概览。',
    safetyClass: 'read_only',
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      properties: { episodeId: { type: 'string', description: '可选剧集 ID，省略则取当前活跃剧集' } },
    },
    execute: async (_callId, params) => {
      const epId = resolveDirectorEpisodeId(deps, params['episodeId']);
      if (!epId) return { content: [{ type: 'text', text: '当前剧目尚未创建任何剧集。' }] };
      const ep = deps.db.select().from(episodes).where(eq(episodes.id, epId)).get();
      if (!ep) return { content: [{ type: 'text', text: `剧集 ${epId} 不存在。` }] };
      const epScenes = deps.db.select().from(scenes).where(eq(scenes.episodeId, epId)).orderBy(asc(scenes.sceneNo)).all();
      const epShots = deps.db.select().from(shots).where(eq(shots.episodeId, epId)).orderBy(asc(shots.shotNo)).all();
      const projAssets = deps.db.select().from(assets).where(eq(assets.projectId, deps.projectId)).all();
      const missingPortraitCount = projAssets.filter((a) => !a.identityPortraitMediaId).length;
      const missingVoiceCount = projAssets.filter((a) => a.assetType === 'character' && !a.voiceBindingJson).length;
      const readyVideoCount = epShots.filter((s) => Boolean(s.activeVideoTakeId)).length;
      const audit = auditEpisodeContinuity(deps.db, { episodeId: epId, kind: 'video' });

      const payload = {
        episode: { id: ep.id, episodeNo: ep.episodeNo, title: ep.title, status: ep.status },
        rawScriptChars: ep.rawScript.length,
        sceneCount: epScenes.length,
        assetCount: projAssets.length,
        missingPortraitCount,
        missingVoiceCount,
        readyVideoCount,
        shots: epShots.map((s) => ({
          id: s.id,
          shotNo: s.shotNo,
          durationSec: s.durationSec,
          shotSize: s.shotSize,
          continuityStatus: s.continuityStatus,
          hasImage: Boolean(s.activeImageTakeId),
          hasVideo: Boolean(s.activeVideoTakeId),
          hasAudio: Boolean(s.activeAudioTakeId),
          promptPreview: s.visualPrompt.slice(0, 60),
        })),
        continuitySummary: {
          errorCount: audit.report.errorCount,
          warningCount: audit.report.warningCount,
          targetVideoModelId: audit.targetVideoModelId,
        },
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        compactSummary: `[已老化剧集概览] ${ep.title}(${ep.id}) 共${epShots.length}镜(成片${readyVideoCount})/${projAssets.length}资产，阻断病灶${audit.report.errorCount}项。`,
      };
    },
  };

  const readEpisodeScript: EngineTool = {
    name: 'read_episode_script',
    label: '读取剧集完整剧本',
    description: '读取指定（或当前活跃）剧集的完整 rawScript 剧本正文（超长截断保护 ≤16000 字）及拆镜统计。',
    safetyClass: 'read_only',
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      properties: { episodeId: { type: 'string', description: '可选剧集 ID，省略则取当前活跃剧集' } },
    },
    execute: async (_callId, params) => {
      const epId = resolveDirectorEpisodeId(deps, params['episodeId']);
      if (!epId) return { content: [{ type: 'text', text: '当前剧目尚未创建任何剧集。' }] };
      const ep = deps.db.select().from(episodes).where(eq(episodes.id, epId)).get();
      if (!ep) return { content: [{ type: 'text', text: `剧集 ${epId} 不存在。` }] };
      const sceneCount = deps.db.select({ id: scenes.id }).from(scenes).where(eq(scenes.episodeId, epId)).all().length;
      const shotCount = deps.db.select({ id: shots.id }).from(shots).where(eq(shots.episodeId, epId)).all().length;
      const truncated = ep.rawScript.length > MAX_SCRIPT_READ_CHARS;
      const payload = {
        episodeId: ep.id,
        episodeNo: ep.episodeNo,
        title: ep.title,
        status: ep.status,
        revision: ep.revision,
        totalChars: ep.rawScript.length,
        truncated,
        sceneCount,
        shotCount,
        rawScript: truncated ? ep.rawScript.slice(0, MAX_SCRIPT_READ_CHARS) : ep.rawScript,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        compactSummary: `[已老化剧本正文] ${ep.title}(${ep.id}) 正文 ${ep.rawScript.length} 字，已拆 ${sceneCount} 场 / ${shotCount} 镜。`,
      };
    },
  };

  const readShotDetail: EngineTool = {
    name: 'read_shot_detail',
    label: '读取单镜详细参数',
    description: '查询指定分镜完整提示词、台词、关联资产、定版 Take、最新历史 Takes 与乐观锁 revision，并自动返回首帧图/视频/配音富媒体回显。',
    safetyClass: 'read_only',
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      properties: { shotId: { type: 'string', description: '分镜 ID（sht_ 开头）' } },
      required: ['shotId'],
    },
    execute: async (_callId, params) => {
      const shotId = String(params['shotId'] ?? '').trim();
      const row = assertShotInProject(deps.db, deps.projectId, shotId);
      const shotTakes = deps.db
        .select()
        .from(takes)
        .where(eq(takes.ownerId, row.id))
        .orderBy(desc(takes.versionNo))
        .limit(12)
        .all();
      const refRows = deps.db.select().from(shotAssetRefs).where(eq(shotAssetRefs.shotId, row.id)).all();
      const refAssetIds = Array.from(new Set(refRows.map((r) => r.assetId)));
      const refAssetMap = new Map(
        (refAssetIds.length > 0
          ? deps.db.select().from(assets).where(inArray(assets.id, refAssetIds)).all()
          : []
        ).map((a) => [a.id, a]),
      );
      const richMedia = collectShotRichMedia(deps.db, row);
      const dialogueLines = JSON.parse(row.dialogueLinesJson || '[]') as DialogueLine[];

      const payload = {
        id: row.id,
        episodeId: row.episodeId,
        sceneId: row.sceneId,
        shotNo: row.shotNo,
        durationSec: row.durationSec,
        shotSize: row.shotSize,
        cameraMove: row.cameraMove,
        spatialBlocking: row.spatialBlocking,
        visualPrompt: row.visualPrompt,
        dialogueLines,
        shotAssetRefs: refRows.map((r) => {
          const asset = refAssetMap.get(r.assetId);
          return {
            id: r.id,
            assetId: r.assetId,
            wardrobeId: r.wardrobeId,
            slotRole: r.slotRole,
            assetName: asset?.name ?? null,
            semanticTag: asset?.semanticTag ?? null,
            assetType: asset?.assetType ?? null,
          };
        }),
        continuityMode: row.continuityMode,
        continuityStatus: row.continuityStatus,
        tailFrameFromShotId: row.tailFrameFromShotId,
        activeImageTakeId: row.activeImageTakeId,
        activeVideoTakeId: row.activeVideoTakeId,
        activeAudioTakeId: row.activeAudioTakeId,
        revision: row.revision,
        takeCount: shotTakes.length,
        takes: shotTakes.map((t) => ({
          id: t.id,
          modality: t.modality,
          versionNo: t.versionNo,
          mediaFileId: t.mediaFileId,
          modelId: t.modelId,
          isStarred: t.isStarred,
          createdAt: t.createdAt,
        })),
        richMedia,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        richMedia,
        compactSummary: `[已老化镜头详情] 镜头#${row.shotNo}(${row.id}, ${row.durationSec}s, rev=${row.revision})，已有${shotTakes.length}个Take，媒体${richMedia.length}项。`,
      };
    },
  };

  const getContinuityAudit: EngineTool = {
    name: 'get_continuity_audit',
    label: '执行一致性体检报告',
    description: '调用四维一致性审计引擎检查当前剧集的角色定妆、场景空镜、音色绑定、时长越界与尾帧过期问题。',
    safetyClass: 'read_only',
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      properties: {
        episodeId: { type: 'string', description: '可选剧集 ID' },
        kind: { type: 'string', enum: ['video', 'image', 'tts'], description: '体检模态，默认 video' },
      },
    },
    execute: async (_callId, params) => {
      const epId = resolveDirectorEpisodeId(deps, params['episodeId']);
      if (!epId) return { content: [{ type: 'text', text: '当前剧目尚未创建任何剧集，无法体检。' }] };
      const kind = (params['kind'] === 'image' || params['kind'] === 'tts' ? params['kind'] : 'video') as
        | 'video'
        | 'image'
        | 'tts';
      const audit = auditEpisodeContinuity(deps.db, { episodeId: epId, kind });
      return {
        content: [{ type: 'text', text: JSON.stringify({ episodeId: epId, ...audit }) }],
        compactSummary: `[已老化一致性体检] 模态=${kind}，阻断 ${audit.report.errorCount} 项，警告 ${audit.report.warningCount} 项，预估 $${audit.estimatedCostUsd}。`,
      };
    },
  };

  const inspectVisualContinuity: EngineTool = {
    name: 'inspect_visual_continuity',
    label: '多模态锚点视觉审片',
    description: '将角色白底定妆卡/场景空镜与待审分镜画面拼成对照图（或视频 3 帧胶片条）返回视觉评分与问题清单，并附带镜头媒体回显。',
    safetyClass: 'read_only',
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      properties: { shotId: { type: 'string', description: '可选分镜 ID；省略则取当前集第一个镜头' } },
    },
    execute: async (_callId, params) => {
      let targetShotId = typeof params['shotId'] === 'string' ? params['shotId'].trim() : '';
      if (!targetShotId) {
        const epId = resolveDirectorEpisodeId(deps);
        const firstShot = epId
          ? deps.db.select().from(shots).where(eq(shots.episodeId, epId)).orderBy(asc(shots.shotNo)).limit(1).get()
          : undefined;
        if (!firstShot) return { content: [{ type: 'text', text: '当前无可供视觉审片的分镜。' }] };
        targetShotId = firstShot.id;
      } else {
        assertShotInProject(deps.db, deps.projectId, targetShotId);
      }
      const res = await deps.visionQa.inspectShot({
        projectId: deps.projectId,
        shotId: targetShotId,
        visionSupported: deps.visionSupported,
      });
      const shotRow = deps.db.select().from(shots).where(eq(shots.id, targetShotId)).get();
      const richMedia = shotRow ? collectShotRichMedia(deps.db, shotRow) : [];
      return {
        content: [
          { type: 'text', text: JSON.stringify({ visionSupported: res.visionSupported, verdict: res.verdict, richMedia }) },
          ...res.toolImages,
        ],
        richMedia,
        compactSummary: res.verdict.compactSummary,
        details: { verdict: res.verdict, visionSupported: res.visionSupported },
      };
    },
  };

  return [
    inspectWorkspace,
    buildDirectorUiInspectTool(deps),
    getEpisodeOverview,
    readEpisodeScript,
    readShotDetail,
    ...buildDirectorAssetAndCanvasReadTools(deps),
    getContinuityAudit,
    inspectVisualContinuity,
  ];
}
