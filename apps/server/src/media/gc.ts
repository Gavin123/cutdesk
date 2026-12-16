import fs from 'node:fs';
import { eq, or } from 'drizzle-orm';
import type { CutDeskDb } from '../db/client.js';
import { mediaFiles } from '../db/schema/foundation.js';
import { resolveSafePath } from '../security/path-guard.js';

/** 引用查询器回调：由上层业务表注册（M1/M2 注册 takes / assets / wardrobes 等引用计数） */
export type MediaReferenceCounter = (mediaId: string) => number;

export interface MediaDeleteOutcome {
  deletedRecord: boolean;
  unlinkedFiles: string[];
  activeReferenceCount: number;
}

/**
 * media_files 零引用计数物理删除守卫：
 * 严禁随业务表删行盲删磁盘共享 sha256 文件，仅当全部已注册引用计数归零时才安全 unlink。
 */
export class MediaGcGuard {
  private readonly referenceCounters: MediaReferenceCounter[] = [];

  constructor(
    private readonly db: CutDeskDb,
    private readonly dataDir: string,
  ) {}

  registerReferenceCounter(counter: MediaReferenceCounter): void {
    this.referenceCounters.push(counter);
  }

  countActiveReferences(mediaId: string): number {
    let total = 0;
    for (const counter of this.referenceCounters) {
      total += counter(mediaId);
    }
    return total;
  }

  /** 安全尝试回收单个媒体记录及其三档物理衍生文件 */
  deleteIfUnreferenced(mediaId: string): MediaDeleteOutcome {
    const row = this.db.select().from(mediaFiles).where(eq(mediaFiles.id, mediaId)).get();
    if (!row) {
      return { deletedRecord: false, unlinkedFiles: [], activeReferenceCount: 0 };
    }

    const activeReferenceCount = this.countActiveReferences(mediaId);
    if (activeReferenceCount > 0) {
      return { deletedRecord: false, unlinkedFiles: [], activeReferenceCount };
    }

    // 先删库记录再清理磁盘文件，若同一路径被其他记录引用则跳过物理删除
    this.db.delete(mediaFiles).where(eq(mediaFiles.id, mediaId)).run();

    const relPaths = [row.originalRelPath, row.previewRelPath, row.thumbRelPath].filter(
      (p): p is string => Boolean(p),
    );
    const unlinkedFiles: string[] = [];

    for (const rel of relPaths) {
      const stillReferenced = this.db
        .select({ id: mediaFiles.id })
        .from(mediaFiles)
        .where(
          or(
            eq(mediaFiles.originalRelPath, rel),
            eq(mediaFiles.previewRelPath, rel),
            eq(mediaFiles.thumbRelPath, rel),
          ),
        )
        .get();
      if (stillReferenced) continue;

      const abs = resolveSafePath(this.dataDir, rel);
      if (fs.existsSync(abs)) {
        fs.unlinkSync(abs);
        unlinkedFiles.push(rel);
      }
    }

    return { deletedRecord: true, unlinkedFiles, activeReferenceCount: 0 };
  }
}
