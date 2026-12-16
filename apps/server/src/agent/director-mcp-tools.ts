import { McpTransportTypeSchema } from '@cutdesk/shared';
import { desc, eq } from 'drizzle-orm';
import { mcpServers } from '../db/schema/agent.js';
import { callExternalMcpTool as invokeExternalMcpTool, probeExternalMcpTools } from '../mcp/external-client.js';
import { decryptMcpConfigForRuntime } from '../mcp/mcp-config-crypto.js';
import type { DirectorToolBuildDeps } from './director-tools.js';
import type { EngineTool } from './pi-adapter/session-port.js';

/** 将已启用的外部受控 MCP Client 桥接进总导演沙箱工具集（白名单环境 + SSRF 拦截 + 30s 超时 + 24KB 截断） */
export function buildDirectorExternalMcpTools(deps: DirectorToolBuildDeps): EngineTool[] {
  const listExternalMcpServers: EngineTool = {
    name: 'list_external_mcp_servers',
    label: '查看已启用外部 MCP 扩展',
    description:
      '列出当前已启用的外部 MCP Server 列表；传 serverId 可探测该 MCP 暴露的工具名称与入参 Schema。',
    safetyClass: 'read_only',
    executionMode: 'parallel',
    toolset: 'external-mcp',
    parameters: {
      type: 'object',
      properties: {
        serverId: { type: 'string', description: '可选：指定要探测工具列表的外部 MCP Server ID' },
      },
    },
    execute: async (_callId, params, signal) => {
      const targetId = typeof params['serverId'] === 'string' ? params['serverId'].trim() : '';
      if (targetId) {
        const row = deps.db.select().from(mcpServers).where(eq(mcpServers.id, targetId)).get();
        if (!row) {
          return { content: [{ type: 'text', text: `未找到外部 MCP Server（${targetId}）。` }] };
        }
        if (!row.enabled) {
          return { content: [{ type: 'text', text: `外部 MCP「${row.name}」已停用，拒绝探测。` }] };
        }
        const cfg = decryptMcpConfigForRuntime(row.configJson, deps.masterKey);
        const tools = await probeExternalMcpTools({
          transport: McpTransportTypeSchema.parse(row.transport),
          config: cfg,
          httpClient: deps.httpClient,
          signal,
        });
        return {
          content: [{ type: 'text', text: JSON.stringify({ serverId: row.id, name: row.name, tools }) }],
          compactSummary: `[外部 MCP 探测] ${row.name}(${row.id}) 共发现 ${tools.length} 个工具。`,
        };
      }

      const enabledRows = deps.db
        .select()
        .from(mcpServers)
        .where(eq(mcpServers.enabled, true))
        .orderBy(desc(mcpServers.updatedAt))
        .all();
      const summary = enabledRows.map((r) => ({
        id: r.id,
        name: r.name,
        transport: r.transport,
        lastProbeAt: r.lastProbeAt,
      }));
      return {
        content: [{ type: 'text', text: JSON.stringify(summary) }],
        compactSummary: `[外部 MCP 列表] 当前已启用 ${summary.length} 个外部 MCP 服务。`,
      };
    },
  };

  const callExternalMcpTool: EngineTool = {
    name: 'call_external_mcp_tool',
    label: '调用已启用外部 MCP 工具',
    description:
      '通过隔离沙箱调用已启用的外部 MCP Server 工具（严禁跳过 enabled 检查，结果自动受 30s 超时与 24KB 截断保护）。',
    safetyClass: 'reversible_mutation',
    executionMode: 'sequential',
    defaultActive: false,
    toolset: 'external-mcp',
    promptGuidelines: ['调用外部 MCP 工具前先调 list_external_mcp_servers 确认 serverId 与目标工具入参 Schema。'],
    parameters: {
      type: 'object',
      properties: {
        serverId: { type: 'string', description: '外部 MCP Server ID（mcp_ 开头）' },
        toolName: { type: 'string', description: '外部 MCP 暴露的工具名' },
        arguments: { type: 'object', description: '传给外部工具的参数对象' },
      },
      required: ['serverId', 'toolName'],
    },
    execute: async (_callId, params, signal) => {
      const serverId = String(params['serverId'] ?? '').trim();
      const toolName = String(params['toolName'] ?? '').trim();
      const toolArgs =
        params['arguments'] && typeof params['arguments'] === 'object' && !Array.isArray(params['arguments'])
          ? (params['arguments'] as Record<string, unknown>)
          : {};
      if (!serverId || !toolName) {
        return { content: [{ type: 'text', text: '调用外部 MCP 缺少必填参数 serverId 或 toolName。' }] };
      }
      const row = deps.db.select().from(mcpServers).where(eq(mcpServers.id, serverId)).get();
      if (!row) {
        return { content: [{ type: 'text', text: `目标外部 MCP Server（${serverId}）不存在。` }] };
      }
      if (!row.enabled) {
        return { content: [{ type: 'text', text: `外部 MCP「${row.name}」已被停用，拒绝调用。` }] };
      }
      const cfg = decryptMcpConfigForRuntime(row.configJson, deps.masterKey);
      const result = await invokeExternalMcpTool({
        transport: McpTransportTypeSchema.parse(row.transport),
        config: cfg,
        toolName,
        args: toolArgs,
        httpClient: deps.httpClient,
        signal,
      });
      return {
        content: [{ type: 'text', text: result.text }],
        compactSummary: `[外部 MCP 调用] ${row.name}.${toolName}（isError=${result.isError}，${result.originalBytes}B）`,
        details: { serverId: row.id, toolName, isError: result.isError, truncated: result.truncated },
      };
    },
  };

  return [listExternalMcpServers, callExternalMcpTool];
}
