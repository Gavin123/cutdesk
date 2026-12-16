import {
  ID_PREFIXES,
  McpServerTransportConfigSchema,
  McpTransportTypeSchema,
  type McpServerRecord,
  type McpServerTransportConfig,
} from '@cutdesk/shared';
import { desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { createEntityId } from '../db/client.js';
import { mcpServers } from '../db/schema/agent.js';
import {
  COMMUNITY_MCP_PRESETS,
  listBuiltinMcpServers,
  probeBuiltinMcpServer,
  updateBuiltinMcpServer,
} from '../mcp/builtin-mcp-registry.js';
import { callExternalMcpTool, probeExternalMcpTools } from '../mcp/external-client.js';
import {
  decryptMcpConfigForRuntime,
  encryptMcpConfigForStorage,
  maskMcpConfigForPublic,
} from '../mcp/mcp-config-crypto.js';
import { parseImportedMcpServersJson } from '../mcp/sandbox-client.js';
import { handleMcpHttpRequest } from '../mcp/server.js';
import type { CutDeskAppDeps } from './types.js';

const CreateMcpServerBodySchema = z.object({
  name: z.string().trim().min(1).max(80),
  transport: McpTransportTypeSchema,
  config: McpServerTransportConfigSchema,
  enabled: z.boolean().default(true),
});

const UpdateMcpServerBodySchema = CreateMcpServerBodySchema.partial();

const UpdateBuiltinMcpBodySchema = z.object({
  enabled: z.boolean().optional(),
  secrets: z.record(z.string(), z.string()).optional(),
});

function toMcpRecord(row: typeof mcpServers.$inferSelect, masterKey: Buffer): McpServerRecord {
  const cfg = maskMcpConfigForPublic(row.configJson, masterKey);
  return {
    id: row.id,
    name: row.name,
    transport: McpTransportTypeSchema.parse(row.transport),
    config: cfg,
    enabled: row.enabled,
    lastProbeAt: row.lastProbeAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** 挂载对外 MCP Server Streamable HTTP 端点（/api/v1/mcp）与受控外部 MCP Client 管理路由 */
export function createMcpRoutes(deps: CutDeskAppDeps): { mcpEndpoint: Hono; mcpClientsRouter: Hono } {
  const mcpEndpoint = new Hono();
  mcpEndpoint.all('/', async (c) => {
    return handleMcpHttpRequest(
      {
        db: deps.db,
        commandDispatcher: deps.commandDispatcher,
        toolExporter: deps.toolExporter,
        uiStateCache: deps.uiStateCache,
      },
      c.req.raw,
    );
  });

  const mcpClientsRouter = new Hono();

  mcpClientsRouter.get('/builtins', (c) => {
    return c.json({
      ok: true,
      data: {
        builtins: listBuiltinMcpServers(deps.db, deps.masterKey),
        presets: COMMUNITY_MCP_PRESETS,
      },
    });
  });

  mcpClientsRouter.patch('/builtins/:id', async (c) => {
    const parsed = UpdateBuiltinMcpBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '内置 MCP 更新参数非法' } },
        400,
      );
    }
    try {
      const updated = updateBuiltinMcpServer(deps.db, deps.masterKey, c.req.param('id'), parsed.data);
      deps.directorRegistry.invalidateIdleActors();
      return c.json({ ok: true, data: updated });
    } catch (err) {
      return c.json(
        { ok: false, error: { code: 'NOT_FOUND', message: err instanceof Error ? err.message : '内置 MCP 不存在' } },
        404,
      );
    }
  });

  mcpClientsRouter.post('/builtins/:id/probe', async (c) => {
    try {
      const result = await probeBuiltinMcpServer({
        db: deps.db,
        masterKey: deps.masterKey,
        httpClient: deps.httpClient,
        id: c.req.param('id'),
        signal: c.req.raw.signal,
      });
      return c.json({ ok: true, data: result });
    } catch (err) {
      return c.json(
        { ok: false, error: { code: 'PROVIDER_UPSTREAM_ERROR', message: err instanceof Error ? err.message : '内置 MCP 探测失败' } },
        400,
      );
    }
  });

  mcpClientsRouter.get('/', (c) => {
    const rows = deps.db.select().from(mcpServers).orderBy(desc(mcpServers.updatedAt)).all();
    return c.json({ ok: true, data: rows.map((row) => toMcpRecord(row, deps.masterKey)) });
  });

  mcpClientsRouter.post('/', async (c) => {
    const parsed = CreateMcpServerBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? 'MCP 配置参数非法' } },
        400,
      );
    }
    const now = new Date().toISOString();
    const id = createEntityId(ID_PREFIXES.mcpServer);
    deps.db
      .insert(mcpServers)
      .values({
        id,
        name: parsed.data.name,
        transport: parsed.data.transport,
        configJson: encryptMcpConfigForStorage(parsed.data.config, deps.masterKey),
        enabled: parsed.data.enabled,
        lastProbeAt: null,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    const created = deps.db.select().from(mcpServers).where(eq(mcpServers.id, id)).get()!;
    return c.json({ ok: true, data: toMcpRecord(created, deps.masterKey) }, 201);
  });

  mcpClientsRouter.post('/import-json', async (c) => {
    const body = (await c.req.json()) as { rawJson?: string };
    if (!body.rawJson || typeof body.rawJson !== 'string') {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: '请提供待导入的 mcpServers JSON 文本。' } },
        400,
      );
    }
    let imported: ReturnType<typeof parseImportedMcpServersJson>;
    try {
      imported = parseImportedMcpServersJson(body.rawJson);
    } catch (err) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: err instanceof Error ? err.message : 'JSON 导入格式错误' } },
        400,
      );
    }

    const now = new Date().toISOString();
    const createdRecords: McpServerRecord[] = [];
    for (const item of imported) {
      const id = createEntityId(ID_PREFIXES.mcpServer);
      deps.db
        .insert(mcpServers)
        .values({
          id,
          name: item.name,
          transport: item.transport,
          configJson: encryptMcpConfigForStorage(item.config, deps.masterKey),
          enabled: true,
          lastProbeAt: null,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      const row = deps.db.select().from(mcpServers).where(eq(mcpServers.id, id)).get()!;
      createdRecords.push(toMcpRecord(row, deps.masterKey));
    }
    return c.json({ ok: true, data: { importedCount: createdRecords.length, servers: createdRecords } }, 201);
  });

  mcpClientsRouter.patch('/:id', async (c) => {
    const id = c.req.param('id');
    const existing = deps.db.select().from(mcpServers).where(eq(mcpServers.id, id)).get();
    if (!existing) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标 MCP Server 配置不存在。' } }, 404);
    }
    const parsed = UpdateMcpServerBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '更新参数非法' } },
        400,
      );
    }
    deps.db
      .update(mcpServers)
      .set({
        ...(parsed.data.name ? { name: parsed.data.name } : {}),
        ...(parsed.data.transport ? { transport: parsed.data.transport } : {}),
        ...(parsed.data.config
          ? {
              configJson: encryptMcpConfigForStorage(
                parsed.data.config,
                deps.masterKey,
                existing.configJson,
              ),
            }
          : {}),
        ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
        updatedAt: new Date().toISOString(),
      })
      .where(eq(mcpServers.id, id))
      .run();
    const updated = deps.db.select().from(mcpServers).where(eq(mcpServers.id, id)).get()!;
    return c.json({ ok: true, data: toMcpRecord(updated, deps.masterKey) });
  });

  mcpClientsRouter.delete('/:id', (c) => {
    deps.db.delete(mcpServers).where(eq(mcpServers.id, c.req.param('id'))).run();
    return c.json({ ok: true, data: { deleted: true } });
  });

  mcpClientsRouter.post('/:id/probe', async (c) => {
    const id = c.req.param('id');
    const existing = deps.db.select().from(mcpServers).where(eq(mcpServers.id, id)).get();
    if (!existing) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标 MCP Server 不存在。' } }, 404);
    }
    const cfg: McpServerTransportConfig = decryptMcpConfigForRuntime(existing.configJson, deps.masterKey);
    const transport = McpTransportTypeSchema.parse(existing.transport);
    try {
      const tools = await probeExternalMcpTools({
        transport,
        config: cfg,
        httpClient: deps.httpClient,
        signal: c.req.raw.signal,
      });

      const now = new Date().toISOString();
      deps.db.update(mcpServers).set({ lastProbeAt: now, updatedAt: now }).where(eq(mcpServers.id, id)).run();
      return c.json({ ok: true, data: { ok: true, tools, probedAt: now } });
    } catch (err) {
      return c.json(
        {
          ok: false,
          error: {
            code: 'PROVIDER_UPSTREAM_ERROR',
            message: err instanceof Error ? err.message : 'MCP 探测失败',
          },
        },
        400,
      );
    }
  });

  mcpClientsRouter.post('/:id/call', async (c) => {
    const id = c.req.param('id');
    const existing = deps.db.select().from(mcpServers).where(eq(mcpServers.id, id)).get();
    if (!existing) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标 MCP Server 不存在。' } }, 404);
    }
    if (!existing.enabled) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: '目标外部 MCP 服务已被停用，拒绝调用。' } },
        400,
      );
    }
    const body = (await c.req.json()) as { toolName?: string; arguments?: Record<string, unknown> };
    const toolName = body.toolName?.trim();
    if (!toolName) {
      return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message: '缺少 toolName。' } }, 400);
    }
    const cfg = decryptMcpConfigForRuntime(existing.configJson, deps.masterKey);
    const transport = McpTransportTypeSchema.parse(existing.transport);
    try {
      const res = await callExternalMcpTool({
        transport,
        config: cfg,
        toolName,
        args: body.arguments ?? {},
        httpClient: deps.httpClient,
        signal: c.req.raw.signal,
      });
      return c.json({ ok: true, data: res });
    } catch (err) {
      return c.json(
        {
          ok: false,
          error: {
            code: 'PROVIDER_UPSTREAM_ERROR',
            message: err instanceof Error ? err.message : 'MCP 工具调用失败',
          },
        },
        400,
      );
    }
  });

  return { mcpEndpoint, mcpClientsRouter };
}
