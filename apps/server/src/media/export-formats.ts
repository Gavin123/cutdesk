import { pathToFileURL } from 'node:url';
import type { DialogueLine } from '@cutdesk/shared';
import { asc, eq, inArray } from 'drizzle-orm';
import type { CutDeskDb } from '../db/client.js';
import { mediaFiles, projects } from '../db/schema/foundation.js';
import { episodes, shots, takes } from '../db/schema/production.js';
import type { MediaIngestService } from './ingest.js';

export interface TimelineShotSegment {
  shotId: string;
  shotNo: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  shotSize: string;
  visualPrompt: string;
  dialogues: DialogueLine[];
  videoMediaId: string | null;
  videoAbsPath: string | null;
  videoSha256: string | null;
  audioMediaId: string | null;
  audioAbsPath: string | null;
  audioSha256: string | null;
}

export interface EpisodeTimelineModel {
  projectId: string;
  projectTitle: string;
  aspectRatio: string;
  episodeId: string;
  episodeTitle: string;
  fps: number;
  width: number;
  height: number;
  totalDurationSec: number;
  segments: TimelineShotSegment[];
}

/** 独立可插拔第三方时间轴草稿导出插件协议（将非官方易变格式与主线工业交付彻底隔离） */
export interface TimelineExporterPlugin {
  readonly id: string;
  readonly displayName: string;
  readonly fileExtension: string;
  readonly contentType: string;
  readonly experimentalNote?: string;
  exportTimeline(timeline: EpisodeTimelineModel): {
    filename: string;
    content: string;
  };
}

/** 根据剧目真实画幅与目标清晰度换算偶数像素宽高（严格保护 9:16 竖屏、1:1、4:3 与 21:9 画幅） */
export function resolveExportDimensions(
  aspectRatio: string,
  resolution: '720p' | '1080p',
): { width: number; height: number } {
  const shortSide = resolution === '1080p' ? 1080 : 720;
  const even = (n: number): number => Math.max(2, Math.round(n / 2) * 2);

  switch (aspectRatio) {
    case '9:16':
      return { width: shortSide, height: even((shortSide * 16) / 9) };
    case '1:1':
      return { width: shortSide, height: shortSide };
    case '4:3':
      return { width: even((shortSide * 4) / 3), height: shortSide };
    case '3:4':
      return { width: shortSide, height: even((shortSide * 4) / 3) };
    case '21:9':
      return { width: even((shortSide * 21) / 9), height: shortSide };
    case '16:9':
    default:
      return { width: even((shortSide * 16) / 9), height: shortSide };
  }
}

/** 基于实际参与拼接的片段及其真实切片时长重建连续时间轴（防止缺失分镜导致烧录字幕全面错位） */
export function rebuildTimelineForSegments(
  base: EpisodeTimelineModel,
  segmentsWithDuration: Array<{ segment: TimelineShotSegment; actualDurationSec: number }>,
): EpisodeTimelineModel {
  let cursor = 0;
  const rebuilt: TimelineShotSegment[] = [];
  for (const item of segmentsWithDuration) {
    const startSec = Number(cursor.toFixed(3));
    const durationSec = Number(Math.max(0.1, item.actualDurationSec).toFixed(3));
    const endSec = Number((cursor + durationSec).toFixed(3));
    cursor = endSec;
    rebuilt.push({
      ...item.segment,
      startSec,
      endSec,
      durationSec,
    });
  }
  return {
    ...base,
    totalDurationSec: Number(cursor.toFixed(3)),
    segments: rebuilt,
  };
}

/** 从 SQLite 构建单集标准化成片时间轴模型 */
export function buildEpisodeTimelineModel(
  db: CutDeskDb,
  mediaIngest: MediaIngestService,
  episodeId: string,
  options?: { width?: number; height?: number; fps?: number; resolution?: '720p' | '1080p' },
): EpisodeTimelineModel | null {
  const ep = db.select().from(episodes).where(eq(episodes.id, episodeId)).get();
  if (!ep) return null;
  const prj = db.select().from(projects).where(eq(projects.id, ep.projectId)).get();
  if (!prj) return null;

  const shotRows = db
    .select()
    .from(shots)
    .where(eq(shots.episodeId, ep.id))
    .orderBy(asc(shots.shotNo))
    .all();

  const takeIds: string[] = [];
  for (const s of shotRows) {
    if (s.activeVideoTakeId) takeIds.push(s.activeVideoTakeId);
    if (s.activeAudioTakeId) takeIds.push(s.activeAudioTakeId);
  }
  const takeRows =
    takeIds.length > 0 ? db.select().from(takes).where(inArray(takes.id, takeIds)).all() : [];
  const takeMap = new Map(takeRows.map((t) => [t.id, t]));

  const mediaIds = Array.from(new Set(takeRows.map((t) => t.mediaFileId)));
  const mediaRows =
    mediaIds.length > 0
      ? db.select().from(mediaFiles).where(inArray(mediaFiles.id, mediaIds)).all()
      : [];
  const mediaMap = new Map(mediaRows.map((m) => [m.id, m]));

  const dims = resolveExportDimensions(prj.aspectRatio, options?.resolution ?? '720p');
  const width = options?.width ?? dims.width;
  const height = options?.height ?? dims.height;
  const fps = options?.fps ?? 24;

  let cursorSec = 0;
  const segments: TimelineShotSegment[] = [];
  for (const shot of shotRows) {
    const startSec = Number(cursorSec.toFixed(3));
    const endSec = Number((cursorSec + shot.durationSec).toFixed(3));
    cursorSec = endSec;

    const vTake = shot.activeVideoTakeId ? takeMap.get(shot.activeVideoTakeId) : undefined;
    const vMedia = vTake ? mediaMap.get(vTake.mediaFileId) : undefined;
    const vPath = vMedia
      ? (mediaIngest.resolveMediaVariantPath(vMedia.id, 'original')?.absPath ?? null)
      : null;

    const aTake = shot.activeAudioTakeId ? takeMap.get(shot.activeAudioTakeId) : undefined;
    const aMedia = aTake ? mediaMap.get(aTake.mediaFileId) : undefined;
    const aPath = aMedia
      ? (mediaIngest.resolveMediaVariantPath(aMedia.id, 'original')?.absPath ?? null)
      : null;

    segments.push({
      shotId: shot.id,
      shotNo: shot.shotNo,
      startSec,
      endSec,
      durationSec: shot.durationSec,
      shotSize: shot.shotSize,
      visualPrompt: shot.visualPrompt,
      dialogues: JSON.parse(shot.dialogueLinesJson) as DialogueLine[],
      videoMediaId: vMedia?.id ?? null,
      videoAbsPath: vPath,
      videoSha256: vMedia?.sha256 ?? null,
      audioMediaId: aMedia?.id ?? null,
      audioAbsPath: aPath,
      audioSha256: aMedia?.sha256 ?? null,
    });
  }

  return {
    projectId: prj.id,
    projectTitle: prj.title,
    aspectRatio: prj.aspectRatio,
    episodeId: ep.id,
    episodeTitle: ep.title,
    fps,
    width,
    height,
    totalDurationSec: Number(cursorSec.toFixed(3)),
    segments,
  };
}

function formatSrtTime(sec: number): string {
  const totalMs = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(totalMs / 3_600_000);
  const m = Math.floor((totalMs % 3_600_000) / 60_000);
  const s = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

function formatAssTime(sec: number): string {
  const totalCs = Math.max(0, Math.round(sec * 100));
  const h = Math.floor(totalCs / 360_000);
  const m = Math.floor((totalCs % 360_000) / 6_000);
  const s = Math.floor((totalCs % 6_000) / 100);
  const cs = totalCs % 100;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** 收集每个镜头切分后的字幕时间块 */
export function collectSubtitleCues(
  timeline: EpisodeTimelineModel,
): Array<{ index: number; startSec: number; endSec: number; speaker: string; text: string }> {
  const cues: Array<{ index: number; startSec: number; endSec: number; speaker: string; text: string }> = [];
  let seq = 0;

  for (const seg of timeline.segments) {
    if (seg.dialogues.length === 0) continue;
    const perLine = seg.durationSec / seg.dialogues.length;
    for (let i = 0; i < seg.dialogues.length; i += 1) {
      const line = seg.dialogues[i]!;
      seq += 1;
      cues.push({
        index: seq,
        startSec: Number((seg.startSec + i * perLine).toFixed(3)),
        endSec: Number((seg.startSec + (i + 1) * perLine).toFixed(3)),
        speaker: line.speakerName,
        text: line.text,
      });
    }
  }
  return cues;
}

/** 工业标准交付 1：导出标准 UTF-8 SRT 字幕 */
export function buildSrtSubtitles(timeline: EpisodeTimelineModel): string {
  const cues = collectSubtitleCues(timeline);
  if (cues.length === 0) {
    return '1\n00:00:00,000 --> 00:00:02,000\n（本集暂无对白字幕）\n';
  }
  return cues
    .map(
      (c) =>
        `${c.index}\n${formatSrtTime(c.startSec)} --> ${formatSrtTime(c.endSec)}\n${c.text}\n`,
    )
    .join('\n');
}

/** 工业标准交付 2：导出带影视黑边描边样式的 ASS 字幕（可供 FFmpeg 烧录或外挂） */
export function buildAssSubtitles(timeline: EpisodeTimelineModel): string {
  const header = [
    '[Script Info]',
    `Title: ${timeline.projectTitle} - ${timeline.episodeTitle}`,
    'ScriptType: v4.00+',
    `PlayResX: ${timeline.width}`,
    `PlayResY: ${timeline.height}`,
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Default,PingFang SC,${Math.round(Math.min(timeline.width, timeline.height) * 0.048)},&H00FFFFFF,&H000000FF,&H00121419,&H64000000,0,0,0,0,100,100,1,0,1,2.2,1,2,40,40,36,1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  const cues = collectSubtitleCues(timeline);
  const lines = cues.map((c) => {
    // 清洗 speaker 中的逗号/换行，防止破坏 ASS Dialogue 固定列结构
    const cleanSpeaker = c.speaker.replace(/[\r\n,]+/g, ' ').trim();
    const cleanText = c.text.replace(/\r?\n/g, '\\N');
    return `Dialogue: 0,${formatAssTime(c.startSec)},${formatAssTime(c.endSec)},Default,${cleanSpeaker},0,0,0,,${cleanText}`;
  });
  return [...header, ...lines, ''].join('\n');
}

/** 工业标准交付 3：导出 FCPXML 1.10 工程文件（含独立 TTS 音频轨与规范 pathToFileURL） */
export function buildFcpxmlDocument(timeline: EpisodeTimelineModel): string {
  const fps = timeline.fps;
  const toRational = (sec: number): string => `${Math.round(sec * fps)}/${fps}s`;

  const resourceLines: string[] = [
    `    <format id="r1" name="FFVideoFormat${timeline.height}p${fps}" frameDuration="1/${fps}s" width="${timeline.width}" height="${timeline.height}"/>`,
  ];
  const clipLines: string[] = [];

  for (const seg of timeline.segments) {
    const vResId = `rv_${seg.shotNo}`;
    const vSrc = seg.videoAbsPath
      ? pathToFileURL(seg.videoAbsPath).href
      : `file:///offline/shot_${seg.shotNo}.mp4`;
    resourceLines.push(
      `    <asset id="${vResId}" name="Shot_${seg.shotNo}" src="${escapeXml(vSrc)}" start="0s" duration="${toRational(seg.durationSec)}" hasVideo="1" hasAudio="1" format="r1"/>`,
    );

    const children: string[] = [];
    if (seg.audioAbsPath) {
      const aResId = `ra_${seg.shotNo}`;
      const aSrc = pathToFileURL(seg.audioAbsPath).href;
      resourceLines.push(
        `    <asset id="${aResId}" name="Shot_${seg.shotNo}_TTS" src="${escapeXml(aSrc)}" start="0s" duration="${toRational(seg.durationSec)}" hasVideo="0" hasAudio="1"/>`,
      );
      children.push(
        `            <asset-clip name="Shot ${seg.shotNo} TTS" lane="-1" ref="${aResId}" offset="0s" duration="${toRational(seg.durationSec)}" start="0s"/>`,
      );
    }

    for (const d of seg.dialogues) {
      children.push(
        `            <marker start="0s" duration="1/${fps}s" value="${escapeXml(`${d.speakerName}: ${d.text}`)}"/>`,
      );
    }

    clipLines.push(
      [
        `          <asset-clip name="Shot ${seg.shotNo} (${escapeXml(seg.shotSize)})" ref="${vResId}" offset="${toRational(seg.startSec)}" duration="${toRational(seg.durationSec)}" start="0s">`,
        ...children,
        '          </asset-clip>',
      ].join('\n'),
    );
  }

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE fcpxml>',
    '<fcpxml version="1.10">',
    '  <resources>',
    ...resourceLines,
    '  </resources>',
    '  <library>',
    `    <event name="${escapeXml(timeline.projectTitle)}">`,
    `      <project name="${escapeXml(timeline.episodeTitle)}">`,
    `        <sequence format="r1" duration="${toRational(timeline.totalDurationSec)}" tcStart="0s" tcFormat="NDF">`,
    '          <spine>',
    ...clipLines,
    '          </spine>',
    '        </sequence>',
    '      </project>',
    '    </event>',
    '  </library>',
    '</fcpxml>',
    '',
  ].join('\n');
}
