import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { asc, desc, eq } from 'drizzle-orm';
import type { SessionUiStateCache } from '../agent/state-diff-pulse.js';
import type { CutDeskDb } from '../db/client.js';
import { canvasEdges, canvasNodes } from '../db/schema/agent.js';
import { projects } from '../db/schema/foundation.js';
import {
  assetRelations,
  assets,
  assetWardrobes,
  episodes,
  shots,
  takes,
} from '../db/schema/production.js';
import { CommandExecutionError, type CommandDispatcher } from '../engine/command-dispatcher.js';
import { auditEpisodeContinuity } from '../engine/continuity-auditor.js';
import type { UnifiedToolExporter } from '../engine/tool-exporter.js';

export interface CutDeskMcpServerDeps {
  db: CutDeskDb;
  commandDispatcher: CommandDispatcher;
  toolExporter: UnifiedToolExporter;
  uiStateCache?: SessionUiStateCache;
}

const READONLY_MCP_TOOLS = [
  {
    name: 'list_projects',
    description: '列出 CutDesk 中所有剧目列表（按更新时间倒序）。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_episode_summary',
    description: '读取指定剧集的分镜列表与 Pre-Flight 8 类一致性病灶汇总。',
    inputSchema: {
      type: 'object',
      properties: {
        episodeId: { type: 'string', description: '剧集 ID（ep_ 开头）' },
      },
      required: ['episodeId'],
    },
  },
] as const;

/** 创建绑定到唯一 Core Server 内存内核的无状态标准 MCP Server 实例（绝无跨进程写锁脑裂） */
export function createCutDeskMcpServer(deps: CutDeskMcpServerDeps): Server {
  const server = new Server(
    { name: 'cutdesk-core-mcp', version: '0.1.0' },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const exported = deps.toolExporter.exportMcpTools();
    return {
      tools: [
        ...READONLY_MCP_TOOLS,
        ...exported.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      ],
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const toolName = req.params.name;
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;

    if (toolName === 'list_projects') {
      const list = deps.db.select().from(projects).orderBy(desc(projects.updatedAt)).all();
      return {
        content: [{ type: 'text', text: JSON.stringify(list) }],
      };
    }

    if (toolName === 'get_episode_summary') {
      const epId = String(args['episodeId'] ?? '').trim();
      const ep = deps.db.select().from(episodes).where(eq(episodes.id, epId)).get();
      if (!ep) {
        return {
          isError: true,
          content: [{ type: 'text', text: `目标剧集 "${epId}" 不存在。` }],
        };
      }
      const epShots = deps.db
        .select()
        .from(shots)
        .where(eq(shots.episodeId, ep.id))
        .orderBy(asc(shots.shotNo))
        .all();
      const audit = auditEpisodeContinuity(deps.db, { episodeId: ep.id, kind: 'video' });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              episode: { id: ep.id, title: ep.title, episodeNo: ep.episodeNo, status: ep.status },
              shots: epShots.map((s) => ({
                id: s.id,
                shotNo: s.shotNo,
                durationSec: s.durationSec,
                visualPrompt: s.visualPrompt,
                continuityStatus: s.continuityStatus,
              })),
              continuityReport: audit.report,
            }),
          },
        ],
      };
    }

    // 匹配 UnifiedToolExporter 中的 DomainCommand（经唯一 CommandDispatcher 落库 + Undo + B 类守卫）
    const def = deps.commandDispatcher.listDefinitions().find((d) => d.toolName === toolName);
    if (!def) {
      return {
        isError: true,
        content: [{ type: 'text', text: `未找到 MCP 工具 "${toolName}"。` }],
      };
    }

    const projectId = resolveCommandProjectId(deps.db, def.type, args);
    if (!projectId) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `无法根据参数反查目标实体所属剧目 projectId（工具 "${toolName}"），请检查实体 ID 是否存在或显式传入 projectId。`,
          },
        ],
      };
    }
    const approvalToken =
      typeof args['approvalToken'] === 'string' ? args['approvalToken'] : undefined;
    const dirtyEntityIds = deps.uiStateCache?.getDirtyEntityIds({ projectId }) ?? [];

    try {
      const result = await deps.commandDispatcher.dispatch(def.type, args, {
        actor: 'mcp',
        projectId,
        dirtyEntityIds,
        ...(approvalToken ? { approvalToken } : {}),
      });
      if (result.receipt.status === 'requires_approval') {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `安全闸门拦截：MCP 工具 "${toolName}" 属于 B 类计费/高危操作，请先在 CutDesk 控制台审批获取 approvalToken。`,
            },
          ],
        };
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
      };
    } catch (err) {
      const msg =
        err instanceof CommandExecutionError
          ? `[${err.code}] ${err.message}`
          : err instanceof Error
            ? err.message
            : 'MCP 工具执行异常';
      return {
        isError: true,
        content: [{ type: 'text', text: msg }],
      };
    }
  });

  return server;
}

function resolveProjectIdByShotId(db: CutDeskDb, shotId: string): string | null {
  const sh = db.select().from(shots).where(eq(shots.id, shotId)).get();
  if (!sh) return null;
  const ep = db.select().from(episodes).where(eq(episodes.id, sh.episodeId)).get();
  return ep?.projectId ?? null;
}

function resolveProjectIdByAssetId(db: CutDeskDb, assetId: string): string | null {
  const a = db.select().from(assets).where(eq(assets.id, assetId)).get();
  return a?.projectId ?? null;
}

function readNonEmptyArg(args: Record<string, unknown>, key: string): string | null {
  const val = args[key];
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
}

function resolveCommandProjectId(
  db: CutDeskDb,
  commandType: string,
  args: Record<string, unknown>,
): string | null {
  const directPid = readNonEmptyArg(args, 'projectId');
  if (directPid) return directPid;

  const epId = readNonEmptyArg(args, 'episodeId');
  if (epId) {
    const ep = db.select().from(episodes).where(eq(episodes.id, epId)).get();
    if (ep) return ep.projectId;
  }

  const shotId = readNonEmptyArg(args, 'shotId') ?? readNonEmptyArg(args, 'targetShotId');
  if (shotId) {
    const pid = resolveProjectIdByShotId(db, shotId);
    if (pid) return pid;
  }

  const assetId =
    readNonEmptyArg(args, 'assetId') ??
    readNonEmptyArg(args, 'sourceAssetId') ??
    readNonEmptyArg(args, 'targetAssetId');
  if (assetId) {
    const pid = resolveProjectIdByAssetId(db, assetId);
    if (pid) return pid;
  }

  const wardrobeId = readNonEmptyArg(args, 'wardrobeId');
  if (wardrobeId) {
    const w = db.select().from(assetWardrobes).where(eq(assetWardrobes.id, wardrobeId)).get();
    if (w) {
      const pid = resolveProjectIdByAssetId(db, w.assetId);
      if (pid) return pid;
    }
  }

  const relationId = readNonEmptyArg(args, 'relationId');
  if (relationId) {
    const rel = db.select().from(assetRelations).where(eq(assetRelations.id, relationId)).get();
    if (rel) return rel.projectId;
  }

  const nodeId = readNonEmptyArg(args, 'nodeId');
  if (nodeId) {
    const node = db.select().from(canvasNodes).where(eq(canvasNodes.id, nodeId)).get();
    if (node) return node.projectId;
  }

  const edgeId = readNonEmptyArg(args, 'edgeId');
  if (edgeId) {
    const edge = db.select().from(canvasEdges).where(eq(canvasEdges.id, edgeId)).get();
    if (edge) return edge.projectId;
  }

  const takeId = readNonEmptyArg(args, 'sourceTakeId') ?? readNonEmptyArg(args, 'takeId');
  if (takeId) {
    const tk = db.select().from(takes).where(eq(takes.id, takeId)).get();
    if (tk) {
      if (tk.ownerType === 'shot') return resolveProjectIdByShotId(db, tk.ownerId);
      if (tk.ownerType === 'asset') return resolveProjectIdByAssetId(db, tk.ownerId);
      if (tk.ownerType === 'canvas_node') {
        const node = db.select().from(canvasNodes).where(eq(canvasNodes.id, tk.ownerId)).get();
        if (node) return node.projectId;
      }
      if (tk.ownerType === 'wardrobe') {
        const w = db.select().from(assetWardrobes).where(eq(assetWardrobes.id, tk.ownerId)).get();
        if (w) return resolveProjectIdByAssetId(db, w.assetId);
      }
    }
  }

  // 新建剧目命令本身尚无既有 projectId，允许使用占位标识落审计日志
  if (commandType === 'project.create') {
    return 'prj_pending';
  }
  return null;
}

/** 处理单次标准 MCP Streamable HTTP Request（供 Hono /api/v1/mcp 路由直接调用） */
export async function handleMcpHttpRequest(
  deps: CutDeskMcpServerDeps,
  request: Request,
): Promise<Response> {
  const mcpServer = createCutDeskMcpServer(deps);
  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true,
  });
  try {
    await mcpServer.connect(transport);
    return await transport.handleRequest(request);
  } finally {
    await transport.close().catch(() => {});
    await mcpServer.close().catch(() => {});
  }
}
