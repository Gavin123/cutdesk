import type { ViralFormulaReport, WriterDoctorReport, WriterEpisodeOutline, WriterSparkOption, WriterStoryBible } from '@cutdesk/shared';
import type { WorkshopSummary } from '../../composables/useWorkshopContext.js';

/** 草稿只发送单行节选，避免正文中的标签干扰感知消息。 */
function excerpt(text: string, limit: number): string {
  const value = text.trim().replace(/\s+/g, ' ').replaceAll('<', '＜').replaceAll('>', '＞');
  return value.length <= limit ? value : value.slice(0, limit - 1) + '…';
}

export function writerSummary(input: {
  stage: number; step: string; busy: boolean; idea: string; genre: string; episodeCount: number; aspectRatio: string;
  sparks: WriterSparkOption[]; spark: WriterSparkOption | null; bible: WriterStoryBible | null;
  outlines: WriterEpisodeOutline[]; outline: WriterEpisodeOutline | null; script: string; title: string; doctor: WriterDoctorReport | null;
}): WorkshopSummary {
  const { stage, spark, bible, outline, doctor } = input;
  const page = ['剧本工坊 · ' + input.step, input.busy ? '处理中' : '编辑中'];
  const form = [excerpt(input.genre, 36), input.episodeCount + '集', input.aspectRatio, '灵感：' + excerpt(input.idea, 155)];
  if (stage === 1) {
    page.push('创意候选：' + (input.sparks.map(item => excerpt(item.title, 24)).join('、') || '暂无'));
    if (spark) page.splice(2, 0, '选中：' + excerpt(spark.title, 40) + '，' + excerpt(spark.logline, 90));
  } else if (stage === 2 && bible) {
    page.push('《' + excerpt(bible.title, 40) + '》', '角色：' + excerpt(bible.characters.map(c => c.name).join('、'), 64),
      '故事：' + excerpt(bible.logline, 88), '设定：' + excerpt(bible.worldRules.join('、'), 72));
  } else if (stage === 3) {
    page.push('已生成' + input.outlines.length + '集大纲');
    if (outline) page.push('选中第' + outline.episodeNo + '集《' + excerpt(outline.title, 40) + '》',
      '钩子：' + excerpt(outline.hook, 64), '节拍：' + excerpt(outline.beats.join('、'), 78), '悬念：' + excerpt(outline.cliffhanger, 56));
  } else if (stage === 4) {
    page.push('集名：' + excerpt(input.title, 48), '草稿' + input.script.length + '字');
    if (doctor) page.push('诊断' + doctor.score + '分，' + doctor.issues.length + '项问题');
    page.push('正文节选：' + excerpt(input.script, 180));
  }
  return { tab: 'stage_' + stage, page: excerpt(page.join('；'), 320), form: excerpt(form.join('；'), 240) };
}

export function viralSummary(input: {
  source: string; threshold: number; uploaded: boolean; busy: boolean; applying: boolean;
  draft: { title: string; theme: string } | null;
  report: ViralFormulaReport | null; segmentIndex: number | null;
}): WorkshopSummary {
  const { report } = input;
  const segment = report?.segments.find(item => item.index === input.segmentIndex);
  const page = ['爆款复刻 · ' + (input.applying ? '套用配方' : report ? '拉片报告' : '待拆解')];
  if (input.busy) page.push('处理中');
  if (report) {
    page.push(excerpt(report.sourceLabel, 44), report.totalDurationSec + '秒，共' + report.segments.length + '镜');
    if (segment) page.push('选中镜头 #' + segment.index + '（' + segment.startSec + '–' + segment.endSec + '秒）',
      excerpt(segment.shotSize + '、' + segment.cameraMove, 46), excerpt(segment.visualTemplate, 68), excerpt(segment.pacingNote, 40));
    page.push('钩子：' + excerpt(report.hookSummary, 100), '节奏：' + excerpt(report.rhythmPattern, 94));
  }
  const form = input.draft
    ? '新集名：' + excerpt(input.draft.title, 60) + '；复刻主题：' + excerpt(input.draft.theme, 150)
    : '参考：' + excerpt(input.source, 150) + '；切点阈值 ' + input.threshold + (input.uploaded ? '；已上传视频' : '；本次未上传视频');
  return { tab: input.applying ? 'apply' : report ? 'report' : 'input', page: excerpt(page.join('；'), 320), form };
}
