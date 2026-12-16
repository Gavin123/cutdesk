import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCutDeskServer } from '../src/app.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-tours-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Onboarding 实景指引 tours-seen 持久化路由', () => {
  it('默认返回空数组，PUT 支持去重与 trim 规范化，并跨服务重启持久保存与重置', async () => {
    const dataDir = createTempDir();
    const dbPath = path.join(dataDir, 'cutdesk.db');

    const server1 = createCutDeskServer({
      dataDir,
      dbPath,
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      const initialRes = await server1.app.request('/api/v1/onboarding/tours-seen');
      expect(initialRes.status).toBe(200);
      const initialJson = (await initialRes.json()) as { ok: boolean; data: { toursSeen: string[] } };
      expect(initialJson.ok).toBe(true);
      expect(initialJson.data.toursSeen).toEqual([]);

      const putRes = await server1.app.request('/api/v1/onboarding/tours-seen', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          toursSeen: [' home ', 'studio', 'home', 'canvas', 'studio '],
        }),
      });
      expect(putRes.status).toBe(200);
      const putJson = (await putRes.json()) as { ok: boolean; data: { toursSeen: string[] } };
      expect(putJson.ok).toBe(true);
      expect(putJson.data.toursSeen).toEqual(['home', 'studio', 'canvas']);
    } finally {
      server1.close();
    }

    // 模拟桌面端重启并分配新随机端口，验证 SQLite 中 tours_seen 仍持久生效
    const server2 = createCutDeskServer({
      dataDir,
      dbPath,
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      const persistedRes = await server2.app.request('/api/v1/onboarding/tours-seen');
      expect(persistedRes.status).toBe(200);
      const persistedJson = (await persistedRes.json()) as { ok: boolean; data: { toursSeen: string[] } };
      expect(persistedJson.data.toursSeen).toEqual(['home', 'studio', 'canvas']);

      // 清空重置
      const resetRes = await server2.app.request('/api/v1/onboarding/tours-seen', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toursSeen: [] }),
      });
      expect(resetRes.status).toBe(200);
      const resetJson = (await resetRes.json()) as { ok: boolean; data: { toursSeen: string[] } };
      expect(resetJson.data.toursSeen).toEqual([]);
    } finally {
      server2.close();
    }
  });

  it('严格拦截空项、超长 ID、超限数量与非法 JSON 请求体', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      // 1. 超过 64 项数组上限
      const overLimit = Array.from({ length: 65 }, (_, i) => `tour_${i}`);
      const overRes = await server.app.request('/api/v1/onboarding/tours-seen', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toursSeen: overLimit }),
      });
      expect(overRes.status).toBe(400);
      const overJson = (await overRes.json()) as { ok: boolean; error: { code: string } };
      expect(overJson.ok).toBe(false);
      expect(overJson.error.code).toBe('VALIDATION_ERROR');

      // 2. 单个 ID 超过 64 字符
      const longIdRes = await server.app.request('/api/v1/onboarding/tours-seen', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toursSeen: ['a'.repeat(65)] }),
      });
      expect(longIdRes.status).toBe(400);

      // 3. 仅空白字符
      const blankRes = await server.app.request('/api/v1/onboarding/tours-seen', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toursSeen: ['   '] }),
      });
      expect(blankRes.status).toBe(400);

      // 4. 非法 JSON 文本
      const badJsonRes = await server.app.request('/api/v1/onboarding/tours-seen', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: '{invalid',
      });
      expect(badJsonRes.status).toBe(400);
    } finally {
      server.close();
    }
  });
});
