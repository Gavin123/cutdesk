import fs from 'node:fs';
import { Readable } from 'node:stream';
import { MediaKindSchema } from '@cutdesk/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import type { CutDeskAppDeps } from './types.js';

const UploadMediaJsonSchema = z.object({
  projectId: z.string().min(1),
  mediaKind: MediaKindSchema,
  mimeType: z.string().min(1),
  dataBase64: z.string().min(1),
  durationMs: z.number().int().nonnegative().nullable().optional(),
});

const ALLOWED_VARIANTS = new Set(['thumb', 'preview', 'original']);

/** 三级媒体上传、immutable 强缓存分发与零引用计数 GC 删除路由 */
export function createMediaRoutes(deps: CutDeskAppDeps): Hono {
  const router = new Hono();

  router.post('/upload', async (c) => {
    const raw = await c.req.json();
    const parsed = UploadMediaJsonSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        {
          ok: false,
          error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '媒体上传参数非法' },
        },
        400,
      );
    }

    const buffer = Buffer.from(parsed.data.dataBase64, 'base64');
    if (buffer.byteLength === 0) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: '上传媒体内容不能为空。' } },
        400,
      );
    }

    const ref = await deps.mediaIngest.ingest({
      projectId: parsed.data.projectId,
      mediaKind: parsed.data.mediaKind,
      mimeType: parsed.data.mimeType,
      buffer,
      durationMs: parsed.data.durationMs,
    });
    return c.json({ ok: true, data: ref }, 201);
  });

  router.get('/:id/:variant', (c) => {
    const id = c.req.param('id');
    const variant = c.req.param('variant');
    if (!ALLOWED_VARIANTS.has(variant)) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_ERROR', message: '非法媒体档位，仅支持 thumb / preview / original。' } },
        400,
      );
    }

    const resolved = deps.mediaIngest.resolveMediaVariantPath(
      id,
      variant as 'thumb' | 'preview' | 'original',
    );
    if (!resolved || !fs.existsSync(resolved.absPath)) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: '目标媒体文件不存在。' } }, 404);
    }

    const etag = `"${resolved.sha256}-${variant}"`;
    const baseHeaders: Record<string, string> = {
      'Content-Type': resolved.mimeType,
      'Cache-Control': 'public, max-age=31536000, immutable',
      'Accept-Ranges': 'bytes',
      ETag: etag,
    };

    if (c.req.header('if-none-match') === etag) {
      return new Response(null, { status: 304, headers: baseHeaders });
    }

    const totalSize = fs.statSync(resolved.absPath).size;
    const rangeHeader = c.req.header('range');
    if (rangeHeader) {
      const match = rangeHeader.match(/^bytes=(\d*)-(\d*)$/);
      if (!match || (!match[1] && !match[2]) || totalSize === 0) {
        return new Response(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${totalSize}` },
        });
      }

      let start: number;
      let end: number;
      if (!match[1]) {
        const suffixLen = Number(match[2]);
        if (!Number.isFinite(suffixLen) || suffixLen <= 0) {
          return new Response(null, {
            status: 416,
            headers: { 'Content-Range': `bytes */${totalSize}` },
          });
        }
        start = Math.max(0, totalSize - suffixLen);
        end = totalSize - 1;
      } else {
        start = Number(match[1]);
        end = match[2] ? Math.min(totalSize - 1, Number(match[2])) : totalSize - 1;
      }

      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= totalSize) {
        return new Response(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${totalSize}` },
        });
      }

      const webStream = Readable.toWeb(
        fs.createReadStream(resolved.absPath, { start, end }),
      ) as ReadableStream;
      return new Response(webStream, {
        status: 206,
        headers: {
          ...baseHeaders,
          'Content-Range': `bytes ${start}-${end}/${totalSize}`,
          'Content-Length': String(end - start + 1),
        },
      });
    }

    const webStream = Readable.toWeb(fs.createReadStream(resolved.absPath)) as ReadableStream;
    return new Response(webStream, {
      status: 200,
      headers: {
        ...baseHeaders,
        'Content-Length': String(totalSize),
      },
    });
  });

  router.delete('/:id', (c) => {
    const outcome = deps.mediaGc.deleteIfUnreferenced(c.req.param('id'));
    return c.json({ ok: true, data: outcome });
  });

  return router;
}
