import { z } from 'zod';
import {
  ViralFormulaReportSchema,
  WriterEpisodeOutlineSchema,
  WriterStoryBibleSchema,
} from './m2.js';
import { AspectRatioSchema } from './modality.js';
import { ID_PREFIXES, NonEmptyStringSchema, prefixedIdSchema } from './primitives.js';
import { DirectorScopeSchema } from './telemetry.js';

/** 独立剧本工坊纯内存工作区快照（仅驻留服务端单窗口内存 TTL 缓存，严禁写入 SQLite） */
export const WorkspaceWriterSnapshotSchema = z.object({
  documentId: NonEmptyStringSchema.max(80),
  revision: z.number().int().nonnegative(),
  stage: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  idea: z.string().max(4_000).default(''),
  genre: z.string().max(100).default(''),
  episodeCount: z.number().int().min(1).max(120).default(3),
  aspectRatio: AspectRatioSchema.default('16:9'),
  episodeTitle: z.string().max(160).default(''),
  bible: WriterStoryBibleSchema.nullable().optional(),
  outlines: z.array(WriterEpisodeOutlineSchema).max(120).optional(),
  scriptText: z.string().max(150_000).default(''),
  selection: z
    .object({
      start: z.number().int().nonnegative(),
      end: z.number().int().nonnegative(),
    })
    .nullable()
    .optional(),
});
export type WorkspaceWriterSnapshot = z.infer<typeof WorkspaceWriterSnapshotSchema>;

/** 独立爆款拉片台纯内存工作区快照（严格区分待拆解上传视频与当前报告原片，杜绝混源） */
export const WorkspaceViralSnapshotSchema = z.object({
  inputSourceLabel: z.string().max(160).default(''),
  inputUploadedMediaFileId: prefixedIdSchema(ID_PREFIXES.media).nullable().optional(),
  activeRecipeId: z.string().max(80).nullable().optional(),
  reportId: z.string().max(80).nullable().optional(),
  reportVersion: z.number().int().nonnegative().default(1),
  reportMediaFileId: prefixedIdSchema(ID_PREFIXES.media).nullable().optional(),
  report: ViralFormulaReportSchema.nullable().optional(),
  selectedSegmentIndex: z.number().int().positive().nullable().optional(),
  playerPositionMs: z.number().int().nonnegative().nullable().optional(),
});
export type WorkspaceViralSnapshot = z.infer<typeof WorkspaceViralSnapshotSchema>;

/** 前端单窗口工作区临时快照上报载荷 */
export const ClientWorkspaceSnapshotUpsertSchema = z.object({
  version: z.literal(1),
  clientInstanceId: NonEmptyStringSchema.max(80),
  workspaceId: NonEmptyStringSchema.max(80),
  scope: DirectorScopeSchema,
  writer: WorkspaceWriterSnapshotSchema.nullable().optional(),
  viral: WorkspaceViralSnapshotSchema.nullable().optional(),
});
export type ClientWorkspaceSnapshotUpsert = z.infer<typeof ClientWorkspaceSnapshotUpsertSchema>;
