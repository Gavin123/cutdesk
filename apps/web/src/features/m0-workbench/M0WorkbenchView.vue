<script setup lang="ts">
import type { MutationReceipt, Project, ProposedDiffCard } from '@cutdesk/shared';
import { ArrowLeft, Clapperboard, Plus, Save, ShieldCheck } from 'lucide-vue-next';
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { RouterLink, useRouter } from 'vue-router';
import { apiRequest } from '../../api/http.js';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useHistoryStore } from '../../stores/history.store.js';
import { useJobsStore } from '../../stores/jobs.store.js';
import { useNavigationStore } from '../../stores/navigation.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import { useTelemetryStore } from '../../stores/telemetry.store.js';
import JobStreamPanel from './JobStreamPanel.vue';
import ProviderDryRunPanel from './ProviderDryRunPanel.vue';

const router = useRouter();
const nav = useNavigationStore();
const system = useSystemStore();
const history = useHistoryStore();
const jobs = useJobsStore();
const telemetry = useTelemetryStore();

const projects = ref<Project[]>([]);
const selectedProjectId = ref<string | null>(null);
const newProjectTitle = ref('');
const editingTitle = ref('');
const simulateDirtyLock = ref(false);
const simulatedDirtyIds = new Set<string>();
const diffs = ref<ProposedDiffCard[]>([]);

const activeProject = computed(
  () => projects.value.find((p) => p.id === selectedProjectId.value) ?? null,
);

async function loadProjects(): Promise<void> {
  try {
    projects.value = await apiRequest<Project[]>('/api/v1/projects');
    if (!selectedProjectId.value && projects.value[0]) {
      await selectProject(projects.value[0].id);
    } else if (activeProject.value) {
      editingTitle.value = activeProject.value.title;
    }
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '加载剧目列表失败', 'error', 3500);
  }
}

async function selectProject(id: string): Promise<void> {
  selectedProjectId.value = id;
  telemetry.setActiveProject(id);
  simulateDirtyLock.value = telemetry.dirtyEntityIds.includes(id);
  const target = projects.value.find((p) => p.id === id);
  editingTitle.value = target?.title ?? '';
  try {
    await Promise.all([
      history.loadHistory(id),
      jobs.fetchJobs(id),
      loadDiffs(id),
    ]);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '切换剧目数据失败', 'error', 3500);
  }
}

async function loadDiffs(projectId: string): Promise<void> {
  diffs.value = await apiRequest<ProposedDiffCard[]>(
    `/api/v1/commands/diffs?projectId=${encodeURIComponent(projectId)}`,
  );
}

async function createProject(): Promise<void> {
  const title = newProjectTitle.value.trim();
  if (!title) return;
  try {
    const created = await apiRequest<Project>('/api/v1/projects', {
      method: 'POST',
      body: { title, aspectRatio: '16:9' },
    });
    newProjectTitle.value = '';
    projects.value.unshift(created);
    await selectProject(created.id);
    system.pushToast(`已新建剧目「${created.title}」`, 'success');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '新建剧目失败', 'error', 3500);
  }
}

async function saveTitleViaCommand(): Promise<void> {
  const project = activeProject.value;
  if (!project || !editingTitle.value.trim()) return;
  try {
    const res = await apiRequest<{ receipt: MutationReceipt; project: Project | null }>(
      `/api/v1/projects/${project.id}`,
      {
        method: 'PATCH',
        body: {
          title: editingTitle.value.trim(),
          expectedRevision: project.revision,
          dirtyEntityIds: simulateDirtyLock.value ? [project.id] : [],
        },
      },
    );
    if (res.receipt.status === 'proposed_diff') {
      system.pushToast('命中脏草稿锁：已自动降级为对比建议卡（原剧名零覆写）', 'warn', 3200);
      await loadDiffs(project.id);
      return;
    }
    if (res.project) {
      const idx = projects.value.findIndex((p) => p.id === res.project!.id);
      if (idx >= 0) projects.value[idx] = res.project;
      editingTitle.value = res.project.title;
      await history.loadHistory(project.id);
      system.pushToast(`已更新剧名（rev=${res.project.revision}），可按 ⌘Z 撤销`, 'success');
    }
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '修改剧目失败', 'error', 3500);
  }
}

const { onKeydown: onCreateKeydown } = useImeSafeEnter({ onSubmit: () => void createProject() });
const { onKeydown: onEditKeydown } = useImeSafeEnter({ onSubmit: () => void saveTitleViaCommand() });

function toggleDirtySimulation(): void {
  simulateDirtyLock.value = !simulateDirtyLock.value;
  if (selectedProjectId.value) {
    telemetry.setDirtyEntity(selectedProjectId.value, simulateDirtyLock.value);
    if (simulateDirtyLock.value) simulatedDirtyIds.add(selectedProjectId.value);
    else simulatedDirtyIds.delete(selectedProjectId.value);
  }
}

async function refreshActiveProject(): Promise<void> {
  await loadProjects();
  if (selectedProjectId.value) {
    await Promise.all([history.loadHistory(selectedProjectId.value), loadDiffs(selectedProjectId.value)]);
  }
}

defineExpose({ refreshActiveProject });

onMounted(() => {
  telemetry.surface = 'projects';
  void loadProjects();
});

onUnmounted(() => {
  if (simulateDirtyLock.value && selectedProjectId.value) {
    telemetry.setDirtyEntity(selectedProjectId.value, false);
  }
  for (const id of simulatedDirtyIds) telemetry.setDirtyEntity(id, false);
  simulatedDirtyIds.clear();
});
</script>

<template>
  <div class="mx-auto flex max-w-7xl flex-col gap-4">
    <!-- M0 顶部剧目与 Undo / 脏草稿验证条 -->
    <section class="rounded-lg border border-[var(--cd-border)] bg-[var(--cd-bg-surface)] p-3.5">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="flex items-center gap-2">
          <button
            type="button"
            class="flex items-center gap-1 rounded border border-[var(--cd-border-strong)] bg-[var(--cd-bg-elevated)] px-2.5 py-1 text-xs text-[var(--cd-text-secondary)] transition hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]"
            title="返回上一页 (⌘[ / Alt+←)"
            @click="void nav.goBack(router, '/settings')"
          >
            <ArrowLeft class="h-3.5 w-3.5" />
            <span>返回 {{ nav.previousLabel || '设置中心' }}</span>
          </button>
          <Clapperboard class="h-4 w-4 text-[#E6E8EE]" />
          <h1 class="text-sm font-semibold">M0 全链路内核联调工作台</h1>
          <span
            v-if="system.health"
            class="rounded bg-[var(--cd-bg-elevated)] px-2 py-0.5 font-mono text-[10px] text-[var(--cd-text-secondary)]"
          >
            SQLite {{ system.health.sqliteJournalMode.toUpperCase() }} · 内置技能 {{ system.health.builtinSkillsCount }}
          </span>
        </div>

        <div class="flex items-center gap-2">
          <input
            v-model="newProjectTitle"
            type="text"
            placeholder="输入新剧目名称并回车..."
            class="w-48 rounded border border-[var(--cd-border-strong)] bg-[var(--cd-bg-base)] px-2.5 py-1 text-xs focus:border-[#3B82F6] focus:outline-none"
            @keydown="onCreateKeydown"
          />
          <button
            type="button"
            class="flex items-center gap-1 rounded bg-[var(--cd-bg-elevated)] border border-[var(--cd-border-strong)] px-2.5 py-1 text-xs hover:bg-[var(--cd-bg-hover)]"
            @click="createProject"
          >
            <Plus class="h-3.5 w-3.5" />
            <span>建剧</span>
          </button>
        </div>
      </div>

      <div
        v-if="activeProject"
        class="mt-3 flex flex-wrap items-center gap-2.5 border-t border-[var(--cd-border)] pt-3 text-xs"
      >
        <select
          :value="selectedProjectId ?? ''"
          class="rounded border border-[var(--cd-border-strong)] bg-[var(--cd-bg-base)] px-2 py-1 text-xs"
          @change="selectProject(($event.target as HTMLSelectElement).value)"
        >
          <option v-for="p in projects" :key="p.id" :value="p.id">
            {{ p.title }} (rev {{ p.revision }})
          </option>
        </select>

        <input
          v-model="editingTitle"
          type="text"
          class="min-w-[200px] flex-1 rounded border border-[var(--cd-border-strong)] bg-[var(--cd-bg-base)] px-2.5 py-1 text-xs focus:border-[#3B82F6] focus:outline-none"
          placeholder="修改剧目标题以测试 CommandDispatcher Undo/Redo..."
          @keydown="onEditKeydown"
        />

        <RouterLink
          :to="`/studio/${activeProject.id}`"
          class="flex items-center gap-1 rounded bg-[#22C55E] px-2.5 py-1 text-xs font-semibold text-[#0B0C10] hover:bg-[#16A34A]"
        >
          <Clapperboard class="h-3.5 w-3.5" />
          <span>进入四步制片台</span>
        </RouterLink>

        <button
          type="button"
          class="flex items-center gap-1 rounded border px-2 py-1 text-[11px] transition"
          :class="
            simulateDirtyLock
              ? 'border-[#F59E0B]/60 bg-[#F59E0B]/15 text-[#FCD34D]'
              : 'border-[var(--cd-border-strong)] text-[var(--cd-text-secondary)] hover:bg-[var(--cd-bg-hover)]'
          "
          @click="toggleDirtySimulation"
        >
          <ShieldCheck class="h-3.5 w-3.5" />
          <span>{{ simulateDirtyLock ? '脏手稿锁已开' : '模拟脏草稿锁' }}</span>
        </button>

        <button
          type="button"
          class="flex items-center gap-1 rounded bg-[#3B82F6] px-2.5 py-1 text-xs font-medium text-white hover:bg-[#2563EB]"
          @click="saveTitleViaCommand"
        >
          <Save class="h-3.5 w-3.5" />
          <span>提交修改</span>
        </button>
      </div>

      <div
        v-if="diffs.length > 0"
        class="mt-2.5 rounded border border-[#F59E0B]/30 bg-[#F59E0B]/5 px-2.5 py-1.5 text-[11px] text-[#FCD34D]"
      >
        已生成 {{ diffs.length }} 条冲突保护建议卡（最新：{{ diffs[0]?.rationale }}）
      </div>
    </section>

    <!-- 左右双栏联调区 -->
    <div class="grid grid-cols-1 gap-4 xl:grid-cols-2">
      <ProviderDryRunPanel />
      <JobStreamPanel :project-id="selectedProjectId" />
    </div>
  </div>
</template>
