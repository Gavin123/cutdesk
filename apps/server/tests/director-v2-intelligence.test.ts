import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DIRECTOR_TOOL_LABELS,
  ID_PREFIXES,
  type CutDeskSseEvent,
  type DirectorAttachmentRef,
  type DirectorNextAction,
  type DirectorQuestionCard,
  type DirectorRichMediaItem,
  type DirectorSessionDetail,
} from '@cutdesk/shared';
import { and, eq } from 'drizzle-orm';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createFauxPiRuntime,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
} from '../src/agent/pi-adapter/faux-harness.js';
import { createCutDeskServer } from '../src/app.js';
import { createEntityId } from '../src/db/client.js';
import { canvasNodes } from '../src/db/schema/agent.js';
import { modalityDefaults, providerConfigs } from '../src/db/schema/foundation.js';
import { assets, shots, takes } from '../src/db/schema/production.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-director-v2-'));
  tempDirs.push(dir);
  return dir;
}

/** 注册全模态 mock-studio 演练渠道并设为默认路由 */
function seedMockAllModalities(server: ReturnType<typeof createCutDeskServer>): Record<'text' | 'image' | 'video' | 'tts', string> {
  const now = new Date().toISOString();
  const specs: Array<{ modality: 'text' | 'image' | 'video' | 'tts'; model: string; name: string }> = [
    { modality: 'text', model: 'mock-director-text', name: '演练文本渠道' },
    { modality: 'image', model: 'mock-still-image', name: '演练生图渠道' },
    { modality: 'video', model: 'mock-seedance-2.5', name: '演练视频渠道' },
    { modality: 'tts', model: 'mock-voice-tts', name: '演练配音渠道' },
  ];
  const ids = {} as Record<'text' | 'image' | 'video' | 'tts', string>;

  for (const spec of specs) {
    const id = createEntityId(ID_PREFIXES.providerConfig);
    ids[spec.modality] = id;
    server.db
      .insert(providerConfigs)
      .values({
        id,
        providerId: 'mock-studio',
        name: spec.name,
        modality: spec.modality,
        baseUrl: null,
        encryptedApiKey: null,
        isLocalService: false,
        defaultModel: spec.model,
        relayProfileJson: null,
        pricingSettingsJson: null,
        budgetJson: null,
        extraConfigJson: '{}',
        enabled: true,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    server.db
      .insert(modalityDefaults)
      .values({
        modality: spec.modality,
        providerConfigId: id,
        modelId: spec.model,
        defaultParamsJson: '{}',
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: modalityDefaults.modality,
        set: { providerConfigId: id, modelId: spec.model, updatedAt: now },
      })
      .run();
  }
  return ids;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('CutDesk AI 总导演 2.0：0 延迟媒体预占流、自主决策卡、垫图持久化与一键反哺', () => {
  it('1) generate_image_preview 先推 2 张 processing 骨架预占，再推同 ID completed 真图并持久化 + suggest_next_actions', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      expect(DIRECTOR_TOOL_LABELS['generate_image_preview']).toBe('生成概念图');
      expect(DIRECTOR_TOOL_LABELS['generate_video_preview']).toBe('生成视频预览');
      expect(DIRECTOR_TOOL_LABELS['ask_user_options']).toBe('向您确认创作选项');
      expect(DIRECTOR_TOOL_LABELS['suggest_next_actions']).toBe('整理下一步建议');

      seedMockAllModalities(server);
      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const sample = (await sampleRes.json()) as { data: { projectId: string } };
      const { projectId } = sample.data;

      const createRes = await server.app.request('/api/v1/director/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId }),
      });
      const session = ((await createRes.json()) as { data: DirectorSessionDetail }).data;

      const events: CutDeskSseEvent[] = [];
      const sub = server.sseHub.subscribe((evt) => events.push(evt), { projectId });

      const msgRes = await server.app.request(`/api/v1/director/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '帮我画两张赛博雨夜概念图' }),
      });
      sub.unsubscribe();
      expect(msgRes.status).toBe(200);

      // 1. 校验 0 延迟预占流顺序：先发 2 张 processing，再按相同 ID 变为 completed
      const richEvents = events
        .map((e) => e.payload)
        .filter((p): p is Extract<typeof p, { type: 'director.rich_media' }> => p.type === 'director.rich_media');
      expect(richEvents.length).toBeGreaterThanOrEqual(2);

      const firstProcessing = richEvents.find(
        (evt) => evt.items.length === 2 && evt.items.every((i) => i.status === 'processing'),
      );
      expect(firstProcessing).toBeDefined();
      const placeholderIds = firstProcessing!.items.map((i) => i.id);
      expect(firstProcessing!.items.every((i) => i.url === 'pending://image')).toBe(true);

      const completedById = new Map<string, DirectorRichMediaItem>();
      const processingIdx = richEvents.indexOf(firstProcessing!);
      for (const evt of richEvents.slice(processingIdx + 1)) {
        for (const item of evt.items) {
          if (item.status === 'completed' && placeholderIds.includes(item.id)) {
            completedById.set(item.id, item);
          }
        }
      }
      expect(completedById.size).toBe(2);
      for (const id of placeholderIds) {
        const item = completedById.get(id)!;
        expect(item.mediaFileId).toBeTruthy();
        expect(item.url).toMatch(/^\/api\/v1\/media\//);
      }

      // 2. 校验 director.next_actions SSE 实时推送
      const nextActionEvents = events
        .map((e) => e.payload)
        .filter((p): p is Extract<typeof p, { type: 'director.next_actions' }> => p.type === 'director.next_actions');
      expect(nextActionEvents.length).toBe(1);
      expect(nextActionEvents[0]!.actions.length).toBeGreaterThanOrEqual(2);

      // 3. 驱逐内存 Actor 后重载会话，校验 rich_media 与 next_actions 均已持久化
      server.directorRegistry.evictActor(session.id);
      const detailRes = await server.app.request(`/api/v1/director/sessions/${session.id}`);
      const reloaded = ((await detailRes.json()) as { data: DirectorSessionDetail }).data;
      const persistedRich = reloaded.transcript.turns
        .flatMap((t) => t.parts)
        .filter((p): p is Extract<typeof p, { kind: 'rich_media' }> => p.kind === 'rich_media');
      expect(persistedRich.length).toBeGreaterThanOrEqual(1);
      const persistedItems = persistedRich.flatMap((p) => p.items);
      expect(persistedItems.filter((i) => i.status === 'completed').length).toBe(2);

      const persistedNextActions = reloaded.transcript.turns
        .flatMap((t) => t.parts)
        .filter((p): p is Extract<typeof p, { kind: 'next_actions' }> => p.kind === 'next_actions');
      expect(persistedNextActions.length).toBe(1);
      expect(persistedNextActions[0]!.actions.length).toBeGreaterThanOrEqual(2);
    } finally {
      server.close();
    }
  });

  it('2) generate_video_preview 先发视频 processing 预占再发同 ID completed 真视频，停用渠道严格 Fail-Fast', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      const channelIds = seedMockAllModalities(server);
      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const { projectId } = ((await sampleRes.json()) as { data: { projectId: string } }).data;

      const createRes = await server.app.request('/api/v1/director/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId }),
      });
      const session = ((await createRes.json()) as { data: DirectorSessionDetail }).data;

      const events: CutDeskSseEvent[] = [];
      const sub = server.sseHub.subscribe((evt) => events.push(evt), { projectId });
      const msgRes = await server.app.request(`/api/v1/director/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '帮我做一条视频预览，霓虹雨夜慢推镜头' }),
      });
      sub.unsubscribe();
      expect(msgRes.status).toBe(200);

      const richEvents = events
        .map((e) => e.payload)
        .filter((p): p is Extract<typeof p, { type: 'director.rich_media' }> => p.type === 'director.rich_media');
      const processingEvt = richEvents.find((e) => e.items.some((i) => i.kind === 'video' && i.status === 'processing'));
      expect(processingEvt).toBeDefined();
      const videoPlaceholderId = processingEvt!.items[0]!.id;
      expect(processingEvt!.items[0]!.url).toBe('pending://video');

      const completedEvt = richEvents
        .slice(richEvents.indexOf(processingEvt!) + 1)
        .find((e) => e.items.some((i) => i.id === videoPlaceholderId && i.status === 'completed'));
      expect(completedEvt).toBeDefined();
      const videoItem = completedEvt!.items.find((i) => i.id === videoPlaceholderId)!;
      expect(videoItem.mediaFileId).toBeTruthy();

      // 物理视频文件可读
      const mediaDownload = await server.app.request(videoItem.url);
      expect(mediaDownload.status).toBe(200);

      // 停用默认视频渠道后，严禁静默降级，必须报错返回
      server.db
        .update(providerConfigs)
        .set({ enabled: false })
        .where(eq(providerConfigs.id, channelIds.video))
        .run();
      const failEvents: CutDeskSseEvent[] = [];
      const failSub = server.sseHub.subscribe((evt) => failEvents.push(evt), { projectId });
      await server.app.request(`/api/v1/director/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '再做一条视频预览' }),
      });
      failSub.unsubscribe();
      const toolEndErr = failEvents
        .map((e) => e.payload)
        .find((p) => p.type === 'director.tool_end' && p.toolName === 'generate_video_preview');
      expect(toolEndErr).toBeDefined();
      if (toolEndErr?.type === 'director.tool_end') {
        expect(toolEndErr.isError).toBe(true);
      }
    } finally {
      server.close();
    }
  });

  it('3) ask_user_options 推 director.question、强制中止回合（仅 1 次 LLM 调用）并持久化 question_card', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const { projectId } = ((await sampleRes.json()) as { data: { projectId: string } }).data;

      let llmInvokeCount = 0;
      const faux = createFauxPiRuntime();
      faux.setSteps([
        fauxAssistantMessage(
          [
            fauxToolCall('ask_user_options', {
              title: '确认短剧开拍方向',
              question: '请选择您偏好的题材和画幅：',
              options: [
                { id: 'opt_1', label: '赛博悬疑', value: '赛博悬疑', description: '高对比霓虹夜景' },
                { id: 'opt_2', label: '东方奇幻', value: '东方奇幻', description: '水墨仙侠美学' },
              ],
              fields: [
                {
                  key: 'aspectRatio',
                  label: '目标画幅',
                  kind: 'radio',
                  defaultValue: '9:16',
                  options: [{ id: 'ar_1', label: '9:16 竖屏', value: '9:16' }],
                },
              ],
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        // 若 haltTurn 失效才会执行到此第二轮，用于强断言零多余请求
        fauxAssistantMessage([fauxText('不该被执行到的第二轮回复')], { stopReason: 'stop' }),
      ]);

      server.directorRegistry.setRuntimeFactoryForTest(() => ({
        model: faux.model,
        streamFn: (model, context, options) => {
          llmInvokeCount += 1;
          return faux.streamFn(model, context, options);
        },
        supportsVision: true,
        isMock: true,
      }));

      const createRes = await server.app.request('/api/v1/director/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId }),
      });
      const session = ((await createRes.json()) as { data: DirectorSessionDetail }).data;

      const events: CutDeskSseEvent[] = [];
      const sub = server.sseHub.subscribe((evt) => events.push(evt), { projectId });
      const msgRes = await server.app.request(`/api/v1/director/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '帮我策划一个科幻短片，我拿不定主意' }),
      });
      sub.unsubscribe();
      expect(msgRes.status).toBe(200);
      const body = (await msgRes.json()) as { data: { detail: DirectorSessionDetail } };

      // 断言零多余 LLM 轮次，且状态保持 idle 等待用户点选
      expect(llmInvokeCount).toBe(1);
      expect(body.data.detail.status).toBe('idle');

      // 断言推送了 director.question 事件
      const qEvents = events
        .map((e) => e.payload)
        .filter((p): p is Extract<typeof p, { type: 'director.question' }> => p.type === 'director.question');
      expect(qEvents.length).toBe(1);
      const pushedCard: DirectorQuestionCard = qEvents[0]!.card;
      expect(pushedCard.title).toBe('确认短剧开拍方向');
      expect(pushedCard.options?.length).toBe(2);
      expect(pushedCard.fields?.length).toBe(1);

      // 驱逐后重载会话，校验 question_card 已持久化
      server.directorRegistry.evictActor(session.id);
      const reloaded = ((await (await server.app.request(`/api/v1/director/sessions/${session.id}`)).json()) as {
        data: DirectorSessionDetail;
      }).data;
      const persistedCards = reloaded.transcript.turns
        .flatMap((t) => t.parts)
        .filter((p): p is Extract<typeof p, { kind: 'question_card' }> => p.kind === 'question_card');
      expect(persistedCards.length).toBe(1);
      expect(persistedCards[0]!.card.questionId).toBe(pushedCard.questionId);
    } finally {
      server.close();
    }
  });

  it('4) voice_studio_tool(preview) 0 延迟音频预占 + suggest_next_actions 独立持久化', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      seedMockAllModalities(server);
      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const { projectId } = ((await sampleRes.json()) as { data: { projectId: string } }).data;

      const faux = createFauxPiRuntime();
      faux.setSteps([
        fauxAssistantMessage(
          [
            fauxToolCall('voice_studio_tool', {
              action: 'preview',
              voiceId: 'mock_hero_female',
              text: '霓虹雨夜之下，真相即将浮现。',
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage(
          [
            fauxToolCall('suggest_next_actions', {
              actions: [
                { label: '绑定到主角音色', prompt: '将这个清亮女声绑定给主角', kind: 'create' },
                { label: '换更低沉语气试听', prompt: '用更低沉的语气重新试听这句台词', kind: 'media' },
              ],
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage([fauxText('已完成试听合成并整理下一步建议。')], { stopReason: 'stop' }),
      ]);
      server.directorRegistry.setRuntimeFactoryForTest(() => ({
        model: faux.model,
        streamFn: faux.streamFn,
        supportsVision: true,
        isMock: true,
      }));

      const session = ((await (await server.app.request('/api/v1/director/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId }),
      })).json()) as { data: DirectorSessionDetail }).data;

      const events: CutDeskSseEvent[] = [];
      const sub = server.sseHub.subscribe((evt) => events.push(evt), { projectId });
      await server.app.request(`/api/v1/director/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '试听一句主角开场白' }),
      });
      sub.unsubscribe();

      const richEvents = events
        .map((e) => e.payload)
        .filter((p): p is Extract<typeof p, { type: 'director.rich_media' }> => p.type === 'director.rich_media');
      const audioPlaceholder = richEvents.find((e) => e.items.some((i) => i.kind === 'audio' && i.status === 'processing'));
      expect(audioPlaceholder).toBeDefined();
      const audioId = audioPlaceholder!.items[0]!.id;
      const audioDone = richEvents
        .slice(richEvents.indexOf(audioPlaceholder!) + 1)
        .find((e) => e.items.some((i) => i.id === audioId && i.status === 'completed'));
      expect(audioDone).toBeDefined();

      const reloaded = ((await (await server.app.request(`/api/v1/director/sessions/${session.id}`)).json()) as {
        data: DirectorSessionDetail;
      }).data;
      const persistedActions: DirectorNextAction[] = reloaded.transcript.turns
        .flatMap((t) => t.parts)
        .filter((p): p is Extract<typeof p, { kind: 'next_actions' }> => p.kind === 'next_actions')
        .flatMap((p) => p.actions);
      expect(persistedActions.map((a) => a.label)).toEqual(['绑定到主角音色', '换更低沉语气试听']);
    } finally {
      server.close();
    }
  });

  it('5) 附件上传 + 带附件发消息持久化（含二次水合不丢失）+ /director/media/adopt 三路反哺闭环', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      seedMockAllModalities(server);
      const sampleRes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const { projectId } = ((await sampleRes.json()) as { data: { projectId: string } }).data;

      const session = ((await (await server.app.request('/api/v1/director/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId }),
      })).json()) as { data: DirectorSessionDetail }).data;

      // 1. 上传合法 PNG 垫图附件
      const pngBuf = await sharp({
        create: { width: 32, height: 32, channels: 3, background: { r: 24, g: 120, b: 220 } },
      })
        .png()
        .toBuffer();

      const uploadRes = await server.app.request(`/api/v1/director/sessions/${session.id}/attachments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId,
          dataBase64: `data:image/png;base64,${pngBuf.toString('base64')}`,
          mimeType: 'image/png',
          fileName: 'hero-ref.png',
          label: '主角参考垫图',
          source: 'upload',
        }),
      });
      expect(uploadRes.status).toBe(201);
      const attachment = ((await uploadRes.json()) as { data: DirectorAttachmentRef }).data;
      expect(attachment.mediaFileId).toBeTruthy();
      expect(attachment.url).toMatch(/^\/api\/v1\/media\//);
      expect(attachment.thumbUrl).toMatch(/^\/api\/v1\/media\//);

      // 2. 带附件发消息（使用默认 mock-director-stream 触发生成概念图）
      const msg1Res = await server.app.request(`/api/v1/director/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: '参考这张垫图画一张概念图',
          attachments: [attachment],
        }),
      });
      expect(msg1Res.status).toBe(200);

      // 驱逐 Actor -> 水合再发第二条消息 -> 验证第一轮用户气泡附件依然无损保留
      server.directorRegistry.evictActor(session.id);
      const msg2Res = await server.app.request(`/api/v1/director/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '总结一下当前进度' }),
      });
      expect(msg2Res.status).toBe(200);

      const reloaded = ((await (await server.app.request(`/api/v1/director/sessions/${session.id}`)).json()) as {
        data: DirectorSessionDetail;
      }).data;
      const userAttParts = reloaded.transcript.turns
        .filter((t) => t.role === 'user')
        .flatMap((t) => t.parts)
        .filter((p): p is Extract<typeof p, { kind: 'attachments' }> => p.kind === 'attachments');
      expect(userAttParts.length).toBe(1);
      expect(userAttParts[0]!.items[0]!.mediaFileId).toBe(attachment.mediaFileId);

      // 提取刚刚生成的概念图 mediaFileId，测试三种工作台一键反哺路径
      const generatedMediaId = reloaded.transcript.turns
        .flatMap((t) => t.parts)
        .filter((p): p is Extract<typeof p, { kind: 'rich_media' }> => p.kind === 'rich_media')
        .flatMap((p) => p.items)
        .find((i) => i.kind === 'image' && i.status === 'completed' && i.mediaFileId)?.mediaFileId;
      expect(generatedMediaId).toBeTruthy();

      // (a) 反哺到无限画布
      const adoptCanvasRes = await server.app.request('/api/v1/director/media/adopt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId,
          mediaFileId: generatedMediaId,
          target: 'canvas',
          label: '聊天概念图节点',
          prompt: '赛博霓虹概念图',
        }),
      });
      expect(adoptCanvasRes.status).toBe(200);
      const canvasAdopted = ((await adoptCanvasRes.json()) as {
        data: { nodeId: string; takeId: string; route: string };
      }).data;
      expect(canvasAdopted.route).toBe(`/canvas/${projectId}`);
      const nodeRow = server.db.select().from(canvasNodes).where(eq(canvasNodes.id, canvasAdopted.nodeId)).get();
      expect(nodeRow).toBeDefined();
      const canvasTake = server.db
        .select()
        .from(takes)
        .where(and(eq(takes.ownerType, 'canvas_node'), eq(takes.ownerId, canvasAdopted.nodeId)))
        .get();
      expect(canvasTake?.mediaFileId).toBe(generatedMediaId);

      // (b) 反哺到角色主定妆卡
      const projectAsset = server.db.select().from(assets).where(eq(assets.projectId, projectId)).get()!;
      const adoptAssetRes = await server.app.request('/api/v1/director/media/adopt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId,
          mediaFileId: generatedMediaId,
          target: 'asset_portrait',
          assetId: projectAsset.id,
        }),
      });
      expect(adoptAssetRes.status).toBe(200);
      const updatedAsset = server.db.select().from(assets).where(eq(assets.id, projectAsset.id)).get()!;
      expect(updatedAsset.identityPortraitMediaId).toBe(generatedMediaId);

      // (c) 反哺到分镜首帧
      const projectShot = server.db.select().from(shots).get()!;
      const adoptShotRes = await server.app.request('/api/v1/director/media/adopt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId,
          mediaFileId: generatedMediaId,
          target: 'shot_first_frame',
          shotId: projectShot.id,
        }),
      });
      expect(adoptShotRes.status).toBe(200);
      const shotAdopted = ((await adoptShotRes.json()) as { data: { takeId: string } }).data;
      const updatedShot = server.db.select().from(shots).where(eq(shots.id, projectShot.id)).get()!;
      expect(updatedShot.activeImageTakeId).toBe(shotAdopted.takeId);
      const shotTake = server.db.select().from(takes).where(eq(takes.id, shotAdopted.takeId)).get()!;
      expect(shotTake.mediaFileId).toBe(generatedMediaId);
    } finally {
      server.close();
    }
  });
});
