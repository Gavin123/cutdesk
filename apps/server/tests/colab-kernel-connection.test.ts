import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { safeFetch } from '../src/security/ssrf.js';
import { ColabRuntimeGoneError } from '../src/colab/colab-kernel-connection.js';
import { executePythonOnRuntime, writeFileToRuntime, type ColabActiveRuntime } from '../src/colab/colab-runtime-exec.js';
import { ColabConnectionClosed } from '../src/colab/colab-bootstrap-task.js';

vi.mock('../src/security/ssrf.js', () => ({ safeFetch: vi.fn() }));
vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn(async () => undefined) }));

function runtime(): ColabActiveRuntime {
  return {
    endpoint: 'example', accountAlias: 'test', accelerator: 'A100', variant: 1, machineShape: 1, apiSource: 'official_api',
    proxy: { url: 'https://example.invalid', token: 'test-only', expiresAtMs: 10000, tokenExpiresInSeconds: 10 },
  };
}

const request = vi.mocked(safeFetch);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  request.mockReset();
});

describe('Colab 内核连接与任务提交边界', () => {
  it('只在握手前失败时重连，上传只提交一次', async () => {
    request.mockResolvedValueOnce(Response.json([{ id: 'one', execution_state: 'idle' }]))
      .mockResolvedValueOnce(Response.json({ id: 'one', execution_state: 'idle' }));
    let connections = 0;
    const send = vi.fn();
    class Socket extends EventTarget {
      readonly readyState = 3;
      constructor() {
        super();
        connections++;
        queueMicrotask(() => this.dispatchEvent(new Event(connections === 1 ? 'error' : 'open')));
      }
      send(raw: string) {
        send();
        const parent = JSON.parse(raw).header;
        for (const [msg_type, content] of [['execute_reply', { status: 'ok' }], ['status', { execution_state: 'idle' }]]) {
          this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ header: { msg_type }, parent_header: parent, content }) }));
        }
      }
    }
    vi.stubGlobal('WebSocket', Socket);
    await writeFileToRuntime(runtime(), '/tmp/test.sh', Buffer.from('test'), 0o755);
    expect(connections).toBe(2);
    expect(send).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]![1]?.timeoutMs).toBe(60_000);
    expect(delay).toHaveBeenCalledWith(5000, undefined, expect.any(Object));
  });

  it('网关暂不可用时最多重试两次，不能跳过查询直接创建', async () => {
    request.mockImplementation(async () => new Response(null, { status: 503 }));
    await expect(executePythonOnRuntime(runtime(), 'pass')).rejects.toThrow('读取内核列表失败');
    expect(request).toHaveBeenCalledTimes(3);
    expect(request.mock.calls.every(([, options]) => !options?.method)).toBe(true);
  });

  it.each([401, 403, 429])('HTTP %i 不重连', async status => {
    request.mockResolvedValueOnce(new Response(null, { status }));
    await expect(executePythonOnRuntime(runtime(), 'pass')).rejects.toThrow('HTTP ' + status);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('内核创建结果不确定时禁止重复创建', async () => {
    request.mockResolvedValueOnce(Response.json([])).mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(executePythonOnRuntime(runtime(), 'pass')).rejects.toThrow('创建结果未确认');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('请求已发送后断线不重放、不打断内核', async () => {
    request.mockResolvedValueOnce(Response.json([{ id: 'one', execution_state: 'idle' }]));
    class Socket extends EventTarget {
      readonly readyState = 3;
      constructor() { super(); queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
      send() { queueMicrotask(() => this.dispatchEvent(new Event('error'))); }
    }
    vi.stubGlobal('WebSocket', Socket);
    await expect(executePythonOnRuntime(runtime(), 'pass')).rejects.toBeInstanceOf(ColabConnectionClosed);
    expect(request).toHaveBeenCalledTimes(1);
    expect(delay).not.toHaveBeenCalled();
  });

  it('重连等待时取消不再请求实例', async () => {
    const ctrl = new AbortController();
    request.mockResolvedValueOnce(new Response(null, { status: 502 }));
    await expect(executePythonOnRuntime(runtime(), 'pass', {
      signal: ctrl.signal, onRetry: () => ctrl.abort(new Error('已取消')),
    })).rejects.toThrow('已取消');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('内核列表返回 HTTP 404 时抛出 ColabRuntimeGoneError 并附带摘要', async () => {
    request.mockResolvedValueOnce(new Response('Runtime proxy not found', { status: 404 }));
    await expect(executePythonOnRuntime(runtime(), 'pass')).rejects.toThrow(ColabRuntimeGoneError);
  });

  it('已有内核查询 404 且根列表同为 404 时识别为整机代理失联', async () => {
    const rt = { ...runtime(), kernelId: 'k_old', sessionId: 's_old' };
    request
      .mockResolvedValueOnce(new Response('not found', { status: 404 }))
      .mockResolvedValueOnce(new Response('<title>404 Runtime Gone</title>', { status: 404 }));
    await expect(executePythonOnRuntime(rt, 'pass')).rejects.toThrow(ColabRuntimeGoneError);
    expect(rt.kernelId).toBeUndefined();
  });
});
