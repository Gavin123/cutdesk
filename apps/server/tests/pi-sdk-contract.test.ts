import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SkillOverlayLoader } from '@cutdesk/skills';
import { describe, expect, it } from 'vitest';
import { buildCompactionSummary } from '../src/agent/context-compactor.js';
import {
  BUILTIN_CODING_TOOLS,
  createCutDeskAgentSession,
  createFauxPiRuntime,
  extractSystemPromptText,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  normalizeLooseToolArgs,
  type DirectorCompactionHookInput,
  type DirectorRuntimeHandle,
  type EngineTool,
} from '../src/agent/pi-adapter/index.js';
import {
  ApprovalTokenStore,
  createBeforeToolSafetyGate,
} from '../src/agent/safety-gate.js';
import { PiTaskRunner } from '../src/agent/task-runner.js';
import { runFullScriptDiagnosis } from '../src/agent/writer-long-text.js';

const TEST_CWD = os.tmpdir();
const TEST_AGENT_DIR = path.join(os.tmpdir(), 'cutdesk-test-pi-agent-contract');

function toFauxHandle(faux: ReturnType<typeof createFauxPiRuntime>): DirectorRuntimeHandle {
  return {
    model: faux.model,
    streamFn: faux.streamFn as unknown as DirectorRuntimeHandle['streamFn'],
    supportsVision: true,
    isMock: true,
  };
}

const MOCK_IMAGE_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

describe('Pi 1.10.0 AgentSession 单点防腐层升级契约冒烟套件（pi-sdk-contract，零网络 < 500ms）', () => {
  it('契约 1 & 2：B 类无令牌被 beforeToolCall 拦截；同轮并发调 read + propose_production_plan 时 finishTurn 强制终止', async () => {
    const faux = createFauxPiRuntime();
    const approvalStore = new ApprovalTokenStore();
    const sessionId = 'dir_01CONTRACT1';

    let billableExecuted = false;
    const tools: EngineTool[] = [
      {
        name: 'read_shot_detail',
        label: '读取镜头',
        description: '读取分镜详情',
        parameters: { type: 'object', properties: { shotId: { type: 'string' } }, required: ['shotId'] },
        safetyClass: 'read_only',
        executionMode: 'parallel',
        async execute() {
          return { content: [{ type: 'text', text: '镜头 #1 当前时长 8s' }] };
        },
      },
      {
        name: 'batch_generate_video',
        label: '批量生视频',
        description: 'B 类扣费生成',
        parameters: { type: 'object', properties: { approvalToken: { type: 'string' } } },
        safetyClass: 'billable_confirm',
        executionMode: 'sequential',
        async execute() {
          billableExecuted = true;
          return { content: [{ type: 'text', text: '已提交' }] };
        },
      },
      {
        name: 'propose_production_plan',
        label: '提交待审批计划卡',
        description: '输出费用与一致性审批卡并挂起会话',
        parameters: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
        safetyClass: 'read_only',
        executionMode: 'sequential',
        async execute() {
          return {
            content: [{ type: 'text', text: '已向导演展示待审批计划卡' }],
            suspendSession: true,
          };
        },
      },
    ];

    faux.setSteps([
      // 第 1 跳：模型试图绕过审批直接调 B 类扣费工具 -> 必须被 beforeToolCall 拦截
      fauxAssistantMessage([fauxToolCall('batch_generate_video', {})], { stopReason: 'toolUse' }),
      // 第 2 跳：模型在同一轮并发调用 read_shot_detail + propose_production_plan -> finishTurn 必须立刻终止
      fauxAssistantMessage(
        [
          fauxToolCall('read_shot_detail', { shotId: 'sht_01' }),
          fauxToolCall('propose_production_plan', { summary: '预计消耗 $1.20' }),
        ],
        { stopReason: 'toolUse' },
      ),
      // 若 finishTurn 失效才会执行到第 3 跳，下方断言 callCount === 2 钉死零漏拦
      fauxAssistantMessage('不应执行到此轮'),
    ]);

    const session = await createCutDeskAgentSession({
      sessionId,
      cwd: TEST_CWD,
      agentDir: TEST_AGENT_DIR,
      inMemory: true,
      systemPrompt: '你是 CutDesk 总导演。',
      runtime: toFauxHandle(faux),
      tools,
      beforeToolGate: createBeforeToolSafetyGate(sessionId, approvalStore),
    });

    // 双保险校验：内置 coding 工具彻底绝迹且无法再激活
    for (const builtin of BUILTIN_CODING_TOOLS) {
      expect(session.getActiveToolNames()).not.toContain(builtin);
    }
    expect(session.activateTools(['bash', 'read', 'write', 'edit'])).toEqual([]);

    const res = await session.prompt('帮我把第一集视频全生成出来');
    expect(billableExecuted).toBe(false);
    expect(res.suspended).toBe(true);
    expect(faux.getCallCount()).toBe(2);
  });

  it('契约 3：activate_skill 经 prepareNextTurnWithContext 双写同步，本 Run 下一跳与后续新 prompt() 均可调用新工具', async () => {
    const faux = createFauxPiRuntime();
    let unlockedToolCalledTimes = 0;

    const canvasMutateTool: EngineTool = {
      name: 'mutate_canvas_board',
      label: '编排无限画布',
      description: '动态解锁的画布工具',
      parameters: { type: 'object', properties: { layout: { type: 'string' } } },
      safetyClass: 'reversible_mutation',
      executionMode: 'sequential',
      async execute() {
        unlockedToolCalledTimes += 1;
        return { content: [{ type: 'text', text: '画布节点已自动排版' }] };
      },
    };

    const activateSkillTool: EngineTool = {
      name: 'activate_skill',
      label: '激活专项技能',
      description: '单调追加解锁专项工具域',
      parameters: { type: 'object', properties: { skillId: { type: 'string' } }, required: ['skillId'] },
      safetyClass: 'read_only',
      executionMode: 'sequential',
      async execute() {
        return {
          content: [{ type: 'text', text: '已加载 canvas-and-story-graph 技能规范' }],
          unlockedTools: [canvasMutateTool],
        };
      },
    };

    faux.setSteps([
      // 本 Run 第 1 跳激活技能
      fauxAssistantMessage([fauxToolCall('activate_skill', { skillId: 'canvas-and-story-graph' })], {
        stopReason: 'toolUse',
      }),
      // 本 Run 第 2 跳直接调用刚解锁的 mutate_canvas_board（验证 declareToolChanges 尾部声明）
      fauxAssistantMessage([fauxToolCall('mutate_canvas_board', { layout: 'dagre' })], {
        stopReason: 'toolUse',
      }),
      fauxAssistantMessage('首轮排版已完成'),
      // 下一轮新 prompt() 仍可直接调用已双写到 agent.state.tools 的 mutate_canvas_board
      fauxAssistantMessage([fauxToolCall('mutate_canvas_board', { layout: 'grid' })], {
        stopReason: 'toolUse',
      }),
      fauxAssistantMessage('二次网格排版已完成'),
    ]);

    const session = await createCutDeskAgentSession({
      sessionId: 'dir_01UNLOCK1',
      cwd: TEST_CWD,
      agentDir: TEST_AGENT_DIR,
      inMemory: true,
      systemPrompt: '你是 CutDesk 总导演。',
      runtime: toFauxHandle(faux),
      tools: [activateSkillTool],
    });

    const run1 = await session.prompt('切到无限画布并帮我自动排版');
    expect(run1.unlockedToolNames).toEqual(['mutate_canvas_board']);
    expect(session.getActiveToolNames()).toContain('mutate_canvas_board');

    // 验证第 2 跳请求中前置 system 消息未被篡改，且尾部追加了 toolsAdded 声明帧
    const secondCallMsgs = faux.recordedContexts[1]?.messages ?? [];
    const addedFrame = secondCallMsgs.find(
      (m) => m.role === 'system' && Array.isArray(m.toolsAdded) && m.toolsAdded.some((t) => t.name === 'mutate_canvas_board'),
    );
    expect(addedFrame).toBeDefined();

    const run2 = await session.prompt('改成网格排版');
    expect(run2.finalText).toBe('二次网格排版已完成');
    expect(unlockedToolCalledTimes).toBe(2);
  });

  it('契约 4：多模态看图工具前 3 轮保留原图字节，第 4 轮 convertToLlm 自动老化为固化 compactSummary，持久化信封零丢失', async () => {
    const faux = createFauxPiRuntime();
    const summaryText = '[已老化视觉审片摘要] 镜头#4 首帧得分 72/warn：角色服装偏暗';

    const inspectTool: EngineTool = {
      name: 'inspect_visual_continuity',
      label: '锚点对照审片',
      description: '返回定妆对照图供多模态直看',
      parameters: { type: 'object', properties: { shotId: { type: 'string' } } },
      safetyClass: 'read_only',
      executionMode: 'parallel',
      async execute() {
        return {
          content: [
            { type: 'text', text: '镜头 #4 与主定妆卡对照图如下' },
            { type: 'image', data: MOCK_IMAGE_B64, mimeType: 'image/png' },
          ],
          details: { mediaFileIds: ['med_01CONTRAST'] },
          compactSummary: summaryText,
        };
      },
    };

    faux.setSteps([
      // Turn 1: 调用视觉审片工具（返回图片）
      fauxAssistantMessage([fauxToolCall('inspect_visual_continuity', { shotId: 'sht_04' })], {
        stopReason: 'toolUse',
      }),
      fauxAssistantMessage('我看完图了，服装偏暗'),
      // Turn 2, 3, 4, 5 普通追问
      fauxAssistantMessage('第2轮回复'),
      fauxAssistantMessage('第3轮回复'),
      fauxAssistantMessage('第4轮回复'),
      fauxAssistantMessage('第5轮回复'),
    ]);

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-jsonl-vision-'));
    try {
      const session = await createCutDeskAgentSession({
        sessionId: 'dir_01VISION1',
        cwd: TEST_CWD,
        agentDir: TEST_AGENT_DIR,
        sessionDir: tempDir,
        systemPrompt: '你是 CutDesk 总导演。',
        runtime: toFauxHandle(faux),
        tools: [inspectTool],
        imageTtlTurns: 3,
      });

      await session.prompt('帮我看看第 4 镜穿帮没'); // Turn 1 (age 0)
      await session.prompt('背景光线怎么样？'); // Turn 2 (age 1)
      await session.prompt('眼神方向对吗？'); // Turn 3 (age 2)
      await session.prompt('服装扣子呢？'); // Turn 4 (age 3 -> 仍在 TTL <= 3 保留原图)
      await session.prompt('那开始下一镜吧'); // Turn 5 (age 4 -> 跨越第 4 轮边界，降级为固化摘要)

      // 校验磁盘 JSONL 0 字节 base64 泄漏
      const jsonlFile = session.getSessionFile()!;
      expect(fs.existsSync(jsonlFile)).toBe(true);
      const rawJsonl = fs.readFileSync(jsonlFile, 'utf8');
      expect(rawJsonl).not.toContain(MOCK_IMAGE_B64);

      // Turn 4 请求中仍应保留 ImageContent
      const turn4Ctx = faux.recordedContexts[4]!;
      const toolMsgAtTurn4 = turn4Ctx.messages.find((m) => m.role === 'toolResult');
      expect(toolMsgAtTurn4?.role === 'toolResult' && toolMsgAtTurn4.content.some((b) => b.type === 'image')).toBe(true);

      // Turn 5 请求中应已老化为固化 compactSummary，不再携带图片字节
      const turn5Ctx = faux.recordedContexts[5]!;
      const toolMsgAtTurn5 = turn5Ctx.messages.find((m) => m.role === 'toolResult');
      expect(toolMsgAtTurn5?.role === 'toolResult' && toolMsgAtTurn5.content.some((b) => b.type === 'image')).toBe(false);
      expect(
        toolMsgAtTurn5?.role === 'toolResult' &&
          toolMsgAtTurn5.content[0]?.type === 'text' &&
          toolMsgAtTurn5.content[0].text,
      ).toBe(summaryText);

      // 导出的版本化 CanonicalTranscriptEnvelope 中依然完整保留 mediaFileIds 与 compactSummary
      const canonical = session.exportCanonicalTranscript();
      expect(canonical.schemaVersion).toBe(1);
      const serializedToolTurn = canonical.turns.find((t) => t.role === 'tool_result');
      expect(serializedToolTurn?.parts[0]?.kind === 'tool_result' && serializedToolTurn.parts[0].mediaFileIds).toEqual([
        'med_01CONTRAST',
      ]);
      session.dispose();
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('契约 5：高缓存命中（input 极小但 cacheRead 占 68%）准确触发 65% 水位断点压缩并双写 state.messages', async () => {
    const faux = createFauxPiRuntime({ contextWindow: 100_000 });
    let compactTriggeredTokens = 0;

    const noopTool: EngineTool = {
      name: 'noop_check',
      label: '状态检查',
      description: '触发多跳检查水位压缩',
      parameters: { type: 'object', properties: {} },
      safetyClass: 'read_only',
      executionMode: 'parallel',
      async execute() {
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    };

    faux.setSteps([
      // 模拟单轮多跳长工具链（第 1 跳 + 第 2 跳），验证单轮压缩真正裁掉早期工具跳并保留最后完整工具对
      () => fauxAssistantMessage([fauxToolCall('noop_check', {})], { stopReason: 'toolUse' }),
      () => fauxAssistantMessage([fauxToolCall('noop_check', {})], { stopReason: 'toolUse' }),
      fauxAssistantMessage('压缩后的精简回复'),
    ]);

    const emittedEvents: string[] = [];
    // 构造一个 275,000 字符的超大初始系统消息，让 faux 真实算出 > 65,000 tokens（cacheWrite/cacheRead >= 65% of 100k）
    const bigSystemPrompt = `系统规则基准：${'A'.repeat(275_000)}`;
    const session = await createCutDeskAgentSession({
      sessionId: 'dir_01COMPACT1',
      cwd: TEST_CWD,
      agentDir: TEST_AGENT_DIR,
      inMemory: true,
      systemPrompt: bigSystemPrompt,
      runtime: toFauxHandle(faux),
      tools: [noopTool],
      onDirectorEvent: (evt) => emittedEvents.push(evt.type),
      onCompactContext: async ({ effectivePromptTokens }) => {
        compactTriggeredTokens = effectivePromptTokens;
        return {
          summary: '[Checkpoint] 已确定仙侠冷调光影与 6 镜结构。',
          workspaceBaselineXml: '<workspace_baseline seq="2">ok</workspace_baseline>',
        };
      },
    });

    const res = await session.prompt('检查一下全集一致性');
    expect(compactTriggeredTokens).toBeGreaterThanOrEqual(65_000);
    expect(res.compactedCount).toBeGreaterThanOrEqual(1);
    expect(res.finalText).toBe('压缩后的精简回复');
    expect(emittedEvents).toContain('director.turn_end');

    // 验证单轮多跳压缩后尾部历史仅保留最后完整工具对，且导出的信封含 Checkpoint 无孤儿 toolResult
    const exported = session.exportCanonicalTranscript();
    const hasCheckpoint = exported.turns.some((t) =>
      t.parts.some((p) => p.kind === 'text' && p.text.includes('[Checkpoint]')),
    );
    expect(hasCheckpoint).toBe(true);
    const toolResultCount = exported.turns.filter((t) => t.role === 'tool_result').length;
    expect(toolResultCount).toBe(1);

    // 验证单轮第 1 跳超大 user 输入触发压缩时：原始超大 user 已被裁掉，仅剩 checkpointUser -> assistant -> toolResult -> assistant
    const fauxSingleHop = createFauxPiRuntime({ contextWindow: 100_000 });
    fauxSingleHop.setSteps([
      () => fauxAssistantMessage([fauxToolCall('noop_check', {})], { stopReason: 'toolUse' }),
      fauxAssistantMessage('首跳压缩完成'),
    ]);
    const singleHopSession = await createCutDeskAgentSession({
      sessionId: 'dir_01COMPACT2',
      cwd: TEST_CWD,
      agentDir: TEST_AGENT_DIR,
      inMemory: true,
      systemPrompt: '精简系统提示词',
      runtime: toFauxHandle(fauxSingleHop),
      tools: [noopTool],
      onCompactContext: async () => ({
        summary: '[Checkpoint-SingleHop] 剧本文本已浓缩',
        workspaceBaselineXml: '<workspace_baseline seq="1">ok</workspace_baseline>',
      }),
    });
    const hugeUserScript = `超长剧本正文：${'剧'.repeat(275_000)}`;
    const singleHopRes = await singleHopSession.prompt(hugeUserScript);
    expect(singleHopRes.compactedCount).toBe(1);
    const singleHopExport = singleHopSession.exportCanonicalTranscript();
    expect(singleHopExport.turns.map((t) => t.role)).toEqual([
      'checkpoint',
      'assistant',
      'tool_result',
      'assistant',
    ]);
    expect(
      singleHopExport.turns.some((t) => t.parts.some((p) => p.kind === 'text' && p.text.includes('超长剧本正文'))),
    ).toBe(false);
  });

  it('契约 6 & 7 & 8：steer() 实时插话、版本化 CanonicalTranscriptEnvelope 水合无损续聊与 PiTaskRunner 无头技能执行', async () => {
    const faux1 = createFauxPiRuntime();
    let steerInjected = false;

    const slowTool: EngineTool = {
      name: 'slow_analyze',
      label: '慢速分析',
      description: '模拟运行中收到用户插话',
      parameters: { type: 'object', properties: {} },
      safetyClass: 'read_only',
      executionMode: 'sequential',
      async execute() {
        return { content: [{ type: 'text', text: '分析完成' }] };
      },
    };

    const session1 = await createCutDeskAgentSession({
      sessionId: 'dir_01STEER1',
      cwd: TEST_CWD,
      agentDir: TEST_AGENT_DIR,
      inMemory: true,
      systemPrompt: '你是 CutDesk 总导演。',
      runtime: toFauxHandle(faux1),
      tools: [slowTool],
    });

    faux1.setSteps([
      () => {
        // 模拟模型刚发起工具调用、当前 Run 运行中用户插话转向
        if (!steerInjected) {
          steerInjected = true;
          void session1.steer('改一下，不用改第 2 镜，只改第 4 镜');
        }
        return fauxAssistantMessage([fauxToolCall('slow_analyze', {})], { stopReason: 'toolUse' });
      },
      fauxAssistantMessage('收到插话，已只针对第 4 镜调整'),
    ]);

    const steerRes = await session1.prompt('把前五镜都分析一下');
    expect(steerRes.finalText).toBe('收到插话，已只针对第 4 镜调整');

    // 导出版本化 CanonicalTranscriptEnvelope（零 Pi system 帧）并经新会话水合续聊
    const persisted = session1.exportCanonicalTranscript();
    expect(persisted.schemaVersion).toBe(1);
    expect(persisted.turns.every((t) => (t.role as string) !== 'system')).toBe(true);

    const faux2 = createFauxPiRuntime();
    faux2.setSteps([fauxAssistantMessage('重启水合后已无缝承接第 4 镜修改上下文')]);

    const hydratedSession = await createCutDeskAgentSession({
      sessionId: 'dir_01STEER1',
      cwd: TEST_CWD,
      agentDir: TEST_AGENT_DIR,
      inMemory: true,
      systemPrompt: '你是升级后的新版 CutDesk 总导演。',
      runtime: toFauxHandle(faux2),
      tools: [slowTool],
      initialTranscript: persisted,
    });

    const resumed = await hydratedSession.prompt('继续刚才的第 4 镜');
    expect(resumed.finalText).toBe('重启水合后已无缝承接第 4 镜修改上下文');
    expect(faux2.recordedContexts[0]?.messages.length).toBeGreaterThan(3);

    // 验证态 B 无头隔离子实例 PiTaskRunner 加载 @cutdesk/skills 与模型方言切片
    const fauxSub = createFauxPiRuntime();
    fauxSub.setSteps([fauxAssistantMessage('已按 Seedance 2.5 方言完成 4 个镜头的提示词精修。')]);

    const runner = new PiTaskRunner(new SkillOverlayLoader());
    const digest = await runner.runSkillTask({
      taskRunId: 'run_01',
      skillId: 'video-prompt-dialect',
      activeVideoModelFamily: 'seedance-2.5',
      userInstruction: '精修第 1 集分镜提示词',
      model: fauxSub.model,
      streamFn: fauxSub.streamFn,
      tools: [],
    });

    expect(digest.status).toBe('succeeded');
    expect(digest.skillId).toBe('video-prompt-dialect');
    expect(digest.summary).toContain('Seedance 2.5');
    // 验证 SystemPrompt 中精准注入了 seedance.md 而未混入 wan.md
    const sysText = extractSystemPromptText(fauxSub.recordedContexts[0]);
    expect(sysText).toContain('references/seedance.md');
    expect(sysText).not.toContain('references/wan.md');
  });

  it('契约 9：followUp（带附件）与 steer（无附件）交错投递严格按内容绑定，零张冠李戴且中止清队列', async () => {
    const faux = createFauxPiRuntime();
    let queuedDone = false;

    const waitTool: EngineTool = {
      name: 'hold_turn',
      label: '保持回合',
      description: '在工具执行期并发入队 followUp 与 steer',
      parameters: { type: 'object', properties: {} },
      safetyClass: 'read_only',
      executionMode: 'sequential',
      async execute() {
        await new Promise((r) => setTimeout(r, 15));
        return { content: [{ type: 'text', text: 'hold_done' }] };
      },
    };

    faux.setSteps([
      () => fauxAssistantMessage([fauxToolCall('hold_turn', {})], { stopReason: 'toolUse' }),
      fauxAssistantMessage('收到优先插话 A'),
      fauxAssistantMessage('收到后续附件 B'),
    ]);

    const sessionRef = await createCutDeskAgentSession({
      sessionId: 'dir_01QUEUE_MIX',
      cwd: TEST_CWD,
      agentDir: TEST_AGENT_DIR,
      inMemory: true,
      systemPrompt: '你是总导演',
      runtime: toFauxHandle(faux),
      tools: [waitTool],
      onDirectorEvent: (evt) => {
        if (evt.type === 'director.tool_start' && !queuedDone) {
          queuedDone = true;
          // 先排队带附件 B 的 followUp，再发送无附件 A 的 steer（Pi 会优先投递 steer）
          void sessionRef.followUp('后续消息 B（带图）', {
            images: [{ type: 'image', data: 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=', mimeType: 'image/png' }],
            attachments: [{ id: 'att_b', mediaFileId: 'med_b', url: '/m/med_b', label: 'ref-b.png', source: 'upload' }],
          });
          void sessionRef.steer('紧急插话 A（无图）');
        }
      },
    });

    await sessionRef.prompt('先执行工具');
    const transcript = sessionRef.exportCanonicalTranscript();
    const userTurns = transcript.turns.filter((t) => t.role === 'user');
    const turnA = userTurns.find((t) => t.parts.some((p) => p.kind === 'text' && p.text.includes('紧急插话 A')));
    const turnB = userTurns.find((t) => t.parts.some((p) => p.kind === 'text' && p.text.includes('后续消息 B')));

    expect(turnA).toBeDefined();
    expect(turnB).toBeDefined();
    // 关键断言：优先投递的 steer(A) 绝不能错拿 followUp(B) 的附件
    expect(turnA!.parts.some((p) => p.kind === 'attachments')).toBe(false);
    expect(turnB!.parts.some((p) => p.kind === 'attachments' && p.items[0]?.id === 'att_b')).toBe(true);
    sessionRef.dispose();
  });

  it('契约 10：二次增量滚动压缩透传 previousSummary 与全量实体 ID（含超长工具尾部 ID），早期铁律与雷区零丢失', async () => {
    const faux = createFauxPiRuntime({ contextWindow: 100_000 });
    const hookInputs: DirectorCompactionHookInput[] = [];

    const bigReadTool: EngineTool = {
      name: 'read_shot_detail',
      label: '读取分镜详情',
      description: '返回超长分镜描述（尾部带关键实体 ID）',
      parameters: { type: 'object', properties: { shotId: { type: 'string' } } },
      safetyClass: 'read_only',
      executionMode: 'parallel',
      async execute(_id, args) {
        const shotId = String(args['shotId'] ?? 'sht_01FIRST');
        return {
          content: [{ type: 'text', text: `${'描述填充'.repeat(400)} 尾部关键实体=${shotId} 关联角色=ast_01HERO_TAIL` }],
        };
      },
    };

    faux.setSteps([
      fauxAssistantMessage([fauxToolCall('read_shot_detail', { shotId: 'sht_01TAIL_ENTITY' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('第 1 阶段已锁定冷调雨夜光影，避开霓虹杂色'),
      fauxAssistantMessage('第 2 阶段推进第 2 场分镜拆解完成'),
    ]);

    const session = await createCutDeskAgentSession({
      sessionId: 'dir_01ROLLING_COMPACT',
      cwd: TEST_CWD,
      agentDir: TEST_AGENT_DIR,
      inMemory: true,
      systemPrompt: '你是 CutDesk 总导演。',
      runtime: toFauxHandle(faux),
      tools: [bigReadTool],
      onCompactContext: async (input) => {
        hookInputs.push(input);
        const summary = await buildCompactionSummary({
          olderPlain: input.olderPlain,
          previousSummary: input.previousSummary,
          allEntityIds: input.allEntityIds,
          effectivePromptTokens: input.effectivePromptTokens,
          contextWindow: input.contextWindow,
          extractedRules: [],
        });
        return {
          summary,
          workspaceBaselineXml: '<workspace_baseline seq="1">项目基线</workspace_baseline>',
        };
      },
    });

    await session.prompt('固定画风为冷调写实雨夜，禁止出现现代霓虹字牌，先看 sht_01TAIL_ENTITY');
    const firstCompact = await session.compact();
    expect(firstCompact.summary).toContain('sht_01TAIL_ENTITY');
    expect(firstCompact.summary).toContain('ast_01HERO_TAIL');
    expect(firstCompact.summary).toContain('禁止出现现代霓虹字牌');

    await session.prompt('接下来推进第二场古寺对峙镜头 sht_02SECOND');
    const secondCompact = await session.compact();

    expect(hookInputs.length).toBeGreaterThanOrEqual(2);
    expect(hookInputs[1]!.previousSummary).toContain('禁止出现现代霓虹字牌');
    expect(secondCompact.summary).toContain('sht_01TAIL_ENTITY');
    expect(secondCompact.summary).toContain('ast_01HERO_TAIL');
    expect(secondCompact.summary).toContain('禁止出现现代霓虹字牌');
    expect(secondCompact.summary).toContain('sht_02SECOND');
    session.dispose();
  });

  it('契约 11：Pi 原生 Auto Retry 闭环（429 静默重试 0 误报 + 402 额度不足 0 重试 + 退避中途 abort 秒断零 error）', async () => {
    const faux429 = createFauxPiRuntime();
    faux429.setSteps([
      fauxAssistantMessage([], {
        stopReason: 'error',
        errorMessage: '上游模型请求失败（HTTP 429）：请求触发限流或上游繁忙，请稍后重试 (rate_limit)',
      }),
      fauxAssistantMessage([fauxText('限流重试后成功回复')], { stopReason: 'stop' }),
    ]);
    const events429: string[] = [];
    const session429 = await createCutDeskAgentSession({
      sessionId: 'dir_01RETRY_429',
      cwd: TEST_CWD,
      agentDir: TEST_AGENT_DIR,
      inMemory: true,
      systemPrompt: '你是总导演。',
      runtime: toFauxHandle(faux429),
      tools: [],
      retry: { enabled: true, maxRetries: 2, baseDelayMs: 10, maxDelayMs: 50 },
      onDirectorEvent: (ev) => events429.push(ev.type),
    });
    const res429 = await session429.prompt('测试 429 自动重试');
    expect(res429.finalText).toBe('限流重试后成功回复');
    expect(faux429.getCallCount()).toBe(2);
    expect(events429).not.toContain('director.error');
    const transcript429 = session429.exportCanonicalTranscript();
    expect(transcript429.turns.map((t) => t.role)).toEqual(['user', 'assistant']);
    session429.dispose();

    const faux402 = createFauxPiRuntime();
    faux402.setSteps([
      fauxAssistantMessage([], {
        stopReason: 'error',
        errorMessage: '上游模型请求失败（HTTP 402）：账户余额或配额不足，请检查渠道额度 (insufficient_quota)',
      }),
      fauxAssistantMessage('不应触发重试'),
    ]);
    const events402: string[] = [];
    const session402 = await createCutDeskAgentSession({
      sessionId: 'dir_01RETRY_402',
      cwd: TEST_CWD,
      agentDir: TEST_AGENT_DIR,
      inMemory: true,
      systemPrompt: '你是总导演。',
      runtime: toFauxHandle(faux402),
      tools: [],
      retry: { enabled: true, maxRetries: 2, baseDelayMs: 10, maxDelayMs: 50 },
      onDirectorEvent: (ev) => events402.push(ev.type),
    });
    await session402.prompt('测试额度不足绝不重试');
    expect(faux402.getCallCount()).toBe(1);
    expect(events402).toContain('director.error');
    session402.dispose();

    const fauxAbort = createFauxPiRuntime();
    fauxAbort.setSteps([
      fauxAssistantMessage([], {
        stopReason: 'error',
        errorMessage: '上游模型请求失败（HTTP 503）：上游模型服务暂时不可用，请稍后重试 (upstream_error)',
      }),
      fauxAssistantMessage('不应执行'),
    ]);
    const eventsAbort: string[] = [];
    const sessionAbort = await createCutDeskAgentSession({
      sessionId: 'dir_01RETRY_ABORT',
      cwd: TEST_CWD,
      agentDir: TEST_AGENT_DIR,
      inMemory: true,
      systemPrompt: '你是总导演。',
      runtime: toFauxHandle(fauxAbort),
      tools: [],
      retry: { enabled: true, maxRetries: 2, baseDelayMs: 3_000, maxDelayMs: 6_000 },
      onDirectorEvent: (ev) => eventsAbort.push(ev.type),
    });
    const pending = sessionAbort.prompt('测试退避中断');
    await new Promise((r) => setTimeout(r, 40));
    await sessionAbort.abort();
    const resAbort = await pending;
    expect(resAbort.aborted || fauxAbort.getCallCount() === 1).toBe(true);
    expect(eventsAbort).not.toContain('director.error');
    sessionAbort.dispose();
  });

  it('契约 12：context_edit 过时只读去噪（同 shotId 读 -> 改 -> 再读时旧结果对 LLM 替换为 superseded，UI 历史零丢失）', async () => {
    const faux = createFauxPiRuntime();
    let version = 1;
    const tools: EngineTool[] = [
      {
        name: 'read_shot_detail',
        label: '读取分镜',
        description: '读取指定分镜',
        parameters: { type: 'object', properties: { shotId: { type: 'string' } }, required: ['shotId'] },
        safetyClass: 'read_only',
        executionMode: 'parallel',
        async execute(_id, args) {
          return {
            content: [{ type: 'text', text: `{"id":"${String(args['shotId'])}","revision":${version},"prompt":"版本${version}旧台词原文"}` }],
            compactSummary: `镜头 ${String(args['shotId'])} rev=${version}`,
          };
        },
      },
      {
        name: 'update_shot',
        label: '更新分镜',
        description: '修改分镜参数',
        parameters: { type: 'object', properties: { shotId: { type: 'string' } }, required: ['shotId'] },
        safetyClass: 'reversible_mutation',
        executionMode: 'sequential',
        async execute() {
          version = 2;
          return { content: [{ type: 'text', text: '已更新到 rev=2' }] };
        },
      },
    ];

    faux.setSteps([
      fauxAssistantMessage([fauxToolCall('read_shot_detail', { shotId: 'sht_01DENOISE' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxToolCall('update_shot', { shotId: 'sht_01DENOISE' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxToolCall('read_shot_detail', { shotId: 'sht_01DENOISE' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('已完成 rev=2 核验'),
    ]);

    const session = await createCutDeskAgentSession({
      sessionId: 'dir_01DENOISE',
      cwd: TEST_CWD,
      agentDir: TEST_AGENT_DIR,
      inMemory: true,
      systemPrompt: '你是总导演。',
      runtime: toFauxHandle(faux),
      tools,
    });

    const res = await session.prompt('帮我把 sht_01DENOISE 改到第 2 版并复查');
    expect(res.finalText).toBe('已完成 rev=2 核验');

    const lastCtx = faux.recordedContexts[faux.recordedContexts.length - 1]!;
    const readResultsInLlm = lastCtx.messages.filter(
      (m) => m.role === 'toolResult' && m.toolName === 'read_shot_detail',
    );
    expect(readResultsInLlm).toHaveLength(2);
    const firstReadText = readResultsInLlm[0]!.role === 'toolResult' && readResultsInLlm[0]!.content[0]?.type === 'text'
      ? readResultsInLlm[0]!.content[0].text
      : '';
    const secondReadText = readResultsInLlm[1]!.role === 'toolResult' && readResultsInLlm[1]!.content[0]?.type === 'text'
      ? readResultsInLlm[1]!.content[0].text
      : '';
    expect(firstReadText).toContain('[已由后续读取/修改覆盖]');
    expect(firstReadText).not.toContain('版本1旧台词原文');
    expect(secondReadText).toContain('版本2旧台词原文');

    const uiTranscript = session.exportCanonicalTranscript();
    const firstUiRead = uiTranscript.turns.find(
      (t) => t.role === 'tool_result' && t.parts[0]?.kind === 'tool_result' && t.parts[0].toolName === 'read_shot_detail',
    );
    expect(
      firstUiRead?.parts[0]?.kind === 'tool_result' && firstUiRead.parts[0].text,
    ).toContain('版本1旧台词原文');
    session.dispose();
  });

  it('契约 13：prepareArguments 宽容归一化小模型类型毛刺 + defaultActive 工具 promptGuidelines 动态注入', async () => {
    const schema = {
      type: 'object',
      properties: {
        durationSec: { type: 'number' },
        shotIds: { type: 'array', items: { type: 'string' } },
        dryRun: { type: 'boolean' },
        label: { type: 'string' },
      },
      required: ['durationSec', 'shotIds'],
    };
    const normalized = normalizeLooseToolArgs(
      { durationSec: '8', shotIds: '["sht_1","sht_2"]', dryRun: 'true', label: '测试镜头' },
      schema,
    );
    expect(normalized).toEqual({
      durationSec: 8,
      shotIds: ['sht_1', 'sht_2'],
      dryRun: true,
      label: '测试镜头',
    });

    const faux = createFauxPiRuntime();
    let capturedArgs: Record<string, unknown> | null = null;
    const strictTool: EngineTool = {
      name: 'tune_shot_timing',
      label: '调整分镜时长',
      description: '测试宽容参数归一化',
      parameters: schema,
      safetyClass: 'reversible_mutation',
      executionMode: 'sequential',
      defaultActive: false,
      promptGuidelines: ['调用 tune_shot_timing 前需确认单镜时长不超过模型上限。'],
      async execute(_id, args) {
        capturedArgs = args;
        return { content: [{ type: 'text', text: '时长已更新' }] };
      },
    };

    faux.setSteps([
      fauxAssistantMessage('首轮未激活时正常回复'),
      fauxAssistantMessage(
        [fauxToolCall('tune_shot_timing', { durationSec: '6', shotIds: '["sht_9"]', dryRun: 'false' })],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('已按归一化参数执行完成'),
    ]);

    const session = await createCutDeskAgentSession({
      sessionId: 'dir_01PREP_ARGS',
      cwd: TEST_CWD,
      agentDir: TEST_AGENT_DIR,
      inMemory: true,
      systemPrompt: '你是总导演。',
      runtime: toFauxHandle(faux),
      tools: [strictTool],
    });

    await session.prompt('先聊两句');
    expect(extractSystemPromptText(faux.recordedContexts[0])).not.toContain('tune_shot_timing');

    expect(session.activateTools(['tune_shot_timing'])).toEqual(['tune_shot_timing']);
    const run2 = await session.prompt('把 sht_9 改成 6 秒');
    expect(run2.finalText).toBe('已按归一化参数执行完成');
    expect(capturedArgs).toEqual({ durationSec: 6, shotIds: ['sht_9'], dryRun: false });
    session.dispose();
  });

  it('契约 14：[回归#4] 无头子任务精确区分取消、402(脱敏)、重试耗尽、重试后成功、上下文超限与工具提交空终文，业务入口绝不假成功', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-headless-status-'));
    try {
      const runner = new PiTaskRunner(new SkillOverlayLoader({ dataDir: tmpDir }));

      // 1) 启动前已中止信号 -> 0 次模型调用，抛出 AbortError，绝不返回 succeeded
      const fauxPreAbort = createFauxPiRuntime();
      fauxPreAbort.setSteps([fauxAssistantMessage('不应执行')]);
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(
        runner.runSkillTask({
          taskRunId: 'tsk_pre_abort',
          skillId: 'script-ideation',
          userInstruction: '启动前已取消',
          runtime: toFauxHandle(fauxPreAbort),
          tools: [],
          signal: preAborted.signal,
        }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(fauxPreAbort.getCallCount()).toBe(0);

      // 2) 执行中取消（工具挂起期间中止）-> 抛出 AbortError
      const fauxMidAbort = createFauxPiRuntime();
      let enteredTool!: () => void;
      const toolEntered = new Promise<void>((resolve) => { enteredTool = resolve; });
      const midCtrl = new AbortController();
      fauxMidAbort.setSteps([
        fauxAssistantMessage([fauxToolCall('slow_step', {})], { stopReason: 'toolUse' }),
        fauxAssistantMessage('取消后不应返回'),
      ]);
      const slowTool: EngineTool = {
        name: 'slow_step',
        label: '耗时步骤',
        description: '测试执行中取消',
        parameters: { type: 'object', properties: {} },
        safetyClass: 'read_only',
        executionMode: 'sequential',
        async execute(_id, _args, signal) {
          enteredTool();
          await new Promise<void>((resolve) => {
            if (signal?.aborted) { resolve(); return; }
            signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          return { content: [{ type: 'text', text: 'aborted' }] };
        },
      };
      const midPromise = runner.runSkillTask({
        taskRunId: 'tsk_mid_abort',
        skillId: 'script-ideation',
        userInstruction: '执行中取消',
        runtime: toFauxHandle(fauxMidAbort),
        tools: [slowTool],
        signal: midCtrl.signal,
      });
      await toolEntered;
      midCtrl.abort();
      await expect(midPromise).rejects.toMatchObject({ name: 'AbortError' });

      // 3) HTTP 402 上游错误 -> 返回 failed，敏感 Bearer / sk- 令牌严格脱敏，绝不报告完成文案
      const faux402 = createFauxPiRuntime();
      faux402.setSteps([
        fauxAssistantMessage([], {
          stopReason: 'error',
          errorMessage: 'HTTP 402 insufficient_quota using Bearer sk-secret-token-99887766',
        }),
      ]);
      const digest402 = await runner.runSkillTask({
        taskRunId: 'tsk_402',
        skillId: 'script-ideation',
        userInstruction: '模拟 402',
        runtime: toFauxHandle(faux402),
        tools: [],
        retry: { enabled: true, maxRetries: 2, baseDelayMs: 5, maxDelayMs: 20 },
      });
      expect(faux402.getCallCount()).toBe(1);
      expect(digest402.status).toBe('failed');
      expect(digest402.summary).toContain('402');
      expect(digest402.summary).not.toContain('sk-secret-token-99887766');
      expect(digest402.summary).not.toContain('执行完成');

      // 4) 可重试错误耗尽 -> 返回 failed
      const fauxExhausted = createFauxPiRuntime();
      fauxExhausted.setSteps([
        fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'HTTP 503 service unavailable (upstream_error)' }),
        fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'HTTP 503 service unavailable (upstream_error)' }),
        fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'HTTP 503 service unavailable (upstream_error)' }),
      ]);
      const digestExhausted = await runner.runSkillTask({
        taskRunId: 'tsk_retry_exhausted',
        skillId: 'script-ideation',
        userInstruction: '模拟重试耗尽',
        runtime: toFauxHandle(fauxExhausted),
        tools: [],
        retry: { enabled: true, maxRetries: 2, baseDelayMs: 5, maxDelayMs: 20 },
      });
      expect(fauxExhausted.getCallCount()).toBe(3);
      expect(digestExhausted.status).toBe('failed');
      expect(digestExhausted.summary).toContain('503');

      // 5) 中途可重试 429 后重试成功 -> 返回 succeeded（不得把中途错误误报为失败）
      const fauxRecovered = createFauxPiRuntime();
      fauxRecovered.setSteps([
        fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'HTTP 429 rate_limit exceeded' }),
        fauxAssistantMessage([fauxText('重试后正常产出')], { stopReason: 'stop' }),
      ]);
      const digestRecovered = await runner.runSkillTask({
        taskRunId: 'tsk_retry_ok',
        skillId: 'script-ideation',
        userInstruction: '模拟重试成功',
        runtime: toFauxHandle(fauxRecovered),
        tools: [],
        retry: { enabled: true, maxRetries: 2, baseDelayMs: 5, maxDelayMs: 20 },
      });
      expect(fauxRecovered.getCallCount()).toBe(2);
      expect(digestRecovered.status).toBe('succeeded');
      expect(digestRecovered.summary).toContain('重试后正常产出');

      // 6) 上下文超限 -> 返回 partial（与普通失败区分）
      const fauxOverflow = createFauxPiRuntime();
      fauxOverflow.setSteps([
        fauxAssistantMessage([], {
          stopReason: 'error',
          errorMessage: 'context_length_exceeded: prompt is too long for this model',
        }),
      ]);
      const digestOverflow = await runner.runSkillTask({
        taskRunId: 'tsk_overflow',
        skillId: 'script-ideation',
        userInstruction: '模拟上下文超限',
        runtime: toFauxHandle(fauxOverflow),
        tools: [],
      });
      expect(digestOverflow.status).toBe('partial');

      // 7) 合法空终文场景：工具成功提交结构化结果后模型返回空文本 -> 仍保持 succeeded
      const fauxEmptyTextAfterTool = createFauxPiRuntime();
      let capturedPayload = '';
      fauxEmptyTextAfterTool.setSteps([
        fauxAssistantMessage([fauxToolCall('submit_result', { value: 'structured-ok' })], { stopReason: 'toolUse' }),
        fauxAssistantMessage([], { stopReason: 'stop' }),
      ]);
      const digestToolOk = await runner.runSkillTask({
        taskRunId: 'tsk_tool_empty_final',
        skillId: 'script-ideation',
        userInstruction: '提交结构化结果',
        runtime: toFauxHandle(fauxEmptyTextAfterTool),
        tools: [
          {
            name: 'submit_result',
            label: '提交结果',
            description: '提交结构化数据',
            parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
            safetyClass: 'read_only',
            executionMode: 'sequential',
            async execute(_id, args) {
              capturedPayload = String(args['value'] ?? '');
              return { content: [{ type: 'text', text: 'ok' }] };
            },
          },
        ],
      });
      expect(capturedPayload).toBe('structured-ok');
      expect(digestToolOk.status).toBe('succeeded');

      // 8) 真实业务入口：剧本医生诊断在非 Mock 渠道遇到 402 失败时，即使传入 mockReport 也严禁静默降级报成功
      const fauxBiz402 = createFauxPiRuntime();
      fauxBiz402.setSteps([
        fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'HTTP 402 payment required' }),
      ]);
      await expect(
        runFullScriptDiagnosis({
          scriptText: '第一场 雨夜青石广场，主角拔剑迎敌。'.repeat(10),
          taskRunner: runner,
          runtime: { ...toFauxHandle(fauxBiz402), isMock: false },
          isMockStudio: false,
          mockReport: { score: 90, strengths: ['不应返回的假报告'], issues: [] },
        }),
      ).rejects.toThrow(/402/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
