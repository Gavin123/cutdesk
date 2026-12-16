import type { SavedViralRecipe } from './ViralRecipeSidebar.vue';

const STORAGE_KEY = 'cutdesk_viral_recipes_v1';

export const SHOT_SIZE_LABELS: Record<string, string> = {
  extreme_wide: '大远景',
  wide: '全景',
  medium: '中景',
  close_up: '特写',
  extreme_close_up: '大特写',
  over_shoulder: '过肩镜',
};

export const CAMERA_MOVE_LABELS: Record<string, string> = {
  static: '固定',
  push_in: '推镜',
  pull_out: '拉镜',
  pan_left: '左摇',
  pan_right: '右摇',
  tilt_up: '上摇',
  tilt_down: '下摇',
  orbit: '环绕',
  tracking: '跟拍',
  handheld: '手持',
};

/** 严格单源解析爆款预览视频 ID：查看历史配方时只认配方自身原片，绝不回落到新上传视频导致混源 */
export function resolveViralPreviewMediaId(params: {
  activeRecipe: Pick<SavedViralRecipe, 'mediaFileId'> | null;
  uploadedMediaId: string | null;
}): { mediaFileId: string | null; sourceKind: 'recipe' | 'uploaded' | 'none' } {
  if (params.activeRecipe) {
    return params.activeRecipe.mediaFileId
      ? { mediaFileId: params.activeRecipe.mediaFileId, sourceKind: 'recipe' }
      : { mediaFileId: null, sourceKind: 'none' };
  }
  if (params.uploadedMediaId) {
    return { mediaFileId: params.uploadedMediaId, sourceKind: 'uploaded' };
  }
  return { mediaFileId: null, sourceKind: 'none' };
}

/** 读取指定项目的本地爆款拉片配方记录 */
export function readProjectViralRecipes(projectId: string): SavedViralRecipe[] {
  const raw = window.localStorage.getItem(STORAGE_KEY);
  const parsed = raw ? (JSON.parse(raw) as SavedViralRecipe[]) : [];
  return parsed.filter((item) => item.projectId === projectId);
}

/** 持久化指定项目的爆款拉片配方记录（按 projectId 分桶隔离） */
export function writeProjectViralRecipes(projectId: string, list: SavedViralRecipe[]): void {
  const raw = window.localStorage.getItem(STORAGE_KEY);
  const all = raw ? (JSON.parse(raw) as SavedViralRecipe[]) : [];
  const others = all.filter((item) => item.projectId !== projectId);
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify([...list, ...others].slice(0, 40)));
}
