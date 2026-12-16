import { z } from 'zod';

/** 总导演聊天流富媒体回显条目（图片 / 视频 / 音频，支持实时 SSE 与重启后持久化回显） */
export const DirectorRichMediaItemSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['image', 'video', 'audio']),
  url: z.string().min(1),
  thumbUrl: z.string().min(1).nullable().optional(),
  mediaFileId: z.string().min(1).nullable().optional(),
  label: z.string().min(1),
  prompt: z.string().optional(),
  aspectRatio: z.string().optional(),
  durationSec: z.number().nonnegative().optional(),
  model: z.string().optional(),
  provider: z.string().optional(),
  voiceName: z.string().optional(),
  entityType: z.enum(['asset', 'shot', 'take', 'canvas_node', 'episode']).optional(),
  entityId: z.string().min(1).optional(),
  status: z.enum(['completed', 'processing', 'failed']).default('completed'),
  error: z.string().optional(),
});
export type DirectorRichMediaItem = z.infer<typeof DirectorRichMediaItemSchema>;
