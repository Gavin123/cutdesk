/** 判断键盘事件是否处于中文/日文/韩文 IME 选词组合态（统一拦截误提交） */
export function isImeComposingEvent(event: Pick<KeyboardEvent, 'isComposing' | 'keyCode'>): boolean {
  return event.isComposing || event.keyCode === 229;
}

export interface ImeSafeEnterOptions {
  /** 是否要求同时按住 Cmd/Ctrl 才触发提交（多行大段文本编辑适用） */
  requireModifier?: boolean;
  onSubmit: () => void;
}

/**
 * 全站统一中文 IME 安全回车原语：
 * 严格拦截 isComposing || keyCode === 229，Shift+Enter 保留换行。
 */
export function useImeSafeEnter(options: ImeSafeEnterOptions) {
  const onKeydown = (event: KeyboardEvent): void => {
    if (event.key !== 'Enter') return;
    if (isImeComposingEvent(event)) return;

    if (options.requireModifier) {
      if (event.metaKey || event.ctrlKey) {
        event.preventDefault();
        options.onSubmit();
      }
      return;
    }

    if (event.shiftKey) return;
    event.preventDefault();
    options.onSubmit();
  };

  return { onKeydown };
}
