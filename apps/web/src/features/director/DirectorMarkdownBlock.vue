<script setup lang="ts">
import { computed, onUnmounted } from 'vue';
import { withMediaAuthToken } from '../../api/http.js';
import { renderDirectorMarkdown } from './director-markdown.js';

const props = defineProps<{
  content: string;
  streaming?: boolean;
}>();

const emit = defineEmits<{
  (e: 'open-image', payload: { src: string; alt: string }): void;
}>();

const renderedHtml = computed(() =>
  renderDirectorMarkdown(props.content, { resolveMediaUrl: withMediaAuthToken }),
);

const copyTimers = new Set<number>();

async function copyCodeBlock(btn: HTMLButtonElement): Promise<void> {
  const block = btn.closest('.cd-md-code-block');
  const codeEl = block?.querySelector('code');
  const rawText = codeEl?.textContent ?? '';
  if (!rawText) return;
  try {
    await navigator.clipboard.writeText(rawText);
  } catch {
    // 非安全上下文剪贴板不可用时跳过提示更新
    return;
  }
  btn.textContent = '已复制 ✓';
  btn.dataset.copied = '1';
  const timerId = window.setTimeout(() => {
    copyTimers.delete(timerId);
    btn.textContent = '复制';
    delete btn.dataset.copied;
  }, 1600);
  copyTimers.add(timerId);
}

function handleContainerClick(event: MouseEvent): void {
  const target = event.target as HTMLElement | null;
  if (!target) return;

  const copyBtn = target.closest<HTMLButtonElement>('button[data-copy-code]');
  if (copyBtn) {
    event.preventDefault();
    void copyCodeBlock(copyBtn);
    return;
  }

  const img = target.closest<HTMLImageElement>('img[data-lightbox-src]');
  if (img) {
    const src = img.dataset.lightboxSrc ?? img.src;
    if (src) emit('open-image', { src, alt: img.alt || '图片预览' });
  }
}

onUnmounted(() => {
  for (const id of copyTimers) window.clearTimeout(id);
  copyTimers.clear();
});
</script>

<template>
  <div
    class="cd-md-root text-[13.5px] leading-relaxed text-[var(--cd-text-primary)]"
    :class="{ 'cd-md-streaming': props.streaming }"
    @click="handleContainerClick"
  >
    <!-- 内容已由 renderDirectorMarkdown 全量 HTML 转义与协议白名单过滤 -->
    <!-- eslint-disable-next-line vue/no-v-html -->
    <div v-html="renderedHtml" />
  </div>
</template>

<style scoped>
.cd-md-root :deep(.cd-md-p) { margin: 0.35rem 0; word-break: break-word; }
.cd-md-root :deep(.cd-md-p:first-child),
.cd-md-root :deep(.cd-md-h:first-child) { margin-top: 0; }
.cd-md-root :deep(.cd-md-p:last-child) { margin-bottom: 0; }
.cd-md-root :deep(.cd-md-h) { font-weight: 600; color: var(--cd-text-primary); line-height: 1.38; margin: 0.75rem 0 0.35rem; }
.cd-md-root :deep(.cd-md-h1) { font-size: 16px; border-bottom: 1px solid var(--cd-border-subtle); padding-bottom: 0.25rem; }
.cd-md-root :deep(.cd-md-h2) { font-size: 15px; }
.cd-md-root :deep(.cd-md-h3) { font-size: 14px; color: var(--cd-accent-text); }
.cd-md-root :deep(.cd-md-h4),
.cd-md-root :deep(.cd-md-h5),
.cd-md-root :deep(.cd-md-h6) { font-size: 13.5px; color: var(--cd-text-secondary); }
.cd-md-root :deep(.cd-md-inline-code) { border-radius: 0.35rem; background: var(--cd-bg-elevated); padding: 0.1rem 0.38rem; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: var(--cd-accent-text); }
.cd-md-root :deep(.cd-md-code-block) { margin: 0.55rem 0; overflow: hidden; border-radius: 0.75rem; border: 1px solid var(--cd-border); background: var(--cd-bg-base); }
.cd-md-root :deep(.cd-md-code-head) { display: flex; align-items: center; justify-content: space-between; border-bottom: 1px solid var(--cd-border-subtle); background: var(--cd-bg-elevated); padding: 0.3rem 0.65rem; }
.cd-md-root :deep(.cd-md-code-lang) { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; color: var(--cd-text-muted); text-transform: uppercase; letter-spacing: 0.03em; }
.cd-md-root :deep(.cd-md-copy-btn) { cursor: pointer; border-radius: 0.4rem; border: 1px solid var(--cd-border); background: var(--cd-bg-card); padding: 0.12rem 0.5rem; font-size: 11.5px; color: var(--cd-text-secondary); transition: all 0.15s; }
.cd-md-root :deep(.cd-md-copy-btn:hover) { border-color: var(--cd-accent-border); color: var(--cd-text-primary); }
.cd-md-root :deep(.cd-md-copy-btn[data-copied='1']) { border-color: var(--cd-ok); color: var(--cd-ok); }
.cd-md-root :deep(.cd-md-pre) { margin: 0; overflow-x: auto; padding: 0.65rem 0.8rem; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; line-height: 1.55; color: var(--cd-text-primary); }
.cd-md-root :deep(.cd-md-quote) { margin: 0.5rem 0; border-left: 3px solid var(--cd-accent); border-radius: 0 0.5rem 0.5rem 0; background: var(--cd-accent-muted); padding: 0.45rem 0.75rem; color: var(--cd-text-secondary); }
.cd-md-root :deep(.cd-md-hr) { margin: 0.75rem 0; border: 0; border-top: 1px solid var(--cd-border); }
.cd-md-root :deep(.cd-md-list) { margin: 0.35rem 0; padding-left: 1.25rem; }
.cd-md-root :deep(.cd-md-ul) { list-style-type: disc; }
.cd-md-root :deep(.cd-md-ol) { list-style-type: decimal; }
.cd-md-root :deep(.cd-md-list li) { margin: 0.2rem 0; }
.cd-md-root :deep(.cd-md-task) { display: inline-flex; align-items: center; justify-content: center; width: 0.9rem; height: 0.9rem; margin-right: 0.35rem; border-radius: 0.25rem; border: 1px solid var(--cd-border-strong); font-size: 10px; vertical-align: -1px; }
.cd-md-root :deep(.cd-md-task-done) { border-color: var(--cd-ok); background: var(--cd-ok-bg); color: var(--cd-ok); }
.cd-md-root :deep(.cd-md-table-wrap) { margin: 0.55rem 0; overflow-x: auto; border-radius: 0.65rem; border: 1px solid var(--cd-border); }
.cd-md-root :deep(.cd-md-table) { width: 100%; border-collapse: collapse; font-size: 12.5px; }
.cd-md-root :deep(.cd-md-table th) { background: var(--cd-bg-elevated); padding: 0.42rem 0.65rem; font-weight: 600; color: var(--cd-text-primary); border-bottom: 1px solid var(--cd-border); white-space: nowrap; }
.cd-md-root :deep(.cd-md-table td) { padding: 0.38rem 0.65rem; border-bottom: 1px solid var(--cd-border-subtle); color: var(--cd-text-secondary); }
.cd-md-root :deep(.cd-md-table tr:last-child td) { border-bottom: 0; }
.cd-md-root :deep(.cd-md-link) { color: var(--cd-accent-text); text-decoration: underline; text-underline-offset: 2px; }
.cd-md-root :deep(.cd-md-img) { margin: 0.45rem 0; max-height: 260px; max-width: 100%; cursor: zoom-in; border-radius: 0.65rem; border: 1px solid var(--cd-border); object-fit: contain; transition: border-color 0.15s; }
.cd-md-root :deep(.cd-md-img:hover) { border-color: var(--cd-accent-border); }
/* 仅在真实文字吐字阶段，于最后一段行尾呈现轻盈行内柔光呼吸点（绝不另起一行） */
.cd-md-root.cd-md-streaming :deep(> div > .cd-md-p:last-child::after),
.cd-md-root.cd-md-streaming :deep(> div > .cd-md-h:last-child::after),
.cd-md-root.cd-md-streaming :deep(> div > .cd-md-quote:last-child::after),
.cd-md-root.cd-md-streaming :deep(> div > .cd-md-list:last-child > li:last-child::after) {
  content: '';
  display: inline-block;
  width: 7px;
  height: 7px;
  margin-left: 5px;
  vertical-align: 1px;
  border-radius: 9999px;
  background: var(--cd-accent-text);
  animation: cdBreathOrb 1.25s ease-in-out infinite;
}
</style>
