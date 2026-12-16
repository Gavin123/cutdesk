<script setup lang="ts">
import type { AspectRatio, Project } from '@cutdesk/shared';
import { FolderPlus, Plus, ShieldCheck, X } from 'lucide-vue-next';
import { DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from 'reka-ui';
import { computed, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { apiRequest } from '../../api/http.js';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useSystemStore } from '../../stores/system.store.js';
import { useWorkshopDraftStore } from '../../stores/workshop-draft.store.js';

const props = defineProps<{
  open: boolean;
  surface: 'writer' | 'viral';
  projects: Project[];
}>();

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void;
  (e: 'promoted', payload: { project: Project; created: boolean }): void;
}>();

const router = useRouter();
const system = useSystemStore();
const draftStore = useWorkshopDraftStore();

const mode = ref<'existing' | 'create'>('existing');
const selectedProjectId = ref<string>('');
const newTitle = ref('');
const newAspectRatio = ref<AspectRatio>('16:9');
const submitting = ref(false);

const previewItems = computed<string[]>(() => {
  if (props.surface === 'writer') {
    const d = draftStore.ensureWriterDraft(null);
    const items: string[] = [];
    if (d.idea.trim()) items.push(`企划灵感：${d.idea.trim().slice(0, 48)}`);
    if (d.bible) items.push(`故事圣经：《${d.bible.title}》`);
    if (d.outlines.length > 0) items.push(`分集大纲：共 ${d.outlines.length} 集`);
    if (d.scriptText.trim()) items.push(`标准剧本草稿：${d.scriptText.trim().length} 字`);
    return items.length > 0 ? items : ['当前默认企划设定（可在绑定项目后继续完善）'];
  }
  const d = draftStore.ensureViralDraft(null);
  return [`爆款参考标签：${d.sourceLabel.trim() || '未命名参考'}`, `切点灵敏度阈值：${d.threshold}`];
});

watch(
  () => props.open,
  (isOpen) => {
    if (!isOpen) return;
    mode.value = props.projects.length > 0 ? 'existing' : 'create';
    selectedProjectId.value = props.projects[0]?.id ?? '';
    if (props.surface === 'writer') {
      const d = draftStore.ensureWriterDraft(null);
      newTitle.value = d.bible?.title || d.selectedSpark?.title || '';
      newAspectRatio.value = d.aspectRatio;
    } else {
      const d = draftStore.ensureViralDraft(null);
      newTitle.value = d.sourceLabel.trim().slice(0, 36);
      newAspectRatio.value = '16:9';
    }
  },
);

const canConfirm = computed(() => {
  if (submitting.value) return false;
  if (mode.value === 'existing') return Boolean(selectedProjectId.value);
  return newTitle.value.trim().length > 0;
});

async function handleConfirm(): Promise<void> {
  if (!canConfirm.value) return;
  submitting.value = true;
  try {
    let targetProject: Project | undefined;
    let created = false;
    if (mode.value === 'existing') {
      targetProject = props.projects.find((item) => item.id === selectedProjectId.value);
      if (!targetProject) throw new Error('请选择有效的目标剧目');
    } else {
      targetProject = await apiRequest<Project>('/api/v1/projects', {
        method: 'POST',
        body: {
          title: newTitle.value.trim(),
          aspectRatio: newAspectRatio.value,
          visualStylePreset: 'cinematic-live',
        },
      });
      created = true;
    }

    if (props.surface === 'writer') {
      draftStore.copyWriterDraftToScope(null, targetProject.id);
    } else {
      draftStore.copyViralDraftToScope(null, targetProject.id);
    }

    emit('update:open', false);
    emit('promoted', { project: targetProject, created });
    system.pushToast(
      created
        ? `已新建剧目「${targetProject.title}」并沉淀当前草稿`
        : `已将草稿沉淀到剧目「${targetProject.title}」`,
      'success',
      2400,
    );
    await router.push(`/${props.surface}/${encodeURIComponent(targetProject.id)}`);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '沉淀到项目失败', 'error', 3200);
  } finally {
    submitting.value = false;
  }
}

const { onKeydown: onTitleEnter } = useImeSafeEnter({
  onSubmit: () => {
    void handleConfirm();
  },
});
</script>

<template>
  <DialogRoot :open="open" @update:open="emit('update:open', $event)">
    <DialogPortal>
      <DialogOverlay class="fixed inset-0 z-50 backdrop-blur-[3px]" style="background: var(--cd-scrim)" />
      <DialogContent class="cd-card fixed left-1/2 top-1/2 z-50 flex w-[calc(100vw-2rem)] max-w-[520px] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden !rounded-2xl border-[var(--cd-border-strong)] bg-[var(--cd-bg-surface)] shadow-[var(--cd-shadow-panel)] focus:outline-none">
        <div class="flex items-start justify-between gap-3 border-b border-[var(--cd-border)] px-5 py-4">
          <div class="flex items-center gap-2.5">
            <div class="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]">
              <FolderPlus class="h-4 w-4" />
            </div>
            <div>
              <DialogTitle class="text-[16px] font-semibold text-[var(--cd-text-primary)]">将全局草稿沉淀到项目</DialogTitle>
              <DialogDescription class="mt-0.5 text-[12.5px] text-[var(--cd-text-secondary)]">
                显式选择已有剧目或新建剧目，以便保存剧集、上传素材与开启项目级制片流水线
              </DialogDescription>
            </div>
          </div>
          <button type="button" class="rounded-lg p-1 text-[var(--cd-text-muted)] hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]" @click="emit('update:open', false)">
            <X class="h-4 w-4" />
          </button>
        </div>

        <div class="space-y-4 p-5">
          <!-- 迁移内容透明预览 -->
          <div class="space-y-1.5 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)]/70 p-3 text-[12.5px]">
            <div class="font-medium text-[var(--cd-text-primary)]">本次将带入目标项目的草稿内容：</div>
            <ul class="list-disc space-y-0.5 pl-4 text-[var(--cd-text-secondary)]">
              <li v-for="(item, idx) in previewItems" :key="idx">{{ item }}</li>
            </ul>
            <div class="flex items-center gap-1.5 pt-1 text-[11.5px] text-[var(--cd-ok)]">
              <ShieldCheck class="h-3.5 w-3.5 shrink-0" />
              <span>隔离承诺：绝不自动复制全局聊天记录、长期记忆或待审批计划卡</span>
            </div>
          </div>

          <!-- 模式切换 -->
          <div class="cd-seg w-full">
            <button
              v-if="projects.length > 0"
              type="button"
              class="cd-seg-btn flex-1 justify-center !text-[12.5px]"
              :class="mode === 'existing' ? 'cd-seg-btn-active' : ''"
              @click="mode = 'existing'"
            >
              沉淀到已有剧目
            </button>
            <button
              type="button"
              class="cd-seg-btn flex-1 justify-center !text-[12.5px]"
              :class="mode === 'create' ? 'cd-seg-btn-active' : ''"
              @click="mode = 'create'"
            >
              <Plus class="h-3.5 w-3.5" />新建剧目并沉淀
            </button>
          </div>

          <div v-if="mode === 'existing' && projects.length > 0" class="space-y-1.5">
            <label class="text-[13px] font-medium text-[var(--cd-text-primary)]">选择目标剧目</label>
            <select v-model="selectedProjectId" class="cd-select !h-10 w-full !text-[13.5px]">
              <option v-for="proj in projects" :key="proj.id" :value="proj.id">
                {{ proj.title }}（{{ proj.aspectRatio }}）
              </option>
            </select>
          </div>

          <div v-else class="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div class="space-y-1.5 sm:col-span-2">
              <label class="text-[13px] font-medium text-[var(--cd-text-primary)]">新剧目名称</label>
              <input
                v-model="newTitle"
                type="text"
                maxlength="120"
                placeholder="例如：暴雨镇魔卫"
                class="cd-input !h-10 w-full !text-[13.5px]"
                @keydown="onTitleEnter"
              />
            </div>
            <div class="space-y-1.5">
              <label class="text-[13px] font-medium text-[var(--cd-text-primary)]">画幅</label>
              <select v-model="newAspectRatio" class="cd-select !h-10 w-full !text-[13.5px]">
                <option value="16:9">16:9 横屏</option>
                <option value="9:16">9:16 竖屏</option>
                <option value="1:1">1:1 方形</option>
              </select>
            </div>
          </div>
        </div>

        <footer class="flex items-center justify-end gap-2 border-t border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-5 py-3.5">
          <button type="button" class="cd-btn cd-btn-ghost !h-9 !px-3.5 !text-[13px]" :disabled="submitting" @click="emit('update:open', false)">
            取消
          </button>
          <button type="button" class="cd-btn cd-btn-primary !h-9 !px-4 !text-[13px]" :disabled="!canConfirm" @click="handleConfirm">
            <FolderPlus class="h-3.5 w-3.5" />
            <span>{{ submitting ? '处理中...' : '确认沉淀并切换' }}</span>
          </button>
        </footer>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
