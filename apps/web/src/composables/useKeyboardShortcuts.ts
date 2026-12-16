import { onMounted, onUnmounted } from 'vue';
import { isImeComposingEvent } from './useImeSafeEnter.js';

export interface GlobalShortcutHandlers {
  onOpenCommandPalette: () => void;
  onToggleDirector: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onBack?: () => void;
}

/** 判断焦点是否位于原生文本输入控件内（避免拦截输入框自带的文字撤销） */
function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

/** 全局 NLE 键盘优先快捷键引擎（⌘K 命令面板 / ⌘Z 撤销 / ⇧⌘Z 重做 / ⇧⌘D 总导演分屏 / ⌘[ 与 Alt+← 返回） */
export function useKeyboardShortcuts(handlers: GlobalShortcutHandlers): void {
  const onKeydown = (event: KeyboardEvent): void => {
    if (isImeComposingEvent(event)) return;

    // 非输入框聚焦时支持桌面端常用返回快捷键：macOS ⌘[ 与通用 Alt+ArrowLeft
    if (handlers.onBack && !isEditableTarget(event.target)) {
      const isAltLeft =
        event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && event.key === 'ArrowLeft';
      const isCmdBracketLeft =
        event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        (event.key === '[' || event.code === 'BracketLeft');
      if (isAltLeft || isCmdBracketLeft) {
        event.preventDefault();
        handlers.onBack();
        return;
      }
    }

    const mod = event.metaKey || event.ctrlKey;
    if (!mod) return;

    const key = event.key.toLowerCase();

    if (key === 'k') {
      event.preventDefault();
      handlers.onOpenCommandPalette();
      return;
    }

    if (key === 'd' && event.shiftKey) {
      event.preventDefault();
      handlers.onToggleDirector();
      return;
    }

    // 焦点在原生输入框时保留浏览器文字撤销，避免误触全局业务 Undo
    if (!isEditableTarget(event.target)) {
      if (key === 'z') {
        event.preventDefault();
        if (event.shiftKey) {
          handlers.onRedo();
        } else {
          handlers.onUndo();
        }
        return;
      }
      if (key === 'y' && !event.shiftKey) {
        event.preventDefault();
        handlers.onRedo();
      }
    }
  };

  onMounted(() => {
    window.addEventListener('keydown', onKeydown);
  });

  onUnmounted(() => {
    window.removeEventListener('keydown', onKeydown);
  });
}
