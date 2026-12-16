import { onMounted, onUnmounted, type Ref } from 'vue';
import { isImeComposingEvent } from '../../composables/useImeSafeEnter.js';
import type { CanvasPointerTool } from './CanvasControlsDock.vue';

export interface CanvasShortcutsOptions {
  isActive: () => boolean;
  canvasWrapRef: Ref<HTMLElement | null>;
  canvasSize: Ref<{ width: number; height: number }>;
  pointerTool: Ref<CanvasPointerTool>;
  spacePressed: Ref<boolean>;
  selectedIds: Ref<string[]>;
  onOpenSearch: () => void;
  onDuplicate: () => void;
  onDeleteSelected: () => void;
  onEscape: () => void;
  onGlobalClick: () => void;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

/** 无限画布快捷键（V/H/S、Space 临时抓手、⌘K/⌘F 搜索、⌘D 副本、Delete 删除）与容器尺寸观测 */
export function useCanvasShortcuts(opts: CanvasShortcutsOptions): void {
  let resizeObserver: ResizeObserver | null = null;

  function measureCanvasBox(): void {
    const el = opts.canvasWrapRef.value;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    opts.canvasSize.value = { width: Math.round(rect.width), height: Math.round(rect.height) };
  }

  function onKeydown(event: KeyboardEvent): void {
    if (!opts.isActive() || isImeComposingEvent(event)) return;
    const mod = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();

    if (mod && (key === 'k' || key === 'f')) {
      event.preventDefault();
      event.stopImmediatePropagation();
      opts.onOpenSearch();
      return;
    }

    if (isEditableElement(event.target)) return;

    if (event.code === 'Space' && !event.repeat) {
      event.preventDefault();
      opts.spacePressed.value = true;
      return;
    }
    if (mod && key === 'd' && opts.selectedIds.value.length > 0) {
      event.preventDefault();
      opts.onDuplicate();
      return;
    }
    if ((event.key === 'Delete' || event.key === 'Backspace') && opts.selectedIds.value.length > 0) {
      event.preventDefault();
      opts.onDeleteSelected();
      return;
    }
    if (event.key === 'Escape') {
      opts.onEscape();
      return;
    }
    if (!mod && key === 'v') opts.pointerTool.value = 'move';
    else if (!mod && key === 'h') opts.pointerTool.value = 'hand';
    else if (!mod && key === 's') opts.pointerTool.value = 'select';
  }

  function onKeyup(event: KeyboardEvent): void {
    if (event.code === 'Space') opts.spacePressed.value = false;
  }

  onMounted(() => {
    window.addEventListener('keydown', onKeydown, true);
    window.addEventListener('keyup', onKeyup);
    window.addEventListener('click', opts.onGlobalClick);
    measureCanvasBox();
    if (opts.canvasWrapRef.value && typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(measureCanvasBox);
      resizeObserver.observe(opts.canvasWrapRef.value);
    }
  });

  onUnmounted(() => {
    window.removeEventListener('keydown', onKeydown, true);
    window.removeEventListener('keyup', onKeyup);
    window.removeEventListener('click', opts.onGlobalClick);
    resizeObserver?.disconnect();
    resizeObserver = null;
  });
}
