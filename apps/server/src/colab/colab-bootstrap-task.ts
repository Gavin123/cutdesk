import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { ColabExecResult, ColabRuntimeExecutor } from './colab-runtime-exec.js';

type ShellOptions = NonNullable<Parameters<ColabRuntimeExecutor['runShell']>[2]>;
type PythonCall = (code: string, timeoutMs: number, signal?: AbortSignal) => Promise<ColabExecResult>;

export class ColabConnectionClosed extends Error {}

/** 把预热进程与日志连接分离，同一任务只启动一次，断线只重读未确认的日志。 */
export async function runBootstrapTask(call: PythonCall, argv: string[], options: ShellOptions) {
  const key = '_cutdesk_' + randomUUID().replaceAll('-', '');
  const timeout = options.timeoutMs ?? 600_000;
  const deadline = Date.now() + timeout;
  const payload = Buffer.from(JSON.stringify({ argv, env: options.env ?? {}, cwd: options.cwd ?? null })).toString('base64');
  const launch = [
    'import base64, json, os, subprocess, tempfile',
    `${key}_spec = json.loads(base64.b64decode("${payload}"))`,
    `${key}_log = tempfile.TemporaryFile()`,
    // 不让下载进程写入 WebSocket 管道，超时由云端与本地分别约束。
    `${key} = subprocess.Popen(["timeout", "-k", "10s", "${Math.ceil(timeout / 1000)}s", *${key}_spec["argv"]], cwd=${key}_spec["cwd"], env={**os.environ, **${key}_spec["env"]}, stdin=subprocess.DEVNULL, stdout=${key}_log, stderr=subprocess.STDOUT, start_new_session=True)`,
    `del ${key}_spec`,
  ].join('\n');
  let stdout = '';
  let offset = 0;
  let pending = '';
  const decoder = new TextDecoder();
  let failures = 0;
  const check = async (code: string) => {
    const result = await call(code, Math.min(60_000, Math.max(1, deadline - Date.now())), options.signal);
    if (result.exitError) throw new Error('云端预热任务异常：' + result.exitError.evalue);
    return result.stdout;
  };
  const reconnect = async (err: unknown) => {
    if (!(err instanceof ColabConnectionClosed) || ++failures > 3) throw err;
    options.onOutput?.(`预热日志连接中断，正在重新读取原任务（${failures}/3），不会重新申请 GPU。`);
    await delay(1000 * failures, undefined, { signal: options.signal });
  };
  options.signal?.throwIfAborted();
  let finished = false;
  const reportCleanup = (reason: string) => {
    options.onOutput?.(`${finished ? '清理预热日志失败' : '未确认预热进程停止，请检查实例'}：${reason}`);
  };
  try {
    try { await check(launch); } catch (err) { await reconnect(err); }
    while (Date.now() < deadline) {
      options.signal?.throwIfAborted();
      let output: string;
      try {
        output = await check([
          `if "${key}" not in globals(): raise RuntimeError("原预热任务不存在，请检查运行时是否重启")`,
          // pread 不会移动下载进程的文件写入位置。
          `print(json.dumps([${key}.poll(), base64.b64encode(os.pread(${key}_log.fileno(), 65536, ${offset})).decode()]))`,
        ].join('\n'));
      } catch (err) {
        await reconnect(err);
        continue;
      }
      failures = 0;
      options.signal?.throwIfAborted();
      const [exitCode, encoded] = JSON.parse(output) as [number | null, string];
      const bytes = Buffer.from(encoded, 'base64');
      offset += bytes.length;
      const done = exitCode !== null && bytes.length < 65536;
      const chunk = decoder.decode(bytes, { stream: !done });
      stdout += chunk;
      const lines = (pending + chunk).split(/\r?\n/);
      pending = done ? '' : lines.pop()!;
      for (const line of lines) if (line.trim()) options.onOutput?.(line);
      if (done) {
        finished = true;
        if (exitCode !== 0) throw new Error(`预热脚本退出（状态码 ${exitCode}），请查看最后的运行日志。`);
        return { stdout, exitCode };
      }
      if (bytes.length < 65536) await delay(2500, undefined, { signal: options.signal });
    }
    throw new Error('预热任务超时，请检查实例和模型同步进度。');
  } finally {
    const cleanup = [
      `if "${key}" in globals():`,
      `    if ${key}.poll() is None: ${key}.terminate()`,
      `    del ${key}`,
      `if "${key}_log" in globals():`,
      `    ${key}_log.close()`,
      `    del ${key}_log`,
    ];
    try {
      const result = await call(cleanup.join('\n'), 10_000);
      if (result.exitError) reportCleanup(result.exitError.evalue);
    } catch (err) {
      reportCleanup(String(err));
    }
  }
}
