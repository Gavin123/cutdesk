<script setup lang="ts">
import type { AspectRatio, Modality, Project } from '@cutdesk/shared';
import {
  AlertTriangle, Clapperboard, Compass, Film, LayoutGrid,
  Play, Plus, Search, SlidersHorizontal, Sparkles, Trash2,
} from 'lucide-vue-next';
import { computed, onMounted, ref, watch } from 'vue';
import { RouterLink, useRouter } from 'vue-router';
import { apiRequest } from '../../api/http.js';
import { useDirectorBridgeStore } from '../../stores/director-bridge.store.js';
import { useProvidersStore } from '../../stores/providers.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import { useTelemetryStore } from '../../stores/telemetry.store.js';
import CreateProjectModal, { type CreateProjectPrefill, type ProjectEntryMode } from './CreateProjectModal.vue';

type RatioFilter = 'all' | '16:9' | '9:16';
type SortKey = 'updated' | 'title';

const COVER_GRADIENTS: readonly string[] = [
  'radial-gradient(circle at 22% 18%, rgba(129,140,248,0.34), transparent 52%), linear-gradient(135deg, #171d3d 0%, #0b0e1e 55%, #241744 100%)',
  'radial-gradient(circle at 78% 20%, rgba(16,185,129,0.28), transparent 50%), linear-gradient(135deg, #0c2627 0%, #09141a 55%, #123127 100%)',
  'radial-gradient(circle at 26% 24%, rgba(245,158,11,0.26), transparent 52%), linear-gradient(135deg, #2d1d11 0%, #141118 55%, #2b1619 100%)',
  'radial-gradient(circle at 74% 18%, rgba(192,132,252,0.3), transparent 52%), linear-gradient(135deg, #291430 0%, #12101f 55%, #1c1636 100%)',
];

const CORE_MODALITIES: ReadonlyArray<{ key: Modality; label: string }> = [
  { key: 'text', label: '文本' },
  { key: 'image', label: '生图' },
  { key: 'video', label: '视频' },
];

const router = useRouter();
const system = useSystemStore();
const providers = useProvidersStore();
const telemetry = useTelemetryStore();
const bridge = useDirectorBridgeStore();

const projects = ref<Project[]>([]);
const loading = ref(false);
const loadingSample = ref(false);
const searchQuery = ref('');
const ratioFilter = ref<RatioFilter>('all');
const sortBy = ref<SortKey>('updated');

const createModalOpen = ref(false);
const createModalMode = ref<ProjectEntryMode>('pipeline');
const createProjectPrefill = ref<CreateProjectPrefill | null>(null);
const confirmDeleteId = ref<string | null>(null);
const deletingId = ref<string | null>(null);

const missingCoreLabels = computed(() =>
  CORE_MODALITIES.filter((mod) => !providers.defaultByModality[mod.key]).map((mod) => mod.label),
);

const latestProject = computed<Project | null>(() => {
  if (projects.value.length === 0) return null;
  return [...projects.value].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0] ?? null;
});

const filteredProjects = computed(() => {
  const kw = searchQuery.value.trim().toLowerCase();
  const list = projects.value.filter((item) => {
    if (ratioFilter.value !== 'all' && item.aspectRatio !== ratioFilter.value) return false;
    return !kw || item.title.toLowerCase().includes(kw) || item.visualStylePreset.toLowerCase().includes(kw);
  });
  return [...list].sort((a, b) =>
    sortBy.value === 'title' ? a.title.localeCompare(b.title, 'zh-Hans-CN') : Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
  );
});

function coverGradientFor(projectId: string): string {
  let hash = 0;
  for (let i = 0; i < projectId.length; i += 1) hash = (hash * 31 + projectId.charCodeAt(i)) >>> 0;
  return COVER_GRADIENTS[hash % COVER_GRADIENTS.length]!;
}

function monogramFor(title: string): string {
  const trimmed = title.trim();
  return trimmed ? Array.from(trimmed)[0]!.toUpperCase() : '剧';
}

function shortStyleLabel(preset: string): string {
  const head = preset.trim().split(/[·—，,]/)[0]!.trim();
  return head.length > 12 ? `${head.slice(0, 12)}…` : head;
}

function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
  if (diffMin < 1) return '刚刚更新';
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  return diffDay < 30 ? `${diffDay} 天前` : new Date(ts).toLocaleDateString('zh-CN');
}

function openCreateModal(mode: ProjectEntryMode): void {
  createProjectPrefill.value = null;
  createModalMode.value = mode;
  createModalOpen.value = true;
}

watch(() => bridge.pendingFormFill, (fill) => {
  if (!fill || fill.formTarget !== 'create_project') return;
  if (createModalOpen.value) {
    system.pushToast('新建剧目弹窗已打开，已保护当前输入不被 AI 覆盖', 'warn', 2800);
    bridge.reportFormFillResult(fill.id, 'dirty_blocked', '新建剧目弹窗已处于打开编辑态');
    return;
  }
  const f = fill.formFields;
  const ar = f['aspectRatio'];
  createProjectPrefill.value = {
    ...(typeof f['title'] === 'string' ? { title: f['title'] } : {}),
    ...(typeof ar === 'string' && ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'].includes(ar) ? { aspectRatio: ar as AspectRatio } : {}),
    ...(typeof f['visualStylePreset'] === 'string' ? { visualStylePreset: f['visualStylePreset'] } : {}),
  };
  createModalMode.value = f['entryMode'] === 'canvas' ? 'canvas' : 'pipeline';
  createModalOpen.value = true;
  bridge.reportFormFillResult(fill.id, 'applied', '已预填新建剧目表单');
  system.pushToast('AI 总导演已预填新建剧目表单，请核对后创建', 'info', 2600);
}, { immediate: true });

async function loadProjects(): Promise<void> {
  loading.value = true;
  try {
    projects.value = await apiRequest<Project[]>('/api/v1/projects');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '加载项目列表失败', 'error', 3500);
  } finally {
    loading.value = false;
  }
}

async function handleProjectCreated(payload: { project: Project; entryMode: ProjectEntryMode }): Promise<void> {
  projects.value = [payload.project, ...projects.value];
  await router.push(payload.entryMode === 'canvas' ? `/canvas/${payload.project.id}` : `/studio/${payload.project.id}`);
}

async function handleCreateSampleProject(): Promise<void> {
  if (loadingSample.value) return;
  loadingSample.value = true;
  try {
    const res = await apiRequest<{ projectId: string; title: string }>('/api/v1/onboarding/load-sample', { method: 'POST' });
    system.pushToast(`已载入演示样片「${res.title}」`, 'success', 2400);
    await router.push(`/studio/${res.projectId}`);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '创建演示样片失败', 'error', 3400);
  } finally {
    loadingSample.value = false;
  }
}

async function handleDeleteProject(project: Project): Promise<void> {
  if (confirmDeleteId.value !== project.id) {
    confirmDeleteId.value = project.id;
    return;
  }
  if (deletingId.value) return;
  deletingId.value = project.id;
  try {
    await apiRequest<{ id: string; deleted: boolean }>(`/api/v1/projects/${encodeURIComponent(project.id)}`, { method: 'DELETE' });
    projects.value = projects.value.filter((item) => item.id !== project.id);
    confirmDeleteId.value = null;
    system.pushToast(`已删除项目「${project.title}」`, 'info', 2200);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '删除项目失败', 'error', 3400);
  } finally {
    deletingId.value = null;
  }
}

defineExpose({ refreshActiveProject: loadProjects });

onMounted(() => {
  telemetry.surface = 'projects';
  telemetry.setActiveProject(null);
  void loadProjects();
});
</script>

<template>
  <div class="mx-auto max-w-[1380px] space-y-5 pb-10">
    <!-- 紧凑工作台页头（去重顶栏既有入口，直接聚焦剧目启动与续拍） -->
    <section class="cd-card-hero overflow-hidden px-6 py-5">
      <div class="pointer-events-none absolute -right-24 -top-24 h-60 w-60 rounded-full opacity-50 blur-3xl" style="background: radial-gradient(circle, rgba(99,102,241,0.3) 0%, transparent 70%)" />

      <div class="relative flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
        <div class="space-y-1">
          <div class="flex items-center gap-2.5">
            <h1 class="text-[22px] font-bold tracking-tight text-[var(--cd-text-primary)]">我的影视剧目</h1>
            <span class="cd-pill tabular-nums text-[12px]">共 {{ projects.length }} 部</span>
          </div>
          <p class="text-[13.5px] text-[var(--cd-text-secondary)]">
            四步制片流水线与自由无限画布共享单源剧目数据，选择作品继续拍摄或立项新剧。
          </p>
        </div>

        <div class="flex flex-wrap items-center gap-2.5" data-tour="home-create-actions">
          <button
            v-if="latestProject"
            type="button"
            class="cd-btn cd-btn-lg"
            :title="`继续编辑「${latestProject.title}」`"
            @click="router.push(`/studio/${latestProject.id}`)"
          >
            <Play class="h-4 w-4 text-[var(--cd-accent-text)]" />
            <span class="max-w-[180px] truncate">继续 · {{ latestProject.title }}</span>
          </button>
          <button
            v-else
            type="button"
            class="cd-btn cd-btn-lg"
            :disabled="loadingSample"
            @click="handleCreateSampleProject"
          >
            <Sparkles class="h-4 w-4 text-[var(--cd-accent-text)]" />
            <span>{{ loadingSample ? '载入样片中...' : '载入演示样片' }}</span>
          </button>
          <button type="button" class="cd-btn cd-btn-primary cd-btn-lg" @click="openCreateModal('pipeline')">
            <Plus class="h-4 w-4" />
            <span>新建影视剧目</span>
          </button>
        </div>
      </div>

      <!-- 按需引导条：仅在文本/生图/视频核心默认通道未配齐时展示，配好自动消失 -->
      <div
        v-if="missingCoreLabels.length > 0"
        class="relative mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--cd-warn)]/35 bg-[var(--cd-warn-bg)] px-3.5 py-2.5 text-[13px]"
      >
        <div class="flex items-center gap-2 text-[var(--cd-text-primary)]">
          <AlertTriangle class="h-4 w-4 shrink-0 text-[var(--cd-warn)]" />
          <span>尚有 <strong>{{ missingCoreLabels.join('、') }}</strong> 未绑定默认模型，开拍前请先完成配置。</span>
        </div>
        <div class="flex items-center gap-2">
          <RouterLink to="/marketplace" class="cd-btn cd-btn-sm cd-btn-ghost !text-[12.5px]">
            <Compass class="h-3.5 w-3.5 text-[var(--cd-ok)]" />
            <span>逛模型广场</span>
          </RouterLink>
          <RouterLink to="/settings" class="cd-btn cd-btn-sm !text-[12.5px]">
            <SlidersHorizontal class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" />
            <span>前往配置</span>
          </RouterLink>
        </div>
      </div>
    </section>

    <!-- 剧目筛选与排序栏（仅存在项目时展示） -->
    <section v-if="projects.length > 0" class="flex flex-wrap items-center justify-between gap-3">
      <div class="flex flex-wrap items-center gap-3">
        <div class="relative w-72">
          <Search class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--cd-text-muted)]" />
          <input v-model="searchQuery" type="text" placeholder="搜索剧目名称或视觉画风..." class="cd-input !pl-9" />
        </div>
        <div class="cd-seg">
          <button type="button" class="cd-seg-btn" :class="ratioFilter === 'all' ? 'cd-seg-btn-active' : ''" @click="ratioFilter = 'all'">全部 ({{ projects.length }})</button>
          <button type="button" class="cd-seg-btn" :class="ratioFilter === '16:9' ? 'cd-seg-btn-active' : ''" @click="ratioFilter = '16:9'">16:9 横屏</button>
          <button type="button" class="cd-seg-btn" :class="ratioFilter === '9:16' ? 'cd-seg-btn-active' : ''" @click="ratioFilter = '9:16'">9:16 竖屏</button>
        </div>
      </div>
      <div class="flex flex-wrap items-center gap-2.5">
        <button type="button" class="cd-btn cd-btn-sm cd-btn-ghost" :disabled="loadingSample" @click="handleCreateSampleProject">
          <Sparkles class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" />
          <span>{{ loadingSample ? '载入中...' : '载入演示样片' }}</span>
        </button>
        <span class="h-4 w-px bg-[var(--cd-border)]" />
        <span class="text-[13px] text-[var(--cd-text-muted)]">排序</span>
        <select v-model="sortBy" class="cd-select !w-36">
          <option value="updated">最近更新</option>
          <option value="title">按名称</option>
        </select>
      </div>
    </section>

    <!-- 16:9 电影封面剧目卡片网格 -->
    <section v-if="filteredProjects.length > 0" class="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
      <article v-for="project in filteredProjects" :key="project.id" class="cd-card cd-card-hover group flex flex-col overflow-hidden" @mouseleave="confirmDeleteId === project.id ? (confirmDeleteId = null) : null">
        <div class="relative aspect-video w-full cursor-pointer overflow-hidden border-b border-[var(--cd-border-subtle)]" :style="{ background: coverGradientFor(project.id) }" @click="router.push(`/studio/${project.id}`)">
          <div class="pointer-events-none absolute inset-0 flex select-none items-center justify-center">
            <span class="font-serif text-[76px] font-semibold tracking-tight opacity-20 transition duration-300 group-hover:scale-105 group-hover:opacity-30" style="color: #eef2ff">{{ monogramFor(project.title) }}</span>
          </div>
          <div class="pointer-events-none absolute inset-0" style="background: radial-gradient(circle at 50% 45%, transparent 38%, rgba(4,5,10,0.56) 100%), linear-gradient(180deg, rgba(5,6,12,0.22) 0%, transparent 35%, rgba(5,6,12,0.8) 100%)" />
          <span class="absolute left-3 top-3 inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[12px] font-medium backdrop-blur-md" :style="project.isSample ? 'border-color: rgba(16,185,129,0.5); background: rgba(16,185,129,0.24); color: #d1fae5' : 'border-color: rgba(255,255,255,0.2); background: rgba(9,10,16,0.62); color: #f1f5f9'">
            <Sparkles v-if="project.isSample" class="h-3 w-3" /><span>{{ project.isSample ? '演示样片' : `制片中 · v${project.revision}` }}</span>
          </span>
          <button type="button" class="absolute right-3 top-3 flex items-center gap-1 rounded-full border px-2.5 py-1 text-[12px] font-medium backdrop-blur-md transition" :class="confirmDeleteId === project.id ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'" :style="confirmDeleteId === project.id ? 'border-color: rgba(239,68,68,0.75); background: rgba(220,38,38,0.88); color: #ffffff' : 'border-color: rgba(255,255,255,0.2); background: rgba(9,10,16,0.62); color: #e2e8f0'" :disabled="deletingId === project.id" :title="confirmDeleteId === project.id ? '再次点击确认删除' : '删除该项目'" @click.stop="handleDeleteProject(project)">
            <Trash2 class="h-3.5 w-3.5" /><span v-if="confirmDeleteId === project.id">确认删除</span>
          </button>
          <span class="absolute bottom-3 right-3 rounded-md border px-2 py-0.5 font-mono text-[12px] font-semibold backdrop-blur-md" style="border-color: rgba(255,255,255,0.22); background: rgba(9,10,16,0.68); color: #f8fafc">{{ project.aspectRatio }}</span>
        </div>

        <div class="flex flex-1 flex-col justify-between gap-3.5 p-4">
          <div class="space-y-2">
            <h2 class="truncate text-[15px] font-semibold text-[var(--cd-text-primary)]" :title="project.title">{{ project.title }}</h2>
            <div class="flex flex-wrap items-center gap-2 text-[13px] text-[var(--cd-text-muted)]">
              <span>{{ formatRelativeTime(project.updatedAt) }}</span>
              <span v-if="shortStyleLabel(project.visualStylePreset)" class="cd-pill !py-0.5 !text-[12px]">{{ shortStyleLabel(project.visualStylePreset) }}</span>
            </div>
          </div>
          <div class="grid grid-cols-2 gap-2 border-t border-[var(--cd-border-subtle)] pt-3">
            <RouterLink :to="`/studio/${project.id}`" class="cd-btn cd-btn-sm justify-center !text-[13px]">
              <Clapperboard class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" />
              <span>进入流水线</span>
            </RouterLink>
            <RouterLink :to="`/canvas/${project.id}`" class="cd-btn cd-btn-sm cd-btn-ghost justify-center border border-[var(--cd-border)] !text-[13px]">
              <LayoutGrid class="h-3.5 w-3.5 text-[var(--cd-ok)]" />
              <span>无限画布</span>
            </RouterLink>
          </div>
        </div>
      </article>
    </section>

    <!-- 精简空状态引导 -->
    <section v-else-if="!loading" class="cd-card flex flex-col items-center justify-center px-8 py-16 text-center">
      <div class="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)] shadow-[0_8px_24px_rgba(99,102,241,0.24)]">
        <Film class="h-7 w-7" />
      </div>
      <template v-if="projects.length === 0">
        <h2 class="text-[20px] font-semibold text-[var(--cd-text-primary)]">还没有影视剧目，立即开机第一部作品</h2>
        <p class="mt-2 max-w-lg text-[14px] leading-relaxed text-[var(--cd-text-secondary)]">
          一键载入内置四维一致性演示样片《青云问剑》快速体验全流程，或新建空白剧目从零开始创作。
        </p>
        <div class="mt-6 flex flex-wrap items-center justify-center gap-3">
          <button type="button" class="cd-btn cd-btn-primary cd-btn-lg" :disabled="loadingSample" @click="handleCreateSampleProject">
            <Sparkles class="h-4 w-4" />
            <span>{{ loadingSample ? '载入演示样片中...' : '一键体验演示样片《青云问剑》' }}</span>
          </button>
          <button type="button" class="cd-btn cd-btn-lg" @click="openCreateModal('pipeline')">
            <Plus class="h-4 w-4" />
            <span>新建空白剧目</span>
          </button>
        </div>
      </template>
      <template v-else>
        <h2 class="text-[18px] font-semibold text-[var(--cd-text-primary)]">没有符合筛选条件的剧目</h2>
        <p class="mt-1.5 text-[14px] text-[var(--cd-text-secondary)]">试试更换搜索关键词或切换画幅筛选条件。</p>
        <button type="button" class="cd-btn mt-5" @click="searchQuery = ''; ratioFilter = 'all'">清空筛选</button>
      </template>
    </section>

    <CreateProjectModal v-model:open="createModalOpen" :default-entry-mode="createModalMode" :prefill="createProjectPrefill" @created="handleProjectCreated" />
  </div>
</template>
