import type {
  CreateStylePresetInput,
  StylePreset,
  StylePresetCompilePreviewInput,
  StylePresetCompilePreviewResult,
  UpdateStylePresetInput,
} from '@cutdesk/shared';
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { apiRequest } from '../api/http.js';

const LEGACY_PREFIX_TO_SLUG: ReadonlyArray<readonly [string, string]> = [
  ['电影写实', 'cinematic-live'],
  ['赛博霓虹', 'cyberpunk-live'],
  ['国风古韵', 'guofeng-live'],
  ['日漫赛璐璐', 'anime'],
  ['3d 动画电影', '3d'],
  ['3d动画电影', '3d'],
  ['胶片文艺', 'hongkong-retro'],
  ['悬疑冷峻', 'cinematic-live'],
];

const sortPresets = (list: StylePreset[]): StylePreset[] =>
  [...list].sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id));

/** 影视画风预设全局 Store（封装 /api/v1/style-presets CRUD、还原与双通道编译预览） */
export const useStylesStore = defineStore('styles', () => {
  const presets = ref<StylePreset[]>([]);
  const loading = ref(false);
  const loaded = ref(false);
  const loadedAll = ref(false);

  const activePresets = computed(() => presets.value.filter((item) => item.isActive));

  async function fetchPresets(opts: { includeInactive?: boolean; force?: boolean } = {}): Promise<StylePreset[]> {
    const includeInactive = opts.includeInactive ?? false;
    if (loaded.value && !opts.force && (!includeInactive || loadedAll.value)) {
      return includeInactive ? presets.value : activePresets.value;
    }
    loading.value = true;
    try {
      const data = await apiRequest<StylePreset[]>(
        includeInactive ? '/api/v1/style-presets?all=1' : '/api/v1/style-presets',
      );
      presets.value = sortPresets(data);
      loaded.value = true;
      if (includeInactive) loadedAll.value = true;
      return presets.value;
    } finally {
      loading.value = false;
    }
  }

  /** 按 slug / id / 中文名或旧版前缀匹配画风预设 */
  function findPreset(query?: string | null): StylePreset | undefined {
    const trimmed = query?.trim();
    if (!trimmed) return undefined;
    const lower = trimmed.toLowerCase();
    const exact = presets.value.find(
      (i) => i.slug.toLowerCase() === lower || i.id.toLowerCase() === lower || i.name.toLowerCase() === lower,
    );
    if (exact) return exact;

    const head = trimmed.split(/[·—–|：:]/)[0]?.trim().toLowerCase() ?? '';
    if (head && head !== lower) {
      const byHead = presets.value.find((i) => i.slug.toLowerCase() === head || i.name.toLowerCase() === head);
      if (byHead) return byHead;
    }
    for (const [prefix, slug] of LEGACY_PREFIX_TO_SLUG) {
      if (head === prefix || lower.startsWith(prefix)) {
        const mapped = presets.value.find((i) => i.slug === slug);
        if (mapped) return mapped;
      }
    }
    return undefined;
  }

  async function createPreset(input: CreateStylePresetInput): Promise<StylePreset> {
    const created = await apiRequest<StylePreset>('/api/v1/style-presets', { method: 'POST', body: input });
    presets.value = sortPresets([...presets.value.filter((i) => i.id !== created.id), created]);
    return created;
  }

  async function updatePreset(id: string, patch: UpdateStylePresetInput): Promise<StylePreset> {
    const updated = await apiRequest<StylePreset>(`/api/v1/style-presets/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: patch,
    });
    presets.value = sortPresets(presets.value.map((i) => (i.id === updated.id ? updated : i)));
    return updated;
  }

  async function deletePreset(id: string): Promise<void> {
    await apiRequest<{ id: string; deleted: boolean }>(
      `/api/v1/style-presets/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    );
    presets.value = presets.value.filter((i) => i.id !== id);
  }

  async function resetBuiltinPreset(id: string): Promise<StylePreset> {
    const restored = await apiRequest<StylePreset>(`/api/v1/style-presets/${encodeURIComponent(id)}/reset`, {
      method: 'POST',
    });
    presets.value = sortPresets(presets.value.map((i) => (i.id === restored.id ? restored : i)));
    return restored;
  }

  async function previewCompile(input: StylePresetCompilePreviewInput): Promise<StylePresetCompilePreviewResult> {
    return apiRequest<StylePresetCompilePreviewResult>('/api/v1/style-presets/preview-compile', {
      method: 'POST',
      body: input,
    });
  }

  return {
    presets, activePresets, loading, loaded, loadedAll,
    fetchPresets, findPreset, createPreset, updatePreset, deletePreset, resetBuiltinPreset, previewCompile,
  };
});
