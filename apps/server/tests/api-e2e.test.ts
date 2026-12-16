import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { createCutDeskServer } from '../src/app.js';
import { providerConfigs } from '../src/db/schema/foundation.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-e2e-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('@cutdesk/server API 端到端集成闭环测试', () => {
  it('覆盖健康检查、渠道加密落库与 Dry-Run 切换预览、剧目 Undo/Redo、媒体缓存头、SSE 补发与 runtime 锁文件', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
      jobEngineOptions: { pollIntervalMs: 15, baseBackoffMs: 15 },
    });

    try {
      // 1. 健康检查
      const healthRes = await server.app.request('/api/v1/health');
      expect(healthRes.status).toBe(200);
      const healthJson = (await healthRes.json()) as {
        ok: boolean;
        data: { sqliteJournalMode: string; builtinSkillsCount: number };
      };
      expect(healthJson.ok).toBe(true);
      expect(healthJson.data.sqliteJournalMode).toBe('wal');
      expect(healthJson.data.builtinSkillsCount).toBe(8);

      // 2. 创建 openai-compat 渠道 -> 验证数据库密文落盘、接口仅返掩码、Dry-Run 切换 2 套视频报文规范
      const createProvRes = await server.app.request('/api/v1/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'openai-compat',
          name: '测试兼容网关',
          modality: 'video',
          baseUrl: 'https://relay.example.com',
          apiKey: 'sk-live-secret-99887766',
          defaultModel: 'seedance-2.5',
          relayProfile: {
            wireProfileId: 'openai-videos-v1',
            mediaTransport: { mode: 'inline-data-uri' },
          },
        }),
      });
      expect(createProvRes.status).toBe(201);
      const provJson = (await createProvRes.json()) as {
        data: { id: string; maskedApiKey: string; hasApiKey: boolean };
      };
      expect(provJson.data.hasApiKey).toBe(true);
      expect(provJson.data.maskedApiKey).toBe('sk-l****7766');

      const dbProvRow = server.db
        .select()
        .from(providerConfigs)
        .where(eq(providerConfigs.id, provJson.data.id))
        .get()!;
      expect(dbProvRow.encryptedApiKey).toMatch(/^enc:v1:/);
      expect(dbProvRow.encryptedApiKey).not.toContain('99887766');

      const dryRunV1 = await server.app.request(`/api/v1/providers/${provJson.data.id}/dry-run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelId: 'seedance-2.5' }),
      });
      expect(dryRunV1.status).toBe(200);
      const dryRunV1Json = (await dryRunV1.json()) as {
        data: { submitUrl: string; sanitizedHeaders: Record<string, string> };
      };
      expect(dryRunV1Json.data.submitUrl).toBe('https://relay.example.com/v1/videos');
      expect(dryRunV1Json.data.sanitizedHeaders['Authorization']).toBe('Bearer sk-l****7766');

      const dryRunNewApi = await server.app.request(
        `/api/v1/providers/${provJson.data.id}/dry-run`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            modelId: 'wan-2.1',
            relayProfileOverride: {
              wireProfileId: 'newapi-video-generations',
              mediaTransport: { mode: 'inline-data-uri' },
            },
          }),
        },
      );
      expect(dryRunNewApi.status).toBe(200);
      const dryRunNewApiJson = (await dryRunNewApi.json()) as { data: { submitUrl: string } };
      expect(dryRunNewApiJson.data.submitUrl).toBe(
        'https://relay.example.com/v1/videos/generations',
      );

      // 3. 创建剧目 -> PATCH 经 CommandDispatcher 修改 -> Undo 回滚
      const createPrjRes = await server.app.request('/api/v1/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '测试短剧一' }),
      });
      expect(createPrjRes.status).toBe(201);
      const prjJson = (await createPrjRes.json()) as { data: { id: string } };
      const projectId = prjJson.data.id;

      const patchRes = await server.app.request(`/api/v1/projects/${projectId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '测试短剧一（精修版）' }),
      });
      expect(patchRes.status).toBe(200);
      const patchJson = (await patchRes.json()) as {
        data: { receipt: { commandId: string }; project: { title: string } };
      };
      expect(patchJson.data.project.title).toBe('测试短剧一（精修版）');

      const undoRes = await server.app.request(
        `/api/v1/commands/${patchJson.data.receipt.commandId}/undo`,
        { method: 'POST' },
      );
      expect(undoRes.status).toBe(200);

      const afterUndoRes = await server.app.request(`/api/v1/projects/${projectId}`);
      const afterUndoJson = (await afterUndoRes.json()) as { data: { title: string } };
      expect(afterUndoJson.data.title).toBe('测试短剧一');

      // 4. 媒体上传 + immutable 强缓存响应头校验
      const pngBuf = await sharp({
        create: { width: 640, height: 360, channels: 3, background: { r: 20, g: 30, b: 40 } },
      })
        .png()
        .toBuffer();

      const uploadRes = await server.app.request('/api/v1/media/upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId,
          mediaKind: 'image',
          mimeType: 'image/png',
          dataBase64: pngBuf.toString('base64'),
        }),
      });
      expect(uploadRes.status).toBe(201);
      const uploadJson = (await uploadRes.json()) as { data: { id: string } };

      const thumbRes = await server.app.request(`/api/v1/media/${uploadJson.data.id}/thumb`);
      expect(thumbRes.status).toBe(200);
      expect(thumbRes.headers.get('cache-control')).toContain('immutable');
      expect(thumbRes.headers.get('content-type')).toBe('image/webp');
      const etag = thumbRes.headers.get('etag')!;
      expect(etag).toBeTruthy();

      // If-None-Match 命中 304 与 HTTP Range 206 流式分片校验
      const notModRes = await server.app.request(`/api/v1/media/${uploadJson.data.id}/thumb`, {
        headers: { 'If-None-Match': etag },
      });
      expect(notModRes.status).toBe(304);

      const rangeRes = await server.app.request(`/api/v1/media/${uploadJson.data.id}/original`, {
        headers: { Range: 'bytes=0-15' },
      });
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers.get('content-range')).toMatch(/^bytes 0-15\/\d+$/);
      expect((await rangeRes.arrayBuffer()).byteLength).toBe(16);

      // 后缀 Range（如 MP4 moov atom 读取末尾 N 字节）必须返回 206 且精确覆盖尾部字节
      const suffixRangeRes = await server.app.request(`/api/v1/media/${uploadJson.data.id}/original`, {
        headers: { Range: 'bytes=-32' },
      });
      expect(suffixRangeRes.status).toBe(206);
      expect((await suffixRangeRes.arrayBuffer()).byteLength).toBe(32);

      // 非法双空 bytes=- 与后缀 0 字节返回 416
      expect(
        (
          await server.app.request(`/api/v1/media/${uploadJson.data.id}/original`, {
            headers: { Range: 'bytes=-' },
          })
        ).status,
      ).toBe(416);
      expect(
        (
          await server.app.request(`/api/v1/media/${uploadJson.data.id}/original`, {
            headers: { Range: 'bytes=-0' },
          })
        ).status,
      ).toBe(416);

      // 5. 默认路由绑定后删除或停用渠道必须返回 409 CONFLICT（严禁 500 外键崩库）
      const bindDefaultRes = await server.app.request('/api/v1/providers/defaults/video', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerConfigId: provJson.data.id, modelId: 'seedance-2.5' }),
      });
      expect(bindDefaultRes.status).toBe(200);

      const delBoundRes = await server.app.request(`/api/v1/providers/${provJson.data.id}`, {
        method: 'DELETE',
      });
      expect(delBoundRes.status).toBe(409);

      const disableBoundRes = await server.app.request(`/api/v1/providers/${provJson.data.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
      expect(disableBoundRes.status).toBe(409);

      // 畸形 JSON 请求应统一返回 400 VALIDATION_ERROR 而非 500
      const badJsonRes = await server.app.request('/api/v1/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{invalid-json',
      });
      expect(badJsonRes.status).toBe(400);

      // 用户目录存在损坏 SKILL.md 时健康检查仍 200 且记录 skillDiagnosticsCount
      const brokenSkillDir = path.join(dataDir, 'skills', 'broken-custom');
      fs.mkdirSync(brokenSkillDir, { recursive: true });
      fs.writeFileSync(path.join(brokenSkillDir, 'SKILL.md'), '---\nid: broken-custom\n---\n坏技能', 'utf8');
      const resilientHealth = (await (await server.app.request('/api/v1/health')).json()) as {
        data: { builtinSkillsCount: number; skillDiagnosticsCount: number };
      };
      expect(resilientHealth.data.builtinSkillsCount).toBe(8);
      expect(resilientHealth.data.skillDiagnosticsCount).toBe(1);

      // 5b. 验证 SSE /api/v1/events 建连帧 system.connected 不携带 id:（防覆写 Last-Event-ID）
      const sseController = new AbortController();
      const sseRes = await server.app.request('/api/v1/events', { signal: sseController.signal });
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body!.getReader();
      const firstChunk = await reader.read();
      const firstText = new TextDecoder().decode(firstChunk.value);
      sseController.abort();
      await reader.cancel().catch(() => {});
      expect(firstText).toContain('event: system.connected');
      expect(firstText).not.toMatch(/^id:\s*conn_/m);

      // 6. SSE 环形缓冲 Last-Event-ID 断线补发校验
      const replayed: string[] = [];
      const sub = server.sseHub.subscribe(
        (evt) => replayed.push(evt.payload.type),
        { lastEventId: '0' },
      );
      expect(sub.replayedCount).toBeGreaterThanOrEqual(3);
      expect(replayed).toContain('command.executed');
      expect(replayed).toContain('command.undone');
      sub.unsubscribe();

      // 7. 写出与清理 server.runtime.json（0o600）
      const lockPath = server.writeRuntimeLockFile(3456);
      expect(fs.existsSync(lockPath)).toBe(true);
      const lockObj = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { port: number; pid: number };
      expect(lockObj.port).toBe(3456);
      expect(lockObj.pid).toBe(process.pid);
    } finally {
      server.close();
      expect(fs.existsSync(path.join(dataDir, 'server.runtime.json'))).toBe(false);
    }
  });

  it('未配置默认视频路由且未传 providerConfigId 时 video_generate 严格 Fail-Fast（绝不静默降级 mock）', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
      jobEngineOptions: { pollIntervalMs: 15, baseBackoffMs: 15 },
    });

    try {
      const job = server.jobEngine.enqueue({
        projectId: 'prj_01NOMOCK',
        jobType: 'video_generate',
        initiator: 'user',
        payload: { semanticPrompt: '测试无默认渠道 Fail-Fast' },
      });

      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && server.jobEngine.getJob(job.id)?.status !== 'failed') {
        await new Promise((r) => setTimeout(r, 15));
      }
      const failed = server.jobEngine.getJob(job.id)!;
      expect(failed.status).toBe('failed');
      expect(failed.errorCode).toBe('PROVIDER_NOT_FOUND');
    } finally {
      server.close();
    }
  });
});
