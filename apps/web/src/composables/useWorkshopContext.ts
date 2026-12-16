import type { Project } from '@cutdesk/shared';
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { apiRequest } from '../api/http.js';
import { useSystemStore } from '../stores/system.store.js';
import { useTelemetryStore } from '../stores/telemetry.store.js';

export interface WorkshopSummary {
  tab: string;
  page: string;
  form: string;
}

/**
 * 独立工坊上下文（严格零隐式项目绑定）：
 * - `/writer` / `/viral` 无 `:projectId` 时固定保持 `currentProjectId = null`（全局自由模式），绝不偷偷选 `list[0]` 或继承旧项目；
 * - `/writer/:projectId` / `/viral/:projectId` 显式校验项目存在性，无效 ID 显式报错并停留在全局安全态；
 * - 无论是否绑定项目，均持续向全态信标上报工坊实时页面/表单摘要。
 */
export function useWorkshopContext(surface: 'writer' | 'viral', summarize: () => WorkshopSummary) {
  const telemetry = useTelemetryStore();
  const system = useSystemStore();
  const route = useRoute();
  const router = useRouter();

  const projects = ref<Project[]>([]);
  const invalidProjectError = ref<string | null>(null);
  const loadedProjects = ref(false);
  let loadVersion = 0;
  let disposed = false;

  const explicitRouteProjectId = computed<string | null>(() => {
    const raw = route.params['projectId'];
    return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  });

  const currentProjectId = ref<string | null>(explicitRouteProjectId.value);
  const currentProject = computed<Project | null>(
    () => projects.value.find((item) => item.id === currentProjectId.value) ?? null,
  );

  function reconcileProjectSelection(list: Project[]): void {
    const routePid = explicitRouteProjectId.value;
    if (!routePid) {
      invalidProjectError.value = null;
      currentProjectId.value = null;
      return;
    }
    const found = list.find((item) => item.id === routePid);
    if (found) {
      invalidProjectError.value = null;
      currentProjectId.value = found.id;
    } else if (loadedProjects.value) {
      invalidProjectError.value = `目标剧目 "${routePid}" 不存在或已被删除，当前以全局自由模式继续工作。`;
      currentProjectId.value = null;
      telemetry.invalidProjectError = invalidProjectError.value;
      telemetry.setActiveProject(null);
    }
  }

  watch(
    explicitRouteProjectId,
    (nextPid) => {
      if (loadedProjects.value) {
        reconcileProjectSelection(projects.value);
      } else {
        currentProjectId.value = nextPid;
        invalidProjectError.value = null;
      }
    },
    { immediate: true },
  );

  watch(
    summarize,
    ({ tab, page, form }) => {
      if (disposed || !route.path.startsWith('/' + surface)) return;
      telemetry.setActiveTab(tab);
      telemetry.setPageContextSummary(page);
      telemetry.setFormSummary(form);
    },
    { immediate: true },
  );

  async function refreshProjects(): Promise<void> {
    const version = ++loadVersion;
    try {
      const list = await apiRequest<Project[]>('/api/v1/projects');
      if (disposed || version !== loadVersion) return;
      projects.value = list;
      loadedProjects.value = true;
      reconcileProjectSelection(list);
    } catch (error) {
      if (!disposed) {
        system.pushToast(error instanceof Error ? error.message : '加载剧目列表失败', 'error');
      }
    }
  }

  onMounted(() => {
    void refreshProjects();
  });

  onBeforeUnmount(() => {
    disposed = true;
    if (telemetry.surface !== surface) return;
    telemetry.setActiveTab(null);
    telemetry.setPageContextSummary(null);
    telemetry.setFormSummary(null);
  });

  function bindCreatedProject(project: Project): void {
    const exists = projects.value.some((item) => item.id === project.id);
    projects.value = exists ? projects.value : [project, ...projects.value];
    loadedProjects.value = true;
    invalidProjectError.value = null;
    currentProjectId.value = project.id;
    void router.push('/' + surface + '/' + encodeURIComponent(project.id));
  }

  return {
    projects,
    currentProjectId,
    currentProject,
    invalidProjectError,
    refreshProjects,
    bindCreatedProject,
  };
}
