<script setup lang="ts">
import { Ban, Play, RefreshCw, Zap } from 'lucide-vue-next';
import { computed, ref } from 'vue';
import { useJobsStore } from '../../stores/jobs.store.js';
import { useProvidersStore } from '../../stores/providers.store.js';
import { useSystemStore } from '../../stores/system.store.js';

const props = defineProps<{
  projectId: string | null;
}>();

const jobs = useJobsStore();
const providers = useProvidersStore();
const system = useSystemStore();
const launching = ref(false);
const visibleJobs = computed(() => jobs.jobsForProject(props.projectId));

/** 确保存在一条显式 mock-studio 视频通道（严守零静默降级红线） */
async function ensureExplicitMockVideoConfigId(): Promise<string> {
  const existing = providers.configs.find(
    (c) => c.providerId === 'mock-studio' && c.modality === 'video' && c.enabled,
  );
  if (existing) return existing.id;

  const created = await providers.createProvider({
    providerId: 'mock-studio',
    name: '模拟演练视频通道',
    modality: 'video',
    baseUrl: null,
    isLocalService: false,
    defaultModel: 'mock-seedance-2.5',
    enabled: true,
    concurrencyLimit: 2,
    relayProfile: {
      wireProfileId: 'openai-videos-v1',
      mediaTransport: { mode: 'inline-data-uri' },
    },
    extraConfig: {},
  });
  return created.id;
}

async function launchThreeConcurrentMockJobs(): Promise<void> {
  if (!props.projectId) {
    system.pushToast('请先在上方创建或选择一个剧目', 'warn');
    return;
  }
  launching.value = true;
  try {
    const mockConfigId = await ensureExplicitMockVideoConfigId();
    const batchId = `batch_m0_${Date.now()}`;
    await Promise.all([1, 2, 3].map((idx) =>
      jobs.enqueueJob({
        projectId: props.projectId!,
        jobType: 'video_generate',
        providerConfigId: mockConfigId,
        modelId: 'mock-seedance-2.5',
        batchId,
        payload: {
          semanticPrompt: `M0 并发模拟镜头 #${idx}：@陆小凡 缓步踏入 #青云大殿`,
          durationSec: 5,
          aspectRatio: '16:9',
        },
      }),
    ));
    system.pushToast('已并发提交 3 个模拟视频任务（通过单通道 SSE 实时推进）', 'success');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '提交任务失败', 'error', 3500);
  } finally {
    launching.value = false;
  }
}

async function handleCancel(jobId: string): Promise<void> {
  try {
    await jobs.cancelJob(jobId);
    system.pushToast('已发送实时取消指令（AbortController）', 'info');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '取消失败', 'error');
  }
}

function statusBadgeClass(status: string): string {
  if (status === 'succeeded') return 'bg-[#22C55E]/15 text-[#22C55E]';
  if (status === 'failed' || status === 'cancelled') return 'bg-[#EF4444]/15 text-[#FCA5A5]';
  if (status === 'polling' || status === 'running') return 'bg-[#3B82F6]/20 text-[#93C5FD]';
  return 'bg-white/10 text-[var(--cd-text-secondary)]';
}
</script>

<template>
  <section class="flex flex-col gap-3 rounded-lg border border-[var(--cd-border)] bg-[var(--cd-bg-surface)] p-3.5">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex items-center gap-2">
        <Zap class="h-4 w-4 text-[#22C55E]" />
        <h2 class="text-xs font-semibold">并发异步队列 · 单通道 SSE 零轮询联调</h2>
      </div>
      <div class="flex items-center gap-1.5">
        <button
          type="button"
          class="flex items-center gap-1 rounded border border-[var(--cd-border-strong)] px-2 py-1 text-[11px] text-[var(--cd-text-secondary)] hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]"
          @click="jobs.fetchJobs(projectId ?? undefined)"
        >
          <RefreshCw class="h-3 w-3" />
          <span>刷新</span>
        </button>
        <button
          type="button"
          class="flex items-center gap-1 rounded bg-[#22C55E] px-2.5 py-1 text-xs font-medium text-[#0B0C10] transition hover:bg-[#16A34A] disabled:opacity-40"
          :disabled="launching || !projectId"
          @click="launchThreeConcurrentMockJobs"
        >
          <Play class="h-3 w-3" />
          <span>连发 3 路并发模拟任务</span>
        </button>
      </div>
    </div>

    <p class="text-[11px] text-[var(--cd-text-muted)]">
      点击按钮将显式使用 <span class="font-mono">mock-studio</span> 渠道入队 3 路视频任务；进度经 rAF 微批合并实时推送，可随时中途取消，重启 Server 后 <span class="font-mono">polling</span> 任务自动续跑。
    </p>

    <div class="space-y-2">
      <div
        v-if="visibleJobs.length === 0"
        class="rounded border border-dashed border-[var(--cd-border)] py-8 text-center text-xs text-[var(--cd-text-muted)]"
      >
        暂无异步任务，点击右上角即可验证并发队列与实时取消
      </div>

      <div
        v-for="job in visibleJobs.slice(0, 15)"
        :key="job.id"
        class="rounded border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] p-2.5 text-xs"
      >
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-2">
            <span class="font-mono text-[11px] text-[var(--cd-text-secondary)]">{{ job.id.slice(0, 16) }}</span>
            <span class="rounded px-1.5 py-0.5 font-mono text-[10px]" :class="statusBadgeClass(job.status)">
              {{ job.status }}
            </span>
          </div>
          <div class="flex items-center gap-2">
            <span class="tabular-nums font-mono text-[11px]">{{ job.progressPct }}%</span>
            <button
              v-if="job.status === 'queued' || job.status === 'running' || job.status === 'polling'"
              type="button"
              class="flex items-center gap-1 rounded border border-[#EF4444]/40 bg-[#EF4444]/10 px-2 py-0.5 text-[11px] text-[#FCA5A5] hover:bg-[#EF4444]/20"
              @click="handleCancel(job.id)"
            >
              <Ban class="h-3 w-3" />
              <span>取消</span>
            </button>
          </div>
        </div>

        <div class="mt-1.5 h-1.5 w-full overflow-hidden rounded bg-black/50">
          <div
            class="h-full transition-all duration-150"
            :class="job.status === 'succeeded' ? 'bg-[#22C55E]' : job.status === 'cancelled' || job.status === 'failed' ? 'bg-[#EF4444]' : 'bg-[#3B82F6]'"
            :style="{ width: `${job.progressPct}%` }"
          />
        </div>

        <div class="mt-1.5 flex items-center justify-between text-[11px] text-[var(--cd-text-muted)]">
          <span class="truncate">{{ job.errorMessage ?? job.progressMsg }}</span>
          <span v-if="job.externalTaskId" class="shrink-0 font-mono text-[10px]">
            ext: {{ job.externalTaskId }}
          </span>
        </div>
      </div>
    </div>
  </section>
</template>
