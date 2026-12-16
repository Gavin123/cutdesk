<script lang="ts">
export const SAMPLE_EPISODE_SCRIPT =
  '【第一场 外 · 青云山门石阶 · 雨夜】\n滂沱大雨砸落青石阶，远处山门灯笼摇曳。@陆小凡 身披玄色雨衣，手按剑柄拾级而上。\n@苏灵儿 撑伞走出阴影，神色警觉。\n苏灵儿：护山大阵的阵眼已经松动，你现在上去就是送死。\n陆小凡：天亮前必须取回玉简。\n\n【第二场 内 · 藏经阁顶层 · 烛火摇曳】\n尘埃在橙色烛光中漂浮，案台上的古玉简泛出青光。@陆小凡 推门而入，目光瞬间锁定玉简。';
</script>

<script setup lang="ts">
import type { MutationReceipt } from '@cutdesk/shared';
import { FilePlus2, FileText, Sparkles, Wand2, X } from 'lucide-vue-next';
import { DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from 'reka-ui';
import { nextTick, ref, watch } from 'vue';
import { apiRequest } from '../../api/http.js';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useHistoryStore } from '../../stores/history.store.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { useSystemStore } from '../../stores/system.store.js';

type ScriptInitMode = 'blank' | 'sample';

const props = defineProps<{
  open: boolean;
  projectId: string;
  nextEpisodeNo: number;
}>();

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void;
  (e: 'created', episode: { id: string; title: string }): void;
}>();

const graph = useProjectGraphStore();
const history = useHistoryStore();
const system = useSystemStore();

const titleInputRef = ref<HTMLInputElement | null>(null);
const title = ref('');
const initMode = ref<ScriptInitMode>('blank');
const submitting = ref(false);

watch(
  () => props.open,
  async (isOpen) => {
    if (!isOpen) return;
    title.value = `第 ${props.nextEpisodeNo} 集`;
    initMode.value = 'blank';
    await nextTick();
    titleInputRef.value?.focus();
    titleInputRef.value?.select();
  },
);

/** 提交新建剧集并自动切换为当前编辑剧集 */
async function handleCreate(): Promise<void> {
  if (submitting.value || !props.projectId) return;
  const trimmed = title.value.trim();
  if (!trimmed) {
    system.pushToast('请填写剧集标题', 'warn', 2400);
    titleInputRef.value?.focus();
    return;
  }
  submitting.value = true;
  try {
    const res = await apiRequest<{ receipt: MutationReceipt; episode: { id: string; title: string } }>(
      `/api/v1/studio/projects/${encodeURIComponent(props.projectId)}/episodes`,
      {
        method: 'POST',
        body: {
          title: trimmed,
          rawScript: initMode.value === 'sample' ? SAMPLE_EPISODE_SCRIPT : '',
        },
      },
    );
    await graph.refreshCurrent();
    graph.selectEpisode(res.episode.id);
    await history.loadHistory(props.projectId);
    system.pushToast(`已新建剧集「${res.episode.title}」`, 'success', 2200);
    emit('update:open', false);
    emit('created', res.episode);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '新建剧集失败', 'error', 3500);
  } finally {
    submitting.value = false;
  }
}

const { onKeydown: onTitleEnter } = useImeSafeEnter({
  onSubmit: () => {
    void handleCreate();
  },
});
</script>

<template>
  <DialogRoot :open="open" @update:open="emit('update:open', $event)">
    <DialogPortal>
      <DialogOverlay class="fixed inset-0 z-50 backdrop-blur-[3px]" style="background: var(--cd-scrim)" />
      <DialogContent class="cd-card fixed left-1/2 top-1/2 z-50 flex w-[calc(100vw-2rem)] max-w-[480px] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden !rounded-2xl border-[var(--cd-border-strong)] bg-[var(--cd-bg-surface)] shadow-[var(--cd-shadow-panel)] focus:outline-none">
        <div class="flex items-start justify-between gap-3 border-b border-[var(--cd-border)] px-6 py-4">
          <div class="flex items-center gap-3">
            <div class="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]">
              <FilePlus2 class="h-4.5 w-4.5" />
            </div>
            <div>
              <DialogTitle class="flex items-center gap-2 text-[17px] font-semibold tracking-tight text-[var(--cd-text-primary)]">
                <span>新建剧集</span>
                <span class="rounded-md bg-[var(--cd-accent-muted)] px-2 py-0.5 font-mono text-[12px] font-semibold text-[var(--cd-accent-text)]">
                  EP{{ String(nextEpisodeNo).padStart(2, '0') }}
                </span>
              </DialogTitle>
              <DialogDescription class="mt-0.5 text-[13px] text-[var(--cd-text-secondary)]">
                输入本集标题即可创建，按回车可快速提交
              </DialogDescription>
            </div>
          </div>
          <button
            type="button"
            class="rounded-lg p-1.5 text-[var(--cd-text-muted)] transition hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]"
            @click="emit('update:open', false)"
          >
            <X class="h-4 w-4" />
          </button>
        </div>

        <div class="space-y-4 p-6">
          <div class="space-y-2">
            <label class="text-[13.5px] font-medium text-[var(--cd-text-primary)]">剧集标题</label>
            <input
              ref="titleInputRef"
              v-model="title"
              type="text"
              maxlength="120"
              placeholder="例如：第 1 集 · 雨夜夺简"
              class="cd-input !h-10 !text-[14px]"
              @keydown="onTitleEnter"
            />
          </div>

          <div class="space-y-2">
            <label class="text-[13.5px] font-medium text-[var(--cd-text-primary)]">初始剧本内容</label>
            <div class="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                class="rounded-xl border p-3 text-left transition"
                :class="
                  initMode === 'blank'
                    ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] shadow-[0_4px_12px_rgba(99,102,241,0.12)]'
                    : 'border-[var(--cd-border)] bg-[var(--cd-bg-card)] hover:border-[var(--cd-border-strong)]'
                "
                @click="initMode = 'blank'"
              >
                <div class="flex items-center gap-2 text-[13.5px] font-semibold text-[var(--cd-text-primary)]">
                  <FileText class="h-4 w-4 text-[var(--cd-accent-text)]" />
                  <span>空白剧本</span>
                </div>
                <p class="mt-1 text-[12px] leading-relaxed text-[var(--cd-text-secondary)]">从零书写、导入文件或让总导演起草</p>
              </button>

              <button
                type="button"
                class="rounded-xl border p-3 text-left transition"
                :class="
                  initMode === 'sample'
                    ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] shadow-[0_4px_12px_rgba(99,102,241,0.12)]'
                    : 'border-[var(--cd-border)] bg-[var(--cd-bg-card)] hover:border-[var(--cd-border-strong)]'
                "
                @click="initMode = 'sample'"
              >
                <div class="flex items-center gap-2 text-[13.5px] font-semibold text-[var(--cd-text-primary)]">
                  <Wand2 class="h-4 w-4 text-[var(--cd-warn)]" />
                  <span>填入示例剧本</span>
                </div>
                <p class="mt-1 text-[12px] leading-relaxed text-[var(--cd-text-secondary)]">预置标准分场与 @角色 标签范例</p>
              </button>
            </div>
          </div>
        </div>

        <footer class="flex items-center justify-end gap-2.5 border-t border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-6 py-3.5">
          <button type="button" class="cd-btn cd-btn-ghost !h-9 !px-4 !text-[13.5px]" :disabled="submitting" @click="emit('update:open', false)">
            取消
          </button>
          <button type="button" class="cd-btn cd-btn-primary !h-9 !px-4 !text-[13.5px]" :disabled="submitting || !title.trim()" @click="handleCreate">
            <Sparkles class="h-4 w-4" />
            <span>{{ submitting ? '创建中...' : '创建并开始编辑' }}</span>
          </button>
        </footer>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
