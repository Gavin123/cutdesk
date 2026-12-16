import type { TourPlacement } from './tour-registry.js';

export interface SpotlightRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface TourCardLayout {
  x: number;
  y: number;
  width: number;
}

const CARD_GAP = 16;
const VIEWPORT_MARGIN = 16;
const DEFAULT_CARD_WIDTH = 396;
const WELCOME_CARD_WIDTH = 448;

export function clampNumber(value: number, min: number, max: number): number {
  return max < min ? min : Math.max(min, Math.min(max, value));
}

export function easeOutQuart(t: number): number {
  const inv = 1 - Math.max(0, Math.min(1, t));
  return 1 - inv * inv * inv * inv;
}

export function lerpRect(from: SpotlightRect, to: SpotlightRect, t: number): SpotlightRect {
  return {
    left: from.left + (to.left - from.left) * t,
    top: from.top + (to.top - from.top) * t,
    width: from.width + (to.width - from.width) * t,
    height: from.height + (to.height - from.height) * t,
  };
}

export function isRectNearlyEqual(a: SpotlightRect, b: SpotlightRect, eps = 0.5): boolean {
  return (
    Math.abs(a.left - b.left) <= eps &&
    Math.abs(a.top - b.top) <= eps &&
    Math.abs(a.width - b.width) <= eps &&
    Math.abs(a.height - b.height) <= eps
  );
}

export interface TourLayoutSnapshot {
  targetRect: SpotlightRect | null;
  viewportWidth: number;
  viewportHeight: number;
  cardHeight: number;
}

/** 区分无害初始观察回调与真实布局变化（避免 ResizeObserver 首次回调误斩正在执行的补间动画） */
export function diffTourLayoutChange(
  prev: TourLayoutSnapshot | null,
  next: TourLayoutSnapshot,
): { targetChanged: boolean; cardHeightChanged: boolean; viewportChanged: boolean } {
  if (!prev) {
    return { targetChanged: true, cardHeightChanged: true, viewportChanged: true };
  }
  const viewportChanged = prev.viewportWidth !== next.viewportWidth || prev.viewportHeight !== next.viewportHeight;
  const cardHeightChanged = Math.abs(prev.cardHeight - next.cardHeight) > 2;
  const targetChanged =
    (prev.targetRect === null) !== (next.targetRect === null) ||
    (prev.targetRect !== null && next.targetRect !== null && !isRectNearlyEqual(prev.targetRect, next.targetRect, 0.5));
  return { targetChanged, cardHeightChanged, viewportChanged };
}

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** 测量目标锚点元素并计算视口安全范围内的聚光灯挖孔矩形 */
export function measureTargetSpotlightRect(
  selector: string | null | undefined,
  padding: number,
  vw: number,
  vh: number,
): SpotlightRect | null {
  if (!selector || typeof document === 'undefined') return null;
  const el = document.querySelector(selector);
  if (!el) return null;
  const raw = el.getBoundingClientRect();
  if (raw.width <= 0 || raw.height <= 0) return null;
  const left = Math.max(4, raw.left - padding);
  const top = Math.max(4, raw.top - padding);
  const right = Math.min(vw - 4, raw.right + padding);
  const bottom = Math.min(vh - 4, raw.bottom + padding);
  return {
    left: Math.round(left),
    top: Math.round(top),
    width: Math.max(24, Math.round(right - left)),
    height: Math.max(24, Math.round(bottom - top)),
  };
}

/** 仅当目标元素实际超出当前视口可见边界时才平滑滚动，避免顶栏元素（top<12）被误判为视口外 */
export function scrollTargetIntoViewIfNeeded(selector: string | null | undefined, vh: number): boolean {
  if (!selector || typeof document === 'undefined') return false;
  const el = document.querySelector(selector);
  if (!el || typeof el.scrollIntoView !== 'function') return false;
  const rect = el.getBoundingClientRect();
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const inView = rect.top >= 0 && rect.bottom <= vh && rect.left >= 0 && rect.right <= vw;
  if (inView) return false;
  el.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'nearest', inline: 'nearest' });
  return true;
}

/** 计算说明卡片目标 GPU 坐标（居中或智能避让聚光灯四向防溢出） */
export function computeTourCardLayout(params: {
  vw: number;
  vh: number;
  cardHeight: number;
  isCenterMode: boolean;
  placement?: TourPlacement;
  spotlight: SpotlightRect | null;
}): TourCardLayout {
  const { vw, vh, cardHeight, isCenterMode, placement, spotlight } = params;
  const width = Math.min(isCenterMode ? WELCOME_CARD_WIDTH : DEFAULT_CARD_WIDTH, vw - VIEWPORT_MARGIN * 2);
  const clampedH = Math.min(Math.max(cardHeight, 120), vh - VIEWPORT_MARGIN * 2);

  if (isCenterMode || !spotlight || placement === 'center') {
    return {
      width,
      x: Math.round((vw - width) / 2),
      y: Math.round(Math.max(VIEWPORT_MARGIN, (vh - clampedH) / 2)),
    };
  }

  const order = Array.from(new Set<TourPlacement>([placement ?? 'bottom', 'bottom', 'top', 'right', 'left']));
  const fits = (p: TourPlacement): boolean =>
    p === 'bottom'
      ? vh - (spotlight.top + spotlight.height) - VIEWPORT_MARGIN >= clampedH + CARD_GAP
      : p === 'top'
        ? spotlight.top - VIEWPORT_MARGIN >= clampedH + CARD_GAP
        : p === 'right'
          ? vw - (spotlight.left + spotlight.width) - VIEWPORT_MARGIN >= width + CARD_GAP
          : p === 'left'
            ? spotlight.left - VIEWPORT_MARGIN >= width + CARD_GAP
            : true;

  const chosen = order.find(fits) ?? 'center';
  let left = (vw - width) / 2;
  let top = (vh - clampedH) / 2;
  if (chosen === 'bottom') {
    left = spotlight.left + spotlight.width / 2 - width / 2;
    top = spotlight.top + spotlight.height + CARD_GAP;
  } else if (chosen === 'top') {
    left = spotlight.left + spotlight.width / 2 - width / 2;
    top = spotlight.top - clampedH - CARD_GAP;
  } else if (chosen === 'right') {
    left = spotlight.left + spotlight.width + CARD_GAP;
    top = spotlight.top + spotlight.height / 2 - clampedH / 2;
  } else if (chosen === 'left') {
    left = spotlight.left - width - CARD_GAP;
    top = spotlight.top + spotlight.height / 2 - clampedH / 2;
  }

  return {
    width,
    x: Math.round(clampNumber(left, VIEWPORT_MARGIN, vw - width - VIEWPORT_MARGIN)),
    y: Math.round(clampNumber(top, VIEWPORT_MARGIN, vh - clampedH - VIEWPORT_MARGIN)),
  };
}
