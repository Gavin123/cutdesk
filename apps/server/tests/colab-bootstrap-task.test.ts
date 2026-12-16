import { describe, expect, it } from 'vitest';
import { ColabConnectionClosed, runBootstrapTask } from '../src/colab/colab-bootstrap-task.js';
import { classifyColabAcquireError, computeWarmedModesFromFiles, evaluateCompliantKeepAlive } from '../src/colab/colab-policy.js';

describe('Colab 预热任务', () => {
  it('启动回执断线时只读原任务，不重复执行脚本', async () => {
    const commands: string[] = [];
    const result = await runBootstrapTask(async code => {
      commands.push(code);
      if (code.includes('subprocess.Popen')) throw new ColabConnectionClosed();
      return { stdout: JSON.stringify([0, Buffer.from('已完成').toString('base64')]), stderr: '' };
    }, ['bash'], {});
    expect(result.stdout).toBe('已完成');
    expect(commands).toHaveLength(3);
    expect(commands[1]).toContain('os.pread');
    expect(commands[2]).toContain('.terminate()');
  });

  it('脚本失败不得报就绪', async () => {
    await expect(runBootstrapTask(async () => ({ stdout: '[9,""]', stderr: '' }), ['bash'], {})).rejects.toThrow('状态码 9');
    expect(computeWarmedModesFromFiles([], [], ['video'])).toEqual([]);
  });

  it('取消时清理当前任务', async () => {
    const ctrl = new AbortController();
    const commands: string[] = [];
    await expect(runBootstrapTask(async code => {
      commands.push(code);
      ctrl.abort(new Error('已取消'));
      return { stdout: '', stderr: '' };
    }, ['bash'], { signal: ctrl.signal })).rejects.toThrow('已取消');
    expect(commands).toHaveLength(2);
    expect(commands[1]).toContain('.terminate()');
  });

  it('网关异常不直接切卡，暂停闲置关机不产生空闲心跳', () => {
    expect(classifyColabAcquireError(new Error('HTTP 503')).allowCandidateFallback).toBe(false);
    const idle = { hasActiveRuntime: true, manualHold: false, isBooting: false, lastActivityAtMs: Date.now(), idleShutdownMinutes: 20 };
    expect(evaluateCompliantKeepAlive(idle).allowPing).toBe(false);
    expect(evaluateCompliantKeepAlive({ ...idle, manualHold: true }).allowPing).toBe(false);
    expect(evaluateCompliantKeepAlive({ ...idle, isBooting: true }).allowPing).toBe(true);
  });
});
