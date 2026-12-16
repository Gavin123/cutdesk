import crypto from 'node:crypto';
import type { EpisodeTimelineModel, TimelineExporterPlugin } from '../export-formats.js';
import { collectSubtitleCues } from '../export-formats.js';

function secToMicroseconds(sec: number): number {
  return Math.max(0, Math.round(sec * 1_000_000));
}

/**
 * 独立可插拔扩展模块：剪映草稿（Jianying / CapCut Draft JSON）导出插件。
 * 与主线 MP4 / FCPXML / SRT 彻底解耦，按需插拔维护，绝不阻塞主线交付。
 */
export const jianyingDraftExporterPlugin: TimelineExporterPlugin = {
  id: 'jianying-draft',
  displayName: '剪映草稿 JSON（可选扩展插件）',
  fileExtension: 'json',
  contentType: 'application/json; charset=utf-8',
  experimentalNote: '剪映草稿属非官方格式，随客户端版本可能变动，已封装为独立可插拔插件。',

  exportTimeline(timeline: EpisodeTimelineModel) {
    const draftId = crypto.randomUUID().toUpperCase();
    const nowUs = Date.now() * 1000;
    const totalUs = secToMicroseconds(timeline.totalDurationSec);

    const videoMaterials = timeline.segments.map((seg) => ({
      id: `mat_v_${seg.shotNo}`,
      type: 'video',
      path: seg.videoAbsPath ?? `shot_${seg.shotNo}.mp4`,
      material_name: `Shot_${seg.shotNo}.mp4`,
      duration: secToMicroseconds(seg.durationSec),
      width: timeline.width,
      height: timeline.height,
    }));

    const videoSegments = timeline.segments.map((seg) => ({
      id: `seg_v_${seg.shotNo}`,
      material_id: `mat_v_${seg.shotNo}`,
      target_timerange: {
        start: secToMicroseconds(seg.startSec),
        duration: secToMicroseconds(seg.durationSec),
      },
      source_timerange: {
        start: 0,
        duration: secToMicroseconds(seg.durationSec),
      },
      speed: 1.0,
      volume: 1.0,
    }));

    const audioMaterials = timeline.segments
      .filter((seg) => Boolean(seg.audioAbsPath))
      .map((seg) => ({
        id: `mat_a_${seg.shotNo}`,
        type: 'audio',
        path: seg.audioAbsPath!,
        material_name: `Shot_${seg.shotNo}_TTS.wav`,
        duration: secToMicroseconds(seg.durationSec),
      }));

    const audioSegments = timeline.segments
      .filter((seg) => Boolean(seg.audioAbsPath))
      .map((seg) => ({
        id: `seg_a_${seg.shotNo}`,
        material_id: `mat_a_${seg.shotNo}`,
        target_timerange: {
          start: secToMicroseconds(seg.startSec),
          duration: secToMicroseconds(seg.durationSec),
        },
        source_timerange: {
          start: 0,
          duration: secToMicroseconds(seg.durationSec),
        },
        volume: 1.0,
      }));

    const cues = collectSubtitleCues(timeline);
    const textMaterials = cues.map((c) => ({
      id: `mat_t_${c.index}`,
      type: 'subtitle',
      content: JSON.stringify({ text: c.text }),
      speaker: c.speaker,
    }));
    const textSegments = cues.map((c) => ({
      id: `seg_t_${c.index}`,
      material_id: `mat_t_${c.index}`,
      target_timerange: {
        start: secToMicroseconds(c.startSec),
        duration: secToMicroseconds(c.endSec - c.startSec),
      },
    }));

    const payload = {
      pluginId: 'jianying-draft',
      draftMetaInfo: {
        draft_id: draftId,
        draft_name: `${timeline.projectTitle} - ${timeline.episodeTitle}`,
        tm_draft_create: nowUs,
        tm_draft_modified: nowUs,
        tm_duration: totalUs,
      },
      draftContent: {
        id: draftId,
        fps: timeline.fps,
        duration: totalUs,
        canvas_config: {
          width: timeline.width,
          height: timeline.height,
          ratio: timeline.aspectRatio,
        },
        materials: {
          videos: videoMaterials,
          audios: audioMaterials,
          texts: textMaterials,
        },
        tracks: [
          { id: 'track_video_main', type: 'video', segments: videoSegments },
          ...(audioSegments.length > 0
            ? [{ id: 'track_audio_tts', type: 'audio', segments: audioSegments }]
            : []),
          ...(textSegments.length > 0
            ? [{ id: 'track_subtitle_main', type: 'text', segments: textSegments }]
            : []),
        ],
      },
    };

    return {
      filename: `${timeline.episodeId}-jianying-draft.json`,
      content: JSON.stringify(payload, null, 2),
    };
  },
};
