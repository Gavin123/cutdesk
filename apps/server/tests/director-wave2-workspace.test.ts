import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ClientUiBeacon, CutDeskSseEvent } from '@cutdesk/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createCutDeskServer } from '../src/app.js';
import {
  createFauxPiRuntime,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
} from '../src/agent/pi-adapter/faux-harness.js';
import { splitScriptIntoChunks } from '../src/agent/writer-long-text.js';
import { directorSessions } from '../src/db/schema/agent.js';
import { extractBoundedVideoFrames } from '../src/media/viral-frame-extractor.js';
import { resolveSafePath } from '../src/security/path-guard.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-wave2-'));
  tempDirs.push(dir);
  return dir;
}

function makeWindowBeacon(params: {
  clientInstanceId: string;
  seq: number;
  surface: ClientUiBeacon['surface'];
  projectId: string | null;
}): ClientUiBeacon {
  const scope = params.projectId
    ? ({ scope: 'project', projectId: params.projectId } as const)
    : ({ scope: 'global', projectId: null } as const);
  return {
    surface: params.surface,
    activeIds: {
      projectId: params.projectId,
      episodeId: null,
      pipelineStage: null,
    },
    selection: {
      shotIds: [],
      assetIds: [],
      canvasNodeIds: [],
      activeTakeId: null,
    },
    viewport: {},
    dirtyEntityIds: [],
    recentClientError: null,
    activeTab: null,
    activeModal: null,
    formSummary: null,
    pageContextSummary: null,
    userActivity: { isComposingOrTyping: false, lastInteractionAgoMs: 5000, followDirectorEnabled: true },
    workspace: {
      version: 1,
      clientInstanceId: params.clientInstanceId,
      workspaceId: params.projectId ? `ws_${params.surface}_${params.projectId}` : `ws_${params.surface}_global`,
      seq: params.seq,
      scope,
      focus: { kind: 'generic' },
    },
  };
}

function buildLongScriptWithTailSecret(secretPhrase: string): { scriptText: string; secretOffset: number } {
  const scenes: string[] = [];
  for (let i = 1; i <= 7; i += 1) {
    const body = `第 ${i} 场 夜雨古宅大厅\n画面：镜头缓缓推进，林渊撑着黑伞走过斑驳走廊，雨水顺着青石板汇成细流，墙上的旧摆钟发出沉闷滴答声。`.repeat(36);
    scenes.push(`${body}\n台词：林渊低声道，线索就藏在这座老宅的每一次停顿里。\n`);
  }
  const prefix = scenes.join('\n');
  const tailScene = `\n第 8 场 阁楼终局反转\n画面：闪电撕裂雨幕，林渊抬头看向摇晃的铜铃，终于确认关键真相——${secretPhrase}。\n台词：原来一切早在十年前就写好了结局。\n`;
  const scriptText = prefix + tailScene;
  return { scriptText, secretOffset: scriptText.indexOf(secretPhrase) };
}

function generateSampleCutMp4(targetPath: string): boolean {
  const probe = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' });
  if (probe.status !== 0) return false;
  const gen = spawnSync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=160x90:d=2',
      '-f',
      'lavfi',
      '-i',
      'color=c=green:s=160x90:d=2',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=160x90:d=2',
      '-filter_complex',
      '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]',
      '-map',
      '[v]',
      '-c:v',
      'mpeg4',
      '-pix_fmt',
      'yuv420p',
      targetPath,
    ],
    { stdio: 'ignore' },
  );
  return gen.status === 0 && fs.existsSync(targetPath);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Wave 2 长剧本分片读审、零落盘脱敏与爆款真实视觉检视（T01 / T02 / V01 / V02）', () => {
  it('T01：15,000+ 字未落库剧本支持 outline/search/range 分片读到尾部线索，且 review_workspace_document 与 /writer/diagnose 全篇 Map-Reduce 无 6,000 字截断', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      const secret = '铁钥匙藏在阁楼风铃里';
      const { scriptText, secretOffset } = buildLongScriptWithTailSecret(secret);
      expect(scriptText.length).toBeGreaterThan(15_000);
      expect(secretOffset).toBeGreaterThan(14_000);

      // 1) 上报纯内存工作区快照（全局剧本工坊，窗口 win_t01）
      const snapRes = await server.app.request('/api/v1/director/workspace-snapshot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          version: 1,
          clientInstanceId: 'win_t01',
          workspaceId: 'ws_writer_global',
          scope: { scope: 'global', projectId: null },
          writer: {
            documentId: 'wdoc_t01',
            revision: 4,
            stage: 4,
            idea: '暴雨古宅悬疑反转短剧',
            genre: '悬疑惊悚',
            episodeCount: 3,
            aspectRatio: '9:16',
            episodeTitle: '第 1 集 · 雨夜风铃',
            scriptText,
            selection: null,
          },
        }),
      });
      expect(snapRes.status).toBe(200);

      // 2) 创建全局会话，利用 Faux Pi 连续演练 outline -> search -> range -> review_workspace_document（含真实 Map-Reduce 分片步骤）
      const ses = server.directorRegistry.createSession({ scope: 'global', projectId: null, title: '长剧本读审测试' });
      const { chunks } = splitScriptIntoChunks(scriptText);
      expect(chunks.length).toBeGreaterThanOrEqual(3);

      const faux = createFauxPiRuntime();
      faux.setSteps([
        fauxAssistantMessage([fauxToolCall('read_workspace_text', { target: 'script', mode: 'outline' })], { stopReason: 'toolUse' }),
        fauxAssistantMessage([fauxToolCall('read_workspace_text', { target: 'script', mode: 'search', query: '铁钥匙' })], { stopReason: 'toolUse' }),
        fauxAssistantMessage(
          [fauxToolCall('read_workspace_text', { target: 'script', mode: 'range', startOffset: Math.max(0, secretOffset - 200), maxChars: 800 })],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage([fauxToolCall('review_workspace_document', {})], { stopReason: 'toolUse' }),
        // review_workspace_document 内部 Map 阶段：每个分片调用一次 emit_chunk_review_note + 最终文字答复
        ...chunks.flatMap((ch) => [
          fauxAssistantMessage(
            [
              fauxToolCall('emit_chunk_review_note', {
                sceneSummary: `分片 ${ch.index} 剧情推进`,
                strengths: [`分片 ${ch.index} 悬念密度稳定`],
                issues: [
                  {
                    severity: 'medium',
                    category: '节奏密度',
                    detail: `分片 ${ch.index} 过渡台词略长`,
                    fixSuggestion: '压缩冗余描写，强化视觉动作',
                  },
                ],
              }),
            ],
            { stopReason: 'toolUse' },
          ),
          fauxAssistantMessage([fauxText(`分片 ${ch.index} 纪要已记录`)], { stopReason: 'stop' }),
        ]),
        // Reduce 阶段：汇总调用 emit_script_diagnosis + 最终文字答复
        fauxAssistantMessage(
          [
            fauxToolCall('emit_script_diagnosis', {
              report: {
                score: 86,
                strengths: ['全篇尾声阁楼风铃反转呼应前面铺垫'],
                issues: [
                  {
                    severity: 'medium',
                    category: '中段节奏',
                    detail: '中段走廊描写重复，可精简',
                    fixSuggestion: '将第 4 场改成动作戏推进',
                  },
                ],
              },
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage([fauxText('全篇诊断汇总完成')], { stopReason: 'stop' }),
        // 总导演最终答复
        fauxAssistantMessage([fauxText('已完成全篇分片阅读与审稿，确认第 8 场阁楼风铃反转与前文伏笔呼应。')], { stopReason: 'stop' }),
      ]);

      server.directorRegistry.setRuntimeFactoryForTest(() => ({
        model: faux.model,
        streamFn: faux.streamFn,
        supportsVision: false,
        isMock: false,
      }));

      const msgRes = await server.app.request(`/api/v1/director/sessions/${ses.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: '请先看剧本目录，检索铁钥匙线索并读取结尾段落，最后帮我做全篇审稿',
          beacon: makeWindowBeacon({ clientInstanceId: 'win_t01', seq: 1, surface: 'writer', projectId: null }),
          waitForTurn: true,
        }),
      });
      expect(msgRes.status).toBe(200);

      // 验证模型实际读到了尾部线索、Map-Reduce 所有分片均被送入模型且 coverage 完整覆盖 15,000+ 字
      const allContextDump = JSON.stringify(faux.recordedContexts);
      expect(allContextDump).toContain('<untrusted_workspace_excerpt');
      expect(allContextDump).toContain(secret);
      expect(allContextDump).toContain(`<untrusted_script_chunk index=\\"${chunks.length}\\"`);
      expect(allContextDump).toContain(`\\"totalChars\\":${scriptText.length}`);
      expect(allContextDump).toContain(`\\"analyzedChars\\":${scriptText.length}`);
      expect(allContextDump).toContain(`\\"chunkCount\\":${chunks.length}`);
      expect(allContextDump).toContain('\\"truncated\\":false');

      // 3) 验证 HTTP 端点 POST /api/v1/writer/diagnose 同样完整覆盖 15,000+ 字（零 6,000 字截断）
      const txtCfg = (await (
        await server.app.request('/api/v1/providers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            providerId: 'mock-studio',
            name: 'Mock Writer Text',
            modality: 'text',
            defaultModel: 'mock-director-text',
          }),
        })
      ).json()) as { data: { id: string } };
      await server.app.request('/api/v1/providers/defaults/text', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerConfigId: txtCfg.data.id, modelId: 'mock-director-text' }),
      });

      const diagRes = await server.app.request('/api/v1/writer/diagnose', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scriptText }),
      });
      expect(diagRes.status).toBe(200);
      const diagData = (
        (await diagRes.json()) as {
          data: { coverage: { totalChars: number; analyzedChars: number; chunkCount: number; truncated: boolean } };
        }
      ).data;
      expect(diagData.coverage.totalChars).toBe(scriptText.trim().length);
      expect(diagData.coverage.analyzedChars).toBe(scriptText.trim().length);
      expect(diagData.coverage.chunkCount).toBeGreaterThanOrEqual(3);
      expect(diagData.coverage.truncated).toBe(false);
    } finally {
      server.close();
    }
  });

  it('T02：未落库长文零落盘脱敏（SQLite 与 SSE 绝不含原始秘密正文）且严格执行窗口与作用域双隔离', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      const secret = '绝密未落库密码_阁楼风铃7788';
      const draftScript = `第一场 雨夜潜入\n画面：暴雨倾盆，林渊拆开铜铃，取出字条写着「${secret}」。\n台词：不能让任何人看见这份草稿。`;

      await server.app.request('/api/v1/director/workspace-snapshot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          version: 1,
          clientInstanceId: 'win_t02',
          workspaceId: 'ws_writer_global',
          scope: { scope: 'global', projectId: null },
          writer: {
            documentId: 'wdoc_secret',
            revision: 2,
            stage: 4,
            episodeTitle: '机密草稿',
            scriptText: draftScript,
          },
        }),
      });

      const capturedSse: CutDeskSseEvent[] = [];
      const sub = server.sseHub.subscribe((ev) => capturedSse.push(ev), { clientInstanceId: 'win_t02' });

      const sesGlobal = server.directorRegistry.createSession({ scope: 'global', projectId: null, title: '脱敏验证会话' });
      const faux = createFauxPiRuntime();
      faux.setSteps([
        fauxAssistantMessage([fauxToolCall('read_workspace_text', { target: 'script', mode: 'range', startOffset: 0, maxChars: 500 })], { stopReason: 'toolUse' }),
        fauxAssistantMessage([fauxText('已阅读草稿第一场，建议加快开场雨夜剪辑节奏。')], { stopReason: 'stop' }),
      ]);
      server.directorRegistry.setRuntimeFactoryForTest(() => ({
        model: faux.model,
        streamFn: faux.streamFn,
        supportsVision: false,
        isMock: true,
      }));

      const res1 = await server.app.request(`/api/v1/director/sessions/${sesGlobal.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: '帮我看下草稿第一场节奏',
          beacon: makeWindowBeacon({ clientInstanceId: 'win_t02', seq: 1, surface: 'writer', projectId: null }),
          waitForTurn: true,
        }),
      });
      expect(res1.status).toBe(200);
      sub.unsubscribe();

      // 1) 当轮送入 LLM 的上下文确实拿到了真实原文（包裹在 untrusted 标签中）
      const secondCallDump = JSON.stringify(faux.recordedContexts[1]);
      expect(secondCallDump).toContain('<untrusted_workspace_excerpt');
      expect(secondCallDump).toContain(secret);

      // 2) SQLite 索引表与磁盘 Pi JSONL 双重零原文泄露，仅保留脱敏元数据
      const dbRow = server.db.select().from(directorSessions).where(eq(directorSessions.id, sesGlobal.id)).get()!;
      expect(dbRow.transcriptJson).not.toContain(secret);
      expect(dbRow.lastPerceivedStateJson ?? '').not.toContain(secret);
      expect(dbRow.piSessionFile).toMatch(/^sessions\/global\/.+\.jsonl$/);
      const jsonlRaw = fs.readFileSync(resolveSafePath(dataDir, dbRow.piSessionFile!), 'utf8');
      expect(jsonlRaw).not.toContain(secret);
      expect(jsonlRaw).toContain('[已脱敏工作区草稿读取]');

      // 3) 所有捕获到的 SSE 事件（含 director.tool_end）零原文泄露
      const toolEndEvents = capturedSse.filter((e) => e.payload.type === 'director.tool_end');
      expect(toolEndEvents.length).toBeGreaterThan(0);
      expect(JSON.stringify(capturedSse)).not.toContain(secret);

      // 4) 窗口隔离：异窗口 win_other 调用 read_workspace_text 无法读取 win_t02 的内存草稿
      const fauxOtherWin = createFauxPiRuntime();
      fauxOtherWin.setSteps([
        fauxAssistantMessage([fauxToolCall('read_workspace_text', { target: 'script', mode: 'range' })], { stopReason: 'toolUse' }),
        fauxAssistantMessage([fauxText('当前窗口没有同步到草稿快照。')], { stopReason: 'stop' }),
      ]);
      server.directorRegistry.setRuntimeFactoryForTest(() => ({
        model: fauxOtherWin.model,
        streamFn: fauxOtherWin.streamFn,
        supportsVision: false,
        isMock: true,
      }));
      const sesOtherWin = server.directorRegistry.createSession({ scope: 'global', projectId: null, title: '异窗口测试' });
      await server.app.request(`/api/v1/director/sessions/${sesOtherWin.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: '读取草稿',
          beacon: makeWindowBeacon({ clientInstanceId: 'win_other', seq: 1, surface: 'writer', projectId: null }),
          waitForTurn: true,
        }),
      });
      const otherWinDump = JSON.stringify(fauxOtherWin.recordedContexts[1]);
      expect(otherWinDump).not.toContain(secret);
      expect(otherWinDump).toContain('未同步到剧本工坊的草稿快照');

      // 5) 作用域隔离：同一窗口 win_t02 在项目会话中也绝不能偷读全局草稿快照
      const projRes = await server.app.request('/api/v1/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '隔离测试项目', aspectRatio: '16:9', visualStylePreset: 'cinematic-live' }),
      });
      const projId = ((await projRes.json()) as { data: { id: string } }).data.id;
      const sesProj = server.directorRegistry.createSession({ scope: 'project', projectId: projId, title: '项目作用域会话' });
      const fauxProj = createFauxPiRuntime();
      fauxProj.setSteps([
        fauxAssistantMessage([fauxToolCall('read_workspace_text', { target: 'script', mode: 'range' })], { stopReason: 'toolUse' }),
        fauxAssistantMessage([fauxText('该项目作用域下暂无草稿快照。')], { stopReason: 'stop' }),
      ]);
      server.directorRegistry.setRuntimeFactoryForTest(() => ({
        model: fauxProj.model,
        streamFn: fauxProj.streamFn,
        supportsVision: false,
        isMock: true,
      }));
      await server.app.request(`/api/v1/director/sessions/${sesProj.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: '尝试读草稿',
          beacon: makeWindowBeacon({ clientInstanceId: 'win_t02', seq: 2, surface: 'writer', projectId: projId }),
          waitForTurn: true,
        }),
      });
      const projDump = JSON.stringify(fauxProj.recordedContexts[1]);
      expect(projDump).not.toContain(secret);
      expect(projDump).toContain('未同步到剧本工坊的草稿快照');
    } finally {
      server.close();
    }
  });

  it('V01：爆款拉片移除假切点（缺 mediaFileId 必返 400）、真实 FFmpeg 抽帧有界 JPEG 且跨项目视频 404 拦截', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      const projA = ((await (await server.app.request('/api/v1/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '爆款项目A', aspectRatio: '9:16', visualStylePreset: 'cinematic-live' }),
      })).json()) as { data: { id: string } }).data.id;
      const projB = ((await (await server.app.request('/api/v1/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '爆款项目B', aspectRatio: '9:16', visualStylePreset: 'cinematic-live' }),
      })).json()) as { data: { id: string } }).data.id;

      // 绑定默认文本渠道
      const txtCfg = ((await (await server.app.request('/api/v1/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId: 'mock-studio', name: 'Mock Viral Text', modality: 'text', defaultModel: 'mock-director-text' }),
      })).json()) as { data: { id: string } }).data;
      await server.app.request('/api/v1/providers/defaults/text', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerConfigId: txtCfg.id, modelId: 'mock-director-text' }),
      });

      // 1) 无 mediaFileId 必须 Fail-Fast 返回 400（禁止回落 SAMPLE_CUTS）
      const noMedia = await server.app.request('/api/v1/viral/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: projA, sourceLabel: '缺失原片' }),
      });
      expect(noMedia.status).toBe(400);

      // 2) 生成真实 6s 三色差 MP4 分别入库项目 A 和项目 B（无 FFmpeg 宿主机时跳过后续真实转码段）
      const mp4Path = path.join(dataDir, 'v01-cuts.mp4');
      const hasFfmpeg = generateSampleCutMp4(mp4Path);
      if (!hasFfmpeg) return;

      const mp4Buf = fs.readFileSync(mp4Path);
      const mediaA = await server.mediaIngest.ingest({ projectId: projA, mediaKind: 'video', mimeType: 'video/mp4', buffer: mp4Buf });
      const mediaB = await server.mediaIngest.ingest({ projectId: projB, mediaKind: 'video', mimeType: 'video/mp4', buffer: mp4Buf });

      // 3) 直接核验 extractBoundedVideoFrames 产物满足有界 JPEG 约束
      const directFrames = await extractBoundedVideoFrames({
        videoAbsPath: mp4Path,
        timestampsSec: [1.0, 3.0, 5.0],
        maxFrames: 3,
        maxDimensionPx: 640,
        maxBytes: 140 * 1024,
      });
      expect(directFrames.frames.length).toBe(3);
      for (const f of directFrames.frames) {
        expect(f.image.type).toBe('image');
        expect(f.image.mimeType).toBe('image/jpeg');
        expect(f.byteSize).toBeLessThanOrEqual(140 * 1024);
        expect(f.image.data.length).toBeGreaterThan(100);
      }

      // 4) 合法项目 A 拉片：返回真实 FFmpeg 切点与抽帧计数与单源绑定 sourceMediaFileId
      const okRes = await server.app.request('/api/v1/viral/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: projA, mediaFileId: mediaA.id, sourceLabel: '三色样片', threshold: 0.25 }),
      });
      expect(okRes.status).toBe(200);
      const okData = (
        (await okRes.json()) as {
          data: {
            usedFfmpegDetection: boolean;
            sampledFrameCount: number;
            report: { meta?: { sourceMediaFileId?: string; usedFfmpegDetection?: boolean } };
          };
        }
      ).data;
      expect(okData.usedFfmpegDetection).toBe(true);
      expect(okData.sampledFrameCount).toBeGreaterThan(0);
      expect(okData.report.meta?.sourceMediaFileId).toBe(mediaA.id);

      // 5) 跨项目越权：用项目 B 视频 ID 在项目 A 发起分析必须返回 404
      const crossRes = await server.app.request('/api/v1/viral/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: projA, mediaFileId: mediaB.id, sourceLabel: '跨项目视频' }),
      });
      expect(crossRes.status).toBe(404);
    } finally {
      server.close();
    }
  });

  it('V02：inspect_workspace_video 开启视觉时注入有界 JPEG 且零 base64 落盘，无视觉时诚实降级，同时严格防混源与防跨项目', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      const projA = ((await (await server.app.request('/api/v1/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '视觉拉片A', aspectRatio: '9:16', visualStylePreset: 'cinematic-live' }),
      })).json()) as { data: { id: string } }).data.id;
      const projB = ((await (await server.app.request('/api/v1/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '视觉拉片B', aspectRatio: '9:16', visualStylePreset: 'cinematic-live' }),
      })).json()) as { data: { id: string } }).data.id;

      const mp4Path = path.join(dataDir, 'v02-cuts.mp4');
      if (!generateSampleCutMp4(mp4Path)) return;
      const mp4Buf = fs.readFileSync(mp4Path);
      const mediaA = await server.mediaIngest.ingest({ projectId: projA, mediaKind: 'video', mimeType: 'video/mp4', buffer: mp4Buf });
      const mediaB = await server.mediaIngest.ingest({ projectId: projB, mediaKind: 'video', mimeType: 'video/mp4', buffer: mp4Buf });

      // 上报项目 A 的爆款工作区快照（新建拆解态：绑定 mediaA）
      await server.app.request('/api/v1/director/workspace-snapshot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          version: 1,
          clientInstanceId: 'win_v02',
          workspaceId: `ws_viral_${projA}`,
          scope: { scope: 'project', projectId: projA },
          viral: {
            inputSourceLabel: '三色参考片',
            inputUploadedMediaFileId: mediaA.id,
            activeRecipeId: null,
            reportId: null,
            reportVersion: 1,
            reportMediaFileId: null,
            report: null,
          },
        }),
      });

      // 1) supportsVision = true：抽 2 帧真图送入模型，且 SQLite transcript_json 零 base64 泄露
      const sesVision = server.directorRegistry.createSession({ scope: 'project', projectId: projA, title: '视觉抽帧会话' });
      const fauxVision = createFauxPiRuntime();
      fauxVision.setSteps([
        fauxAssistantMessage(
          [fauxToolCall('inspect_workspace_video', { mode: 'range', startSec: 0, endSec: 6, maxFrames: 2 })],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage([fauxText('已抽帧观察到画面由强对比红蓝纯色构成。')], { stopReason: 'stop' }),
      ]);
      server.directorRegistry.setRuntimeFactoryForTest(() => ({
        model: fauxVision.model,
        streamFn: fauxVision.streamFn,
        supportsVision: true,
        isMock: true,
      }));

      const visRes = await server.app.request(`/api/v1/director/sessions/${sesVision.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: '帮我抽帧看看当前参考片的画面构成',
          beacon: makeWindowBeacon({ clientInstanceId: 'win_v02', seq: 1, surface: 'viral', projectId: projA }),
          waitForTurn: true,
        }),
      });
      expect(visRes.status).toBe(200);

      const visionCtxDump = JSON.stringify(fauxVision.recordedContexts[1]);
      expect(visionCtxDump).toContain('"type":"image"');
      expect(visionCtxDump).toContain('"mimeType":"image/jpeg"');
      expect(visionCtxDump).toContain('\\"visionEvidenceUsed\\":true');

      const visDbRow = server.db.select().from(directorSessions).where(eq(directorSessions.id, sesVision.id)).get()!;
      expect(visDbRow.transcriptJson).not.toContain('/9j/');
      expect(visDbRow.transcriptJson).not.toContain('"type":"image"');
      expect(visDbRow.piSessionFile).toMatch(new RegExp(`^sessions/projects/${projA}/.+\\.jsonl$`));
      const visJsonlRaw = fs.readFileSync(resolveSafePath(dataDir, visDbRow.piSessionFile!), 'utf8');
      expect(visJsonlRaw).toContain('[已抽帧检视原片]');
      expect(visJsonlRaw).not.toContain('/9j/');
      expect(visJsonlRaw).not.toContain('"type":"image"');

      // 2) 单源防混源：当切换到无原片的历史配方时，绝不回落到 inputUploadedMediaFileId(mediaA)
      await server.app.request('/api/v1/director/workspace-snapshot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          version: 1,
          clientInstanceId: 'win_v02',
          workspaceId: `ws_viral_${projA}`,
          scope: { scope: 'project', projectId: projA },
          viral: {
            inputSourceLabel: '新上传的待分析视频',
            inputUploadedMediaFileId: mediaA.id,
            activeRecipeId: 'rcp_legacy_no_video',
            reportId: 'rcp_legacy_no_video',
            reportVersion: 1,
            reportMediaFileId: null,
            report: null,
          },
        }),
      });
      const fauxNoMix = createFauxPiRuntime();
      fauxNoMix.setSteps([
        fauxAssistantMessage([fauxToolCall('inspect_workspace_video', { mode: 'overview' })], { stopReason: 'toolUse' }),
        fauxAssistantMessage([fauxText('该历史配方未绑定原片，不混用新上传视频。')], { stopReason: 'stop' }),
      ]);
      server.directorRegistry.setRuntimeFactoryForTest(() => ({
        model: fauxNoMix.model,
        streamFn: fauxNoMix.streamFn,
        supportsVision: true,
        isMock: true,
      }));
      const sesNoMix = server.directorRegistry.createSession({ scope: 'project', projectId: projA, title: '防混源测试' });
      await server.app.request(`/api/v1/director/sessions/${sesNoMix.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: '看看这个历史配方的视频画面',
          beacon: makeWindowBeacon({ clientInstanceId: 'win_v02', seq: 2, surface: 'viral', projectId: projA }),
          waitForTurn: true,
        }),
      });
      const noMixDump = JSON.stringify(fauxNoMix.recordedContexts[1]);
      expect(noMixDump).toContain('已隔离新上传视频以防混源');
      expect(noMixDump).not.toContain('"type":"image"');

      // 3) 跨项目越权：在项目 A 会话里显式传项目 B 的 mediaFileId 必须被 assertMediaInProject 拦截
      const fauxCross = createFauxPiRuntime();
      fauxCross.setSteps([
        fauxAssistantMessage([fauxToolCall('inspect_workspace_video', { mode: 'overview', mediaFileId: mediaB.id })], { stopReason: 'toolUse' }),
        fauxAssistantMessage([fauxText('无法访问其他项目的视频素材。')], { stopReason: 'stop' }),
      ]);
      server.directorRegistry.setRuntimeFactoryForTest(() => ({
        model: fauxCross.model,
        streamFn: fauxCross.streamFn,
        supportsVision: true,
        isMock: true,
      }));
      const sesCross = server.directorRegistry.createSession({ scope: 'project', projectId: projA, title: '跨项目视频拦截至测' });
      await server.app.request(`/api/v1/director/sessions/${sesCross.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: '看看别的项目的视频',
          beacon: makeWindowBeacon({ clientInstanceId: 'win_v02', seq: 3, surface: 'viral', projectId: projA }),
          waitForTurn: true,
        }),
      });
      const crossDump = JSON.stringify(fauxCross.recordedContexts[1]);
      expect(crossDump).not.toContain('"type":"image"');
      expect(crossDump).toContain('不属于当前剧目');

      // 4) supportsVision = false：诚实降级仅返回元数据，零 image 块，明确标注 metadata_only_no_vision
      const fauxNoVision = createFauxPiRuntime();
      fauxNoVision.setSteps([
        fauxAssistantMessage([fauxToolCall('inspect_workspace_video', { mode: 'overview', mediaFileId: mediaA.id })], { stopReason: 'toolUse' }),
        fauxAssistantMessage([fauxText('当前文本模型不支持视觉，仅依据时长元数据说明。')], { stopReason: 'stop' }),
      ]);
      server.directorRegistry.setRuntimeFactoryForTest(() => ({
        model: fauxNoVision.model,
        streamFn: fauxNoVision.streamFn,
        supportsVision: false,
        isMock: true,
      }));
      const sesNoVision = server.directorRegistry.createSession({ scope: 'project', projectId: projA, title: '无视觉诚实降级' });
      await server.app.request(`/api/v1/director/sessions/${sesNoVision.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: '查看当前原片',
          beacon: makeWindowBeacon({ clientInstanceId: 'win_v02', seq: 4, surface: 'viral', projectId: projA }),
          waitForTurn: true,
        }),
      });
      const noVisionDump = JSON.stringify(fauxNoVision.recordedContexts[1]);
      expect(noVisionDump).not.toContain('"type":"image"');
      expect(noVisionDump).toContain('\\"visionEvidenceUsed\\":false');
      expect(noVisionDump).toContain('metadata_only_no_vision');
    } finally {
      server.close();
    }
  });
});
