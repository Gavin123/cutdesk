import { index, integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { projects } from './foundation.js';
import { episodes } from './production.js';

/** 1. 无限画布节点表（canvas_nodes）：正式实体仅存坐标与折叠投影，自由节点存试验载荷 */
export const canvasNodes = sqliteTable(
  'canvas_nodes',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    episodeId: text('episode_id').references(() => episodes.id, { onDelete: 'cascade' }),
    nodeKind: text('node_kind').notNull().default('entity_projection'),
    refEntityType: text('ref_entity_type'),
    refEntityId: text('ref_entity_id'),
    x: real('x').notNull().default(0),
    y: real('y').notNull().default(0),
    width: real('width').notNull().default(280),
    collapsed: integer('collapsed', { mode: 'boolean' }).notNull().default(false),
    freeformPayloadJson: text('freeform_payload_json'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    index('idx_canvas_nodes_project_ep').on(t.projectId, t.episodeId),
    index('idx_canvas_nodes_ref').on(t.projectId, t.refEntityType, t.refEntityId),
  ],
);

/** 2. 无限画布自由连线表（canvas_edges）：仅存自由节点连线（实体关联直接派生自 shot_asset_refs） */
export const canvasEdges = sqliteTable(
  'canvas_edges',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    episodeId: text('episode_id').references(() => episodes.id, { onDelete: 'cascade' }),
    sourceNodeId: text('source_node_id')
      .notNull()
      .references(() => canvasNodes.id, { onDelete: 'cascade' }),
    targetNodeId: text('target_node_id')
      .notNull()
      .references(() => canvasNodes.id, { onDelete: 'cascade' }),
    edgeLabel: text('edge_label').notNull().default(''),
    metaJson: text('meta_json').notNull().default('{}'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('idx_canvas_edges_project_ep').on(t.projectId, t.episodeId)],
);

/** 3. AI 总导演持久化会话索引表（director_sessions）：轻量业务索引与状态机，对话正文与分支树由 Pi SessionManager 落盘至 JSONL */
export const directorSessions = sqliteTable(
  'director_sessions',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    status: text('status').notNull().default('idle'),
    unlockedToolsetsJson: text('unlocked_toolsets_json').notNull().default('[]'),
    activeSkillIdsJson: text('active_skill_ids_json').notNull().default('[]'),
    lastPerceivedStateJson: text('last_perceived_state_json'),
    pendingApprovalJson: text('pending_approval_json'),
    activeBatchId: text('active_batch_id'),
    checkpointSummary: text('checkpoint_summary'),
    transcriptJson: text('transcript_json').notNull().default('{"schemaVersion":1,"turns":[]}'),
    piSessionFile: text('pi_session_file'),
    turnCount: integer('turn_count').notNull().default(0),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    index('idx_director_sessions_project').on(t.projectId, t.updatedAt),
    index('idx_director_sessions_batch').on(t.activeBatchId),
    index('idx_director_sessions_updated').on(t.updatedAt),
  ],
);

/** 4. 总导演项目级 L1 长期记忆表（director_memories） */
export const directorMemories = sqliteTable(
  'director_memories',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    category: text('category').notNull().default('world_rule'),
    content: text('content').notNull(),
    source: text('source').notNull().default('user'),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [index('idx_director_memories_project').on(t.projectId, t.enabled)],
);

/** 5. 持久化制片任务板（production_checklists） */
export const productionChecklists = sqliteTable(
  'production_checklists',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    episodeId: text('episode_id').references(() => episodes.id, { onDelete: 'set null' }),
    directorSessionId: text('director_session_id').references(() => directorSessions.id, {
      onDelete: 'set null',
    }),
    itemsJson: text('items_json').notNull().default('[]'),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [index('idx_production_checklists_project').on(t.projectId, t.episodeId)],
);

/** 6. 外部 MCP Client 持久化配置表（mcp_servers） */
export const mcpServers = sqliteTable(
  'mcp_servers',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    transport: text('transport').notNull().default('stdio'),
    configJson: text('config_json').notNull().default('{}'),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    lastProbeAt: text('last_probe_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [index('idx_mcp_servers_enabled').on(t.enabled)],
);
