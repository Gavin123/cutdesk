import type {
  AspectRatio,
  WriterDoctorReport,
  WriterEpisodeOutline,
  WriterSparkOption,
  WriterStoryBible,
} from '@cutdesk/shared';
import { defineStore } from 'pinia';
import { reactive } from 'vue';

export interface WriterDraftState {
  documentId: string;
  revision: number;
  stage: 1 | 2 | 3 | 4;
  idea: string;
  genre: string;
  episodeCount: number;
  aspectRatio: AspectRatio;
  sparks: WriterSparkOption[];
  selectedSpark: WriterSparkOption | null;
  bible: WriterStoryBible | null;
  outlines: WriterEpisodeOutline[];
  selectedOutline: WriterEpisodeOutline | null;
  scriptText: string;
  episodeTitle: string;
  doctorReport: WriterDoctorReport | null;
  userEditedIdea: boolean;
  hasUnsavedDraft: boolean;
}

export interface ViralDraftState {
  documentId: string;
  revision: number;
  sourceLabel: string;
  videoUrl: string;
  threshold: number;
  uploadedMediaId: string | null;
  activeRecipeId: string | null;
  userEditedSource: boolean;
  hasUnsavedDraft: boolean;
}

export const DEFAULT_WRITER_IDEA = '暴雨夜被陷害的镇魔卫少年在三分钟内亮出禁忌剑印反杀破局';
export const DEFAULT_WRITER_GENRE = '古风奇幻短剧';
export const DEFAULT_VIRAL_SOURCE_LABEL = '爆款悬疑反转参考样片';

export function workshopScopeKey(projectId: string | null): string {
  return projectId ? `project:${projectId}` : 'global';
}

function createInitialWriterDraft(scopeKey: string): WriterDraftState {
  return {
    documentId: `wd_${scopeKey}_${Date.now().toString(36)}`,
    revision: 1,
    stage: 1,
    idea: DEFAULT_WRITER_IDEA,
    genre: DEFAULT_WRITER_GENRE,
    episodeCount: 3,
    aspectRatio: '16:9',
    sparks: [],
    selectedSpark: null,
    bible: null,
    outlines: [],
    selectedOutline: null,
    scriptText: '',
    episodeTitle: '',
    doctorReport: null,
    userEditedIdea: false,
    hasUnsavedDraft: false,
  };
}

function createInitialViralDraft(scopeKey: string): ViralDraftState {
  return {
    documentId: `vd_${scopeKey}_${Date.now().toString(36)}`,
    revision: 1,
    sourceLabel: DEFAULT_VIRAL_SOURCE_LABEL,
    videoUrl: '',
    threshold: 0.32,
    uploadedMediaId: null,
    activeRecipeId: null,
    userEditedSource: false,
    hasUnsavedDraft: false,
  };
}

function computeWriterDirty(draft: WriterDraftState): boolean {
  return (
    draft.userEditedIdea ||
    draft.sparks.length > 0 ||
    draft.bible !== null ||
    draft.outlines.length > 0 ||
    draft.scriptText.trim().length > 0
  );
}

/** 独立工坊内存草稿箱（按 global / project:<id> 严格隔离，绝不写入 localStorage 泄漏未落库正文） */
export const useWorkshopDraftStore = defineStore('workshop-draft', () => {
  const writerDrafts = reactive<Record<string, WriterDraftState>>({});
  const viralDrafts = reactive<Record<string, ViralDraftState>>({});

  function ensureWriterDraft(projectId: string | null): WriterDraftState {
    const key = workshopScopeKey(projectId);
    if (!writerDrafts[key]) {
      writerDrafts[key] = createInitialWriterDraft(key);
    }
    return writerDrafts[key]!;
  }

  function updateWriterDraft(
    projectId: string | null,
    patch: Partial<Omit<WriterDraftState, 'documentId' | 'revision'>>,
  ): WriterDraftState {
    const target = ensureWriterDraft(projectId);
    Object.assign(target, patch);
    target.revision += 1;
    target.hasUnsavedDraft = patch.hasUnsavedDraft ?? computeWriterDirty(target);
    return target;
  }

  function resetWriterDraft(projectId: string | null): WriterDraftState {
    const key = workshopScopeKey(projectId);
    writerDrafts[key] = createInitialWriterDraft(key);
    return writerDrafts[key]!;
  }

  /** 仅在用户显式确认时将剧本草稿内容复制到目标作用域（严禁复制聊天记录、长期记忆或审批） */
  function copyWriterDraftToScope(fromProjectId: string | null, toProjectId: string | null): WriterDraftState {
    const source = ensureWriterDraft(fromProjectId);
    const key = workshopScopeKey(toProjectId);
    const rawCopy = JSON.parse(JSON.stringify(source)) as WriterDraftState;
    const cloned: WriterDraftState = {
      ...rawCopy,
      documentId: `wd_${key}_${Date.now().toString(36)}`,
      revision: (writerDrafts[key]?.revision ?? 0) + 1,
      hasUnsavedDraft: computeWriterDirty(source),
    };
    writerDrafts[key] = cloned;
    return cloned;
  }

  function hasUnsavedWriterDraft(projectId: string | null): boolean {
    const key = workshopScopeKey(projectId);
    const draft = writerDrafts[key];
    return Boolean(draft && draft.hasUnsavedDraft);
  }

  function ensureViralDraft(projectId: string | null): ViralDraftState {
    const key = workshopScopeKey(projectId);
    if (!viralDrafts[key]) {
      viralDrafts[key] = createInitialViralDraft(key);
    }
    return viralDrafts[key]!;
  }

  function updateViralDraft(
    projectId: string | null,
    patch: Partial<Omit<ViralDraftState, 'documentId' | 'revision'>>,
  ): ViralDraftState {
    const target = ensureViralDraft(projectId);
    Object.assign(target, patch);
    target.revision += 1;
    target.hasUnsavedDraft =
      patch.hasUnsavedDraft ?? (target.userEditedSource || Boolean(target.uploadedMediaId));
    return target;
  }

  function copyViralDraftToScope(fromProjectId: string | null, toProjectId: string | null): ViralDraftState {
    const source = ensureViralDraft(fromProjectId);
    const key = workshopScopeKey(toProjectId);
    const rawCopy = JSON.parse(JSON.stringify(source)) as ViralDraftState;
    const cloned: ViralDraftState = {
      ...rawCopy,
      // 跨项目切换不携带原项目媒体库文件 ID，防止混源引用
      uploadedMediaId: null,
      activeRecipeId: null,
      documentId: `vd_${key}_${Date.now().toString(36)}`,
      revision: (viralDrafts[key]?.revision ?? 0) + 1,
      hasUnsavedDraft: source.userEditedSource,
    };
    viralDrafts[key] = cloned;
    return cloned;
  }

  function hasUnsavedViralDraft(projectId: string | null): boolean {
    const key = workshopScopeKey(projectId);
    const draft = viralDrafts[key];
    return Boolean(draft && draft.hasUnsavedDraft);
  }

  return {
    writerDrafts,
    viralDrafts,
    ensureWriterDraft,
    updateWriterDraft,
    resetWriterDraft,
    copyWriterDraftToScope,
    hasUnsavedWriterDraft,
    ensureViralDraft,
    updateViralDraft,
    copyViralDraftToScope,
    hasUnsavedViralDraft,
  };
});
