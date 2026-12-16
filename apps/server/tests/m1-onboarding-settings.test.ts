import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { createCutDeskServer } from '../src/app.js';
import {
  assetRelations,
  assets,
  episodes,
  scenes,
  shotAssetRefs,
  shots,
  systemSettings,
  usageLedger,
} from '../src/db/schema/index.js';
import { buildAwsSigV4PutHeaders, S3_BUCKETS_SETTING_KEY } from '../src/security/s3-signer.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-m1-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('M1.1 开拍向导、内置演示样片、S3 临时桶、云赠金校准与算力市场', () => {
  it('一键幂等载入内置演示样片《青云问剑》，完整写入生产图谱且媒体引用自动受 GC 守卫保护', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      const firstLoad = await server.app.request('/api/v1/onboarding/load-sample', {
        method: 'POST',
      });
      expect(firstLoad.status).toBe(201);
      const loaded = (await firstLoad.json()) as {
        data: { projectId: string; assetCount: number; shotCount: number; alreadyExisted: boolean };
      };
      expect(loaded.data.alreadyExisted).toBe(false);
      expect(loaded.data.assetCount).toBe(3);
      expect(loaded.data.shotCount).toBe(4);

      // 校验数据库生产图谱完整落盘
      const projectId = loaded.data.projectId;
      expect(server.db.select().from(assets).where(eq(assets.projectId, projectId)).all()).toHaveLength(3);
      expect(server.db.select().from(episodes).where(eq(episodes.projectId, projectId)).all()).toHaveLength(1);
      expect(server.db.select().from(scenes).all()).toHaveLength(2);
      expect(server.db.select().from(shots).all()).toHaveLength(4);
      const allRefs = server.db.select().from(shotAssetRefs).all();
      expect(allRefs).toHaveLength(9);
      expect(allRefs.every((r) => /^ref_[0-9A-Za-z]{20,}$/.test(r.id))).toBe(true);
      const allRelations = server.db.select().from(assetRelations).all();
      expect(allRelations).toHaveLength(1);
      expect(allRelations[0]?.id).toMatch(/^rel_[0-9A-Za-z]{20,}$/);

      // 幂等二次载入复用已有样片不重复创建
      const secondLoad = await server.app.request('/api/v1/onboarding/load-sample', {
        method: 'POST',
      });
      expect(secondLoad.status).toBe(200);
      const secondJson = (await secondLoad.json()) as {
        data: { projectId: string; alreadyExisted: boolean };
      };
      expect(secondJson.data.alreadyExisted).toBe(true);
      expect(secondJson.data.projectId).toBe(projectId);

      // 校验生产图谱引用保护 MediaGcGuard：被角色主定妆卡引用的媒体禁止删除
      const pngBuf = await sharp({
        create: { width: 320, height: 320, channels: 3, background: { r: 240, g: 240, b: 240 } },
      })
        .png()
        .toBuffer();
      const mediaRef = await server.mediaIngest.ingest({
        projectId,
        mediaKind: 'image',
        mimeType: 'image/png',
        buffer: pngBuf,
      });
      const firstAsset = server.db.select().from(assets).where(eq(assets.projectId, projectId)).get()!;
      server.db
        .update(assets)
        .set({ identityPortraitMediaId: mediaRef.id })
        .where(eq(assets.id, firstAsset.id))
        .run();

      const gcBlocked = server.mediaGc.deleteIfUnreferenced(mediaRef.id);
      expect(gcBlocked.deletedRecord).toBe(false);
      expect(gcBlocked.activeReferenceCount).toBe(1);

      // 完成开拍向导并校验状态
      const completeRes = await server.app.request('/api/v1/onboarding/complete', { method: 'POST' });
      expect(completeRes.status).toBe(200);
      const statusJson = (await (await server.app.request('/api/v1/onboarding/status')).json()) as {
        data: { completed: boolean; sampleProjectId: string };
      };
      expect(statusJson.data.completed).toBe(true);
      expect(statusJson.data.sampleProjectId).toBe(projectId);
    } finally {
      server.close();
    }
  });

  it('S3 临时桶密钥加密落库、AWS SigV4 签名规范、云赠金校准叠加流水与算力市场离线回退', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      // 1. S3 / R2 临时桶加密落库 + 接口仅返掩码
      const addBucketRes = await server.app.request('/api/v1/settings/s3-buckets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'r2-default',
          name: 'Cloudflare R2 中转桶',
          endpoint: 'https://account123.r2.cloudflarestorage.com',
          bucket: 'cutdesk-temp',
          region: 'auto',
          accessKeyId: 'AKIAEXAMPLE123456',
          secretAccessKey: 'super-secret-r2-key-9999',
          publicBaseUrl: 'https://cdn.example.com',
        }),
      });
      expect(addBucketRes.status).toBe(201);
      const bucketJson = (await addBucketRes.json()) as {
        data: { maskedAccessKeyId: string; hasSecretAccessKey: boolean };
      };
      expect(bucketJson.data.hasSecretAccessKey).toBe(true);
      expect(bucketJson.data.maskedAccessKeyId).toBe('AKIA****3456');

      const rawSetting = server.db
        .select()
        .from(systemSettings)
        .where(eq(systemSettings.key, S3_BUCKETS_SETTING_KEY))
        .get()!;
      expect(rawSetting.valueJson).toContain('enc:v1:');
      expect(rawSetting.valueJson).not.toContain('super-secret-r2-key-9999');

      // 验证 AWS SigV4 签名头完整合规
      const signed = buildAwsSigV4PutHeaders({
        endpointUrl: 'https://account123.r2.cloudflarestorage.com',
        bucket: 'cutdesk-temp',
        objectKey: 'cutdesk-staging/ab/test.png',
        region: 'auto',
        accessKeyId: 'AKIAEXAMPLE123456',
        secretAccessKey: 'super-secret-r2-key-9999',
        mimeType: 'image/png',
        payloadBytes: Buffer.from('hello'),
        now: new Date('2026-12-10T10:00:00.000Z'),
      });
      expect(signed.headers['x-amz-date']).toBe('20261210T100000Z');
      expect(signed.headers['Authorization']).toMatch(
        /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE123456\/20261210\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[a-f0-9]{64}$/,
      );

      // 2. 创建带云赠金校准的渠道并写入增量 usage_ledger 验证精准计算 + GCP 直达链接
      const calibratedAt = '2026-12-10T08:00:00.000Z';
      const provRes = await server.app.request('/api/v1/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'openai-compat',
          name: 'Vertex 赠金渠道',
          modality: 'video',
          baseUrl: 'https://vertex.example.com',
          defaultModel: 'veo-3',
          budget: {
            budgetUsd: 300,
            calibratedSpentUsd: 50,
            calibratedAt,
            billingAccountId: '01ABCD-EF2345-678901',
          },
        }),
      });
      const provData = (await provRes.json()) as { data: { id: string } };

      server.db
        .insert(usageLedger)
        .values([
          {
            id: 'usg_old',
            jobId: null,
            providerConfigId: provData.data.id,
            modality: 'video',
            modelId: 'veo-3',
            unitType: 'video_second',
            unitCount: 10,
            costUsd: 20, // 早于校准时刻，不重复计入
            createdAt: '2026-12-09T08:00:00.000Z',
          },
          {
            id: 'usg_new',
            jobId: null,
            providerConfigId: provData.data.id,
            modality: 'video',
            modelId: 'veo-3',
            unitType: 'video_second',
            unitCount: 12,
            costUsd: 12.5,
            createdAt: '2026-12-10T09:00:00.000Z',
          },
        ])
        .run();

      const budgetRes = await server.app.request(`/api/v1/settings/budget/${provData.data.id}`);
      expect(budgetRes.status).toBe(200);
      const budgetJson = (await budgetRes.json()) as {
        data: {
          incrementalLedgerUsd: number;
          snapshot: { totalSpentUsd: number; remainingUsd: number; creditsPortalUrl: string };
        };
      };
      expect(budgetJson.data.incrementalLedgerUsd).toBe(12.5);
      expect(budgetJson.data.snapshot.totalSpentUsd).toBe(62.5);
      expect(budgetJson.data.snapshot.remainingUsd).toBe(237.5);
      expect(budgetJson.data.snapshot.creditsPortalUrl).toBe(
        'https://console.cloud.google.com/billing/01ABCD-EF2345-678901/credits',
      );

      // 3. 算力市场目录接口（未配置远端时返回开源中立模板）
      const marketRes = await server.app.request('/api/v1/marketplace/catalog');
      expect(marketRes.status).toBe(200);
      const marketJson = (await marketRes.json()) as {
        data: { source: string; catalog: { partners: unknown[] } };
      };
      expect(marketJson.data.source).toBe('fallback_neutral');
      expect(marketJson.data.catalog.partners.length).toBeGreaterThanOrEqual(4);
    } finally {
      server.close();
    }
  });

  it('SigV4 单次 RFC3986 编码（零 %25 双重编码）、OSS/COS Virtual-Hosted、S3 删除引用保护、非 UTC 赠金归一化与模型探测路由', async () => {
    // 1. 含中文、空格与感叹号的 objectKey 不允许出现 %25 双重编码
    const signedUnicode = buildAwsSigV4PutHeaders({
      endpointUrl: 'https://account123.r2.cloudflarestorage.com',
      bucket: 'cutdesk-temp',
      objectKey: 'cutdesk-staging/角色 1/定妆!.png',
      region: 'auto',
      addressingStyle: 'path',
      accessKeyId: 'AKIAEXAMPLE123456',
      secretAccessKey: 'super-secret-r2-key-9999',
      mimeType: 'image/png',
      payloadBytes: Buffer.from('hello'),
      now: new Date('2026-12-10T10:00:00.000Z'),
    });
    expect(signedUnicode.uploadUrl).toContain('%E8%A7%92%E8%89%B2%201/%E5%AE%9A%E5%A6%86%21.png');
    expect(signedUnicode.uploadUrl).not.toContain('%25');

    // 2. Virtual-Hosted-Style（阿里云 OSS / 腾讯云 COS）：自动前置桶名且路径不重复拼 /<bucket>/
    const signedOss = buildAwsSigV4PutHeaders({
      endpointUrl: 'https://oss-cn-hangzhou.aliyuncs.com',
      bucket: 'my-drama',
      objectKey: 'cutdesk-staging/ab/frame.png',
      region: 'cn-hangzhou',
      addressingStyle: 'virtual-hosted',
      accessKeyId: 'AKIAEXAMPLE123456',
      secretAccessKey: 'super-secret-oss-key',
      mimeType: 'image/png',
      payloadBytes: Buffer.from('oss'),
      now: new Date('2026-12-10T10:00:00.000Z'),
    });
    expect(signedOss.uploadUrl).toBe(
      'https://my-drama.oss-cn-hangzhou.aliyuncs.com/cutdesk-staging/ab/frame.png',
    );

    // 若用户已填虚拟主机域名，绝不重复拼 bucket.bucket.host
    const signedOssPrePrefixed = buildAwsSigV4PutHeaders({
      endpointUrl: 'https://my-drama.oss-cn-hangzhou.aliyuncs.com',
      bucket: 'my-drama',
      objectKey: 'cutdesk-staging/ab/frame.png',
      region: 'cn-hangzhou',
      addressingStyle: 'virtual-hosted',
      accessKeyId: 'AKIAEXAMPLE123456',
      secretAccessKey: 'super-secret-oss-key',
      mimeType: 'image/png',
      payloadBytes: Buffer.from('oss'),
      now: new Date('2026-12-10T10:00:00.000Z'),
    });
    expect(signedOssPrePrefixed.uploadUrl).toBe(signedOss.uploadUrl);
    expect(signedOssPrePrefixed.headers['Authorization']).toBe(signedOss.headers['Authorization']);

    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      // 3. S3 临时桶被视频渠道引用时禁止删除（409 Conflict）
      const createBucket = await server.app.request('/api/v1/settings/s3-buckets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'oss-cn',
          name: '阿里云 OSS 中转桶',
          endpoint: 'https://oss-cn-hangzhou.aliyuncs.com',
          bucket: 'my-drama',
          region: 'cn-hangzhou',
          addressingStyle: 'virtual-hosted',
          accessKeyId: 'LTAI5T12345678',
          secretAccessKey: 'oss-secret-xyz',
          publicBaseUrl: 'https://cdn.drama.example.com',
        }),
      });
      expect(createBucket.status).toBe(201);

      const createProv = await server.app.request('/api/v1/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'openai-compat',
          name: 'OSS 中转视频渠道',
          modality: 'video',
          baseUrl: 'https://relay.example.com',
          relayProfile: {
            wireProfileId: 'openai-videos-v1',
            mediaTransport: { mode: 's3-compatible-staging', bucketProfileId: 'oss-cn' },
          },
          budget: {
            budgetUsd: 100,
            calibratedSpentUsd: 10,
            // 传入 +08:00 偏移（等价于 UTC 2026-12-10T08:00:00.000Z）验证归一化
            calibratedAt: '2026-12-10T16:00:00+08:00',
          },
        }),
      });
      expect(createProv.status).toBe(201);
      const provJson = (await createProv.json()) as { data: { id: string } };

      const blockedDel = await server.app.request('/api/v1/settings/s3-buckets/oss-cn', {
        method: 'DELETE',
      });
      expect(blockedDel.status).toBe(409);

      // 4. 验证 +08:00 赠金校准时刻归一化为 UTC 后精准过滤流水
      server.db
        .insert(usageLedger)
        .values([
          {
            id: 'usg_tz_before',
            jobId: null,
            providerConfigId: provJson.data.id,
            modality: 'video',
            modelId: 'seedance-2.5',
            unitType: 'video_second',
            unitCount: 5,
            costUsd: 5,
            createdAt: '2026-12-10T07:30:00.000Z', // 早于 08:00Z，不应计入
          },
          {
            id: 'usg_tz_after',
            jobId: null,
            providerConfigId: provJson.data.id,
            modality: 'video',
            modelId: 'seedance-2.5',
            unitType: 'video_second',
            unitCount: 8,
            costUsd: 8,
            createdAt: '2026-12-10T08:30:00.000Z', // 晚于 08:00Z，必须计入
          },
        ])
        .run();

      const tzBudget = (await (
        await server.app.request(`/api/v1/settings/budget/${provJson.data.id}`)
      ).json()) as { data: { incrementalLedgerUsd: number; snapshot: { totalSpentUsd: number } } };
      expect(tzBudget.data.incrementalLedgerUsd).toBe(8);
      expect(tzBudget.data.snapshot.totalSpentUsd).toBe(18);

      // 5. GET /api/v1/providers/:id/models 路由可用
      const mockProvRes = await server.app.request('/api/v1/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'mock-studio',
          name: '本地演练通道',
          modality: 'video',
        }),
      });
      const mockProv = (await mockProvRes.json()) as { data: { id: string } };
      const modelsRes = await server.app.request(`/api/v1/providers/${mockProv.data.id}/models`);
      expect(modelsRes.status).toBe(200);
      const modelsJson = (await modelsRes.json()) as { ok: boolean; data: unknown[] };
      expect(modelsJson.ok).toBe(true);
      expect(Array.isArray(modelsJson.data)).toBe(true);
    } finally {
      server.close();
    }
  });
});
