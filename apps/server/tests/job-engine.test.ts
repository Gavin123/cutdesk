import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProviderError } from '@cutdesk/providers';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/client.js';
import { runAutoMigrations } from '../src/db/migrate.js';
import { jobs, providerConfigs } from '../src/db/schema/foundation.js';
import { JobBatchBarrier } from '../src/engine/batch-barrier.js';
import { DurableJobEngine } from '../src/engine/job-engine.js';
import { SseHub } from '../src/engine/sse-hub.js';
import { createLogger } from '../src/security/logger.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-job-test-'));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('等待异步任务状态超时');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('DurableJobEngine 持久化任务引擎（恢复续跑 / 429 退避 / 取消 / 并发 / Epoch CAS / 批次屏障）', () => {
  it('支持 429 指数退避重试成功、进度 10% 关口写盘节流与 Epoch CAS 防乱序写回校验', async () => {
    const dataDir = createTempDir();
    const dbPath = path.join(dataDir, 'cutdesk.db');
    const handle = openDatabase(dbPath);
    runAutoMigrations(handle, { dataDir, dbPath });

    const sseHub = new SseHub({ heartbeatIntervalMs: 0 });
    const barrier = new JobBatchBarrier(handle.db, sseHub);
    const engine = new DurableJobEngine(handle.db, sseHub, barrier, createLogger('silent'), {
      pollIntervalMs: 20,
      baseBackoffMs: 25,
    });

    try {
      let currentShotEpoch = 5;
      let calls = 0;
      let casMatched = true;
      const sseProgresses: number[] = [];
      sseHub.subscribe((evt) => {
        if (evt.payload.type === 'job.progress') {
          sseProgresses.push(evt.payload.progressPct);
        }
      });

      engine.registerHandler('image_generate', {
        async execute(ctx) {
          calls += 1;
          if (calls === 1) {
            throw new ProviderError('PROVIDER_RATE_LIMITED', '上游限流 429', { retryable: true });
          }
          ctx.reportProgress(12, '渲染中');
          ctx.reportProgress(15, '细节中');
          ctx.reportProgress(18, '仍处于 10% 档内');
          // 模拟期间用户已修改分镜触发了新版生成（epoch 从 5 升至 6）
          currentShotEpoch = 6;
          casMatched = ctx.verifyEpochCas(() => currentShotEpoch);
          return { kind: 'succeeded', result: { takeSaved: true, casApplied: casMatched } };
        },
      });

      const job = engine.enqueue({
        projectId: 'prj_01JOBTEST1',
        jobType: 'image_generate',
        initiator: 'user',
        targetEntityType: 'shot',
        targetEntityId: 'sht_01SHOT01',
        expectedEpoch: 5,
      });

      await waitFor(() => engine.getJob(job.id)?.status === 'succeeded');
      const finalJob = engine.getJob(job.id)!;
      expect(calls).toBe(2);
      expect(casMatched).toBe(false);
      expect(finalJob.result).toEqual({ takeSaved: true, casApplied: false });
      expect(sseProgresses).toEqual([12, 15, 18]);
    } finally {
      engine.close();
      sseHub.close();
      handle.close();
    }
  });

  it('服务模拟重启后自动续跑 polling 状态任务，且支持实时取消与 BatchBarrier 零轮询终态唤醒', async () => {
    const dataDir = createTempDir();
    const dbPath = path.join(dataDir, 'cutdesk.db');
    const handle1 = openDatabase(dbPath);
    runAutoMigrations(handle1, { dataDir, dbPath });

    // 预置一条重启前已处于 polling 态的长视频任务
    const now = new Date().toISOString();
    handle1.db
      .insert(jobs)
      .values({
        id: 'job_01RECOVER1',
        projectId: 'prj_01JOBTEST2',
        jobType: 'video_generate',
        status: 'polling',
        initiator: 'director',
        batchId: 'batch_recover_01',
        externalTaskId: 'ext_vid_888',
        payloadJson: '{}',
        progressPct: 30,
        progressMsg: '渲染中',
        attempts: 1,
        maxAttempts: 3,
        nextRunAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    handle1.close();

    // 模拟重启：新开 SQLite 与全新 DurableJobEngine 实例
    const handle2 = openDatabase(dbPath);
    const sseHub = new SseHub({ heartbeatIntervalMs: 0 });
    const barrier = new JobBatchBarrier(handle2.db, sseHub);
    const engine = new DurableJobEngine(handle2.db, sseHub, barrier, createLogger('silent'), {
      pollIntervalMs: 20,
      baseBackoffMs: 20,
    });

    try {
      let batchSummaryDone = false;
      barrier.onBatchComplete('batch_recover_01', (summary) => {
        if (summary.isTerminal && summary.succeeded === 1 && summary.cancelled === 1) {
          batchSummaryDone = true;
        }
      });

      let pollCount = 0;
      let cancelCalledFor = '';
      engine.registerHandler('video_generate', {
        async execute(ctx) {
          return { kind: 'polling', externalTaskId: `ext_new_${ctx.job.id}` };
        },
        async poll(externalTaskId) {
          if (externalTaskId === 'ext_vid_888') {
            pollCount += 1;
            if (pollCount < 2) return { status: 'polling', progressPct: 65 };
            return { status: 'succeeded', result: { videoUrl: 'https://cdn.example.com/ok.mp4' } };
          }
          return { status: 'polling', progressPct: 20 };
        },
        async cancel(externalTaskId) {
          cancelCalledFor = externalTaskId;
        },
      });

      const cancelTarget = engine.enqueue({
        projectId: 'prj_01JOBTEST2',
        jobType: 'video_generate',
        initiator: 'director',
        batchId: 'batch_recover_01',
      });

      const recovered = engine.recoverInFlightJobs();
      expect(recovered).toBeGreaterThanOrEqual(1);

      await waitFor(() => engine.getJob(cancelTarget.id)?.status === 'polling');
      await engine.cancelJob(cancelTarget.id);

      await waitFor(() => engine.getJob('job_01RECOVER1')?.status === 'succeeded');
      await waitFor(() => batchSummaryDone);

      expect(cancelCalledFor).toBe(`ext_new_${cancelTarget.id}`);
      expect(engine.getJob(cancelTarget.id)?.status).toBe('cancelled');
      expect(engine.getJob('job_01RECOVER1')?.result).toEqual({
        videoUrl: 'https://cdn.example.com/ok.mp4',
      });
    } finally {
      engine.close();
      sseHub.close();
      handle2.close();
    }
  });

  it('严格遵守渠道级 concurrency_limit 并发信号量限流', async () => {
    const dataDir = createTempDir();
    const dbPath = path.join(dataDir, 'cutdesk.db');
    const handle = openDatabase(dbPath);
    runAutoMigrations(handle, { dataDir, dbPath });

    const now = new Date().toISOString();
    handle.db
      .insert(providerConfigs)
      .values({
        id: 'cfg_01LIMIT1',
        providerId: 'mock-studio',
        name: '单并发渠道',
        modality: 'video',
        concurrencyLimit: 1,
        enabled: true,
        isLocalService: false,
        extraConfigJson: '{}',
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const sseHub = new SseHub({ heartbeatIntervalMs: 0 });
    const barrier = new JobBatchBarrier(handle.db, sseHub);
    const engine = new DurableJobEngine(handle.db, sseHub, barrier, createLogger('silent'), {
      pollIntervalMs: 15,
    });

    try {
      let currentRunning = 0;
      let peakRunning = 0;
      engine.registerHandler('tts_synthesize', {
        async execute() {
          currentRunning += 1;
          peakRunning = Math.max(peakRunning, currentRunning);
          await new Promise((r) => setTimeout(r, 40));
          currentRunning -= 1;
          return { kind: 'succeeded', result: { ok: true } };
        },
      });

      const j1 = engine.enqueue({
        projectId: 'prj_01CONC1',
        jobType: 'tts_synthesize',
        initiator: 'user',
        providerConfigId: 'cfg_01LIMIT1',
      });
      const j2 = engine.enqueue({
        projectId: 'prj_01CONC1',
        jobType: 'tts_synthesize',
        initiator: 'user',
        providerConfigId: 'cfg_01LIMIT1',
      });

      await waitFor(
        () =>
          engine.getJob(j1.id)?.status === 'succeeded' &&
          engine.getJob(j2.id)?.status === 'succeeded',
      );
      expect(peakRunning).toBe(1);
    } finally {
      engine.close();
      sseHub.close();
      handle.close();
    }
  });

  it('polling 阶段持续遇可重试错误会递增 attempts 并在达到 maxAttempts 后终结为 failed（无死循环）', async () => {
    const dataDir = createTempDir();
    const dbPath = path.join(dataDir, 'cutdesk.db');
    const handle = openDatabase(dbPath);
    runAutoMigrations(handle, { dataDir, dbPath });

    const sseHub = new SseHub({ heartbeatIntervalMs: 0 });
    const barrier = new JobBatchBarrier(handle.db, sseHub);
    const engine = new DurableJobEngine(handle.db, sseHub, barrier, createLogger('silent'), {
      pollIntervalMs: 15,
      baseBackoffMs: 15,
    });

    try {
      let pollTries = 0;
      engine.registerHandler('video_generate', {
        async execute() {
          return { kind: 'polling', externalTaskId: 'ext_flaky_poll' };
        },
        async poll() {
          pollTries += 1;
          throw new ProviderError('PROVIDER_RATE_LIMITED', '轮询 429 限流', { retryable: true });
        },
      });

      const job = engine.enqueue({
        projectId: 'prj_01POLLRETRY',
        jobType: 'video_generate',
        initiator: 'user',
        maxAttempts: 3,
      });

      await waitFor(() => engine.getJob(job.id)?.status === 'failed');
      const failedJob = engine.getJob(job.id)!;
      expect(failedJob.status).toBe('failed');
      expect(failedJob.errorCode).toBe('PROVIDER_RATE_LIMITED');
      expect(pollTries).toBe(2); // execute 占第 1 次，poll 重试 1 次后第 2 次触顶失败
    } finally {
      engine.close();
      sseHub.close();
      handle.close();
    }
  });
});
