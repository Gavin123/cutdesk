<script setup lang="ts">
import { FilePlus2, Save, Trash2 } from 'lucide-vue-next';
import { computed, ref, watch } from 'vue';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import {
  useSkillsStore,
  type SkillReferenceFileItem,
  type SkillWriteScope,
} from '../../stores/skills.store.js';
import { useSystemStore } from '../../stores/system.store.js';

const props = defineProps<{
  skillId: string;
  references: SkillReferenceFileItem[];
  editScope: SkillWriteScope;
  projectId?: string;
}>();

const emit = defineEmits<{
  (e: 'changed'): void;
  (e: 'error', message: string | null): void;
}>();

const skillsStore = useSkillsStore();
const system = useSystemStore();

const selectedRefPath = ref('');
const draftRefContent = ref('');
const newRefName = ref('');
const saving = ref(false);

const selectedItem = computed(
  () => props.references.find((r) => r.file === selectedRefPath.value) ?? null,
);

watch(
  () => props.references,
  (list) => {
    const current = list.find((r) => r.file === selectedRefPath.value) ?? list[0];
    selectedRefPath.value = current?.file ?? '';
    draftRefContent.value = current?.content ?? '';
  },
  { immediate: true },
);

function selectRef(file: string): void {
  const item = props.references.find((r) => r.file === file);
  selectedRefPath.value = file;
  draftRefContent.value = item?.content ?? '';
  emit('error', null);
}

function normalizeNewRefPath(raw: string): string {
  const cleaned = raw.trim().replace(/^\/+/, '');
  const withPrefix = cleaned.startsWith('references/') ? cleaned : `references/${cleaned}`;
  return withPrefix.endsWith('.md') ? withPrefix : `${withPrefix}.md`;
}

async function handleCreate(): Promise<void> {
  if (!newRefName.value.trim()) return;
  const refPath = normalizeNewRefPath(newRefName.value);
  saving.value = true;
  emit('error', null);
  try {
    const title = refPath.replace(/^references\/|\.md$/g, '');
    await skillsStore.saveSkillReference({
      skillId: props.skillId,
      refPath,
      content: `# ${title}\n\n请在此编写模型专属提示词方言或参考规范。\n`,
      scope: props.editScope,
      ...(props.editScope === 'project' && props.projectId ? { projectId: props.projectId } : {}),
    });
    newRefName.value = '';
    selectedRefPath.value = refPath;
    emit('changed');
    system.pushToast(`已新建参考切片 ${refPath}`, 'success', 2000);
  } catch (err) {
    emit('error', err instanceof Error ? err.message : '新建参考切片失败');
  } finally {
    saving.value = false;
  }
}

async function handleSave(): Promise<void> {
  if (!selectedRefPath.value) return;
  saving.value = true;
  emit('error', null);
  try {
    await skillsStore.saveSkillReference({
      skillId: props.skillId,
      refPath: selectedRefPath.value,
      content: draftRefContent.value,
      scope: props.editScope,
      ...(props.editScope === 'project' && props.projectId ? { projectId: props.projectId } : {}),
    });
    emit('changed');
    system.pushToast(`已保存切片 ${selectedRefPath.value}`, 'success', 2000);
  } catch (err) {
    emit('error', err instanceof Error ? err.message : '保存参考切片失败');
  } finally {
    saving.value = false;
  }
}

async function handleDelete(): Promise<void> {
  if (!selectedItem.value || selectedItem.value.sourceTier === 'builtin') return;
  saving.value = true;
  emit('error', null);
  try {
    const scope: SkillWriteScope = selectedItem.value.sourceTier === 'project' ? 'project' : 'user';
    const res = await skillsStore.deleteSkillReference({
      skillId: props.skillId,
      refPath: selectedItem.value.file,
      scope,
      ...(scope === 'project' && props.projectId ? { projectId: props.projectId } : {}),
    });
    emit('changed');
    system.pushToast(res.restoredBuiltin ? '已移除覆盖切片并还原官方版本' : '已删除参考切片', 'info', 2200);
  } catch (err) {
    emit('error', err instanceof Error ? err.message : '删除参考切片失败');
  } finally {
    saving.value = false;
  }
}

const { onKeydown: onNewRefEnter } = useImeSafeEnter({ onSubmit: () => void handleCreate() });
const { onKeydown: onSaveShortcut } = useImeSafeEnter({ requireModifier: true, onSubmit: () => void handleSave() });
</script>

<template>
  <div class="grid min-h-0 flex-1 grid-cols-1 gap-4 p-5 md:grid-cols-12">
    <aside class="flex min-h-0 flex-col gap-2.5 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] p-3 md:col-span-4">
      <div class="flex items-center gap-1.5">
        <input v-model="newRefName" type="text" placeholder="新切片名，如 sora-2.md" class="cd-input !h-8 flex-1 font-mono !text-[12px]" @keydown="onNewRefEnter" />
        <button type="button" class="cd-btn cd-btn-sm cd-btn-primary shrink-0" :disabled="saving || !newRefName.trim()" @click="handleCreate">
          <FilePlus2 class="h-3.5 w-3.5" />
          <span>新增</span>
        </button>
      </div>
      <div class="min-h-0 flex-1 space-y-1.5 overflow-y-auto">
        <div v-if="references.length === 0" class="py-8 text-center text-[12px] text-[var(--cd-text-muted)]">
          暂无 L3 参考切片，可在上方新增 references/*.md
        </div>
        <button
          v-for="refItem in references"
          :key="refItem.file"
          type="button"
          class="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-[12px] transition"
          :class="selectedRefPath === refItem.file ? 'bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]' : 'text-[var(--cd-text-secondary)] hover:bg-[var(--cd-bg-hover)]'"
          @click="selectRef(refItem.file)"
        >
          <span class="truncate font-mono">{{ refItem.file }}</span>
          <span class="cd-pill shrink-0 !px-1.5 !py-0 text-[10px]">
            {{ refItem.sourceTier === 'builtin' ? '内置' : refItem.sourceTier === 'user' ? '用户' : '剧目' }}
          </span>
        </button>
      </div>
    </aside>

    <div class="flex min-h-0 flex-col gap-2 md:col-span-8">
      <template v-if="selectedRefPath">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <code class="font-mono text-[12.5px] font-medium text-[var(--cd-text-primary)]">{{ selectedRefPath }}</code>
          <div class="flex items-center gap-1.5">
            <button v-if="selectedItem && selectedItem.sourceTier !== 'builtin'" type="button" class="cd-btn cd-btn-sm cd-btn-danger" :disabled="saving" @click="handleDelete">
              <Trash2 class="h-3.5 w-3.5" />
              <span>删除覆盖切片</span>
            </button>
            <button type="button" class="cd-btn cd-btn-sm cd-btn-primary" :disabled="saving" @click="handleSave">
              <Save class="h-3.5 w-3.5" />
              <span>{{ saving ? '保存中...' : '保存切片' }}</span>
            </button>
          </div>
        </div>
        <textarea v-model="draftRefContent" class="cd-textarea min-h-0 flex-1 resize-none font-mono text-[12.5px] leading-relaxed" @keydown="onSaveShortcut" />
      </template>
      <div v-else class="flex flex-1 items-center justify-center rounded-xl border border-dashed border-[var(--cd-border-strong)] text-[12.5px] text-[var(--cd-text-muted)]">
        请从左侧选择或新建 L3 参考切片文件
      </div>
    </div>
  </div>
</template>
