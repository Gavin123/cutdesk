<script setup lang="ts">
import type { Project } from '@cutdesk/shared';
import {
  AlertTriangle, BookOpen, Layers, Lock, Pencil, Plus, RotateCcw, Search, Sparkles, Trash2, Upload,
} from 'lucide-vue-next';
import { computed, onMounted, ref, watch } from 'vue';
import { apiRequest } from '../../api/http.js';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useSkillsStore, type ManagedSkillItem, type SkillWriteScope } from '../../stores/skills.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import SkillCreateModal from './SkillCreateModal.vue';
import SkillEditorModal from './SkillEditorModal.vue';

type FilterGroup = 'all' | 'builtin' | 'customized' | 'disabled' | 'hybrid';

const FILTER_TABS: ReadonlyArray<{ id: FilterGroup; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'builtin', label: '官方内置' },
  { id: 'customized', label: '已覆盖定制' },
  { id: 'disabled', label: '已停用' },
  { id: 'hybrid', label: '双模混合' },
];

const skillsStore = useSkillsStore();
const system = useSystemStore();

const projects = ref<Project[]>([]);
const selectedScopeProjectId = ref<string>('');
const searchQuery = ref('');
const activeFilter = ref<FilterGroup>('all');
const togglingId = ref<string | null>(null);
const confirmingId = ref<string | null>(null);
const editorOpen = ref(false);
const editingSkillId = ref<string | null>(null);
const createOpen = ref(false);
const createInitialTab = ref<'create' | 'import'>('create');

const activeProjectId = computed(() => selectedScopeProjectId.value || undefined);

const stats = computed(() => {
  const all = skillsStore.items;
  return [
    { label: '技能总计', value: all.length, tone: 'text-[var(--cd-text-primary)]' },
    { label: '官方内置', value: all.filter((s) => s.hasBuiltin).length, tone: 'text-[var(--cd-ok)]' },
    { label: '已定制覆盖', value: all.filter((s) => s.hasUserOverride || s.hasProjectOverride).length, tone: 'text-[var(--cd-accent-text)]' },
    { label: '已停用', value: all.filter((s) => !s.enabled).length, tone: 'text-[var(--cd-warn)]' },
  ];
});

const filteredItems = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  return skillsStore.items.filter((item) => {
    if (activeFilter.value === 'builtin' && !item.hasBuiltin) return false;
    if (activeFilter.value === 'customized' && !item.hasUserOverride && !item.hasProjectOverride) return false;
    if (activeFilter.value === 'disabled' && item.enabled) return false;
    if (activeFilter.value === 'hybrid' && item.mode !== 'hybrid') return false;
    if (!q) return true;
    return (
      item.id.toLowerCase().includes(q) ||
      item.name.toLowerCase().includes(q) ||
      item.summary.toLowerCase().includes(q) ||
      item.toolsets.some((t) => t.toLowerCase().includes(q))
    );
  });
});

function sourceTierLabel(item: ManagedSkillItem): string {
  return item.sourceTier === 'project' ? '剧目专属' : item.sourceTier === 'user' ? '用户覆盖' : '官方内置';
}

function sourceTierClass(item: ManagedSkillItem): string {
  return item.sourceTier === 'project' ? 'cd-pill-accent' : item.sourceTier === 'user' ? 'cd-pill-warn' : 'cd-pill-ok';
}

function modeLabel(mode: ManagedSkillItem['mode']): string {
  return mode === 'hybrid' ? '双模 hybrid' : mode === 'interactive' ? '交互' : '任务';
}

async function refreshList(): Promise<void> {
  try {
    await skillsStore.loadSkills(activeProjectId.value);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '加载技能列表失败', 'error', 3000);
  }
}

async function handleToggleEnabled(item: ManagedSkillItem): Promise<void> {
  if (item.id === 'core-director') {
    system.pushToast('核心根技能「core-director」不可停用', 'warn', 2200);
    return;
  }
  togglingId.value = item.id;
  try {
    const next = !item.enabled;
    await skillsStore.setSkillEnabled(item.id, next, activeProjectId.value);
    system.pushToast(next ? `已启用技能「${item.name}」` : `已停用技能「${item.name}」`, 'info', 2000);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '切换技能启停失败', 'error', 3000);
  } finally {
    togglingId.value = null;
  }
}

function openEditor(skillId: string): void {
  confirmingId.value = null;
  editingSkillId.value = skillId;
  editorOpen.value = true;
}

function openCreateModal(tab: 'create' | 'import'): void {
  confirmingId.value = null;
  createInitialTab.value = tab;
  createOpen.value = true;
}

async function handleDeleteOrReset(item: ManagedSkillItem): Promise<void> {
  if (confirmingId.value !== item.id) {
    confirmingId.value = item.id;
    return;
  }
  confirmingId.value = null;
  const scope: SkillWriteScope = item.hasProjectOverride && activeProjectId.value ? 'project' : 'user';
  try {
    const res = await skillsStore.deleteOrResetSkill(item.id, scope, activeProjectId.value);
    system.pushToast(
      res.action === 'restored_builtin' ? `技能「${item.name}」已还原为官方默认` : `已删除自定义技能「${item.name}」`,
      'success',
      2400,
    );
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '操作技能覆盖层失败', 'error', 3000);
  }
}

const { onKeydown: onSearchEnter } = useImeSafeEnter({
  onSubmit: () => {
    const first = filteredItems.value[0];
    if (first) openEditor(first.id);
  },
});

watch(selectedScopeProjectId, () => {
  void refreshList();
});

onMounted(() => {
  void refreshList();
  void apiRequest<Project[]>('/api/v1/projects')
    .then((list) => { projects.value = list; })
    .catch((err) => console.debug('[skills-projects]', err));
});
</script>

<template>
  <div class="space-y-4">
    <div v-if="skillsStore.diagnostics.length > 0" class="flex items-start gap-3 rounded-2xl border border-amber-400/45 bg-amber-500/10 px-4 py-3 text-[12.5px] text-amber-200">
      <AlertTriangle class="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
      <div class="min-w-0 space-y-1">
        <div class="font-semibold text-amber-300">检测到 {{ skillsStore.diagnostics.length }} 项技能覆盖文件异常，系统已自动回退至低层基线保障运行安全</div>
        <ul class="space-y-0.5 text-[12px] text-[var(--cd-text-secondary)]">
          <li v-for="(diag, idx) in skillsStore.diagnostics" :key="`${diag.skillId}-${idx}`">
            <code class="font-mono text-amber-300">{{ diag.skillId }}</code>（{{ diag.tier }} 层）：{{ diag.message }}
          </li>
        </ul>
      </div>
    </div>

    <section class="cd-card space-y-3.5 p-4">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          <div v-for="stat in stats" :key="stat.label" class="rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-3.5 py-2">
            <div class="text-[11px] text-[var(--cd-text-muted)]">{{ stat.label }}</div>
            <div class="cd-tabular text-[18px] font-semibold" :class="stat.tone">{{ stat.value }}</div>
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <button type="button" class="cd-btn cd-btn-sm" @click="openCreateModal('import')">
            <Upload class="h-3.5 w-3.5" /><span>导入 SKILL.md</span>
          </button>
          <button type="button" class="cd-btn cd-btn-sm cd-btn-primary" @click="openCreateModal('create')">
            <Plus class="h-3.5 w-3.5" /><span>新建自定义 Skill</span>
          </button>
        </div>
      </div>

      <div class="flex flex-wrap items-center justify-between gap-2.5">
        <div class="relative min-w-[220px] flex-1">
          <Search class="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-[var(--cd-text-muted)]" />
          <input v-model="searchQuery" type="text" placeholder="搜索技能名称、ID、摘要或工具域（Enter 打开首个匹配）" class="cd-input !h-9 w-full !pl-8 !text-[12.5px]" @keydown="onSearchEnter" />
        </div>
        <select
          v-model="selectedScopeProjectId"
          aria-label="技能管理作用域"
          class="cd-select !h-9 max-w-[210px] !text-[12.5px]"
          title="显式选择全局用户层或特定剧目覆盖层"
        >
          <option value="">全局用户层（全站生效）</option>
          <option v-for="proj in projects" :key="proj.id" :value="proj.id">剧目覆写：{{ proj.title }}</option>
        </select>
        <div class="cd-seg flex-wrap">
          <button v-for="tab in FILTER_TABS" :key="tab.id" type="button" class="cd-seg-btn" :class="activeFilter === tab.id ? 'cd-seg-btn-active' : ''" @click="activeFilter = tab.id">{{ tab.label }}</button>
        </div>
      </div>
    </section>

    <div v-if="skillsStore.loading && skillsStore.items.length === 0" class="py-12 text-center text-[13px] text-[var(--cd-text-muted)]">正在扫描三层技能目录...</div>
    <div v-else-if="filteredItems.length === 0" class="rounded-2xl border border-dashed border-[var(--cd-border-strong)] py-12 text-center text-[13px] text-[var(--cd-text-muted)]">
      未匹配到符合条件的技能，可清空筛选或点击右上角新建自定义 Skill。
    </div>
    <div v-else class="grid grid-cols-1 gap-3.5 md:grid-cols-2">
      <article v-for="item in filteredItems" :key="item.id" class="cd-card flex flex-col justify-between gap-3 p-4 transition" :class="!item.enabled ? 'opacity-65' : 'hover:border-[var(--cd-accent-border)]'">
        <div class="space-y-2.5">
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0">
              <div class="flex flex-wrap items-center gap-1.5">
                <Sparkles class="h-3.5 w-3.5 shrink-0 text-[var(--cd-accent-text)]" />
                <h3 class="truncate text-[14.5px] font-semibold text-[var(--cd-text-primary)]">{{ item.name }}</h3>
                <span class="cd-pill text-[10.5px]" :class="sourceTierClass(item)">{{ sourceTierLabel(item) }}</span>
                <span class="cd-pill text-[10.5px]">{{ modeLabel(item.mode) }}</span>
              </div>
              <div class="mt-0.5 flex items-center gap-2 font-mono text-[11px] text-[var(--cd-text-muted)]">
                <span>{{ item.id }}</span><span>·</span><span>v{{ item.version }}</span>
              </div>
            </div>
            <button v-if="item.id === 'core-director'" type="button" disabled class="flex shrink-0 cursor-not-allowed items-center gap-1 rounded-full border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-2.5 py-1 text-[11px] text-[var(--cd-text-muted)]" title="核心根技能不可停用">
              <Lock class="h-3 w-3" /><span>核心锁定</span>
            </button>
            <button
              v-else
              type="button"
              role="switch"
              :aria-checked="item.enabled"
              :disabled="togglingId === item.id"
              class="relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition"
              :class="item.enabled ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent)]' : 'border-[var(--cd-border-strong)] bg-[var(--cd-bg-input)]'"
              :title="item.enabled ? '点击停用此技能' : '点击启用此技能'"
              @click="handleToggleEnabled(item)"
            >
              <span class="inline-block h-4 w-4 rounded-full bg-white shadow transition-transform" :class="item.enabled ? 'translate-x-5.5' : 'translate-x-1'" />
            </button>
          </div>
          <p class="line-clamp-2 text-[12.5px] leading-relaxed text-[var(--cd-text-secondary)]">{{ item.summary }}</p>
          <div class="flex flex-wrap items-center gap-1.5">
            <span v-for="ts in item.toolsets" :key="ts" class="cd-pill font-mono text-[10.5px]">{{ ts }}</span>
            <span v-if="item.referenceFiles.length > 0" class="cd-pill cd-pill-accent text-[10.5px]">
              <BookOpen class="h-3 w-3" /><span>{{ item.referenceFiles.length }} 个 L3 切片</span>
            </span>
            <span v-if="item.hasProjectOverride" class="cd-pill text-[10.5px]">
              <Layers class="h-3 w-3" /><span>含剧目覆盖</span>
            </span>
          </div>
        </div>

        <div class="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--cd-border-subtle)] pt-2.5">
          <button type="button" class="cd-btn cd-btn-sm" @click="openEditor(item.id)">
            <Pencil class="h-3.5 w-3.5" /><span>编辑技能</span>
          </button>
          <div class="flex items-center gap-1.5">
            <button
              v-if="item.hasBuiltin && (item.hasUserOverride || item.hasProjectOverride)"
              type="button"
              class="cd-btn cd-btn-sm"
              :class="confirmingId === item.id ? 'cd-btn-danger' : ''"
              @click="handleDeleteOrReset(item)"
              @mouseleave="confirmingId = confirmingId === item.id ? null : confirmingId"
            >
              <RotateCcw class="h-3.5 w-3.5" /><span>{{ confirmingId === item.id ? '确认还原默认' : '还原官方默认' }}</span>
            </button>
            <button
              v-else-if="!item.hasBuiltin"
              type="button"
              class="cd-btn cd-btn-sm cd-btn-danger"
              @click="handleDeleteOrReset(item)"
              @mouseleave="confirmingId = confirmingId === item.id ? null : confirmingId"
            >
              <Trash2 class="h-3.5 w-3.5" /><span>{{ confirmingId === item.id ? '确认删除' : '删除' }}</span>
            </button>
          </div>
        </div>
      </article>
    </div>

    <SkillEditorModal :open="editorOpen" :skill-id="editingSkillId" :project-id="activeProjectId" @close="editorOpen = false" @updated="refreshList" />
    <SkillCreateModal :open="createOpen" :initial-tab="createInitialTab" :project-id="activeProjectId" @close="createOpen = false" @created="openEditor" />
  </div>
</template>
