import type { CutDeskSseEvent, JobRecord, JobType } from '@cutdesk/shared';
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { apiRequest } from '../api/http.js';

export interface EnqueueJobPayload {
  projectId: string;
  jobType: JobType;
  providerConfigId?: string;
  modelId?: string;
  batchId?: string;
  payload?: Record<string, unknown>;
}

/** 持久化异步任务归一化 Store（与单通道 SSE rAF 微批无缝同步，零前端轮询） */
export const useJobsStore = defineStore('jobs', () => {
  const byId = ref<Record<string, JobRecord>>({});
  const orderedIds = ref<string[]>([]);
  const loading = ref(false);

  const list = computed(() =>
    orderedIds.value
      .map((id) => byId.value[id])
      .filter((item): item is JobRecord => item !== undefined),
  );

  const activeJobs = computed(() =>
    list.value.filter(
      (j) => j.status === 'queued' || j.status === 'running' || j.status === 'polling',
    ),
  );

  const aggregateProgressPct = computed(() => {
    const active = activeJobs.value;
    if (active.length === 0) return 100;
    const sum = active.reduce((acc, item) => acc + item.progressPct, 0);
    return Math.round(sum / active.length);
  });

  function upsertJob(job: JobRecord): void {
    const existed = byId.value[job.id] !== undefined;
    byId.value[job.id] = job;
    if (!existed) {
      orderedIds.value.unshift(job.id);
    }
  }

  async function fetchJobs(projectId?: string): Promise<void> {
    loading.value = true;
    try {
      const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
      const rows = await apiRequest<JobRecord[]>(`/api/v1/jobs${qs}`);
      const nextMap: Record<string, JobRecord> = {};
      const nextOrder: string[] = [];
      for (const row of rows) {
        nextMap[row.id] = row;
        nextOrder.push(row.id);
      }
      byId.value = nextMap;
      orderedIds.value = nextOrder;
    } finally {
      loading.value = false;
    }
  }

  async function enqueueJob(input: EnqueueJobPayload): Promise<JobRecord> {
    const created = await apiRequest<JobRecord>('/api/v1/jobs', {
      method: 'POST',
      body: input,
    });
    upsertJob(created);
    return created;
  }

  async function cancelJob(jobId: string): Promise<JobRecord> {
    const updated = await apiRequest<JobRecord>(`/api/v1/jobs/${jobId}/cancel`, {
      method: 'POST',
    });
    upsertJob(updated);
    return updated;
  }

  /** 在单次 rAF 回调内微批合入全部任务 SSE 增量，避免高频重渲染 */
  function applySseEventsBatch(events: readonly CutDeskSseEvent[]): void {
    for (const evt of events) {
      const p = evt.payload;
      if (p.type === 'job.created') {
        upsertJob(p.job);
      } else if (p.type === 'job.progress') {
        const existing = byId.value[p.jobId];
        if (existing) {
          existing.progressPct = p.progressPct;
          existing.progressMsg = p.progressMsg;
        }
      } else if (p.type === 'job.status_changed') {
        const existing = byId.value[p.jobId];
        if (existing) {
          existing.status = p.status;
          if (p.status === 'succeeded') {
            existing.progressPct = 100;
            existing.progressMsg = '已完成';
          } else if (p.status === 'cancelled') {
            existing.progressMsg = p.errorMessage ?? '任务已取消';
          } else if (p.status === 'failed') {
            existing.progressMsg = p.errorMessage ?? '任务失败';
          }
          if (p.result !== undefined) existing.result = p.result;
          if (p.errorCode !== undefined) existing.errorCode = p.errorCode;
          if (p.errorMessage !== undefined) existing.errorMessage = p.errorMessage;
        }
      }
    }
  }

  function jobsForProject(projectId: string | null): JobRecord[] {
    if (!projectId) return list.value;
    return list.value.filter((item) => item.projectId === projectId);
  }

  return {
    byId,
    orderedIds,
    loading,
    list,
    activeJobs,
    aggregateProgressPct,
    jobsForProject,
    fetchJobs,
    enqueueJob,
    cancelJob,
    applySseEventsBatch,
  };
});
