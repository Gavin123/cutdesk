import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/client.js';
import { runAutoMigrations } from '../src/db/migrate.js';
import { MediaGcGuard } from '../src/media/gc.js';
import { MediaIngestService } from '../src/media/ingest.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-media-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('三级媒体衍生管线与零引用计数 GC 守卫', () => {
  it('图片入库自动产出 320px thumb 与 960px preview WebP、按 sha256 去重且支持零引用安全删除', async () => {
    const dataDir = createTempDir();
    const dbPath = path.join(dataDir, 'cutdesk.db');
    const handle = openDatabase(dbPath);
    runAutoMigrations(handle, { dataDir, dbPath });

    try {
      const ingest = new MediaIngestService(handle.db, dataDir);
      const gc = new MediaGcGuard(handle.db, dataDir);

      // 动态生成一张 1600x900 测试 PNG
      const pngBuf = await sharp({
        create: { width: 1600, height: 900, channels: 3, background: { r: 30, g: 80, b: 140 } },
      })
        .png()
        .toBuffer();

      const first = await ingest.ingest({
        projectId: 'prj_01MEDIA001',
        mediaKind: 'image',
        mimeType: 'image/png',
        buffer: pngBuf,
      });
      expect(first.width).toBe(1600);
      expect(first.height).toBe(900);
      expect(first.thumbUrl).toContain('/thumb');
      expect(first.previewUrl).toContain('/preview');

      // 同项目重复入库完全相同图片：sha256 幂等复用同一 mediaId
      const duplicate = await ingest.ingest({
        projectId: 'prj_01MEDIA001',
        mediaKind: 'image',
        mimeType: 'image/png',
        buffer: pngBuf,
      });
      expect(duplicate.id).toBe(first.id);

      // 校验三档衍生文件真实存在且尺寸收敛正确
      const thumbPath = ingest.resolveMediaVariantPath(first.id, 'thumb')!;
      const previewPath = ingest.resolveMediaVariantPath(first.id, 'preview')!;
      const originalPath = ingest.resolveMediaVariantPath(first.id, 'original')!;
      expect((await sharp(thumbPath.absPath).metadata()).width).toBe(320);
      expect((await sharp(previewPath.absPath).metadata()).width).toBe(960);
      expect(fs.existsSync(originalPath.absPath)).toBe(true);

      // 有活跃引用时拒绝物理删除
      let refCount = 2;
      gc.registerReferenceCounter((id) => (id === first.id ? refCount : 0));

      const blocked = gc.deleteIfUnreferenced(first.id);
      expect(blocked.deletedRecord).toBe(false);
      expect(blocked.activeReferenceCount).toBe(2);
      expect(fs.existsSync(originalPath.absPath)).toBe(true);

      // 引用计数归零后安全回收记录与全部 3 档物理文件
      refCount = 0;
      const cleaned = gc.deleteIfUnreferenced(first.id);
      expect(cleaned.deletedRecord).toBe(true);
      expect(cleaned.unlinkedFiles).toHaveLength(3);
      expect(fs.existsSync(originalPath.absPath)).toBe(false);
      expect(fs.existsSync(thumbPath.absPath)).toBe(false);
      expect(fs.existsSync(previewPath.absPath)).toBe(false);
    } finally {
      handle.close();
    }
  });
});
