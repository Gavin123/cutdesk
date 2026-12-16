import { index, integer, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

/** 1. 三级媒体衍生库（media_files）：同项目按 sha256 内容去重，删除受零引用 GC 守卫 */
export const mediaFiles = sqliteTable(
  'media_files',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    sha256: text('sha256').notNull(),
    mediaKind: text('media_kind').notNull(), // image | video | audio
    mimeType: text('mime_type').notNull(),
    byteSize: integer('byte_size').notNull(),
    width: integer('width'),
    height: integer('height'),
    durationMs: integer('duration_ms'),
    originalRelPath: text('original_rel_path').notNull(),
    previewRelPath: text('preview_rel_path'),
    thumbRelPath: text('thumb_rel_path'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [uniqueIndex('uq_media_files_project_sha256').on(t.projectId, t.sha256)],
);

/** 2. 四模态模型渠道配置（provider_configs）：API Key 强制 AES-256-GCM 密文存储 */
export const providerConfigs = sqliteTable(
  'provider_configs',
  {
    id: text('id').primaryKey(),
    providerId: text('provider_id').notNull(),
    name: text('name').notNull(),
    modality: text('modality').notNull(), // text | image | video | tts
    baseUrl: text('base_url'),
    encryptedApiKey: text('encrypted_api_key'),
    isLocalService: integer('is_local_service', { mode: 'boolean' }).notNull().default(false),
    defaultModel: text('default_model'),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    concurrencyLimit: integer('concurrency_limit').notNull().default(2),
    relayProfileJson: text('relay_profile_json'),
    pricingSettingsJson: text('pricing_settings_json'),
    budgetJson: text('budget_json'),
    extraConfigJson: text('extra_config_json').notNull().default('{}'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [index('idx_provider_configs_modality_enabled').on(t.modality, t.enabled)],
);

/** 3. 2×2 四模态默认路由表（modality_defaults）：强外键防悬空渠道 */
export const modalityDefaults = sqliteTable('modality_defaults', {
  modality: text('modality').primaryKey(), // text | image | video | tts
  providerConfigId: text('provider_config_id')
    .notNull()
    .references(() => providerConfigs.id, { onDelete: 'restrict' }),
  modelId: text('model_id').notNull(),
  defaultParamsJson: text('default_params_json').notNull().default('{}'),
  updatedAt: text('updated_at').notNull(),
});

/** 4. 系统全局键值配置（system_settings） */
export const systemSettings = sqliteTable('system_settings', {
  key: text('key').primaryKey(),
  valueJson: text('value_json').notNull(),
  updatedAt: text('updated_at').notNull(),
});

/** 5. 剧目主表（projects） */
export const projects = sqliteTable(
  'projects',
  {
    id: text('id').primaryKey(),
    title: text('title').notNull(),
    aspectRatio: text('aspect_ratio').notNull().default('16:9'),
    visualStylePreset: text('visual_style_preset').notNull().default(''),
    storyBibleJson: text('story_bible_json').notNull().default('{}'),
    isSample: integer('is_sample', { mode: 'boolean' }).notNull().default(false),
    revision: integer('revision').notNull().default(0),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [index('idx_projects_updated_at').on(t.updatedAt)],
);

/** 6. 持久化异步任务队列（jobs）：崩溃续跑 / 渠道并发信号量 / 429 退避 / Epoch CAS */
export const jobs = sqliteTable(
  'jobs',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    episodeId: text('episode_id'),
    jobType: text('job_type').notNull(),
    status: text('status').notNull(), // queued | running | polling | succeeded | failed | cancelled
    initiator: text('initiator').notNull(), // user | director | mcp
    directorSessionId: text('director_session_id'),
    batchId: text('batch_id'),
    targetEntityType: text('target_entity_type'),
    targetEntityId: text('target_entity_id'),
    expectedEpoch: integer('expected_epoch'),
    providerConfigId: text('provider_config_id'),
    modelId: text('model_id'),
    externalTaskId: text('external_task_id'),
    payloadJson: text('payload_json').notNull().default('{}'),
    resultJson: text('result_json'),
    progressPct: integer('progress_pct').notNull().default(0),
    progressMsg: text('progress_msg').notNull().default(''),
    estimatedCostUsd: real('estimated_cost_usd'),
    actualCostUsd: real('actual_cost_usd'),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(3),
    nextRunAt: text('next_run_at'),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    startedAt: text('started_at'),
    finishedAt: text('finished_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    index('idx_jobs_status_next_run').on(t.status, t.nextRunAt),
    index('idx_jobs_provider_status').on(t.providerConfigId, t.status),
    index('idx_jobs_batch_status').on(t.batchId, t.status),
  ],
);

/** 7. 操作级命令历史与 Undo 快照（command_history） */
export const commandHistory = sqliteTable(
  'command_history',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    episodeId: text('episode_id'),
    actor: text('actor').notNull(), // user | director | mcp
    directorSessionId: text('director_session_id'),
    commandType: text('command_type').notNull(),
    undoScope: text('undo_scope').notNull(),
    label: text('label').notNull(),
    beforeSnapshotJson: text('before_snapshot_json').notNull(),
    afterSnapshotJson: text('after_snapshot_json').notNull(),
    isUndone: integer('is_undone', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('idx_command_history_project_created').on(t.projectId, t.createdAt)],
);

/** 8. 人机脏草稿与并发冲突降级建议卡（proposed_diffs，提前归属 M0 确保 CommandDispatcher 首日闭环） */
export const proposedDiffs = sqliteTable(
  'proposed_diffs',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    directorSessionId: text('director_session_id'),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id').notNull(),
    baseRevision: integer('base_revision').notNull(),
    beforePayloadJson: text('before_payload_json').notNull(),
    proposedPayloadJson: text('proposed_payload_json').notNull(),
    rationale: text('rationale').notNull(),
    status: text('status').notNull().default('pending'), // pending | accepted | rejected
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('idx_proposed_diffs_project_status').on(t.projectId, t.status)],
);

/** 9. 用量与费用流水账本（usage_ledger） */
export const usageLedger = sqliteTable(
  'usage_ledger',
  {
    id: text('id').primaryKey(),
    jobId: text('job_id'),
    providerConfigId: text('provider_config_id').notNull(),
    modality: text('modality').notNull(),
    modelId: text('model_id').notNull(),
    unitType: text('unit_type').notNull(),
    unitCount: real('unit_count').notNull(),
    costUsd: real('cost_usd').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('idx_usage_ledger_provider_created').on(t.providerConfigId, t.createdAt)],
);
