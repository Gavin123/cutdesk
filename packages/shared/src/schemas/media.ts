import { z } from 'zod';
import { ID_PREFIXES, IsoDateTimeSchema, prefixedIdSchema } from './primitives.js';

/** 媒体文件大类 */
export const MediaKindSchema = z.enum(['image', 'video', 'audio']);
export type MediaKind = z.infer<typeof MediaKindSchema>;

/** 三级媒体衍生前端引用（320px thumb / 960px preview / original 按需） */
export const MediaAssetRefSchema = z.object({
  id: prefixedIdSchema(ID_PREFIXES.media),
  mediaKind: MediaKindSchema,
  thumbUrl: z.string().min(1).nullable(),
  previewUrl: z.string().min(1).nullable(),
  originalUrl: z.string().min(1),
  mimeType: z.string().min(1),
  byteSize: z.number().int().nonnegative(),
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
export type MediaAssetRef = z.infer<typeof MediaAssetRefSchema>;

/** 服务端 media_files 表领域契约 */
export const MediaFileRecordSchema = z.object({
  id: prefixedIdSchema(ID_PREFIXES.media),
  projectId: prefixedIdSchema(ID_PREFIXES.project),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  mediaKind: MediaKindSchema,
  mimeType: z.string().min(1),
  byteSize: z.number().int().nonnegative(),
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  originalRelPath: z.string().min(1),
  previewRelPath: z.string().min(1).nullable(),
  thumbRelPath: z.string().min(1).nullable(),
  createdAt: IsoDateTimeSchema,
});
export type MediaFileRecord = z.infer<typeof MediaFileRecordSchema>;
