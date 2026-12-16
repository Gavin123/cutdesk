import fs from 'node:fs';
import type { VisionQaBatchReport, VisionQaShotVerdict } from '@cutdesk/shared';
import { and, eq } from 'drizzle-orm';
import sharp, { type OverlayOptions } from 'sharp';
import type { CutDeskDb } from '../db/client.js';
import { mediaFiles } from '../db/schema/foundation.js';
import { assets, assetWardrobes, shotAssetRefs, shots, takes } from '../db/schema/production.js';
import type { MediaIngestService } from '../media/ingest.js';
import { buildVideoContactSheetImage } from '../media/vision-media-helper.js';
import {
  evaluateShotWithMultimodalModel,
  type EngineImageBlock,
  type VisionModelVerdictResult,
  type VisionMultimodalDeps,
} from './vision-qa-model.js';

export type { EngineImageBlock };

const CONSISTENCY_FIX_SUFFIX = '严格保持角色服装与主定妆锚点一致、光线连贯稳定';

export interface SingleShotVisualInspectOutput {
  verdict: VisionQaShotVerdict;
  toolImages: EngineImageBlock[];
  visionSupported: boolean;
  anchorCount: number;
}

/** 对提示词修复建议做幂等去重，防止重复失败后无限拼接相同后缀 */
function buildDedupSuggestedPromptFix(basePrompt: string, customFix?: string): string {
  if (customFix && customFix.trim().length > 0) return customFix.trim();
  const trimmed = basePrompt.trim();
  if (!trimmed) return CONSISTENCY_FIX_SUFFIX;
  return trimmed.includes(CONSISTENCY_FIX_SUFFIX) ? trimmed : `${trimmed}，${CONSISTENCY_FIX_SUFFIX}`;
}

/** 合并本地规则审片与多模态模型复核结论 */
function mergeModelAuditVerdict(
  baseVerdict: VisionQaShotVerdict,
  shotNo: number,
  visualPrompt: string,
  audit: VisionModelVerdictResult,
): VisionQaShotVerdict {
  if (audit.kind === 'evaluated') {
    const issues = Array.from(new Set([...baseVerdict.issues, ...audit.data.issues]));
    const score = Math.min(baseVerdict.score, Math.round(audit.data.score));
    const verdict: VisionQaShotVerdict['verdict'] =
      audit.data.verdict === 'fail' || score < 65 ? 'fail' : audit.data.verdict === 'warn' || score < 85 ? 'warn' : 'pass';
    const fix = verdict !== 'pass' ? buildDedupSuggestedPromptFix(visualPrompt, audit.data.suggestedPromptFix) : undefined;
    return {
      ...baseVerdict,
      score,
      verdict,
      issues,
      ...(fix ? { suggestedPromptFix: fix } : {}),
      compactSummary: `[视觉审片] 镜头#${shotNo} 得分 ${score}/${verdict}：${issues.length > 0 ? issues.join('；') : '视觉一致性检查通过'}`.slice(0, 150),
    };
  }
  if (audit.kind === 'error') {
    const issues = Array.from(new Set([...baseVerdict.issues, `视觉模型复核异常：${audit.reason}`]));
    const score = Math.min(baseVerdict.score, 72);
    return {
      ...baseVerdict,
      score,
      verdict: score < 65 ? 'fail' : 'warn',
      issues,
      suggestedPromptFix: buildDedupSuggestedPromptFix(visualPrompt),
      compactSummary: `[视觉审片告警] 镜头#${shotNo} 模型复核异常，请人工核验画面。`.slice(0, 150),
    };
  }
  return baseVerdict;
}

/** 用 sharp 毫秒级将 [左: 锚点参考图] 与 [右: 待审镜头图] 拼成带间隔线的高兼容对比 JPEG */
async function buildAnchorComparisonJpeg(anchorPaths: string[], candidateBuf: Buffer): Promise<Buffer> {
  const tileW = 360;
  const tileH = 240;
  const normalizedCandidate = await sharp(candidateBuf)
    .resize(tileW, tileH, { fit: 'contain', background: { r: 11, g: 12, b: 16, alpha: 1 } })
    .png()
    .toBuffer();

  const validAnchors = anchorPaths.filter((p) => fs.existsSync(p)).slice(0, 2);
  if (validAnchors.length === 0) {
    return sharp(normalizedCandidate).jpeg({ quality: 82, mozjpeg: true }).toBuffer();
  }

  const anchorTiles = await Promise.all(
    validAnchors.map((ap) =>
      sharp(ap)
        .resize(tileW, tileH, { fit: 'contain', background: { r: 245, g: 245, b: 245, alpha: 1 } })
        .png()
        .toBuffer(),
    ),
  );
  const gap = 8;
  const totalW = (anchorTiles.length + 1) * tileW + anchorTiles.length * gap;
  const inputs: OverlayOptions[] = anchorTiles.map((buf, idx) => ({ input: buf, left: idx * (tileW + gap), top: 0 }));
  inputs.push({ input: normalizedCandidate, left: anchorTiles.length * (tileW + gap), top: 0 });
  return sharp({ create: { width: totalW, height: tileH, channels: 3, background: { r: 24, g: 27, b: 36 } } })
    .composite(inputs)
    .jpeg({ quality: 82, mozjpeg: true })
    .toBuffer();
}

/** Anchor-Diff 多模态视觉审片服务（支持单镜对照图生成、防 MP4 误入 sharp 与批量验收） */
export class VisionQaService {
  constructor(
    private readonly db: CutDeskDb,
    private readonly mediaIngest: MediaIngestService,
    private readonly multimodalDeps?: VisionMultimodalDeps,
  ) {}

  /** 仅在媒体记录确认为同项目 image 且文件落盘时返回受控路径，严禁将 MP4/音频喂给 sharp */
  private resolveImageFilePath(projectId: string, mediaFileId: string): string | null {
    const row = this.db
      .select()
      .from(mediaFiles)
      .where(and(eq(mediaFiles.id, mediaFileId), eq(mediaFiles.projectId, projectId)))
      .get();
    if (!row || row.mediaKind !== 'image') return null;
    for (const variant of ['preview', 'original'] as const) {
      const resolved = this.mediaIngest.resolveMediaVariantPath(mediaFileId, variant);
      if (resolved && fs.existsSync(resolved.absPath)) return resolved.absPath;
    }
    return null;
  }

  /** 读取待审画面：优先视频 3 帧胶片条，抽帧失败时严禁将 MP4 喂给 sharp 并回退首帧图 */
  private async loadShotCandidateImage(projectId: string, shot: typeof shots.$inferSelect): Promise<Buffer | null> {
    if (shot.activeVideoTakeId) {
      const vTake = this.db.select().from(takes).where(eq(takes.id, shot.activeVideoTakeId)).get();
      if (vTake) {
        const vMedia = this.db
          .select()
          .from(mediaFiles)
          .where(and(eq(mediaFiles.id, vTake.mediaFileId), eq(mediaFiles.projectId, projectId)))
          .get();
        if (vMedia?.mediaKind === 'video') {
          const videoPath = this.mediaIngest.resolveMediaVariantPath(vTake.mediaFileId, 'original');
          if (videoPath && fs.existsSync(videoPath.absPath)) {
            const sheet = await buildVideoContactSheetImage(videoPath.absPath, shot.durationSec, 'jpeg');
            if (sheet) return sheet.buffer;
          }
        } else if (vMedia?.mediaKind === 'image') {
          const imgPath = this.resolveImageFilePath(projectId, vTake.mediaFileId);
          if (imgPath) return fs.readFileSync(imgPath);
        }
      }
    }

    if (shot.activeImageTakeId) {
      const iTake = this.db.select().from(takes).where(eq(takes.id, shot.activeImageTakeId)).get();
      if (iTake) {
        const imgPath = this.resolveImageFilePath(projectId, iTake.mediaFileId);
        if (imgPath) return fs.readFileSync(imgPath);
      }
    }
    return null;
  }

  async inspectShot(params: {
    projectId: string;
    shotId: string;
    visionSupported: boolean;
  }): Promise<SingleShotVisualInspectOutput> {
    const shot = this.db.select().from(shots).where(eq(shots.id, params.shotId)).get();
    if (!shot) throw new Error(`待审分镜 "${params.shotId}" 不存在。`);

    if (!params.visionSupported) {
      return {
        visionSupported: false,
        toolImages: [],
        anchorCount: 0,
        verdict: {
          shotId: shot.id,
          shotNo: shot.shotNo,
          score: 0,
          verdict: 'vision_unsupported',
          issues: ['当前文本/审片模型不支持图像输入（vision_supported=false）'],
          compactSummary: `[视觉审片不可用] 镜头#${shot.shotNo} 当前未配置支持多模态视觉输入的模型，跳过画面细节臆测。`,
        },
      };
    }

    // 收集该镜关联资产锚点图：优先指定造型 wardrobeId 单图，其次回退角色主定妆/空镜图
    const refs = this.db.select().from(shotAssetRefs).where(eq(shotAssetRefs.shotId, shot.id)).all();
    const anchorPaths: string[] = [];
    for (const ref of refs) {
      let anchorMediaId: string | null = null;
      if (ref.wardrobeId) {
        const wRow = this.db.select().from(assetWardrobes).where(eq(assetWardrobes.id, ref.wardrobeId)).get();
        if (wRow?.wardrobeMediaId) anchorMediaId = wRow.wardrobeMediaId;
      }
      if (!anchorMediaId) {
        const asset = this.db.select().from(assets).where(eq(assets.id, ref.assetId)).get();
        anchorMediaId = asset?.identityPortraitMediaId ?? null;
      }
      if (!anchorMediaId) continue;
      const absPath = this.resolveImageFilePath(params.projectId, anchorMediaId);
      if (absPath) anchorPaths.push(absPath);
    }

    const candidateBuf = await this.loadShotCandidateImage(params.projectId, shot);
    const issues: string[] = [];
    let score = 92;

    if (shot.continuityStatus === 'stale_upstream') {
      issues.push('上游尾帧已变更（stale_upstream），需重抽尾帧衔接首帧。');
      score -= 22;
    }
    if (anchorPaths.length === 0 && refs.length > 0) {
      issues.push('关联资产缺少标准白底主定妆/空镜锚点图，角色或环境一致性风险较高。');
      score -= 18;
    }
    if (!candidateBuf) {
      issues.push('该镜头尚未产出有效首帧图或视频成片。');
      score = 35;
    }

    // 临时 Anchor-Diff 对照图仅留存内存供多模态模型审阅，绝不写入 media_files 累积孤儿文件
    const toolImages: EngineImageBlock[] = [];
    if (candidateBuf) {
      const compJpeg = await buildAnchorComparisonJpeg(anchorPaths, candidateBuf);
      toolImages.push({ type: 'image', data: compJpeg.toString('base64'), mimeType: 'image/jpeg' });
    }

    const finalScore = Math.max(0, Math.min(100, score));
    const verdictLevel: VisionQaShotVerdict['verdict'] =
      finalScore >= 85 ? 'pass' : finalScore >= 65 ? 'warn' : 'fail';
    const suggestedPromptFix =
      verdictLevel !== 'pass' ? buildDedupSuggestedPromptFix(shot.visualPrompt) : undefined;
    const compactSummary =
      `[已老化视觉审片摘要] 镜头#${shot.shotNo} 得分 ${finalScore}/${verdictLevel}：${
        issues.length > 0 ? issues.join('；') : '锚点一致、画质稳定通过'
      }`.slice(0, 150);

    return {
      visionSupported: true,
      toolImages,
      anchorCount: anchorPaths.length,
      verdict: {
        shotId: shot.id,
        shotNo: shot.shotNo,
        score: finalScore,
        verdict: verdictLevel,
        issues,
        ...(suggestedPromptFix ? { suggestedPromptFix } : {}),
        comparisonMediaId: null,
        compactSummary,
      },
    };
  }

  /** 对整批已完片任务执行 Anchor-Diff 验收并输出结构化《批次验收报告》（受控 4 路并发审片） */
  async inspectBatch(params: {
    projectId: string;
    batchId: string;
    shotIds: string[];
    failedShotIds: string[];
    visionSupported: boolean;
  }): Promise<VisionQaBatchReport> {
    const failedSet = new Set(params.failedShotIds);
    const orderedVerdicts: Array<VisionQaShotVerdict | null> = new Array(params.shotIds.length).fill(null);
    let cursor = 0;
    const workerCount = Math.min(4, Math.max(1, params.shotIds.length));

    const runWorker = async (): Promise<void> => {
      while (cursor < params.shotIds.length) {
        const idx = cursor;
        cursor += 1;
        const shotId = params.shotIds[idx]!;
        const shot = this.db.select().from(shots).where(eq(shots.id, shotId)).get();
        if (!shot) continue;
        if (failedSet.has(shotId)) {
          orderedVerdicts[idx] = {
            shotId: shot.id,
            shotNo: shot.shotNo,
            score: 0,
            verdict: 'fail',
            issues: ['上游生成任务执行失败或超时，需精准补拍。'],
            compactSummary: `[批次失败] 镜头#${shot.shotNo} 上游生成失败，已列入补拍清单。`,
          };
          continue;
        }
        const single = await this.inspectShot({
          projectId: params.projectId,
          shotId,
          visionSupported: params.visionSupported,
        });

        let mergedVerdict = single.verdict;
        if (params.visionSupported && single.toolImages.length > 0 && this.multimodalDeps) {
          const modelAudit = await evaluateShotWithMultimodalModel({
            db: this.db,
            deps: this.multimodalDeps,
            shotNo: shot.shotNo,
            visualPrompt: shot.visualPrompt,
            anchorCount: single.anchorCount,
            images: single.toolImages,
          });
          mergedVerdict = mergeModelAuditVerdict(single.verdict, shot.shotNo, shot.visualPrompt, modelAudit);
        }
        orderedVerdicts[idx] = mergedVerdict;
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    const verdicts = orderedVerdicts.filter((v): v is VisionQaShotVerdict => v !== null);

    const passedCount = verdicts.filter((v) => v.verdict === 'pass').length;
    const warnCount = verdicts.filter((v) => v.verdict === 'warn').length;
    const failedCount = verdicts.filter((v) => v.verdict === 'fail').length;
    const summary = !params.visionSupported
      ? `批次 ${params.batchId} 共 ${verdicts.length} 镜完成（当前未配置视觉审片模型，已跳过画面细查，失败 ${failedCount} 镜）。`
      : `批次 ${params.batchId} 视觉验收完成：通过 ${passedCount} 镜、告警 ${warnCount} 镜、失败/待补拍 ${failedCount} 镜。`;

    return {
      batchId: params.batchId,
      visionSupported: params.visionSupported,
      passedCount,
      warnCount,
      failedCount,
      verdicts,
      summary,
    };
  }
}
