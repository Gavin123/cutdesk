import { describe, expect, it } from 'vitest';
import {
  createFishAudioPlugin,
  extractHttpFailure,
  extractVideoPollResult,
  extractVideoSubmitResult,
  joinBaseUrl,
  normalizeUpstreamTaskStatus,
  unwrapNestedErrorMessage,
} from '../src/index.js';

describe('L5 通用响应提取、状态归一化与嵌套错误/HTML 解包器', () => {
  it('能把 Cloudflare 524/502 整页 HTML 错误转为简洁可读中文并标记可重试', () => {
    const cf524 = extractHttpFailure({
      status: 524,
      ok: false,
      headers: { 'content-type': 'text/html' },
      bodyText:
        '<!DOCTYPE html><html><head><title>gateway.example.com | 524: A timeout occurred</title></head><body>Cloudflare Ray ID: 123</body></html>',
    });
    expect(cf524.code).toBe('PROVIDER_TIMEOUT');
    expect(cf524.retryable).toBe(true);
    expect(cf524.message).toContain('HTTP 524');

    const cf502 = extractHttpFailure({
      status: 502,
      ok: false,
      headers: {},
      bodyText: '<html><head><title>502 Bad Gateway</title></head><body>nginx</body></html>',
    });
    expect(cf502.code).toBe('PROVIDER_UPSTREAM_ERROR');
    expect(cf502.message).toContain('502');
  });

  it('递归解包 JSON-in-string 嵌套错误与 FAILED: 前缀', () => {
    const nested = {
      error: {
        message: 'FAILED: {"code":400,"msg":"内容触发安全策略：敏感词拦截"}',
      },
    };
    expect(unwrapNestedErrorMessage(nested)).toBe('内容触发安全策略：敏感词拦截');

    const rateLimit = extractHttpFailure({
      status: 429,
      ok: false,
      headers: {},
      bodyText: JSON.stringify({ error: { message: 'Rate limit exceeded' } }),
    });
    expect(rateLimit.code).toBe('PROVIDER_RATE_LIMITED');
    expect(rateLimit.retryable).toBe(true);
  });

  it('统一归一化多厂商状态并同时兼容同步直返与异步轮询结构', () => {
    expect(normalizeUpstreamTaskStatus('SUBMITTED')).toBe('queued');
    expect(normalizeUpstreamTaskStatus('in_progress')).toBe('polling');
    expect(normalizeUpstreamTaskStatus('FINISHED')).toBe('succeeded');
    expect(normalizeUpstreamTaskStatus('REJECTED')).toBe('failed');

    const syncRes = extractVideoSubmitResult(
      { data: { output: { video_url: 'https://cdn.example.com/sync.mp4' } } },
      'compiled prompt',
      [],
    );
    expect(syncRes.status).toBe('succeeded');
    expect(syncRes.videoUrl).toBe('https://cdn.example.com/sync.mp4');

    const asyncRes = extractVideoSubmitResult({ data: { task_id: 'tsk_42' } }, 'compiled prompt', []);
    expect(asyncRes.status).toBe('queued');
    expect(asyncRes.externalTaskId).toBe('tsk_42');

    const pollRunning = extractVideoPollResult({
      data: { status: 'processing', progress: '60%' },
    });
    expect(pollRunning).toEqual({ status: 'polling', progressPct: 60 });

    const pollFailed = extractVideoPollResult({
      status: 'failed',
      fail_reason: 'FAILED: 画面审核未通过',
    });
    expect(pollFailed.status).toBe('failed');
    expect(pollFailed.errorMessage).toBe('画面审核未通过');

    expect(() =>
      extractVideoSubmitResult({ status: 'queued' }, 'compiled prompt', []),
    ).toThrow('未返回视频产物或有效任务 ID');
  });

  it('拦截 HTTP 200 业务失败、正确区分 progress=1(1%) 与 0.65(65%)、并拦截无产物成功态', () => {
    // HTTP 200 携带 id 但 status=failed 时直接按业务失败抛错，不误入 queued
    expect(() =>
      extractVideoSubmitResult(
        { id: 'tsk_fail', status: 'failed', error: { message: '账户余额不足' } },
        'compiled prompt',
        [],
      ),
    ).toThrow('账户余额不足');

    // 兼容数字型 task_id
    const numericId = extractVideoSubmitResult({ id: 98765, status: 'pending' }, 'compiled prompt', []);
    expect(numericId.externalTaskId).toBe('98765');

    // progress=1 代表 1% 而非 100%；0.65 与 "0.45" 按小数比例换算
    expect(extractVideoPollResult({ status: 'running', progress: 1 }).progressPct).toBe(1);
    expect(extractVideoPollResult({ status: 'running', progress: 0.65 }).progressPct).toBe(65);
    expect(extractVideoPollResult({ status: 'running', progress: '0.45' }).progressPct).toBe(45);

    // 上游标 succeeded 但未返视频地址时 Fail-Fast 报错
    const emptySuccess = extractVideoPollResult({ status: 'succeeded' });
    expect(emptySuccess.status).toBe('failed');
    expect(emptySuccess.errorMessage).toContain('未返回视频 URL 或 Base64');
  });

  it('joinBaseUrl 兼容 /v4 等显式版本路径不拼出 /v4/v1，Fish Audio 剥离尾部 /v1/tts 后精准探测 /model', async () => {
    expect(joinBaseUrl('https://open.bigmodel.cn/api/coding/paas/v4', '/v1/chat/completions')).toBe(
      'https://open.bigmodel.cn/api/coding/paas/v4/chat/completions',
    );
    expect(joinBaseUrl('https://open.bigmodel.cn/api/coding/paas/v4', '/v1/models')).toBe(
      'https://open.bigmodel.cn/api/coding/paas/v4/models',
    );
    expect(joinBaseUrl('https://api.example.com/v1', '/v1/models')).toBe(
      'https://api.example.com/v1/models',
    );

    const visited: string[] = [];
    const plugin = createFishAudioPlugin();
    const probe = await plugin.probeConnection({
      config: {
        id: 'cfg_fish_norm',
        providerId: 'fish-audio',
        name: 'Fish Audio',
        modality: 'tts',
        baseUrl: 'https://api.fish.audio/v1/tts',
        apiKey: 'fa_test',
        isLocalService: false,
        defaultModel: 'speech-1.6',
        relayProfile: null,
        pricingSettings: null,
        budget: null,
        extraConfig: {},
      },
      httpClient: {
        async request(req) {
          visited.push(req.url);
          return { status: 200, ok: true, headers: {}, bodyText: JSON.stringify({ total: 5, items: [] }) };
        },
      },
      mediaProcessor: {
        async optimizeImage() {
          throw new Error('unused');
        },
        async optimizeVideo() {
          throw new Error('unused');
        },
        async readBase64() {
          throw new Error('unused');
        },
      },
    });
    expect(probe.ok).toBe(true);
    expect(visited[0]).toBe('https://api.fish.audio/model?page_size=5');
  });
});
