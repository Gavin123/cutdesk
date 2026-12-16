import { GLOBAL_MODAL_LABELS, type WorkspaceStateDelta } from '@cutdesk/shared';
import { diffMemoryFingerprints } from './memory-diff.js';
import type { PerceivedStateSnapshot } from './state-diff-pulse.js';
import { formatWorkspaceViewPath } from './state-diff-render.js';

/** 对比前后两帧感知快照：无变化返回 null（0 token 零冗余注入，seq/时间戳/心跳绝不产生噪声） */
export function computeWorkspaceStateDelta(
  prev: PerceivedStateSnapshot | null,
  next: PerceivedStateSnapshot,
): WorkspaceStateDelta | null {
  if (!prev) return null;

  const changes: WorkspaceStateDelta['changes'] = [];

  if (
    prev.surface !== next.surface ||
    prev.pipelineStage !== next.pipelineStage ||
    prev.activeTab !== next.activeTab ||
    (prev.activeModal ?? null) !== next.activeModal ||
    prev.formSummary !== next.formSummary ||
    (prev.pageContextSummary ?? null) !== next.pageContextSummary ||
    prev.episodeId !== next.episodeId ||
    prev.selectionKey !== next.selectionKey ||
    (prev.windowOnline !== undefined && next.windowOnline !== undefined && prev.windowOnline !== next.windowOnline)
  ) {
    const selText =
      next.baseline.selectionChips.length > 0
        ? next.baseline.selectionChips.map((c) => `${c.label}[${c.entityId}]`).join('、')
        : '无';
    const viewPath = formatWorkspaceViewPath(next.surface, next.pipelineStage, next.activeTab);
    const modalPart = next.activeModal
      ? `；弹窗：${next.activeModal}（${GLOBAL_MODAL_LABELS[next.activeModal]}）`
      : '';
    const pageCtxPart = next.pageContextSummary ? `；页面状态：${next.pageContextSummary}` : '';
    const formPart = next.formSummary ? `；表单：${next.formSummary}` : '';
    const onlinePart = next.windowOnline === false ? '（窗口已离线）' : '';
    const epPart = next.projectId ? `（剧集 ${next.episodeId ?? '无'}），框选：[${selText}]` : '';
    changes.push({
      category: 'surface_selection',
      summary: `视图切至 ${viewPath}${onlinePart}${epPart}${modalPart}${pageCtxPart}${formPart}`,
    });
  }

  if (prev.routeSignature !== next.routeSignature || prev.videoCapsSummary !== next.videoCapsSummary) {
    changes.push({
      category: 'model_route',
      summary: `模型路由变化，当前视频能力：${next.videoCapsSummary}`,
    });
  }

  if (next.projectId && (prev.continuitySignature !== next.continuitySignature || prev.shotStatsSummary !== next.shotStatsSummary)) {
    const issueDigest =
      next.continuityIssues.length > 0
        ? next.continuityIssues.slice(0, 5).map((i) => `[${i.severity}]${i.code}(${i.entityId})`).join('、')
        : '无异常';
    changes.push({
      category: 'continuity',
      summary: `进度：${next.shotStatsSummary}；病灶：${issueDigest}`,
    });
  }

  const prevDirty = [...prev.dirtyEntityIds].sort().join(',');
  const nextDirty = [...next.dirtyEntityIds].sort().join(',');
  if (prevDirty !== nextDirty) {
    changes.push({
      category: 'dirty_draft',
      summary:
        next.dirtyEntityIds.length > 0
          ? `未保存手稿锁变更为 [${next.dirtyEntityIds.join(', ')}]`
          : '用户已保存手稿，脏锁清空',
    });
  }

  const prevBatch = [...prev.activeBatchIds].sort().join(',');
  const nextBatch = [...next.activeBatchIds].sort().join(',');
  if (prevBatch !== nextBatch) {
    changes.push({
      category: 'batch',
      summary:
        next.activeBatchIds.length > 0
          ? `活跃批次：${next.activeBatchIds.join(', ')}`
          : '当前无运行中批次任务',
    });
  }

  if (next.recentClientErrorKey && prev.recentClientErrorKey !== next.recentClientErrorKey) {
    changes.push({
      category: 'client_error',
      summary: `前端新捕获错误：${next.recentClientErrorKey.slice(0, 140)}`,
    });
  }

  if (next.projectId) {
    const memoryDiff = diffMemoryFingerprints(prev.memoryFingerprints ?? [], next.memoryFingerprints);
    if (memoryDiff) changes.push({ category: 'memory_sync', summary: memoryDiff });

    if ((prev.checklistDigest ?? '') !== next.checklistDigest) {
      const preview =
        next.checklistOpenPreview.length > 0
          ? `；待办：${next.checklistOpenPreview.join(' | ')}`
          : '（全部已完成或已清空）';
      changes.push({
        category: 'checklist',
        summary: `制片任务板更新（未完 ${next.checklistPendingCount} 项）${preview}`,
      });
    }
  }

  if (changes.length === 0) return null;

  const renderedXml = [
    `<workspace_delta seq="${next.seq}">`,
    ...changes.map((c) => `- [${c.category}] ${c.summary}`),
    '</workspace_delta>',
  ].join('\n');

  return {
    seq: next.seq,
    baseSeq: prev.seq,
    capturedAt: new Date().toISOString(),
    changes,
    renderedXml,
  };
}
