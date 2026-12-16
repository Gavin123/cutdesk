import { z } from 'zod';
import { AspectRatioSchema, ModalitySchema } from './modality.js';
import {
  EpochSchema,
  ID_PREFIXES,
  IsoDateTimeSchema,
  JsonObjectSchema,
  NonEmptyStringSchema,
  prefixedIdSchema,
  RevisionSchema,
} from './primitives.js';

/** 剧目主实体（projects 表） */
export const ProjectSchema = z.object({
  id: prefixedIdSchema(ID_PREFIXES.project),
  title: NonEmptyStringSchema.max(120),
  aspectRatio: AspectRatioSchema.default('16:9'),
  visualStylePreset: z.string().max(200).default(''),
  storyBible: JsonObjectSchema.default({}),
  isSample: z.boolean().default(false),
  revision: RevisionSchema.default(0),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type Project = z.infer<typeof ProjectSchema>;

/** 资产大类（assets 表） */
export const AssetTypeSchema = z.enum(['character', 'scene', 'prop', 'voice_profile']);
export type AssetType = z.infer<typeof AssetTypeSchema>;

/** 配音时长控制模式：自然语速 / 贴合目标时长（微调+补静音）/ 全程变速填满 */
export const TtsDurationModeSchema = z.enum(['natural', 'fit', 'stretch']);
export type TtsDurationMode = z.infer<typeof TtsDurationModeSchema>;

/** 角色强绑定精确 TTS 渠道与音色（Fail-Fast 零静默串台） */
export const VoiceBindingSchema = z.object({
  providerConfigId: prefixedIdSchema(ID_PREFIXES.providerConfig),
  voiceId: NonEmptyStringSchema,
  baseSpeed: z.number().min(0.5).max(2.0).default(1.0),
  voiceName: z.string().max(120).optional(),
  stylePrompt: z.string().max(200).optional(),
  targetDurationSec: z.number().min(0.5).max(60).nullable().optional(),
  durationMode: TtsDurationModeSchema.optional(),
});
export type VoiceBinding = z.infer<typeof VoiceBindingSchema>;

/** 资产主实体：单人纯净白底主定妆卡 + 造型/视角独立单图卡（全面废除多格拼图设定图） */
export const AssetSchema = z.object({
  id: prefixedIdSchema(ID_PREFIXES.asset),
  projectId: prefixedIdSchema(ID_PREFIXES.project),
  assetType: AssetTypeSchema,
  name: NonEmptyStringSchema.max(80),
  /** 语义引用标签（不含前导 @/#，如 "陆小凡"、"青云大殿"） */
  semanticTag: NonEmptyStringSchema.max(60),
  /** 仅用于初次生成角色白底定妆图时的五官/发型细描 */
  portraitGenPrompt: z.string().default(''),
  /** 镜头内极简身份锚定词（如 "青年剑客"），贯彻脸靠图不靠词 */
  continuityBrief: z.string().max(120).default(''),
  /** 主定妆单人正面全身纯净白底卡 / 无人空镜场景 / 单体道具（默认视频角色锚点） */
  identityPortraitMediaId: prefixedIdSchema(ID_PREFIXES.media).nullable().default(null),
  portraitEpoch: EpochSchema.default(0),
  voiceBinding: VoiceBindingSchema.nullable().default(null),
  meta: JsonObjectSchema.default({}),
  revision: RevisionSchema.default(0),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type Asset = z.infer<typeof AssetSchema>;

/** 角色造型 / 独立视角单人白底卡（asset_wardrobes 表，每张均为单人单图，均可安全入视频参考槽） */
export const AssetWardrobeSchema = z.object({
  id: prefixedIdSchema(ID_PREFIXES.wardrobe),
  assetId: prefixedIdSchema(ID_PREFIXES.asset),
  name: NonEmptyStringSchema.max(80),
  wardrobeMediaId: prefixedIdSchema(ID_PREFIXES.media).nullable().default(null),
  promptText: z.string().default(''),
  epoch: EpochSchema.default(0),
  isDefault: z.boolean().default(false),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type AssetWardrobe = z.infer<typeof AssetWardrobeSchema>;

/** 人物关系与叙事图谱边（asset_relations 表） */
export const AssetRelationSchema = z.object({
  id: NonEmptyStringSchema,
  projectId: prefixedIdSchema(ID_PREFIXES.project),
  sourceAssetId: prefixedIdSchema(ID_PREFIXES.asset),
  targetAssetId: prefixedIdSchema(ID_PREFIXES.asset),
  relationLabel: NonEmptyStringSchema.max(60),
  meta: JsonObjectSchema.default({}),
});
export type AssetRelation = z.infer<typeof AssetRelationSchema>;

/** 剧集状态 */
export const EpisodeStatusSchema = z.enum(['draft', 'scripting', 'producing', 'completed']);
export type EpisodeStatus = z.infer<typeof EpisodeStatusSchema>;

/** 剧集主实体（episodes 表） */
export const EpisodeSchema = z.object({
  id: prefixedIdSchema(ID_PREFIXES.episode),
  projectId: prefixedIdSchema(ID_PREFIXES.project),
  episodeNo: z.number().int().positive(),
  title: NonEmptyStringSchema.max(120),
  rawScript: z.string().default(''),
  status: EpisodeStatusSchema.default('draft'),
  revision: RevisionSchema.default(0),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type Episode = z.infer<typeof EpisodeSchema>;

/** 场次时段 */
export const TimeOfDaySchema = z.enum(['dawn', 'day', 'dusk', 'night', 'rain_night', 'indoor']);
export type TimeOfDay = z.infer<typeof TimeOfDaySchema>;

/** 场次空间与光影一致性容器（scenes 表） */
export const SceneSchema = z.object({
  id: prefixedIdSchema(ID_PREFIXES.scene),
  episodeId: prefixedIdSchema(ID_PREFIXES.episode),
  sceneNo: z.number().int().positive(),
  title: NonEmptyStringSchema.max(120),
  sceneAssetId: prefixedIdSchema(ID_PREFIXES.asset).nullable().default(null),
  timeOfDay: TimeOfDaySchema.default('day'),
  lightingMood: z.string().max(200).default(''),
  /** 场次级角色默认造型映射：assetId -> wardrobeId */
  defaultWardrobeMap: z.record(z.string(), prefixedIdSchema(ID_PREFIXES.wardrobe)).default({}),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type Scene = z.infer<typeof SceneSchema>;

/** 单镜台词条目 */
export const DialogueLineSchema = z.object({
  lineId: NonEmptyStringSchema,
  characterAssetId: prefixedIdSchema(ID_PREFIXES.asset).nullable(),
  speakerName: NonEmptyStringSchema.max(60),
  text: NonEmptyStringSchema.max(500),
  emotion: z.string().max(40).optional(),
  speedOverride: z.number().min(0.5).max(2.0).optional(),
  targetDurationSec: z.number().min(0.5).max(60).nullable().optional(),
  durationMode: TtsDurationModeSchema.optional(),
});
export type DialogueLine = z.infer<typeof DialogueLineSchema>;

/** 镜头接戏模式与上游尾帧状态 */
export const ShotContinuityModeSchema = z.enum(['independent', 'chain_prev_tail']);
export type ShotContinuityMode = z.infer<typeof ShotContinuityModeSchema>;

export const ShotContinuityStatusSchema = z.enum(['ok', 'stale_upstream']);
export type ShotContinuityStatus = z.infer<typeof ShotContinuityStatusSchema>;

/** 分镜-资产关联槽位角色 */
export const ShotAssetSlotRoleSchema = z.enum([
  'scene_env',
  'character_look',
  'prop',
  'voice',
  'first_frame',
]);
export type ShotAssetSlotRole = z.infer<typeof ShotAssetSlotRoleSchema>;

/** 分镜与资产关联边（shot_asset_refs 表，同时驱动分镜标签与画布连线） */
export const ShotAssetRefSchema = z.object({
  id: NonEmptyStringSchema,
  shotId: prefixedIdSchema(ID_PREFIXES.shot),
  assetId: prefixedIdSchema(ID_PREFIXES.asset),
  wardrobeId: prefixedIdSchema(ID_PREFIXES.wardrobe).nullable().default(null),
  slotRole: ShotAssetSlotRoleSchema,
});
export type ShotAssetRef = z.infer<typeof ShotAssetRefSchema>;

/** 分镜主实体（shots 表）：只存纯净 @/# 语义标签 + 三路 epoch CAS 乐观锁 */
export const ShotSchema = z.object({
  id: prefixedIdSchema(ID_PREFIXES.shot),
  episodeId: prefixedIdSchema(ID_PREFIXES.episode),
  sceneId: prefixedIdSchema(ID_PREFIXES.scene).nullable().default(null),
  shotNo: z.number().int().positive(),
  durationSec: z.number().positive().max(60),
  shotSize: z.string().max(40).default('中景'),
  cameraMove: z.string().max(80).default('固定镜头'),
  /** 多人同框左右/前后空间站位描述 */
  spatialBlocking: z.string().max(240).default(''),
  /** 纯净语义提示词（仅存 @角色名 / #场景名，严禁落库 @图片N） */
  visualPrompt: z.string().default(''),
  dialogueLines: z.array(DialogueLineSchema).default([]),
  continuityMode: ShotContinuityModeSchema.default('independent'),
  continuityStatus: ShotContinuityStatusSchema.default('ok'),
  tailFrameFromShotId: prefixedIdSchema(ID_PREFIXES.shot).nullable().default(null),
  activeImageTakeId: prefixedIdSchema(ID_PREFIXES.take).nullable().default(null),
  activeVideoTakeId: prefixedIdSchema(ID_PREFIXES.take).nullable().default(null),
  activeAudioTakeId: prefixedIdSchema(ID_PREFIXES.take).nullable().default(null),
  imageEpoch: EpochSchema.default(0),
  videoEpoch: EpochSchema.default(0),
  audioEpoch: EpochSchema.default(0),
  revision: RevisionSchema.default(0),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type Shot = z.infer<typeof ShotSchema>;

/** Append-Only 不可变多版本产物归属 */
export const TakeOwnerTypeSchema = z.enum(['shot', 'asset', 'wardrobe', 'canvas_node', 'episode']);
export type TakeOwnerType = z.infer<typeof TakeOwnerTypeSchema>;

/** 不可变生成版本记录（takes 表） */
export const TakeSchema = z.object({
  id: prefixedIdSchema(ID_PREFIXES.take),
  ownerType: TakeOwnerTypeSchema,
  ownerId: NonEmptyStringSchema,
  modality: ModalitySchema,
  versionNo: z.number().int().positive(),
  mediaFileId: prefixedIdSchema(ID_PREFIXES.media),
  providerConfigId: prefixedIdSchema(ID_PREFIXES.providerConfig).nullable(),
  modelId: z.string().min(1).nullable(),
  compiledPromptSnapshot: z.string().default(''),
  jobId: prefixedIdSchema(ID_PREFIXES.job).nullable(),
  isStarred: z.boolean().default(false),
  createdAt: IsoDateTimeSchema,
});
export type Take = z.infer<typeof TakeSchema>;

/** 画布节点类型：正式实体零冗余投影 vs 空白区自由探索节点 */
export const CanvasNodeKindSchema = z.enum(['entity_projection', 'freeform']);
export type CanvasNodeKind = z.infer<typeof CanvasNodeKindSchema>;

export const CanvasRefEntityTypeSchema = z.enum(['scene', 'shot', 'asset', 'wardrobe']);
export type CanvasRefEntityType = z.infer<typeof CanvasRefEntityTypeSchema>;

/** 无限画布节点（canvas_nodes 表）：正式实体仅存坐标投影，自由节点承载探索载荷 */
const CanvasNodeBaseFields = {
  id: NonEmptyStringSchema,
  projectId: prefixedIdSchema(ID_PREFIXES.project),
  episodeId: prefixedIdSchema(ID_PREFIXES.episode).nullable().default(null),
  x: z.number(),
  y: z.number(),
  width: z.number().positive().default(280),
  collapsed: z.boolean().default(false),
};

export const CanvasNodeSchema = z.discriminatedUnion('nodeKind', [
  z.object({
    ...CanvasNodeBaseFields,
    nodeKind: z.literal('entity_projection'),
    refEntityType: CanvasRefEntityTypeSchema,
    refEntityId: NonEmptyStringSchema,
    freeformPayload: z.null().default(null),
  }),
  z.object({
    ...CanvasNodeBaseFields,
    nodeKind: z.literal('freeform'),
    refEntityType: z.null().default(null),
    refEntityId: z.null().default(null),
    freeformPayload: JsonObjectSchema,
  }),
]);
export type CanvasNode = z.infer<typeof CanvasNodeSchema>;

/** 自由节点连线（canvas_edges 表，实体关联直接读写 shot_asset_refs） */
export const CanvasEdgeSchema = z.object({
  id: NonEmptyStringSchema,
  projectId: prefixedIdSchema(ID_PREFIXES.project),
  episodeId: prefixedIdSchema(ID_PREFIXES.episode).nullable().default(null),
  sourceNodeId: NonEmptyStringSchema,
  targetNodeId: NonEmptyStringSchema,
  edgeLabel: z.string().max(60).optional(),
  meta: JsonObjectSchema.default({}),
});
export type CanvasEdge = z.infer<typeof CanvasEdgeSchema>;
