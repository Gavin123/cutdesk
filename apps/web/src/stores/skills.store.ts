import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { apiRequest } from '../api/http.js';
import type {
  CreateCustomSkillPayload,
  ManagedSkillDetail,
  ManagedSkillItem,
  ManagedSkillListResponse,
  SkillDeleteOrResetResult,
  SkillLoadDiagnostic,
  SkillReferenceFileItem,
  SkillWriteScope,
} from './skills-types.js';

export type * from './skills-types.js';

function projectQuery(projectId?: string): string {
  return projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
}

/** 开放技能包管理与总导演联动状态 Store（全量纯对象 apiRequest） */
export const useSkillsStore = defineStore('skills', () => {
  const items = ref<ManagedSkillItem[]>([]);
  const diagnostics = ref<SkillLoadDiagnostic[]>([]);
  const disabledSkillIds = ref<string[]>([]);
  const loading = ref(false);
  const loaded = ref(false);
  const activeDetail = ref<ManagedSkillDetail | null>(null);
  const detailLoading = ref(false);

  const enabledSkills = computed(() => items.value.filter((s) => s.enabled));
  const enabledSelectableSkills = computed(() => items.value.filter((s) => s.enabled && s.id !== 'core-director'));

  async function loadSkills(projectId?: string): Promise<ManagedSkillListResponse> {
    loading.value = true;
    try {
      const res = await apiRequest<ManagedSkillListResponse>(`/api/v1/skills${projectQuery(projectId)}`);
      items.value = res.items;
      diagnostics.value = res.diagnostics;
      disabledSkillIds.value = res.disabledSkillIds;
      loaded.value = true;
      return res;
    } finally {
      loading.value = false;
    }
  }

  async function loadSkillDetail(skillId: string, projectId?: string): Promise<ManagedSkillDetail> {
    detailLoading.value = true;
    try {
      const detail = await apiRequest<ManagedSkillDetail>(
        `/api/v1/skills/${encodeURIComponent(skillId)}${projectQuery(projectId)}`,
      );
      activeDetail.value = detail;
      return detail;
    } finally {
      detailLoading.value = false;
    }
  }

  async function setSkillEnabled(skillId: string, enabled: boolean, projectId?: string) {
    const res = await apiRequest<{ skillId: string; enabled: boolean; disabledSkillIds: string[] }>(
      `/api/v1/skills/${encodeURIComponent(skillId)}/enabled`,
      { method: 'PUT', body: { enabled, ...(projectId ? { projectId } : {}) } },
    );
    disabledSkillIds.value = res.disabledSkillIds;
    items.value = items.value.map((item) => (item.id === skillId ? { ...item, enabled: res.enabled } : item));
    if (activeDetail.value?.id === skillId) activeDetail.value = { ...activeDetail.value, enabled: res.enabled };
    return res;
  }

  async function saveSkillMarkdown(params: {
    skillId: string;
    rawMarkdown: string;
    scope: SkillWriteScope;
    projectId?: string;
  }): Promise<ManagedSkillDetail> {
    const { skillId, rawMarkdown, scope, projectId } = params;
    const detail = await apiRequest<ManagedSkillDetail>(`/api/v1/skills/${encodeURIComponent(skillId)}`, {
      method: 'PUT',
      body: { rawMarkdown, scope, ...(projectId ? { projectId } : {}) },
    });
    activeDetail.value = detail;
    await loadSkills(projectId);
    return detail;
  }

  async function createCustomSkill(params: CreateCustomSkillPayload): Promise<ManagedSkillDetail> {
    const detail = await apiRequest<ManagedSkillDetail>('/api/v1/skills', { method: 'POST', body: params });
    activeDetail.value = detail;
    await loadSkills(params.projectId);
    return detail;
  }

  async function importSkillMarkdown(params: {
    rawMarkdown: string;
    scope: SkillWriteScope;
    projectId?: string;
    overwrite?: boolean;
  }): Promise<ManagedSkillDetail> {
    const detail = await apiRequest<ManagedSkillDetail>('/api/v1/skills/import', { method: 'POST', body: params });
    activeDetail.value = detail;
    await loadSkills(params.projectId);
    return detail;
  }

  async function deleteOrResetSkill(
    skillId: string,
    scope: SkillWriteScope = 'user',
    projectId?: string,
  ): Promise<SkillDeleteOrResetResult> {
    const qs = new URLSearchParams({ scope, ...(projectId ? { projectId } : {}) }).toString();
    const res = await apiRequest<SkillDeleteOrResetResult>(`/api/v1/skills/${encodeURIComponent(skillId)}?${qs}`, {
      method: 'DELETE',
    });
    await loadSkills(projectId);
    if (activeDetail.value?.id === skillId) {
      activeDetail.value = res.action === 'restored_builtin' ? await loadSkillDetail(skillId, projectId) : null;
    }
    return res;
  }

  async function saveSkillReference(params: {
    skillId: string;
    refPath: string;
    content: string;
    scope: SkillWriteScope;
    projectId?: string;
  }): Promise<SkillReferenceFileItem> {
    const { skillId, refPath, content, scope, projectId } = params;
    const saved = await apiRequest<SkillReferenceFileItem>(
      `/api/v1/skills/${encodeURIComponent(skillId)}/references`,
      { method: 'PUT', body: { refPath, content, scope, ...(projectId ? { projectId } : {}) } },
    );
    await loadSkillDetail(skillId, projectId);
    await loadSkills(projectId);
    return saved;
  }

  async function deleteSkillReference(params: {
    skillId: string;
    refPath: string;
    scope: SkillWriteScope;
    projectId?: string;
  }): Promise<{ file: string; deleted: boolean; restoredBuiltin: boolean }> {
    const { skillId, refPath, scope, projectId } = params;
    const res = await apiRequest<{ file: string; deleted: boolean; restoredBuiltin: boolean }>(
      `/api/v1/skills/${encodeURIComponent(skillId)}/references`,
      { method: 'DELETE', body: { refPath, scope, ...(projectId ? { projectId } : {}) } },
    );
    await loadSkillDetail(skillId, projectId);
    await loadSkills(projectId);
    return res;
  }

  return {
    items, diagnostics, disabledSkillIds, loading, loaded, activeDetail, detailLoading,
    enabledSkills, enabledSelectableSkills, loadSkills, loadSkillDetail, setSkillEnabled,
    saveSkillMarkdown, createCustomSkill, importSkillMarkdown, deleteOrResetSkill,
    saveSkillReference, deleteSkillReference,
  };
});
