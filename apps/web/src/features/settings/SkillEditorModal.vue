<script setup lang="ts">
import { BookOpen, Download, FileCode2, RotateCcw, Save, X } from 'lucide-vue-next';
import { computed, onUnmounted, ref, watch } from 'vue';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useSkillsStore, type ManagedSkillDetail, type SkillWriteScope } from '../../stores/skills.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import SkillReferencesTab from './SkillReferencesTab.vue';

const props = defineProps<{
  open: boolean;
  skillId: string | null;
  projectId?: string;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'updated'): void;
}>();

const skillsStore = useSkillsStore();
const system = useSystemStore();

const activeTab = ref<'markdown' | 'references'>('markdown');
const detail = ref<ManagedSkillDetail | null>(null);
const loading = ref(false);
const saving = ref(false);
const errorMessage = ref<string | null>(null);
const editScope = ref<SkillWriteScope>('user');
const draftMarkdown = ref('');
const showBuiltinCompare = ref(false);

const canResetBuiltin = computed(
  () => detail.value !== null && detail.value.hasBuiltin && (detail.value.hasUserOverride || detail.value.hasProjectOverride),
);

function syncFromDetail(data: ManagedSkillDetail): void {
  detail.value = data;
  draftMarkdown.value = data.rawMarkdown;
  editScope.value = data.sourceTier === 'project' && props.projectId ? 'project' : 'user';
}

async function fetchDetail(): Promise<void> {
  if (!props.skillId) return;
  loading.value = true;
  errorMessage.value = null;
  try {
    syncFromDetail(await skillsStore.loadSkillDetail(props.skillId, props.projectId));
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : '加载技能详情失败';
  } finally {
    loading.value = false;
  }
}

watch(
  () => [props.open, props.skillId] as const,
  ([isOpen, id]) => {
    if (!isOpen || !id) return;
    activeTab.value = 'markdown';
    showBuiltinCompare.value = false;
    void fetchDetail();
  },
);

function handleExportMarkdown(): void {
  if (!props.skillId) return;
  const blob = new Blob([draftMarkdown.value], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `${props.skillId}-SKILL.md`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function loadBuiltinIntoEditor(): void {
  if (!detail.value?.builtinRawMarkdown) return;
  draftMarkdown.value = detail.value.builtinRawMarkdown;
  system.pushToast('已载入官方内置原文到编辑器（点击保存后生效）', 'info', 2200);
}

async function handleResetToBuiltin(): Promise<void> {
  if (!detail.value || !canResetBuiltin.value) return;
  saving.value = true;
  errorMessage.value = null;
  try {
    const scope: SkillWriteScope = detail.value.hasProjectOverride && props.projectId ? 'project' : 'user';
    await skillsStore.deleteOrResetSkill(detail.value.id, scope, props.projectId);
    await fetchDetail();
    emit('updated');
    system.pushToast('已移除覆盖层并还原为官方内置版本', 'success', 2400);
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : '还原官方内置版本失败';
  } finally {
    saving.value = false;
  }
}

async function handleSaveMarkdown(): Promise<void> {
  if (!props.skillId) return;
  saving.value = true;
  errorMessage.value = null;
  try {
    const updated = await skillsStore.saveSkillMarkdown({
      skillId: props.skillId,
      rawMarkdown: draftMarkdown.value,
      scope: editScope.value,
      ...(editScope.value === 'project' && props.projectId ? { projectId: props.projectId } : {}),
    });
    syncFromDetail(updated);
    emit('updated');
    system.pushToast(`已保存技能「${updated.frontmatter.name}」并完成验活`, 'success', 2400);
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : '保存 SKILL.md 失败';
  } finally {
    saving.value = false;
  }
}

async function handleRefChanged(): Promise<void> {
  await fetchDetail();
  emit('updated');
}

const { onKeydown: onMarkdownShortcut } = useImeSafeEnter({
  requireModifier: true,
  onSubmit: () => void handleSaveMarkdown(),
});

function handleModalEsc(event: KeyboardEvent): void {
  if (props.open && event.key === 'Escape') emit('close');
}

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) document.addEventListener('keydown', handleModalEsc);
    else document.removeEventListener('keydown', handleModalEsc);
  },
  { immediate: true },
);

onUnmounted(() => {
  document.removeEventListener('keydown', handleModalEsc);
});
</script>

<template>
  <div v-if="open" role="dialog" aria-modal="true" class="fixed inset-0 z-50 flex items-center justify-center bg-[var(--cd-scrim)] p-4 backdrop-blur-sm" @click.self="emit('close')">
    <div class="flex h-[86vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-[var(--cd-border-strong)] bg-[var(--cd-overlay-bg)] shadow-[var(--cd-shadow-panel)]">
      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--cd-border)] px-5 py-3.5">
        <div class="flex min-w-0 items-center gap-2">
          <FileCode2 class="h-4.5 w-4.5 shrink-0 text-[var(--cd-accent-text)]" />
          <h2 class="truncate text-[16px] font-semibold text-[var(--cd-text-primary)]">{{ detail?.frontmatter.name ?? skillId }}</h2>
          <code class="cd-pill font-mono text-[11px]">{{ skillId }}</code>
          <span v-if="detail" class="cd-pill cd-pill-accent text-[11px]">
            {{ detail.sourceTier === 'project' ? '剧目专属' : detail.sourceTier === 'user' ? '用户覆盖' : '官方内置' }}
          </span>
        </div>
        <div class="flex items-center gap-2">
          <select v-model="editScope" class="cd-select !h-8 w-auto !text-[12px]" title="写入保存的目标覆盖层">
            <option value="user">写入：用户全局层 (user)</option>
            <option v-if="projectId" value="project">写入：剧目专属层 (project)</option>
          </select>
          <button type="button" class="cd-btn cd-btn-sm cd-btn-ghost" aria-label="关闭弹窗" @click="emit('close')">
            <X class="h-4 w-4" />
          </button>
        </div>
      </div>

      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--cd-border)] bg-[var(--cd-bg-elevated)]/60 px-5 py-2">
        <div class="cd-seg">
          <button type="button" class="cd-seg-btn" :class="activeTab === 'markdown' ? 'cd-seg-btn-active' : ''" @click="activeTab = 'markdown'">
            SKILL.md 规范正文
          </button>
          <button type="button" class="cd-seg-btn" :class="activeTab === 'references' ? 'cd-seg-btn-active' : ''" @click="activeTab = 'references'">
            L3 模型方言与参考切片 ({{ detail?.references.length ?? 0 }})
          </button>
        </div>
        <div v-if="activeTab === 'markdown' && detail" class="flex flex-wrap items-center gap-1.5">
          <button type="button" class="cd-btn cd-btn-sm" @click="handleExportMarkdown">
            <Download class="h-3.5 w-3.5" /><span>导出 .md</span>
          </button>
          <button v-if="detail.builtinRawMarkdown" type="button" class="cd-btn cd-btn-sm" @click="showBuiltinCompare = !showBuiltinCompare">
            <BookOpen class="h-3.5 w-3.5" /><span>{{ showBuiltinCompare ? '隐藏官方原文' : '对比官方内置' }}</span>
          </button>
          <button v-if="canResetBuiltin" type="button" class="cd-btn cd-btn-sm" :disabled="saving" @click="handleResetToBuiltin">
            <RotateCcw class="h-3.5 w-3.5" /><span>恢复官方内置版本</span>
          </button>
        </div>
      </div>

      <div v-if="errorMessage" class="mx-5 mt-3 rounded-xl border border-[var(--cd-danger)]/40 bg-[var(--cd-danger-bg)] px-3.5 py-2 text-[12.5px] text-[var(--cd-danger)]">
        {{ errorMessage }}
      </div>

      <div v-if="loading" class="flex flex-1 items-center justify-center text-[13px] text-[var(--cd-text-muted)]">
        正在读取技能规范与参考切片...
      </div>

      <div v-else-if="activeTab === 'markdown' && detail" class="grid min-h-0 flex-1 grid-cols-1 gap-3 p-5" :class="showBuiltinCompare && detail.builtinRawMarkdown ? 'lg:grid-cols-2' : ''">
        <div class="flex min-h-0 flex-col gap-1.5">
          <div class="flex items-center justify-between text-[12px] text-[var(--cd-text-secondary)]">
            <span>当前编辑稿（自动校验 Frontmatter 并在写入后验活回滚保护）</span>
            <span class="text-[11px] text-[var(--cd-text-muted)]">⌘/Ctrl+Enter 快速保存</span>
          </div>
          <textarea v-model="draftMarkdown" class="cd-textarea min-h-0 flex-1 resize-none font-mono text-[12.5px] leading-relaxed" @keydown="onMarkdownShortcut" />
        </div>
        <div v-if="showBuiltinCompare && detail.builtinRawMarkdown" class="flex min-h-0 flex-col gap-1.5">
          <div class="flex items-center justify-between text-[12px] text-[var(--cd-text-secondary)]">
            <span>官方内置基线只读参考 (builtin)</span>
            <button type="button" class="text-[11.5px] text-[var(--cd-accent-text)] hover:underline" @click="loadBuiltinIntoEditor">填入左侧编辑器</button>
          </div>
          <pre class="min-h-0 flex-1 overflow-auto rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] p-3 font-mono text-[12px] leading-relaxed text-[var(--cd-text-secondary)] whitespace-pre-wrap">{{ detail.builtinRawMarkdown }}</pre>
        </div>
      </div>

      <SkillReferencesTab
        v-else-if="activeTab === 'references' && detail"
        :skill-id="detail.id"
        :references="detail.references"
        :edit-scope="editScope"
        :project-id="projectId"
        @changed="handleRefChanged"
        @error="errorMessage = $event"
      />

      <div class="flex items-center justify-between border-t border-[var(--cd-border)] px-5 py-3">
        <span class="text-[12px] text-[var(--cd-text-muted)]">所有自定义修改均写入覆盖层，绝不改写官方 builtin 基线。</span>
        <div class="flex items-center gap-2">
          <button type="button" class="cd-btn cd-btn-ghost" @click="emit('close')">关闭</button>
          <button v-if="activeTab === 'markdown'" type="button" class="cd-btn cd-btn-primary" :disabled="saving || loading" @click="handleSaveMarkdown">
            <Save class="h-4 w-4" /><span>{{ saving ? '校验并保存...' : '保存覆盖层 SKILL.md' }}</span>
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
