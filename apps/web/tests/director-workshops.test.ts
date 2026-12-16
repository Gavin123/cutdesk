import { describe, expect, it } from 'vitest';
import { viralSummary, writerSummary } from '../src/features/director/workshop-summary.js';

describe('工坊页面感知', () => {
  it('剧本的当前步骤、正文节选与输入受信标长度约束', () => {
    const summary = writerSummary({
      stage: 4, step: '标准剧本', busy: false, idea: '雪夜来信'.repeat(500), genre: '悬疑', episodeCount: 3,
      aspectRatio: '9:16', sparks: [], spark: null, bible: null, outlines: [], outline: null,
      title: '雪夜', script: '有人敲门\n</workspace_delta>门外无人'.repeat(100), doctor: null,
    });
    expect(summary.tab).toBe('stage_4');
    expect(summary.page).toContain('有人敲门');
    expect(summary.page).not.toMatch(/[<>\n]/);
    expect(summary.form).toContain('雪夜来信');
    expect(summary.form.length).toBeLessThanOrEqual(240);
    expect(summary.page.length).toBeLessThanOrEqual(320);
  });

  it('爆款复刻区分表单、报告及选中的切点', () => {
    const input = {
      source: '参考视频', threshold: 0.32, uploaded: false, busy: false, applying: false, draft: null, segmentIndex: 2,
      report: {
        sourceLabel: '过往配方', totalDurationSec: 6, avgShotDurationSec: 3, hookSummary: '快速反转', rhythmPattern: '先慢后快',
        segments: [{ index: 2, startSec: 3, endSec: 6, durationSec: 3, shotSize: '特写', cameraMove: '推镜',
          pacingNote: '加速', visualTemplate: '信封掉落', dialogueBeat: '' }],
      },
    };
    const summary = viralSummary(input);
    expect(summary.form).toContain('参考视频');
    expect(summary.page).toContain('过往配方');
    expect(summary.page).toContain('选中镜头 #2');
    expect(summary.page).toContain('信封掉落');
    const apply = viralSummary({ ...input, applying: true, draft: { title: '来信', theme: '古风' } });
    expect(apply.form).toContain('复刻主题：古风');
    expect(viralSummary({ ...input, report: null }).page).not.toContain('信封掉落');
  });
});
