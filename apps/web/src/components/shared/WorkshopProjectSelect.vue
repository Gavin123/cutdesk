<script setup lang="ts">
import type { Project } from '@cutdesk/shared';
import { FolderPlus, Plus } from 'lucide-vue-next';
import { DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from 'reka-ui';
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import CreateProjectModal from '../../features/home/CreateProjectModal.vue';

const props = defineProps<{
  projects: Project[];
  projectId: string | null;
  busy: boolean;
  surface: 'writer' | 'viral';
  hasUnsavedDraft?: boolean;
}>();

const emit = defineEmits<{
  created: [project: Project];
  'copy-draft-and-switch': [targetProjectId: string | null];
  promote: [];
}>();

const router = useRouter();
const creating = ref(false);
const pendingTargetId = ref<string | null | undefined>(undefined);

function navigateToTarget(targetId: string | null): void {
  const path = targetId ? `/${props.surface}/${encodeURIComponent(targetId)}` : `/${props.surface}`;
  void router.push(path);
}

function handleSelectChange(event: Event): void {
  const select = event.target as HTMLSelectElement;
  const rawNext = select.value;
  const nextId = rawNext ? rawNext : null;
  if (nextId === props.projectId) return;

  // 若存在未保存草稿，先恢复下拉值并弹出三选一防丢确认框
  if (props.hasUnsavedDraft) {
    select.value = props.projectId ?? '';
    pendingTargetId.value = nextId;
    return;
  }
  navigateToTarget(nextId);
}

function confirmKeepOriginalAndSwitch(): void {
  if (pendingTargetId.value === undefined) return;
  const target = pendingTargetId.value;
  pendingTargetId.value = undefined;
  navigateToTarget(target);
}

function confirmCopyDraftAndSwitch(): void {
  if (pendingTargetId.value === undefined) return;
  const target = pendingTargetId.value;
  pendingTargetId.value = undefined;
  emit('copy-draft-and-switch', target);
  navigateToTarget(target);
}

function cancelSwitch(): void {
  pendingTargetId.value = undefined;
}
</script>

<template>
  <div class="inline-flex items-center gap-1.5">
    <select
      :value="projectId ?? ''"
      :disabled="busy"
      aria-label="工坊作用域与所属项目"
      title="选择全局自由模式或显式绑定到具体项目"
      class="max-w-44 truncate rounded-lg border border-[var(--cd-border)] bg-[var(--cd-bg-surface)] px-2 py-1 text-xs text-[var(--cd-text-primary)]"
      @change="handleSelectChange"
    >
      <option value="">全局自由模式（不绑定项目）</option>
      <option v-for="project in projects" :key="project.id" :value="project.id">
        项目：{{ project.title }}
      </option>
    </select>

    <button
      v-if="!projectId && hasUnsavedDraft"
      type="button"
      class="cd-btn cd-btn-sm !h-7 !px-2 !text-[11.5px]"
      :disabled="busy"
      title="将当前全局草稿沉淀到已有或新建剧目"
      @click="emit('promote')"
    >
      <FolderPlus class="h-3.5 w-3.5" /><span>沉淀到项目</span>
    </button>
    <button
      v-else-if="!projectId && projects.length === 0"
      type="button"
      class="cd-btn cd-btn-sm !h-7 !px-2 !text-[11.5px]"
      :disabled="busy"
      title="新建剧目以保存剧集与上传素材（全局总导演随时可用）"
      @click="creating = true"
    >
      <Plus class="h-3.5 w-3.5" /><span>创建剧目</span>
    </button>

    <CreateProjectModal
      v-model:open="creating"
      stay-in-workshop
      @created="emit('created', $event.project)"
    />

    <!-- 三选一草稿防丢确认框 -->
    <DialogRoot :open="pendingTargetId !== undefined" @update:open="(v) => { if (!v) cancelSwitch(); }">
      <DialogPortal>
        <DialogOverlay class="fixed inset-0 z-50 backdrop-blur-[2px]" style="background: var(--cd-scrim)" />
        <DialogContent class="cd-card fixed left-1/2 top-1/2 z-50 w-[calc(100vw-2rem)] max-w-[440px] -translate-x-1/2 -translate-y-1/2 space-y-4 !rounded-2xl border-[var(--cd-border-strong)] bg-[var(--cd-bg-surface)] p-5 shadow-[var(--cd-shadow-panel)] focus:outline-none">
          <div class="space-y-1">
            <DialogTitle class="text-[15.5px] font-semibold text-[var(--cd-text-primary)]">切换工坊作用域前如何处理当前草稿？</DialogTitle>
            <DialogDescription class="text-[12.5px] leading-relaxed text-[var(--cd-text-secondary)]">
              当前工作区有尚未转正的草稿内容。不同工作区的对话和记忆彼此隔离，您可以选择保留在原工作区或仅复制草稿正文到目标工作区。
            </DialogDescription>
          </div>
          <div class="flex flex-col gap-2">
            <button type="button" class="cd-btn cd-btn-primary !h-9 w-full justify-center !text-[13px]" @click="confirmKeepOriginalAndSwitch">
              保留在原工作区并切换（切回时仍在）
            </button>
            <button type="button" class="cd-btn !h-9 w-full justify-center !text-[13px]" @click="confirmCopyDraftAndSwitch">
              仅复制当前草稿到目标工作区并切换
            </button>
            <button type="button" class="cd-btn cd-btn-ghost !h-9 w-full justify-center !text-[13px]" @click="cancelSwitch">
              取消，留在当前工作区
            </button>
          </div>
        </DialogContent>
      </DialogPortal>
    </DialogRoot>
  </div>
</template>
