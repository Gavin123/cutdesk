import type {
  CanonicalTurnRecord,
  CutDeskSseEvent,
  DirectorRichMediaItem,
  DirectorSessionDetail,
} from '@cutdesk/shared';
import { getDirectorToolLabel } from '@cutdesk/shared';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { setApiAccessToken, withMediaAuthToken } from '../src/api/http.js';
import { buildFeedBlocks } from '../src/features/director/director-feed-utils.js';
import {
  renderDirectorMarkdown,
  stripDuplicateMarkdownImages,
} from '../src/features/director/director-markdown.js';
import { applyDirectorSseEventBatch } from '../src/stores/director-sse-handler.js';
import { useDirectorStore } from '../src/stores/director.store.js';

function makeSessionDetail(id = 'dir_01TESTSESSION'): DirectorSessionDetail {
  return {
    scope: 'project',
    id,
    projectId: 'prj_01TESTPROJECT',
    projectTitle: '测试剧目',
    title: '测试会话',
    status: 'idle',
    unlockedToolsets: [],
    activeSkillIds: [],
    activeBatchId: null,
    hasPendingApproval: false,
    turnCount: 0,
    checkpointSummary: null,
    pendingApproval: null,
    transcript: { schemaVersion: 1, turns: [] },
    createdAt: '2026-12-11T00:00:00.000Z',
    updatedAt: '2026-12-11T00:00:00.000Z',
  };
}

describe('AI 总导演 Markdown 安全渲染、图文去重与富媒体实时/持久化回显', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    setApiAccessToken('');
  });

  afterEach(() => {
    setApiAccessToken('');
  });

  it('renderDirectorMarkdown 正确渲染标题、GFM 表格、流式未闭合代码块、prompt 折行、安全防 XSS 与鉴权重写', () => {
    setApiAccessToken('secret_tok_99');

    const md = [
      '# 第一场分镜概览',
      '## 镜头参数表',
      '| 镜号 | 景别 | 时长 |',
      '| :--- | :---: | ---: |',
      '| S01 | **特写** | 3.5s |',
      '',
      '- [x] 主角定妆完成',
      '- [ ] 场景光影复核',
      '  - 霓虹雨夜反光',
      '',
      '> 严禁人物造型漂移',
      '',
      '恶意脚本：<script>alert("xss")</script>',
      '危险链接：[点我](javascript:alert(1)) 与 [安全文档](https://example.com/guide)',
      '危险图片：![bad](data:text/html,<script>alert(1)</script>)',
      '本地回显：![主角定妆](/api/v1/media/med_01HERO/preview)',
      '',
      '```prompt',
      'cinematic medium shot, neon rain street, ultra detailed lighting...',
    ].join('\n');

    const html = renderDirectorMarkdown(md, { resolveMediaUrl: withMediaAuthToken });

    // 标题与 GFM 表格对齐
    expect(html).toContain('<h1 class="cd-md-h cd-md-h1">第一场分镜概览</h1>');
    expect(html).toContain('<h2 class="cd-md-h cd-md-h2">镜头参数表</h2>');
    expect(html).toContain('<div class="cd-md-table-wrap"><table class="cd-md-table">');
    expect(html).toContain('<th style="text-align:center">景别</th>');
    expect(html).toContain('<td style="text-align:right">3.5s</td>');
    expect(html).toContain('<strong>特写</strong>');

    // 任务列表与嵌套列表、引用
    expect(html).toContain('cd-md-task-done');
    expect(html).toContain('<blockquote class="cd-md-quote">');

    // 流式未闭合 prompt 代码块自动闭合 + 强制折行 class
    expect(html).toContain('cd-md-code-block');
    expect(html).toContain('data-copy-code="1"');
    expect(html).toContain('whitespace-pre-wrap break-words');
    expect(html).toContain('cinematic medium shot, neon rain street');
    expect(html).toContain('</code></pre></div>');

    // XSS 防御：脚本标签被转义，javascript:/data: 绝不生成可点击或可执行标签
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
    expect(html).not.toContain('javascript:alert(1)');
    expect(html).not.toContain('data:text/html');
    expect(html).toContain('href="https://example.com/guide"');

    // 本地媒体路径自动附加鉴权 token 与灯箱属性
    expect(html).toContain('src="/api/v1/media/med_01HERO/preview?token=secret_tok_99"');
    expect(html).toContain('data-lightbox-src="/api/v1/media/med_01HERO/preview?token=secret_tok_99"');
  });

  it('stripDuplicateMarkdownImages 精准剥离与 richMedia 重复的图片，且不误伤代码块示例与无关图片', () => {
    const richItems: DirectorRichMediaItem[] = [
      {
        id: 'rm_1',
        kind: 'image',
        url: '/api/v1/media/med_01DUP/preview',
        thumbUrl: '/api/v1/media/med_01DUP/thumb',
        mediaFileId: 'med_01DUP',
        label: '主角定妆卡',
        status: 'completed',
      },
      {
        id: 'rm_2',
        kind: 'image',
        url: 'https://cdn.example.com/scene-01.png',
        label: '雨夜街景',
        status: 'completed',
      },
    ];

    const raw = [
      '已为你生成最新定妆图：',
      '',
      '![主角定妆](/api/v1/media/med_01DUP/original?token=abc)',
      '',
      '![雨夜街景](https://cdn.example.com/scene-01.png?v=1)',
      '',
      '保留另一张参考图：![参考](https://cdn.example.com/other.png)',
      '',
      '```markdown',
      '![示例勿删](/api/v1/media/med_01DUP/preview)',
      '```',
    ].join('\n');

    const stripped = stripDuplicateMarkdownImages(raw, richItems);

    expect(stripped).not.toContain('![主角定妆]');
    expect(stripped).not.toContain('![雨夜街景]');
    expect(stripped).toContain('![参考](https://cdn.example.com/other.png)');
    expect(stripped).toContain('![示例勿删](/api/v1/media/med_01DUP/preview)');
  });

  it('buildFeedBlocks 正确聚合持久化 kind: rich_media 去重，并统一使用 @cutdesk/shared 工具中文名', () => {
    const imgItem: DirectorRichMediaItem = {
      id: 'rm_img_1',
      kind: 'image',
      url: '/api/v1/media/med_01SHOT/preview',
      thumbUrl: '/api/v1/media/med_01SHOT/thumb',
      mediaFileId: 'med_01SHOT',
      label: '第 1 镜首帧',
      entityType: 'shot',
      entityId: 'sht_01SHOT',
      status: 'completed',
    };
    const audioItem: DirectorRichMediaItem = {
      id: 'rm_audio_1',
      kind: 'audio',
      url: '/api/v1/studio/tts/sample-audio?voiceId=v1',
      label: '主角试听配音',
      voiceName: '磁性青年男声',
      durationSec: 6.4,
      status: 'completed',
    };

    const turns: CanonicalTurnRecord[] = [
      {
        turnId: 'turn_a1',
        turnIndex: 0,
        role: 'assistant',
        parts: [
          { kind: 'text', text: '已生成分镜画面与角色试听音轨。' },
          { kind: 'tool_call', toolCallId: 'tc_1', toolName: 'voice_studio_tool', args: {} },
          { kind: 'rich_media', items: [imgItem] },
        ],
        createdAt: '2026-12-11T01:00:00.000Z',
      },
      {
        turnId: 'turn_t1',
        turnIndex: 1,
        role: 'tool_result',
        parts: [
          {
            kind: 'tool_result',
            toolCallId: 'tc_1',
            toolName: 'voice_studio_tool',
            isError: false,
            text: '试听生成成功',
            mediaFileIds: ['med_01SHOT'],
          },
          // 重复 imgItem 应去重，audioItem 应追加
          { kind: 'rich_media', items: [imgItem, audioItem] },
        ],
        createdAt: '2026-12-11T01:00:01.000Z',
      },
    ];

    const blocks = buildFeedBlocks(
      turns,
      () => null,
      () => null,
    );

    expect(blocks).toHaveLength(1);
    const block = blocks[0]!;
    expect(block.tools).toHaveLength(1);
    expect(block.tools[0]!.label).toBe(getDirectorToolLabel('voice_studio_tool'));
    expect(block.tools[0]!.label).toBe('配音工坊（搜音/推荐/试听）');
    expect(block.richMedia).toHaveLength(2);
    expect(block.richMedia.map((i) => i.id)).toEqual(['rm_img_1', 'rm_audio_1']);
  });

  it('buildFeedBlocks 同一回合跨多步工具块与总结气泡按 mediaFileId 去重，并美化审批指令与保留批次派发回执', () => {
    const richFinal: DirectorRichMediaItem = {
      id: 'rm_concept_1',
      kind: 'image',
      url: '/api/v1/media/med_01CONCEPT/preview',
      thumbUrl: '/api/v1/media/med_01CONCEPT/thumb',
      mediaFileId: 'med_01CONCEPT',
      label: '暴雨夜持剑概念图 #1',
      model: 'grok-imagine-image-2.0',
      prompt: '雨夜青石广场剑客',
      status: 'completed',
    };
    const turns: CanonicalTurnRecord[] = [
      {
        turnId: 't_u1',
        turnIndex: 0,
        role: 'user',
        parts: [{ kind: 'text', text: '出概念图' }],
        createdAt: '2026-12-16T01:00:00.000Z',
      },
      {
        turnId: 't_a1',
        turnIndex: 1,
        role: 'assistant',
        parts: [
          { kind: 'text', text: '先为你出图。' },
          { kind: 'tool_call', toolCallId: 'tc_img', toolName: 'generate_image_preview', args: {} },
        ],
        createdAt: '2026-12-16T01:00:01.000Z',
      },
      {
        turnId: 't_tr1',
        turnIndex: 2,
        role: 'tool_result',
        parts: [
          {
            kind: 'tool_result',
            toolCallId: 'tc_img',
            toolName: 'generate_image_preview',
            isError: false,
            text: '已生成概念图',
            mediaFileIds: ['med_01CONCEPT'],
          },
        ],
        createdAt: '2026-12-16T01:00:02.000Z',
      },
      {
        turnId: 't_a2',
        turnIndex: 3,
        role: 'assistant',
        parts: [
          { kind: 'text', text: '概念图已就绪。' },
          { kind: 'rich_media', items: [richFinal] },
        ],
        createdAt: '2026-12-16T01:00:03.000Z',
      },
      {
        turnId: 't_u2',
        turnIndex: 4,
        role: 'user',
        parts: [
          {
            kind: 'text',
            text: '用户已批准「四镜批量首帧」，请立刻调用 dispatch_batch_generation 派发任务。参数：kind=image，shotIds=[sht_1, sht_2]，approvalToken=apr_deadbeef1234',
          },
        ],
        createdAt: '2026-12-16T01:00:04.000Z',
      },
      {
        turnId: 't_a3',
        turnIndex: 5,
        role: 'assistant',
        parts: [{ kind: 'tool_call', toolCallId: 'tc_batch', toolName: 'dispatch_batch_generation', args: {} }],
        createdAt: '2026-12-16T01:00:05.000Z',
      },
      {
        turnId: 't_tr2',
        turnIndex: 6,
        role: 'tool_result',
        parts: [
          {
            kind: 'tool_result',
            toolCallId: 'tc_batch',
            toolName: 'dispatch_batch_generation',
            isError: false,
            text: '已派发批量 IMAGE 任务批次 bat_01X（共 2 镜），已挂载 JobBatchBarrier，整批完片后将自动唤醒审片。',
            mediaFileIds: [],
          },
        ],
        createdAt: '2026-12-16T01:00:06.000Z',
      },
    ];

    const blocks = buildFeedBlocks(turns, () => null, () => null);
    const totalRichForConcept = blocks.flatMap((b) => b.richMedia).filter((m) => m.mediaFileId === 'med_01CONCEPT');
    expect(totalRichForConcept).toHaveLength(1);
    expect(totalRichForConcept[0]!.id).toBe('rm_concept_1');
    expect(blocks[1]!.richMedia).toHaveLength(0);
    expect(blocks[2]!.richMedia).toHaveLength(1);

    const approvalUserBlock = blocks[3]!;
    expect(approvalUserBlock.texts[0]).toContain('已批准「四镜批量首帧」（共 2 项）');
    expect(approvalUserBlock.texts[0]).not.toContain('apr_deadbeef1234');

    const dispatchAssistantBlock = blocks[4]!;
    expect(dispatchAssistantBlock.texts[0]).toContain('已派发批量 IMAGE 任务批次 bat_01X');
  });

  it('director-sse-handler 与 director.store 正确处理 director.rich_media 实时推送、去重与 turn_start 清空', () => {
    const activeSession = ref<DirectorSessionDetail | null>(makeSessionDetail('dir_01SSE'));
    const status = ref<'idle' | 'running' | 'awaiting_approval' | 'watching_batch'>('idle');
    const streamingText = ref('');
    const streamingThinking = ref('');
    const liveRichMedia = ref<DirectorRichMediaItem[]>([]);
    const lastError = ref<string | null>(null);
    const turnStartedAtMs = ref<number | null>(null);
    const activeTools = ref([]);
    const pendingApproval = ref(null);
    const pendingDiffs = ref([]);

    const ctx = {
      currentProjectId: 'prj_01TESTPROJECT',
      activeSession,
      status,
      streamingText,
      streamingThinking,
      liveRichMedia,
      lastError,
      turnStartedAtMs,
      activeTools,
      pendingApproval,
      pendingDiffs,
      onStreamActivity: vi.fn(),
      onArmWatchdog: vi.fn(),
      onClearStreaming: vi.fn(),
      onReconnectedWhileRunning: vi.fn(),
      onChoreography: vi.fn(),
    };

    const processingVideo: DirectorRichMediaItem = {
      id: 'rm_vid_1',
      kind: 'video',
      url: '/api/v1/media/med_01VID/original',
      label: '雨夜追逐镜头',
      status: 'processing',
    };
    const completedVideo: DirectorRichMediaItem = {
      ...processingVideo,
      thumbUrl: '/api/v1/media/med_01VID/thumb',
      durationSec: 5,
      status: 'completed',
    };

    const events: CutDeskSseEvent[] = [
      {
        id: 'evt_1',
        timestamp: '2026-12-11T01:00:00.000Z',
        payload: { type: 'director.turn_start', sessionId: 'dir_01SSE', turnId: 'turn_1' },
      },
      {
        id: 'evt_2',
        timestamp: '2026-12-11T01:00:01.000Z',
        payload: {
          type: 'director.rich_media',
          sessionId: 'dir_01SSE',
          turnId: 'turn_1',
          items: [processingVideo],
        },
      },
      {
        id: 'evt_3',
        timestamp: '2026-12-11T01:00:02.000Z',
        payload: {
          type: 'director.rich_media',
          sessionId: 'dir_01SSE',
          turnId: 'turn_1',
          items: [completedVideo],
        },
      },
      // 其他会话的事件应被忽略
      {
        id: 'evt_4',
        timestamp: '2026-12-11T01:00:03.000Z',
        payload: {
          type: 'director.rich_media',
          sessionId: 'dir_01OTHER',
          turnId: 'turn_x',
          items: [{ id: 'rm_other', kind: 'image', url: '/api/v1/media/med_01X/preview', label: '其他', status: 'completed' }],
        },
      },
    ];

    applyDirectorSseEventBatch(events, ctx);
    expect(liveRichMedia.value).toHaveLength(1);
    expect(liveRichMedia.value[0]!.status).toBe('completed');
    expect(liveRichMedia.value[0]!.durationSec).toBe(5);

    // 同一运行态内多跳工具循环（running -> turn_start）必须保留第 1 跳已生成的富媒体不闪烁消失
    applyDirectorSseEventBatch(
      [
        {
          id: 'evt_5a',
          timestamp: '2026-12-11T01:00:03.500Z',
          payload: { type: 'director.turn_start', sessionId: 'dir_01SSE', turnId: 'turn_1' },
        },
      ],
      ctx,
    );
    expect(liveRichMedia.value).toHaveLength(1);

    // 上一轮结束归位 idle 后，新一轮 turn_start 自动清空上一轮实时富媒体缓冲
    status.value = 'idle';
    applyDirectorSseEventBatch(
      [
        {
          id: 'evt_5',
          timestamp: '2026-12-11T01:00:04.000Z',
          payload: { type: 'director.turn_start', sessionId: 'dir_01SSE', turnId: 'turn_2' },
        },
      ],
      ctx,
    );
    expect(liveRichMedia.value).toHaveLength(0);

    // 验证 useDirectorStore 对外暴露 liveRichMedia 并可经 applySseEventsBatch 实时写入
    const store = useDirectorStore();
    store.activeSession = makeSessionDetail('dir_01STORE');
    store.applySseEventsBatch([
      {
        id: 'evt_6',
        timestamp: '2026-12-11T01:00:05.000Z',
        payload: {
          type: 'director.rich_media',
          sessionId: 'dir_01STORE',
          turnId: 'turn_3',
          items: [completedVideo],
        },
      },
    ]);
    expect(store.liveRichMedia).toHaveLength(1);
    expect(store.liveRichMedia[0]!.id).toBe('rm_vid_1');
  });
});
