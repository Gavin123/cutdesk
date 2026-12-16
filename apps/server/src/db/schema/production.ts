import { index, integer, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { mediaFiles, projects } from './foundation.js';

/** 1. 剧目资产表（assets）：角色主定妆单人白底卡、无人空镜场景与单体道具 */
export const assets = sqliteTable(
  'assets',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    assetType: text('asset_type').notNull(), // character | scene | prop | voice_profile
    name: text('name').notNull(),
    semanticTag: text('semantic_tag').notNull(),
    portraitGenPrompt: text('portrait_gen_prompt').notNull().default(''),
    continuityBrief: text('continuity_brief').notNull().default(''),
    identityPortraitMediaId: text('identity_portrait_media_id').references(() => mediaFiles.id, {
      onDelete: 'set null',
    }),
    /** @deprecated 仅保留物理列兼容初始 SQLite 迁移，应用层已按 ADR 全面取消拼图设定槽 */
    turnaroundSheetMediaId: text('turnaround_sheet_media_id').references(() => mediaFiles.id, {
      onDelete: 'set null',
    }),
    portraitEpoch: integer('portrait_epoch').notNull().default(0),
    voiceBindingJson: text('voice_binding_json'),
    metaJson: text('meta_json').notNull().default('{}'),
    revision: integer('revision').notNull().default(0),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('uq_assets_project_semantic_tag').on(t.projectId, t.semanticTag),
    index('idx_assets_project_type').on(t.projectId, t.assetType),
  ],
);

/** 2. 角色造型 / 换装卡表（asset_wardrobes）：单人白底造型锚点 */
export const assetWardrobes = sqliteTable(
  'asset_wardrobes',
  {
    id: text('id').primaryKey(),
    assetId: text('asset_id')
      .notNull()
      .references(() => assets.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    wardrobeMediaId: text('wardrobe_media_id').references(() => mediaFiles.id, {
      onDelete: 'set null',
    }),
    promptText: text('prompt_text').notNull().default(''),
    epoch: integer('epoch').notNull().default(0),
    isDefault: integer('is_default', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [index('idx_asset_wardrobes_asset').on(t.assetId)],
);

/** 3. 人物关系与叙事图谱边（asset_relations） */
export const assetRelations = sqliteTable(
  'asset_relations',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    sourceAssetId: text('source_asset_id')
      .notNull()
      .references(() => assets.id, { onDelete: 'cascade' }),
    targetAssetId: text('target_asset_id')
      .notNull()
      .references(() => assets.id, { onDelete: 'cascade' }),
    relationLabel: text('relation_label').notNull(),
    metaJson: text('meta_json').notNull().default('{}'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('idx_asset_relations_project').on(t.projectId)],
);

/** 4. 剧集主表（episodes） */
export const episodes = sqliteTable(
  'episodes',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    episodeNo: integer('episode_no').notNull(),
    title: text('title').notNull(),
    rawScript: text('raw_script').notNull().default(''),
    status: text('status').notNull().default('draft'),
    revision: integer('revision').notNull().default(0),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [uniqueIndex('uq_episodes_project_no').on(t.projectId, t.episodeNo)],
);

/** 5. 场次一致性容器表（scenes）：托管空间空镜、时段光影与本场默认角色造型映射 */
export const scenes = sqliteTable(
  'scenes',
  {
    id: text('id').primaryKey(),
    episodeId: text('episode_id')
      .notNull()
      .references(() => episodes.id, { onDelete: 'cascade' }),
    sceneNo: integer('scene_no').notNull(),
    title: text('title').notNull(),
    sceneAssetId: text('scene_asset_id').references(() => assets.id, { onDelete: 'set null' }),
    timeOfDay: text('time_of_day').notNull().default('day'),
    lightingMood: text('lighting_mood').notNull().default(''),
    defaultWardrobeMapJson: text('default_wardrobe_map_json').notNull().default('{}'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [index('idx_scenes_episode_no').on(t.episodeId, t.sceneNo)],
);

/** 6. 分镜主表（shots）：只存纯净 @/# 语义提示词 + 三路 epoch CAS 乐观锁与尾帧脏追踪 */
export const shots = sqliteTable(
  'shots',
  {
    id: text('id').primaryKey(),
    episodeId: text('episode_id')
      .notNull()
      .references(() => episodes.id, { onDelete: 'cascade' }),
    sceneId: text('scene_id').references(() => scenes.id, { onDelete: 'set null' }),
    shotNo: integer('shot_no').notNull(),
    durationSec: real('duration_sec').notNull().default(5),
    shotSize: text('shot_size').notNull().default('中景'),
    cameraMove: text('camera_move').notNull().default('固定镜头'),
    spatialBlocking: text('spatial_blocking').notNull().default(''),
    visualPrompt: text('visual_prompt').notNull().default(''),
    dialogueLinesJson: text('dialogue_lines_json').notNull().default('[]'),
    continuityMode: text('continuity_mode').notNull().default('independent'),
    continuityStatus: text('continuity_status').notNull().default('ok'),
    tailFrameFromShotId: text('tail_frame_from_shot_id'),
    activeImageTakeId: text('active_image_take_id'),
    activeVideoTakeId: text('active_video_take_id'),
    activeAudioTakeId: text('active_audio_take_id'),
    imageEpoch: integer('image_epoch').notNull().default(0),
    videoEpoch: integer('video_epoch').notNull().default(0),
    audioEpoch: integer('audio_epoch').notNull().default(0),
    revision: integer('revision').notNull().default(0),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [index('idx_shots_episode_no').on(t.episodeId, t.shotNo)],
);

/** 7. 分镜与资产关联边（shot_asset_refs）：同时驱动分镜标签与无限画布实体连线 */
export const shotAssetRefs = sqliteTable(
  'shot_asset_refs',
  {
    id: text('id').primaryKey(),
    shotId: text('shot_id')
      .notNull()
      .references(() => shots.id, { onDelete: 'cascade' }),
    assetId: text('asset_id')
      .notNull()
      .references(() => assets.id, { onDelete: 'cascade' }),
    wardrobeId: text('wardrobe_id').references(() => assetWardrobes.id, { onDelete: 'set null' }),
    slotRole: text('slot_role').notNull(), // scene_env | character_look | prop | voice | first_frame
  },
  (t) => [uniqueIndex('uq_shot_asset_refs_slot').on(t.shotId, t.assetId, t.slotRole)],
);

/** 8. Append-Only 不可变多版本产物历史表（takes） */
export const takes = sqliteTable(
  'takes',
  {
    id: text('id').primaryKey(),
    ownerType: text('owner_type').notNull(), // shot | asset | wardrobe | canvas_node
    ownerId: text('owner_id').notNull(),
    modality: text('modality').notNull(),
    versionNo: integer('version_no').notNull(),
    mediaFileId: text('media_file_id')
      .notNull()
      .references(() => mediaFiles.id, { onDelete: 'restrict' }),
    providerConfigId: text('provider_config_id'),
    modelId: text('model_id'),
    compiledPromptSnapshot: text('compiled_prompt_snapshot').notNull().default(''),
    jobId: text('job_id'),
    isStarred: integer('is_starred', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('idx_takes_owner_modality').on(t.ownerType, t.ownerId, t.modality)],
);
