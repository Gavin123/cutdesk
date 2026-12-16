import type { CutDeskDb } from '../db/client.js';
import type { MediaIngestService } from '../media/ingest.js';
import { probeVideoDurationSec } from '../media/shot-detector.js';
import {
  extractBoundedVideoFrames,
  pickRangeTimestamps,
  pickRepresentativeCutTimestamps,
} from '../media/viral-frame-extractor.js';
import type { DirectorTurnContext } from './director-ui-inspect-tool.js';
import type { EngineContentBlock, EngineTool } from './pi-adapter/session-port.js';
import { assertMediaInProject } from './scope-guard.js';
import type { WorkspaceSnapshotCache } from './workspace-snapshot-cache.js';

const MAX_DIRECTOR_INSPECT_FRAMES = 4;

export interface WorkspaceVideoToolDeps {
  db: CutDeskDb;
  projectId: string;
  visionSupported: boolean;
  mediaIngest?: MediaIngestService;
  workspaceSnapshotCache?: WorkspaceSnapshotCache;
  getTurnContext?: () => DirectorTurnContext | null;
}

/** 构建项目总导演受控视频抽帧检视工具（严格项目隔离 + 严禁混源 + 无视觉模型诚实降级 + 零 base64 落盘） */
export function buildDirectorWorkspaceVideoTool(deps: WorkspaceVideoToolDeps): EngineTool {
  return {
    name: 'inspect_workspace_video',
    label: '抽帧查看当前爆款原片',
    description:
      '对当前项目爆款拉片台绑定原片执行有界抽帧（最多 4 帧）或读取时长与切点元信息；当文本模型未开启视觉能力时如实返回元数据且绝不臆测画面。',
    safetyClass: 'read_only',
    executionMode: 'sequential',
    defaultActive: false,
    toolset: 'viral-studio',
    promptGuidelines: ['评判爆款参考视频画面内容前必须先调 inspect_workspace_video 获取真实抽帧证据；若模型不支持视觉须如实说明。'],
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['overview', 'segment', 'range'], description: '检视模式：overview 全片概览 / segment 指定镜头序号 / range 指定时间区间' },
        mediaFileId: { type: 'string', description: '可选显式视频媒体 ID；省略时自动从当前窗口爆款拉片台单源解析' },
        segmentIndex: { type: 'number', description: 'segment 模式下的镜头序号（从 1 开始）' },
        startSec: { type: 'number', description: 'range 模式起始秒数' },
        endSec: { type: 'number', description: 'range 模式结束秒数' },
        maxFrames: { type: 'number', description: '最多抽帧数量（1~4，默认 3）' },
      },
    },
    execute: async (_callId, args, signal) => {
      const turnCtx = deps.getTurnContext?.() ?? null;
      const viralSnap = deps.workspaceSnapshotCache?.getViralSnapshot({
        clientInstanceId: turnCtx?.clientInstanceId ?? null,
        scope: { scope: 'project', projectId: deps.projectId },
      });

      const explicitMediaId = typeof args['mediaFileId'] === 'string' && args['mediaFileId'].trim()
        ? args['mediaFileId'].trim()
        : null;

      // 严格单源解析：正在查看配方报告时只读 reportMediaFileId，绝不回落到 inputUploadedMediaFileId 混源
      const snapMediaId = viralSnap
        ? (viralSnap.activeRecipeId ? (viralSnap.reportMediaFileId ?? null) : (viralSnap.inputUploadedMediaFileId ?? null))
        : null;

      const targetMediaId = explicitMediaId ?? snapMediaId;
      if (!targetMediaId) {
        const reason = viralSnap?.activeRecipeId
          ? '当前选中的历史拉片配方未绑定原片视频（已隔离新上传视频以防混源），仅可基于现有配方文字结构讨论。'
          : '当前爆款拉片台尚未绑定参考视频，请先上传 MP4 视频后再检视原片画面。';
        return { content: [{ type: 'text', text: reason }], persistText: reason, sseSummary: '当前无绑定参考视频', isError: true };
      }

      const mediaRow = assertMediaInProject(deps.db, deps.projectId, targetMediaId);
      if (mediaRow.mediaKind !== 'video') {
        const msg = `媒体 "${targetMediaId}" 不是视频文件（实际为 ${mediaRow.mediaKind}），无法执行抽帧检视。`;
        return { content: [{ type: 'text', text: msg }], persistText: msg, isError: true };
      }
      if (!deps.mediaIngest) {
        return { content: [{ type: 'text', text: '媒体读取服务未初始化。' }], isError: true };
      }
      const resolved = deps.mediaIngest.resolveMediaVariantPath(targetMediaId, 'original');
      if (!resolved) {
        return { content: [{ type: 'text', text: `视频源文件 "${targetMediaId}" 缺失。` }], isError: true };
      }

      let durationSec = mediaRow.durationMs ? Math.round((mediaRow.durationMs / 1000) * 100) / 100 : 0;
      if (durationSec <= 0) {
        try {
          durationSec = await probeVideoDurationSec(resolved.absPath, signal);
        } catch {
          durationSec = viralSnap?.report?.totalDurationSec ?? 0;
        }
      }

      const mode = typeof args['mode'] === 'string' ? args['mode'] : 'overview';
      const maxFrames = Math.max(
        1,
        Math.min(MAX_DIRECTOR_INSPECT_FRAMES, typeof args['maxFrames'] === 'number' && Number.isFinite(args['maxFrames']) ? Math.round(args['maxFrames']) : 3),
      );
      const reportSegments = viralSnap?.report?.segments ?? [];
      const segIdx = typeof args['segmentIndex'] === 'number' && Number.isFinite(args['segmentIndex']) ? Math.round(args['segmentIndex']) : null;
      const targetSegment = segIdx ? reportSegments.find((s) => s.index === segIdx) ?? null : null;

      let timestamps: number[];
      let scopeLabel = '全片概览';
      if (mode === 'segment' && targetSegment) {
        timestamps = pickRangeTimestamps(targetSegment.startSec, targetSegment.endSec, maxFrames);
        scopeLabel = `镜头 #${targetSegment.index}（${targetSegment.startSec}s–${targetSegment.endSec}s）`;
      } else if (mode === 'range') {
        const s = typeof args['startSec'] === 'number' && Number.isFinite(args['startSec']) ? Math.max(0, args['startSec']) : 0;
        const e = typeof args['endSec'] === 'number' && Number.isFinite(args['endSec']) ? Math.max(s + 0.2, args['endSec']) : Math.max(s + 2, durationSec || 5);
        timestamps = pickRangeTimestamps(s, durationSec > 0 ? Math.min(e, durationSec) : e, maxFrames);
        scopeLabel = `时间区间 ${s.toFixed(1)}s–${e.toFixed(1)}s`;
      } else if (reportSegments.length > 0) {
        timestamps = pickRepresentativeCutTimestamps(reportSegments, maxFrames);
      } else {
        timestamps = pickRangeTimestamps(0, durationSec > 0 ? durationSec : 6, maxFrames);
      }

      // 模型未开启视觉能力：诚实降级仅返回真实 FFmpeg 时长与切点元数据，绝不附图片也绝不伪造已看画面
      if (!deps.visionSupported) {
        const metaOnly = {
          mediaFileId: targetMediaId,
          visionEvidenceUsed: false,
          evidenceLevel: 'metadata_only_no_vision',
          durationSec,
          scopeLabel,
          plannedTimestampsSec: timestamps,
          segmentMeta: targetSegment,
          notice: '当前默认文本模型不支持视觉输入，本次仅返回真实时长与切点元数据，未观察到实际视频画面帧，请勿臆测画面构图或服饰细节。',
        };
        const text = JSON.stringify(metaOnly);
        return {
          content: [{ type: 'text', text }],
          persistText: text,
          sseSummary: `已读取原片元数据（当前模型不支持视觉，未抽帧）`,
          compactSummary: `[视频元数据] media=${targetMediaId} 时长 ${durationSec}s，未开启视觉未看画面。`,
        };
      }

      const { frames, failedCount } = await extractBoundedVideoFrames({
        videoAbsPath: resolved.absPath,
        timestampsSec: timestamps,
        maxFrames,
        maxDimensionPx: 640,
        maxBytes: 160 * 1024,
        signal,
      });

      const metaText = JSON.stringify({
        mediaFileId: targetMediaId,
        visionEvidenceUsed: frames.length > 0,
        evidenceLevel: frames.length > 0 ? 'ffmpeg_extracted_frames' : 'ffmpeg_extract_failed',
        durationSec,
        scopeLabel,
        extractedTimestampsSec: frames.map((f) => f.timestampSec),
        failedCount,
        ...(targetSegment ? { segmentMeta: targetSegment } : {}),
      });

      const content: EngineContentBlock[] = [
        { type: 'text', text: metaText },
        ...frames.map((f) => f.image),
      ];
      const persisted = `[已抽帧检视原片] media=${targetMediaId} ${scopeLabel}，成功抽取 ${frames.length} 帧（时间戳 ${frames.map((f) => `${f.timestampSec}s`).join(', ') || '无'}，原图未落盘）。`;
      return {
        content,
        persistText: persisted,
        sseSummary: `已抽取 ${frames.length} 帧观察原片（${scopeLabel}）`,
        compactSummary: persisted.slice(0, 150),
      };
    },
  };
}
