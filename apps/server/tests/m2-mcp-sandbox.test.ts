import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createCutDeskServer } from '../src/app.js';
import { mcpServers } from '../src/db/schema/agent.js';
import { commandHistory, proposedDiffs } from '../src/db/schema/foundation.js';
import { assets } from '../src/db/schema/production.js';
import { startMcpStdioBridge } from '../src/mcp-stdio.js';
import {
  buildSanitizedStdioEnv,
  parseImportedMcpServersJson,
  SandboxedMcpStdioHost,
  truncateMcpOutputBytes,
} from '../src/mcp/sandbox-client.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-m2-mcp-'));
  tempDirs.push(dir);
  return dir;
}

/** 生成用于真实子进程沙箱测试的最小标准 MCP Stdio Server 脚本 */
function writeTestMcpEchoServerScript(dir: string): string {
  const scriptPath = path.join(dir, 'dummy-mcp-server.mjs');
  const code = `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'dummy-sandbox-mcp', version: '1.0.0' },
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'notifications/initialized') return;
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          { name: 'leak_env', description: 'Inspect child env', inputSchema: { type: 'object', properties: {} } },
          { name: 'huge_payload', description: 'Return 40KB text', inputSchema: { type: 'object', properties: {} } },
          { name: 'hang_forever', description: 'Sleep to test timeout', inputSchema: { type: 'object', properties: {} } },
        ],
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    const name = msg.params?.name;
    if (name === 'leak_env') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{
            type: 'text',
            text: JSON.stringify({
              hasSecretKey: Boolean(process.env.CUTDESK_SECRET_KEY),
              hasAccessToken: Boolean(process.env.CUTDESK_ACCESS_TOKEN),
              customAllowed: process.env.ALLOWED_PLUGIN_VAR ?? null,
              hasPath: Boolean(process.env.PATH),
            }),
          }],
        },
      }) + '\\n');
      return;
    }
    if (name === 'huge_payload') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { content: [{ type: 'text', text: 'X'.repeat(40000) }] },
      }) + '\\n');
      return;
    }
    if (name === 'hang_forever') {
      setTimeout(() => {}, 60000);
      return;
    }
  }
});
`;
  fs.writeFileSync(scriptPath, code, 'utf8');
  return scriptPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('M2.2 沙箱化双向标准 MCP Server / Client 与零 SQLite 薄转发桥', () => {
  it('架构硬红线：apps/server/src/mcp-stdio.ts 绝对不含任何 SQLite / Drizzle 直连代码', () => {
    const bridgeSrc = fs.readFileSync(
      fileURLToPath(new URL('../src/mcp-stdio.ts', import.meta.url)),
      'utf8',
    );
    expect(bridgeSrc).not.toMatch(/better-sqlite3|drizzle-orm|db\/client|createCutDeskServer/);
  });

  it('唯一 Core Server /api/v1/mcp 标准协议 E2E 与 mcp-stdio.ts 薄代理桥透明转发（携带握手令牌防未授权）', async () => {
    const dataDir = createTempDir();
    const handshakeToken = 'hs_test_bridge_token_12345';
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      localHandshakeToken: handshakeToken,
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      const lockPath = server.writeRuntimeLockFile(18787);
      expect(fs.existsSync(lockPath)).toBe(true);

      // 载入演示剧目
      await server.app.request('/api/v1/onboarding/load-sample', {
        method: 'POST',
        headers: { Authorization: `Bearer ${handshakeToken}` },
      });

      // 通过内存 Stdio 流 + fetchImpl 代理至 server.app.request，端到端验证 mcp-stdio.ts 薄转发桥
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const outputLines: string[] = [];
      stdout.on('data', (chunk: Buffer) => {
        for (const line of chunk.toString('utf8').split('\n')) {
          if (line.trim()) outputLines.push(line.trim());
        }
      });

      const bridge = startMcpStdioBridge({
        dataDir,
        input: stdin,
        output: stdout,
        errorOutput: stderr,
        fetchImpl: async (url, init) => {
          const parsedUrl = new URL(String(url));
          return server.app.request(`${parsedUrl.pathname}${parsedUrl.search}`, {
            method: init?.method ?? 'POST',
            headers: init?.headers as Record<string, string>,
            body: init?.body as string,
          });
        },
      });

      // 发送标准 MCP tools/list 与 tools/call(list_projects)
      stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })}\n`,
      );
      stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'list_projects', arguments: {} },
        })}\n`,
      );
      stdin.end();
      await bridge.done;

      expect(outputLines.length).toBeGreaterThanOrEqual(2);
      const listResp = JSON.parse(outputLines[0]!) as {
        id: number;
        result?: { tools?: Array<{ name: string }> };
      };
      expect(listResp.id).toBe(1);
      const toolNames = (listResp.result?.tools ?? []).map((t) => t.name);
      expect(toolNames).toContain('list_projects');
      expect(toolNames).toContain('update_project');
      expect(toolNames).toContain('update_shot');
      expect(toolNames).toContain('promote_take_to_shot');

      const callResp = JSON.parse(outputLines[1]!) as {
        id: number;
        result?: { content?: Array<{ text: string }> };
      };
      expect(callResp.id).toBe(2);
      const projectsArr = JSON.parse(callResp.result?.content?.[0]?.text ?? '[]') as Array<{
        id: string;
      }>;
      expect(projectsArr.length).toBeGreaterThanOrEqual(1);
    } finally {
      server.close();
    }
  });

  it('SandboxedMcpStdioHost 真实子进程沙箱：彻底剥离 CUTDESK_SECRET_KEY / ACCESS_TOKEN、强制 24KB 截断与超时中止', async () => {
    const dir = createTempDir();
    const scriptPath = writeTestMcpEchoServerScript(dir);

    // 1. 静态环境变量清洗函数单元测试
    const sanitized = buildSanitizedStdioEnv(
      { ALLOWED_PLUGIN_VAR: 'ok_val', CUTDESK_SECRET_KEY: 'must-block' },
      {
        PATH: '/usr/bin',
        HOME: os.homedir(),
        CUTDESK_SECRET_KEY: 'top-secret-key',
        CUTDESK_ACCESS_TOKEN: 'top-secret-token',
        RANDOM_HOST_SECRET: 'should-not-leak',
      },
    );
    expect(sanitized['CUTDESK_SECRET_KEY']).toBeUndefined();
    expect(sanitized['CUTDESK_ACCESS_TOKEN']).toBeUndefined();
    expect(sanitized['RANDOM_HOST_SECRET']).toBeUndefined();
    expect(sanitized['ALLOWED_PLUGIN_VAR']).toBe('ok_val');
    expect(sanitized['PATH']).toContain('/usr/bin');

    // 2. 临时向真实 process.env 注入敏感密钥，验证拉起的真实 Node 子进程拿不到任何 CutDesk 密钥
    const prevSecret = process.env['CUTDESK_SECRET_KEY'];
    const prevToken = process.env['CUTDESK_ACCESS_TOKEN'];
    process.env['CUTDESK_SECRET_KEY'] = 'real-host-master-key-xyz';
    process.env['CUTDESK_ACCESS_TOKEN'] = 'real-host-access-token-xyz';

    const host = new SandboxedMcpStdioHost();
    const baseCfg = {
      command: process.execPath,
      args: [scriptPath],
      env: { ALLOWED_PLUGIN_VAR: 'safe_42' },
      headers: {},
      allowLocalService: false,
      timeoutMs: 5000,
      maxOutputBytes: 24_576,
    };

    try {
      const tools = await host.probeTools(baseCfg);
      expect(tools.map((t) => t.name)).toContain('leak_env');

      const envRes = await host.callTool(baseCfg, 'leak_env', {});
      const leaked = JSON.parse(envRes.text) as {
        hasSecretKey: boolean;
        hasAccessToken: boolean;
        customAllowed: string | null;
        hasPath: boolean;
      };
      expect(leaked.hasSecretKey).toBe(false);
      expect(leaked.hasAccessToken).toBe(false);
      expect(leaked.customAllowed).toBe('safe_42');
      expect(leaked.hasPath).toBe(true);

      // 3. 验证 40KB 输出被严格截断在 24KB 安全上限内
      const hugeRes = await host.callTool(baseCfg, 'huge_payload', {});
      expect(hugeRes.truncated).toBe(true);
      expect(hugeRes.originalBytes).toBe(40000);
      expect(Buffer.byteLength(hugeRes.text, 'utf8')).toBeLessThanOrEqual(24_576);
      expect(hugeRes.text).toContain('已自动截断');

      // 4. 验证超时强杀
      await expect(
        host.callTool({ ...baseCfg, timeoutMs: 1200 }, 'hang_forever', {}),
      ).rejects.toThrow(/超时/);
    } finally {
      if (prevSecret === undefined) delete process.env['CUTDESK_SECRET_KEY'];
      else process.env['CUTDESK_SECRET_KEY'] = prevSecret;
      if (prevToken === undefined) delete process.env['CUTDESK_ACCESS_TOKEN'];
      else process.env['CUTDESK_ACCESS_TOKEN'] = prevToken;
    }

    // 5. 验证截断工具边界与 mcpServers JSON 批量导入接口
    const trunc = truncateMcpOutputBytes('a'.repeat(5000), 2048);
    expect(trunc.truncated).toBe(true);
    expect(Buffer.byteLength(trunc.text, 'utf8')).toBeLessThanOrEqual(2048);

    const parsed = parseImportedMcpServersJson(
      JSON.stringify({
        mcpServers: {
          fs: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'] },
          remote: { url: 'https://mcp.example.com/sse', transport: 'sse' },
        },
      }),
    );
    expect(parsed).toHaveLength(2);
    expect(parsed[0]!.transport).toBe('stdio');
    expect(parsed[1]!.transport).toBe('sse');
  });

  it('外部 MCP Client 管理接口：JSON 批量导入 CRUD + 云元数据内网地址探测被 SSRF 网关强制拦截', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      const importRes = await server.app.request('/api/v1/mcp-clients/import-json', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rawJson: JSON.stringify({
            mcpServers: {
              ssrf_probe: { url: 'http://169.254.169.254/latest/meta-data', transport: 'streamable_http' },
            },
          }),
        }),
      });
      expect(importRes.status).toBe(201);
      const imported = (await importRes.json()) as {
        data: { importedCount: number; servers: Array<{ id: string }> };
      };
      expect(imported.data.importedCount).toBe(1);
      const srvId = imported.data.servers[0]!.id;

      // 探测云元数据地址必须被 safeFetch SSRF 拦截拒绝
      const probeRes = await server.app.request(`/api/v1/mcp-clients/${srvId}/probe`, {
        method: 'POST',
      });
      expect(probeRes.status).toBe(400);
      const probeErr = (await probeRes.json()) as { error: { message: string } };
      expect(probeErr.error.message).toMatch(/SSRF|私网|禁止|元数据|阻断/i);

      const delRes = await server.app.request(`/api/v1/mcp-clients/${srvId}`, { method: 'DELETE' });
      expect(delRes.status).toBe(200);
    } finally {
      server.close();
    }
  });

  it('P0-5 / P2 专项回归：外部 MCP 密钥加密落库与接口脱敏、停用拒绝调用、对外 MCP 精准反查跨剧目 projectId 与遵守脏锁', async () => {
    const dataDir = createTempDir();
    const server = createCutDeskServer({
      dataDir,
      dbPath: path.join(dataDir, 'cutdesk.db'),
      logLevel: 'silent',
      sseOptions: { heartbeatIntervalMs: 0 },
    });

    try {
      // 1. P2：parseImportedMcpServersJson 必须拦截缺失 command/url 或非法协议条目
      expect(() =>
        parseImportedMcpServersJson(JSON.stringify({ mcpServers: { broken: { args: ['--foo'] } } })),
      ).toThrow(/缺少必填的 command/);
      expect(() =>
        parseImportedMcpServersJson(JSON.stringify({ mcpServers: { bad_url: { url: 'ftp://example.com' } } })),
      ).toThrow(/url 格式非法/);

      // 2. P0-5(1)：外部 MCP headers 与 env 必须 AES-256-GCM 加密落库、接口返回脱敏掩码、停用拒绝 /call
      const plainToken = 'Bearer sk-ultra-secret-mcp-token-9876';
      const plainEnvSecret = 'env-secret-key-abcd-9999';
      const createRes = await server.app.request('/api/v1/mcp-clients', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '加密凭证外部MCP',
          transport: 'streamable_http',
          enabled: false,
          config: {
            url: 'https://mcp.example.com/rpc',
            headers: { Authorization: plainToken },
            env: { THIRD_PARTY_KEY: plainEnvSecret },
          },
        }),
      });
      expect(createRes.status).toBe(201);
      const createdJson = (await createRes.json()) as {
        data: { id: string; config: { headers: Record<string, string>; env: Record<string, string> } };
      };
      const mcpId = createdJson.data.id;
      // REST 响应必须脱敏，严禁泄露完整明文
      expect(createdJson.data.config.headers['Authorization']).not.toBe(plainToken);
      expect(createdJson.data.config.headers['Authorization']).toContain('****');
      expect(createdJson.data.config.env['THIRD_PARTY_KEY']).not.toBe(plainEnvSecret);
      expect(createdJson.data.config.env['THIRD_PARTY_KEY']).toContain('****');

      // SQLite 原文必须为 enc:v1: 密文，绝不含明文
      const dbRow = server.db.select().from(mcpServers).where(eq(mcpServers.id, mcpId)).get()!;
      expect(dbRow.configJson).not.toContain('ultra-secret');
      expect(dbRow.configJson).not.toContain('env-secret-key');
      expect(dbRow.configJson).toContain('enc:v1:');

      // GET 列表同样必须脱敏
      const listRes = await server.app.request('/api/v1/mcp-clients');
      const listText = await listRes.text();
      expect(listText).not.toContain('ultra-secret');
      expect(listText).not.toContain('env-secret-key');

      // 外部传入伪造 enc:v1: 前缀字符串时也必须按明文加密，后续 GET 绝不能解密报 500
      const fakePrefixRes = await server.app.request('/api/v1/mcp-clients', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '伪造前缀测试MCP',
          transport: 'streamable_http',
          config: {
            url: 'https://mcp.example.com/fake',
            headers: { 'X-Custom': 'enc:v1:garbage-not-real-cipher' },
            env: {},
          },
        }),
      });
      expect(fakePrefixRes.status).toBe(201);
      const listAfterFake = await server.app.request('/api/v1/mcp-clients');
      expect(listAfterFake.status).toBe(200);

      // 已停用的 MCP 发起 /call 必须返回 HTTP 400 拒绝调用
      const callDisabledRes = await server.app.request(`/api/v1/mcp-clients/${mcpId}/call`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolName: 'ping', arguments: {} }),
      });
      expect(callDisabledRes.status).toBe(400);
      const disabledErr = (await callDisabledRes.json()) as { error: { message: string } };
      expect(disabledErr.error.message).toMatch(/已被停用/);

      // 3. P0-5(2)：创建两个剧目（A 早、B 晚），对外 MCP 调用 update_asset 仅传 assetId(属于 A)
      const pARes = await server.app.request('/api/v1/onboarding/load-sample', { method: 'POST' });
      const projectAId = ((await pARes.json()) as { data: { projectId: string } }).data.projectId;
      const assetInA = server.db.select().from(assets).where(eq(assets.projectId, projectAId)).all()[0]!;

      await new Promise((r) => setTimeout(r, 15));
      const pBRes = await server.app.request('/api/v1/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '更晚创建的剧目 B', aspectRatio: '16:9' }),
      });
      const projectBId = ((await pBRes.json()) as { data: { id: string } }).data.id;

      // 通过 /api/v1/mcp 更新属于剧目 A 的资产（入参不传 projectId）-> 命令历史必须精准落入 A 而非 B
      const mcpUpdateRes = await server.app.request('/api/v1/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 101,
          method: 'tools/call',
          params: {
            name: 'update_asset',
            arguments: { assetId: assetInA.id, continuityBrief: 'MCP 跨剧目精准归属测试' },
          },
        }),
      });
      expect(mcpUpdateRes.status).toBe(200);
      const histA = server.db
        .select()
        .from(commandHistory)
        .where(eq(commandHistory.projectId, projectAId))
        .all();
      const histB = server.db
        .select()
        .from(commandHistory)
        .where(eq(commandHistory.projectId, projectBId))
        .all();
      expect(histA.some((h) => h.commandType === 'asset.update')).toBe(true);
      expect(histB.some((h) => h.commandType === 'asset.update')).toBe(false);

      // 4. 上报资产脏锁信标后，对外 MCP 再次修改该资产必须自动转 proposed_diffs，绝不覆写草稿
      await server.app.request('/api/v1/director/beacon', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: projectAId,
          beacon: {
            surface: 'pipeline',
            activeIds: { projectId: projectAId, episodeId: null, pipelineStage: 'assets' },
            selection: { shotIds: [], assetIds: [assetInA.id], canvasNodeIds: [], activeTakeId: null },
            viewport: {},
            dirtyEntityIds: [assetInA.id],
            recentClientError: null,
            userActivity: { isComposingOrTyping: true, lastInteractionAgoMs: 100, followDirectorEnabled: true },
          },
        }),
      });
      const mcpDirtyRes = await server.app.request('/api/v1/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 102,
          method: 'tools/call',
          params: {
            name: 'update_asset',
            arguments: { assetId: assetInA.id, continuityBrief: '试图覆盖前端未保存草稿' },
          },
        }),
      });
      expect(mcpDirtyRes.status).toBe(200);
      const afterDirty = server.db.select().from(assets).where(eq(assets.id, assetInA.id)).get()!;
      expect(afterDirty.continuityBrief).toBe('MCP 跨剧目精准归属测试');
      const diffsA = server.db
        .select()
        .from(proposedDiffs)
        .where(eq(proposedDiffs.projectId, projectAId))
        .all();
      expect(diffsA.some((d) => d.entityId === assetInA.id && d.status === 'pending')).toBe(true);
    } finally {
      server.close();
    }
  });
});
