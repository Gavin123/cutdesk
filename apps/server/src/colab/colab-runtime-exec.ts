import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SafeHttpClientPort } from '@cutdesk/providers';
import { safeFetch } from '../security/ssrf.js';
import { ColabConnectionClosed, runBootstrapTask } from './colab-bootstrap-task.js';
import { queryColabCcuAndAssignments, type ColabRuntimeDetail } from './colab-client.js';
import {
  ColabConnectError,
  assertProxyUrl,
  ensureRuntimeKernel,
  withKernelConnectionRetry,
  type KernelOptions,
} from './colab-kernel-connection.js';

const PROXY_REFRESH_MARGIN_MS = 5 * 60_000;
const runtimeKernelQueues = new Map<string, Promise<unknown>>();
const ensuredRemoteDirs = new Set<string>();

export interface ColabActiveRuntime extends ColabRuntimeDetail {
  accountAlias: string;
  kernelId?: string;
  sessionId?: string;
}

export interface ColabRuntimeTelemetry {
  gpu: string;
  comfyuiReady: boolean;
  endpoint: string;
  accelerator: string;
  installedModels: string[];
}

export interface ColabExecResult {
  stdout: string;
  stderr: string;
  exitError?: { ename: string; evalue: string; traceback: string[] };
}

export interface ColabRuntimeExecutor {
  ensureFreshProxy(runtime: ColabActiveRuntime, accessToken: string, includeOfficialApi: boolean): Promise<ColabActiveRuntime>;
  writeFile(runtime: ColabActiveRuntime, remotePath: string, data: Buffer, mode?: number, options?: KernelOptions): Promise<void>;
  runShell(
    runtime: ColabActiveRuntime,
    argv: string[],
    options?: { env?: Record<string, string>; cwd?: string; timeoutMs?: number; signal?: AbortSignal; onOutput?: (line: string) => void },
  ): Promise<{ stdout: string; exitCode: number }>;
  probeTelemetry(runtime: ColabActiveRuntime, options?: KernelOptions): Promise<ColabRuntimeTelemetry>;
}

/** 定位内置云端引导脚本 bootstrap_gpu.sh（同时兼容 dev tsx 与 build dist/asar） */
export function resolveBootstrapScriptPath(): string {
  const curDir = path.dirname(fileURLToPath(import.meta.url));
  const candidate = path.join(curDir, 'assets', 'bootstrap_gpu.sh');
  if (fs.existsSync(candidate)) return candidate;
  const fallback = path.resolve(curDir, '../../src/colab/assets/bootstrap_gpu.sh');
  return fs.existsSync(fallback) ? fallback : candidate;
}

async function withRuntimeKernelLock<T>(endpoint: string, fn: () => Promise<T>): Promise<T> {
  const prev = runtimeKernelQueues.get(endpoint) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const chained = prev.catch(() => undefined).then(() => gate);
  runtimeKernelQueues.set(endpoint, chained);
  await prev.catch(() => undefined);
  try { return await fn(); } finally {
    release();
    if (runtimeKernelQueues.get(endpoint) === chained) runtimeKernelQueues.delete(endpoint);
  }
}

const encodeContentsPath = (remotePath: string) =>
  remotePath.replace(/^\/+/, '').split('/').map((seg) => encodeURIComponent(seg)).join('/');

/** 中断卡死的 Jupyter Kernel，防止超时/取消后旧任务残留霸占单线程内核 */
export async function interruptRuntimeKernel(runtime: ColabActiveRuntime): Promise<void> {
  if (!runtime.kernelId) return;
  const baseUrl = assertProxyUrl(runtime.proxy.url);
  const query = `authuser=0&colab-runtime-proxy-token=${encodeURIComponent(runtime.proxy.token)}`;
  try {
    await safeFetch(`${baseUrl}/api/kernels/${encodeURIComponent(runtime.kernelId)}/interrupt?${query}`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'X-Colab-Runtime-Proxy-Token': runtime.proxy.token },
      timeoutMs: 10_000,
    });
  } catch { /* 忽略中断失败 */ }
}

async function executePythonOnce(runtime: ColabActiveRuntime, code: string, options: KernelOptions): Promise<ColabExecResult> {
  options.signal?.throwIfAborted();
  const { kernelId, sessionId } = await ensureRuntimeKernel(runtime, options.signal);
  const wsBase = assertProxyUrl(runtime.proxy.url).replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://');
  const wsUrl = `${wsBase}/api/kernels/${encodeURIComponent(kernelId)}/channels?session_id=${encodeURIComponent(sessionId)}&colab-runtime-proxy-token=${encodeURIComponent(runtime.proxy.token)}`;

  const totalTimeoutMs = options.timeoutMs ?? 120_000;
  const idleTimeoutMs = options.idleTimeoutMs ?? Math.min(totalTimeoutMs, 180_000);
  const msgId = crypto.randomUUID();

  return new Promise<ColabExecResult>((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let stdout = '';
    let stderr = '';
    let exitError: ColabExecResult['exitError'];
    let sawIdle = false;
    let sawReply = false;
    let sentRequest = false;
    let settled = false;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;

    const abortStuckKernel = () => { const stuck = { ...runtime }; runtime.kernelId = undefined; void interruptRuntimeKernel(stuck); };
    const cleanup = () => {
      clearTimeout(totalTimer);
      if (idleTimer) clearTimeout(idleTimer);
      options.signal?.removeEventListener('abort', onExternalAbort);
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
    };
    const finishOk = () => { if (!settled) { settled = true; cleanup(); resolve({ stdout, stderr, exitError }); } };
    const finishError = (err: Error) => { if (!settled) { settled = true; cleanup(); reject(err); } };
    const totalTimer = setTimeout(() => {
      if (sentRequest) abortStuckKernel();
      finishError(sentRequest ? new Error(`Colab 代码执行总耗时超过 ${Math.round(totalTimeoutMs / 1000)}s`) : new ColabConnectError('Colab Kernel WebSocket 握手超时'));
    }, totalTimeoutMs);
    totalTimer.unref();

    const onExternalAbort = () => {
      if (sentRequest) abortStuckKernel();
      finishError(new Error('用户已取消当前云端任务'));
    };
    options.signal?.addEventListener('abort', onExternalAbort, { once: true });

    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (sentRequest) abortStuckKernel();
        finishError(sentRequest ? new Error(`Colab Kernel 超过 ${Math.round(idleTimeoutMs / 1000)}s 无响应`) : new ColabConnectError('Colab Kernel 握手无响应'));
      }, idleTimeoutMs);
      idleTimer.unref();
    };
    resetIdleTimer();

    ws.addEventListener('open', () => {
      resetIdleTimer();
      sentRequest = true;
      ws.send(JSON.stringify({
        header: { msg_id: msgId, username: 'cutdesk', session: sessionId, date: new Date().toISOString(), msg_type: 'execute_request', version: '5.3' },
        parent_header: {},
        metadata: {},
        content: { code, silent: false, store_history: false, user_expressions: {}, allow_stdin: false, stop_on_error: true },
        buffers: [],
        channel: 'shell',
      }));
    });

    ws.addEventListener('message', (event) => {
      resetIdleTimer();
      if (typeof event.data !== 'string') return;
      let msg: Record<string, unknown>;
      try { msg = JSON.parse(event.data) as Record<string, unknown>; } catch { return; }
      const header = (msg.header ?? {}) as Record<string, unknown>;
      const parentHeader = (msg.parent_header ?? {}) as Record<string, unknown>;
      const content = (msg.content ?? {}) as Record<string, unknown>;
      const msgType = typeof header.msg_type === 'string' ? header.msg_type : '';
      const execState = typeof content.execution_state === 'string' ? content.execution_state : '';
      if (msgType === 'status' && (execState === 'dead' || execState === 'restarting')) {
        runtime.kernelId = undefined;
        finishError(new Error(`Colab Kernel 状态变为 ${execState}，执行中断`));
        return;
      }
      if (parentHeader.msg_id !== msgId) return;
      if (msgType === 'stream') {
        const text = typeof content.text === 'string' ? content.text : '';
        if (content.name === 'stderr') stderr += text;
        else { stdout += text; options.onStdout?.(text); }
      } else if (msgType === 'error') {
        exitError = { ename: typeof content.ename === 'string' ? content.ename : 'Error', evalue: typeof content.evalue === 'string' ? content.evalue : '', traceback: Array.isArray(content.traceback) ? content.traceback.map(String) : [] };
      } else if (msgType === 'execute_reply') {
        sawReply = true;
        if (content.status === 'error' && !exitError) {
          exitError = { ename: typeof content.ename === 'string' ? content.ename : 'Error', evalue: typeof content.evalue === 'string' ? content.evalue : '', traceback: Array.isArray(content.traceback) ? content.traceback.map(String) : [] };
        }
      } else if (msgType === 'status' && execState === 'idle') {
        sawIdle = true;
      }
      if (sawIdle && sawReply) finishOk();
    });

    ws.addEventListener('error', (ev) => {
      const detail = 'message' in ev && typeof ev.message === 'string' && ev.message ? ` (${ev.message})` : '';
      finishError(sentRequest ? new ColabConnectionClosed(`Colab Kernel WebSocket 连接异常${detail}`) : new ColabConnectError(`Colab Kernel WebSocket 握手异常${detail}`));
    });
    ws.addEventListener('close', (ev) => {
      if (settled) return;
      if (sawIdle || sawReply) finishOk();
      else {
        const detail = `code=${ev.code}${ev.reason ? `, reason=${ev.reason}` : ''}`;
        finishError(sentRequest ? new ColabConnectionClosed(`Colab Kernel WebSocket 提前断开 (${detail})`) : new ColabConnectError(`Colab Kernel WebSocket 握手失败 (${detail})`));
      }
    });
  });
}

/** 通过原生 WebSocket 串行在 Colab Jupyter Kernel 执行 Python（仅在发送前失败重连，发送后断线抛 ColabConnectionClosed 不重放） */
export function executePythonOnRuntime(runtime: ColabActiveRuntime, code: string, options: KernelOptions = {}): Promise<ColabExecResult> {
  return withRuntimeKernelLock(runtime.endpoint, () => withKernelConnectionRetry(() => executePythonOnce(runtime, code, options), options));
}

async function uploadFileViaContentsApi(runtime: ColabActiveRuntime, remotePath: string, data: Buffer, signal?: AbortSignal): Promise<void> {
  const cleanRel = remotePath.replace(/^\/+/, '');
  const url = new URL(`/api/contents/${encodeContentsPath(cleanRel)}`, assertProxyUrl(runtime.proxy.url));
  url.searchParams.set('authuser', '0');
  url.searchParams.set('colab-runtime-proxy-token', runtime.proxy.token);
  const resp = await safeFetch(url.toString(), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Colab-Runtime-Proxy-Token': runtime.proxy.token },
    body: JSON.stringify({ name: path.posix.basename(cleanRel), path: cleanRel, type: 'file', format: 'base64', content: data.toString('base64'), chunk: 1 }),
    timeoutMs: 60_000,
    signal,
  });
  if (!resp.ok) throw new Error(`Colab 文件上传失败 (${remotePath}, HTTP ${resp.status}): ${(await resp.text()).slice(0, 200)}`);
}

/** 原子写入文件到 Colab VM（常规权限走 Contents API，特殊权限走带握手重连的 Kernel base64 原子写） */
export async function writeFileToRuntime(runtime: ColabActiveRuntime, remotePath: string, data: Buffer, mode = 0o644, options: KernelOptions = {}): Promise<void> {
  if (mode === 0o644) {
    const dir = path.posix.dirname(remotePath);
    const cacheKey = `${runtime.endpoint}:${dir}`;
    try {
      if (!ensuredRemoteDirs.has(cacheKey)) {
        await executePythonOnRuntime(runtime, `import pathlib; pathlib.Path(${JSON.stringify(dir)}).mkdir(parents=True, exist_ok=True)`, { ...options, timeoutMs: 60_000 });
        ensuredRemoteDirs.add(cacheKey);
      }
      await uploadFileViaContentsApi(runtime, remotePath, data, options.signal);
      return;
    } catch { ensuredRemoteDirs.delete(cacheKey); }
  }
  const b64 = data.toString('base64');
  const code = [
    'import base64, os, pathlib',
    `p = pathlib.Path(${JSON.stringify(remotePath)})`,
    'p.parent.mkdir(parents=True, exist_ok=True)',
    `raw = base64.b64decode(${JSON.stringify(b64)})`,
    "tmp = p.with_name(p.name + '.part')",
    'tmp.write_bytes(raw)',
    `os.chmod(tmp, ${mode})`,
    'os.replace(tmp, p)',
    'print(len(raw))',
  ].join('\n');
  const res = await executePythonOnRuntime(runtime, code, { ...options, timeoutMs: 90_000 });
  if (res.exitError) throw new Error(`写入远端文件 ${remotePath} 失败: ${res.exitError.ename}: ${res.exitError.evalue}`);
}

/** 在 Colab VM 独立运行 Shell 任务并按偏移流式读取日志（断线重读不中断下载进程） */
export async function runShellOnRuntime(
  runtime: ColabActiveRuntime,
  argv: string[],
  options: { env?: Record<string, string>; cwd?: string; timeoutMs?: number; signal?: AbortSignal; onOutput?: (line: string) => void } = {},
): Promise<{ stdout: string; exitCode: number }> {
  return runBootstrapTask(
    (code, timeoutMs, signal) => executePythonOnRuntime(runtime, code, { timeoutMs, signal, onRetry: options.onOutput }),
    argv,
    options,
  );
}

/** 探测 Colab VM 真实 GPU 型号、ComfyUI (:8188) 就绪态与已落盘模型清单 */
export async function probeRuntimeTelemetry(runtime: ColabActiveRuntime, options: KernelOptions = {}): Promise<ColabRuntimeTelemetry> {
  const code = [
    'import json, os, shutil, subprocess, urllib.request',
    "gpu = ''",
    "if shutil.which('nvidia-smi'):",
    "    r = subprocess.run(['nvidia-smi', '--query-gpu=name,memory.used,memory.total,utilization.gpu', '--format=csv,noheader'], capture_output=True, text=True)",
    '    gpu = r.stdout.strip()',
    'comfy_ok = False',
    'try:',
    "    with urllib.request.urlopen('http://127.0.0.1:8188/system_stats', timeout=2) as resp:",
    '        comfy_ok = resp.status == 200',
    'except Exception:',
    '    pass',
    'installed = []',
    'models_root = "/content/ComfyUI/models"',
    'if os.path.isdir(models_root):',
    '    for dp, _, fns in os.walk(models_root):',
    '        for fn in fns:',
    '            if not fn.endswith((".safetensors", ".ckpt", ".pt", ".pth", ".bin", ".gguf")):',
    '                continue',
    '            full = os.path.join(dp, fn)',
    '            try:',
    '                if os.path.getsize(full) > 1024:',
    '                    installed.append(os.path.relpath(full, models_root).replace("\\\\", "/"))',
    '            except OSError:',
    '                pass',
    'installed.sort()',
    "print(json.dumps({'gpu': gpu, 'comfyui_ready': comfy_ok, 'installed_models': installed}))",
  ].join('\n');
  const res = await executePythonOnRuntime(runtime, code, { ...options, timeoutMs: 60_000 });
  if (res.exitError) throw new Error(`遥测探活失败: ${res.exitError.evalue}`);
  const lastLine = res.stdout.trim().split('\n').filter(Boolean).pop() ?? '{}';
  const parsed = JSON.parse(lastLine) as { gpu?: string; comfyui_ready?: boolean; installed_models?: string[] };
  return {
    gpu: String(parsed.gpu ?? ''),
    comfyuiReady: Boolean(parsed.comfyui_ready),
    endpoint: runtime.endpoint,
    accelerator: runtime.accelerator,
    installedModels: Array.isArray(parsed.installed_models) ? parsed.installed_models.map(String) : [],
  };
}

/** 创建默认真实 Colab Runtime 执行器（支持单测注入 mock） */
export function createColabRuntimeExecutor(httpClient: SafeHttpClientPort): ColabRuntimeExecutor {
  return {
    async ensureFreshProxy(runtime, accessToken, includeOfficialApi) {
      if (runtime.proxy.expiresAtMs - Date.now() > PROXY_REFRESH_MARGIN_MS) return runtime;
      const remote = await queryColabCcuAndAssignments(accessToken, httpClient, { quotaProject: runtime.quotaProject, includeOfficialApi });
      const matched = remote.assignments.find((item) => item.endpoint === runtime.endpoint);
      if (!matched) throw new Error(`Colab Runtime (${runtime.endpoint}) 已在云端释放或过期，请重新连接 GPU。`);
      runtime.proxy = matched.proxy;
      return runtime;
    },
    writeFile: writeFileToRuntime,
    runShell: runShellOnRuntime,
    probeTelemetry: probeRuntimeTelemetry,
  };
}
