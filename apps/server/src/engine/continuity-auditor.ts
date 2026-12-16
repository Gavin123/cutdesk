import {
  compileVideoPromptPlan,
  estimateProviderCost,
  ProviderError,
  resolveVideoCapabilities,
} from '@cutdesk/providers';
import {
  ContinuityAuditReportSchema,
  type ContinuityAuditReport,
  type ContinuityIssue,
  type DialogueLine,
  type PromptDialect,
  type PricingSettings,
  type VoiceBinding,
} from '@cutdesk/shared';
import { asc, eq, inArray } from 'drizzle-orm';
import type { CutDeskDb } from '../db/client.js';
import { modalityDefaults, providerConfigs } from '../db/schema/foundation.js';
import { assets, episodes, scenes, shotAssetRefs, shots } from '../db/schema/production.js';
import type { MediaIngestService } from '../media/ingest.js';
import { buildShotVideoRequest } from './shot-video-builder.js';

export interface EpisodeAuditWithCost {
  report: ContinuityAuditReport;
  kind: 'video' | 'image' | 'tts';
  estimatedCostUsd: number;
  estimatedCostNote: string;
  /** 向后兼容字段：与 estimatedCostUsd 对齐 */
  estimatedVideoCostUsd: number;
  estimatedVideoCostNote: string;
  targetModelId: string;
  targetVideoModelId: string;
  targetModelMaxDurationSec: number;
  targetModelMaxRefImages: number;
}

/** 查询指定模态当前激活的默认模型与计价配置 */
function resolveDefaultModalityModelInfo(
  db: CutDeskDb,
  modality: 'video' | 'image' | 'tts',
  overrideModelId?: string | null,
): { modelId: string; pricing: PricingSettings | null; dialectOverride?: PromptDialect } {
  const def = db.select().from(modalityDefaults).where(eq(modalityDefaults.modality, modality)).get();
  const cfg = def
    ? db.select().from(providerConfigs).where(eq(providerConfigs.id, def.providerConfigId)).get()
    : undefined;
  const pricing = cfg?.pricingSettingsJson
    ? (JSON.parse(cfg.pricingSettingsJson) as PricingSettings)
    : null;
  const relay = cfg?.relayProfileJson
    ? (JSON.parse(cfg.relayProfileJson) as { promptDialectOverride?: PromptDialect })
    : null;

  const fallbackModel =
    modality === 'video' ? 'seedance-2.5' : modality === 'image' ? 'imagen-3.0-generate-002' : 'speech-1.6';

  return {
    modelId: overrideModelId?.trim() || def?.modelId || cfg?.defaultModel || fallbackModel,
    pricing,
    dialectOverride: relay?.promptDialectOverride,
  };
}

/** 从连续区间或离散枚举时长能力中提取最大允许时长（秒） */
function resolveMaxDurationSec(
  duration: { kind: 'range'; minSec: number; maxSec: number } | { kind: 'discrete'; valuesSec: number[] },
): number {
  return duration.kind === 'range' ? duration.maxSec : Math.max(...duration.valuesSec, 5);
}

/** 生成前 Pre-Flight 一致性雷达与分模态费用预估二合一检测（覆盖全量 8 类一致性病灶） */
export function auditEpisodeContinuity(
  db: CutDeskDb,
  params: {
    episodeId: string;
    targetVideoModelId?: string | null;
    shotIds?: string[];
    kind?: 'video' | 'image' | 'tts';
  },
): EpisodeAuditWithCost {
  const ep = db.select().from(episodes).where(eq(episodes.id, params.episodeId)).get();
  if (!ep) {
    throw new ProviderError('NOT_FOUND', `目标剧集 "${params.episodeId}" 不存在。`);
  }

  const kind = params.kind ?? 'video';
  const videoInfo = resolveDefaultModalityModelInfo(db, 'video', params.targetVideoModelId);
  const activeModalityInfo =
    kind === 'video' ? videoInfo : resolveDefaultModalityModelInfo(db, kind);
  const caps = resolveVideoCapabilities({ modelId: videoInfo.modelId });
  const maxDurationSec = resolveMaxDurationSec(caps.duration);

  const allShots = db
    .select()
    .from(shots)
    .where(eq(shots.episodeId, ep.id))
    .orderBy(asc(shots.shotNo))
    .all();
  const targetShots =
    params.shotIds && params.shotIds.length > 0
      ? allShots.filter((s) => params.shotIds!.includes(s.id))
      : allShots;

  const shotIds = targetShots.map((s) => s.id);
  const refs =
    shotIds.length > 0
      ? db.select().from(shotAssetRefs).where(inArray(shotAssetRefs.shotId, shotIds)).all()
      : [];
  const projectAssets = db.select().from(assets).where(eq(assets.projectId, ep.projectId)).all();
  const assetMap = new Map(projectAssets.map((a) => [a.id, a]));
  const epScenes = db.select().from(scenes).where(eq(scenes.episodeId, ep.id)).all();
  const sceneMap = new Map(epScenes.map((s) => [s.id, s]));

  const allProviders = db.select().from(providerConfigs).all();
  const providerMap = new Map(allProviders.map((p) => [p.id, p]));

  const issues: ContinuityIssue[] = [];
  let estimatedTruncationCount = 0;
  let totalDurationSec = 0;
  let totalDialogueChars = 0;

  for (const shot of targetShots) {
    totalDurationSec += shot.durationSec;
    const shotRefs = refs.filter((r) => r.shotId === shot.id);
    const charRefs = shotRefs.filter((r) => r.slotRole === 'character_look');
    const sceneRefs = shotRefs.filter((r) => r.slotRole === 'scene_env');
    const propRefs = shotRefs.filter((r) => r.slotRole === 'prop');

    // 1. 时长超出目标模型上限预警
    if (shot.durationSec > maxDurationSec) {
      estimatedTruncationCount += 1;
      issues.push({
        code: 'duration_exceeds_model_cap',
        severity: 'warning',
        entityType: 'shot',
        entityId: shot.id,
        shotNo: shot.shotNo,
        message: `第 ${shot.shotNo} 镜时长 ${shot.durationSec}s 超出模型 ${videoInfo.modelId} 单次上限 (${maxDurationSec}s)，提交时将被自动收敛或建议拆分为尾帧顺接双镜。`,
        suggestedFix: `将时长下调至 ≤ ${maxDurationSec}s 或拆为两镜尾帧接戏`,
      });
    }

    // 2. 参考图总数超出目标模型上限（完整计入首帧参考图）
    const hasFirstFrameRef =
      Boolean(shot.activeImageTakeId) || shot.continuityMode === 'chain_prev_tail';
    const imageRefCount =
      charRefs.length + sceneRefs.length + propRefs.length + (hasFirstFrameRef ? 1 : 0);
    if (caps.maxRefImages > 0 && imageRefCount > caps.maxRefImages) {
      issues.push({
        code: 'ref_images_exceed_model_cap',
        severity: 'warning',
        entityType: 'shot',
        entityId: shot.id,
        shotNo: shot.shotNo,
        message: `第 ${shot.shotNo} 镜共需 ${imageRefCount} 张参考图（含首帧），超出 ${videoInfo.modelId} 上限 (${caps.maxRefImages} 张)。`,
        suggestedFix: '精简次要道具参考或拆镜减少同框人数',
      });
    }

    // 3. 上游尾帧已更换导致下游标脏
    if (shot.continuityStatus === 'stale_upstream') {
      issues.push({
        code: 'stale_upstream',
        severity: 'warning',
        entityType: 'shot',
        entityId: shot.id,
        shotNo: shot.shotNo,
        message: `第 ${shot.shotNo} 镜的上游接戏镜头已切换定版视频，请重新抽取尾帧接首帧后再生成。`,
        suggestedFix: '点击「抽上游尾帧」重新抽帧',
      });
    }

    // 4 & 5. 多人同框检查（≥2 人缺空间站位 / >3 人过载提示）
    if (charRefs.length >= 2 && !shot.spatialBlocking.trim()) {
      issues.push({
        code: 'missing_spatial_blocking',
        severity: 'warning',
        entityType: 'shot',
        entityId: shot.id,
        shotNo: shot.shotNo,
        message: `第 ${shot.shotNo} 镜有 ${charRefs.length} 名角色同框，但未填写空间站位（spatialBlocking），易引发人物错位或脸型漂移。`,
        suggestedFix: '补充左右/前后景站位描述（如：左侧前景 @角色A，右侧中景 @角色B）',
      });
    }
    if (charRefs.length > 3) {
      issues.push({
        code: 'too_many_characters_in_shot',
        severity: 'warning',
        entityType: 'shot',
        entityId: shot.id,
        shotNo: shot.shotNo,
        message: `第 ${shot.shotNo} 镜同框角色达 ${charRefs.length} 人（建议 ≤ 3 人），多主体视频生成脸部保真度会明显下降。`,
      });
    }

    // 6. 角色缺少主定妆白底卡（按 kind 分级避免跨模态误阻断）
    const portraitSeverity = kind === 'video' ? 'error' : kind === 'image' ? 'warning' : 'info';
    for (const ref of charRefs) {
      const asset = assetMap.get(ref.assetId);
      if (asset && !asset.identityPortraitMediaId) {
        issues.push({
          code: 'missing_portrait',
          severity: portraitSeverity,
          entityType: 'asset',
          entityId: asset.id,
          shotNo: shot.shotNo,
          message: `第 ${shot.shotNo} 镜引用的角色 @${asset.semanticTag} 尚未生成主定妆白底卡，将无法锁定五官一致性。`,
          suggestedFix: '前往「资产工坊」生成该角色主定妆白底卡',
        });
      }
    }

    // 7. 缺少场景无人空镜参考
    const scn = shot.sceneId ? sceneMap.get(shot.sceneId) : undefined;
    const primarySceneAsset =
      (sceneRefs[0] ? assetMap.get(sceneRefs[0].assetId) : undefined) ??
      (scn?.sceneAssetId ? assetMap.get(scn.sceneAssetId) : undefined);
    if (!primarySceneAsset || !primarySceneAsset.identityPortraitMediaId) {
      issues.push({
        code: 'missing_scene_env',
        severity: 'info',
        entityType: 'shot',
        entityId: shot.id,
        shotNo: shot.shotNo,
        message: `第 ${shot.shotNo} 镜关联场景尚未生成无人空镜参考图，同场镜头光影空间可能产生偏移。`,
      });
    }

    // 8. 有台词但未关联角色、角色未绑音色或绑定 TTS 渠道已停用（仅 kind=tts 为阻断 error）
    const ttsSeverity = kind === 'tts' ? 'error' : 'warning';
    const dialogues = JSON.parse(shot.dialogueLinesJson) as DialogueLine[];
    for (const line of dialogues) {
      totalDialogueChars += line.text.length;
      if (!line.characterAssetId) {
        issues.push({
          code: 'missing_tts_binding',
          severity: ttsSeverity,
          entityType: 'shot',
          entityId: shot.id,
          shotNo: shot.shotNo,
          message: `第 ${shot.shotNo} 镜台词「${line.speakerName}」未关联具体角色资产，无法执行精确音色配音。`,
          suggestedFix: '在分镜检视面板中为该句台词关联目标角色',
        });
        continue;
      }
      const speaker = assetMap.get(line.characterAssetId);
      if (!speaker?.voiceBindingJson) {
        issues.push({
          code: 'missing_tts_binding',
          severity: ttsSeverity,
          entityType: 'asset',
          entityId: speaker?.id ?? line.characterAssetId,
          shotNo: shot.shotNo,
          message: `第 ${shot.shotNo} 镜台词角色「${speaker?.name ?? line.speakerName}」未绑定 TTS 渠道与音色，批量配音将被阻断。`,
          suggestedFix: '在「资产工坊」为该角色绑定精确 TTS 渠道与音色',
        });
        continue;
      }
      const binding = JSON.parse(speaker.voiceBindingJson) as VoiceBinding;
      const prov = providerMap.get(binding.providerConfigId);
      if (!prov || prov.modality !== 'tts' || !prov.enabled) {
        issues.push({
          code: 'missing_tts_binding',
          severity: ttsSeverity,
          entityType: 'asset',
          entityId: speaker.id,
          shotNo: shot.shotNo,
          message: `第 ${shot.shotNo} 镜台词角色「${speaker.name}」绑定的 TTS 渠道已停用或不存在，拒绝静默串台。`,
          suggestedFix: '前往「资产工坊」或「设置中心」重新启用或更换该角色的 TTS 绑定',
        });
      }
    }
  }

  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;
  const report = ContinuityAuditReportSchema.parse({
    projectId: ep.projectId,
    episodeId: ep.id,
    auditedAt: new Date().toISOString(),
    targetVideoModelId: videoInfo.modelId,
    passed: errorCount === 0,
    errorCount,
    warningCount,
    estimatedTruncationCount,
    issues,
  });

  const cost =
    kind === 'image'
      ? estimateProviderCost(
          { modality: 'image', modelId: activeModalityInfo.modelId, count: targetShots.length },
          activeModalityInfo.pricing,
        )
      : kind === 'tts'
        ? estimateProviderCost(
            {
              modality: 'tts',
              modelId: activeModalityInfo.modelId,
              textChars: Math.max(1, totalDialogueChars),
            },
            activeModalityInfo.pricing,
          )
        : estimateProviderCost(
            {
              modality: 'video',
              modelId: videoInfo.modelId,
              durationSec: totalDurationSec,
              count: targetShots.length,
            },
            videoInfo.pricing,
          );

  return {
    report,
    kind,
    estimatedCostUsd: cost.estimatedCostUsd,
    estimatedCostNote: cost.note,
    estimatedVideoCostUsd: cost.estimatedCostUsd,
    estimatedVideoCostNote: cost.note,
    targetModelId: activeModalityInfo.modelId,
    targetVideoModelId: videoInfo.modelId,
    targetModelMaxDurationSec: maxDurationSec,
    targetModelMaxRefImages: caps.maxRefImages,
  };
}

/** 实时编译单个分镜的目标模型方言提示词预览（与 video_generate 100% 同源复用 buildShotVideoRequest） */
export function compileShotDialectPreview(
  db: CutDeskDb,
  mediaIngest: MediaIngestService,
  params: { shotId: string; modelId?: string | null; dialectOverride?: PromptDialect },
) {
  const videoInfo = resolveDefaultModalityModelInfo(db, 'video', params.modelId);
  const built = buildShotVideoRequest(db, mediaIngest, {
    shotId: params.shotId,
    modelId: videoInfo.modelId,
    mode: 'preview',
  });
  const caps = resolveVideoCapabilities({ modelId: videoInfo.modelId });
  const plan = compileVideoPromptPlan(
    built.request,
    caps,
    params.dialectOverride ?? videoInfo.dialectOverride,
  );

  return {
    modelId: videoInfo.modelId,
    dialect: plan.dialect,
    resolvedDurationSec: plan.resolvedDurationSec,
    compiledPrompt: plan.compiledPrompt,
    hasFirstFrame: Boolean(plan.firstFrame),
    orderedImageSlots: plan.orderedImageRefs.map((r) => ({
      index: r.index,
      role: r.role,
      label: r.label,
      mediaFileId: r.media.mediaFileId,
    })),
    warnings: plan.warnings,
  };
}
