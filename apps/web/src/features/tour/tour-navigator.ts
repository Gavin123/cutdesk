import type { Project } from '@cutdesk/shared';
import { apiRequest } from '../../api/http.js';
import type { TourRouteKind } from './tour-registry.js';

export const TOUR_STORAGE_KEY = 'cutdesk:tours-seen';
const POLL_INTERVAL_MS = 50;
const SETTLE_DELTA_PX = 1;

/** 规范化并去重引导记录 ID 列表 */
export function normalizeTourIds(raw: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 64 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 64) break;
  }
  return out;
}

export function readLocalSeenTours(): string[] {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') return [];
  const raw = window.localStorage.getItem(TOUR_STORAGE_KEY);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? normalizeTourIds(parsed as string[]) : [];
  } catch (err) {
    console.debug('[tour:localStorage]', err);
    return [];
  }
}

export function writeLocalSeenTours(ids: string[]): void {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') return;
  try {
    window.localStorage.setItem(TOUR_STORAGE_KEY, JSON.stringify(ids));
  } catch (err) {
    console.debug('[tour:localStorage-write]', err);
  }
}

/** 将跨页闭环引导的逻辑阶段映射为精确前端路由路径 */
export function resolveTourStepPath(routeKind: TourRouteKind, projectId?: string | null): string {
  const encodedId = projectId ? encodeURIComponent(projectId) : '';
  switch (routeKind) {
    case 'home': return '/';
    case 'settings': return '/settings';
    case 'studio_script': return encodedId ? `/studio/${encodedId}?stage=script` : '/studio?stage=script';
    case 'studio_assets': return encodedId ? `/studio/${encodedId}?stage=assets` : '/studio?stage=assets';
    case 'studio_storyboard': return encodedId ? `/studio/${encodedId}?stage=storyboard` : '/studio?stage=storyboard';
    case 'canvas': return encodedId ? `/canvas/${encodedId}` : '/canvas';
    case 'studio_export': return encodedId ? `/studio/${encodedId}?stage=export` : '/studio?stage=export';
  }
}

/** 确保闭环引导拥有可用剧目 ID：复用当前或最新剧目，无剧目时自动载入内置样片 */
export async function ensureJourneyProjectId(currentProjectId?: string | null): Promise<string | null> {
  if (currentProjectId && currentProjectId.trim().length > 0) return currentProjectId.trim();
  try {
    const list = await apiRequest<Project[]>('/api/v1/projects');
    if (Array.isArray(list) && list.length > 0 && list[0]?.id) return list[0].id;
    const sample = await apiRequest<{ projectId: string; title: string }>('/api/v1/onboarding/load-sample', { method: 'POST' });
    return sample.projectId || null;
  } catch (err) {
    console.debug('[tour:ensure-project]', err);
    return null;
  }
}

/** 判断目标引导锚点元素当前是否已挂载且具有可见包围盒 */
export function isTourElementVisible(selector: string): boolean {
  if (typeof document === 'undefined') return true;
  const el = document.querySelector(selector);
  if (!el) return false;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
  }
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

/** 读取元素包围盒（不可见或完全透明时返回 null） */
function readVisibleRect(selector: string): DOMRect | null {
  if (typeof document === 'undefined') return null;
  const el = document.querySelector(selector);
  if (!el) return null;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return null;
  }
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 ? rect : null;
}

/** 跨页跳转后等待目标锚点渲染就绪并在需要时等待页面入场位移稳定，超时优雅回退居中卡 */
export function waitForTourSelector(
  selector: string | null,
  timeoutMs = 2400,
  signal?: { cancelled: boolean },
  requireStableRect = false,
): Promise<boolean> {
  if (!selector || typeof document === 'undefined') return Promise.resolve(true);
  if (signal?.cancelled) return Promise.resolve(false);
  if (!requireStableRect && isTourElementVisible(selector)) return Promise.resolve(true);

  return new Promise<boolean>((resolve) => {
    const deadline = Date.now() + timeoutMs;
    let timer: ReturnType<typeof globalThis.setTimeout> | null = null;
    let lastRect: DOMRect | null = null;
    let stableHits = 0;

    const finish = (matched: boolean): void => {
      if (timer !== null) { globalThis.clearTimeout(timer); timer = null; }
      resolve(matched);
    };

    const tick = (): void => {
      if (signal?.cancelled) { finish(false); return; }
      const rect = readVisibleRect(selector);
      if (rect) {
        if (!requireStableRect) { finish(true); return; }
        const settled =
          lastRect !== null &&
          Math.abs(rect.left - lastRect.left) <= SETTLE_DELTA_PX &&
          Math.abs(rect.top - lastRect.top) <= SETTLE_DELTA_PX &&
          Math.abs(rect.width - lastRect.width) <= SETTLE_DELTA_PX &&
          Math.abs(rect.height - lastRect.height) <= SETTLE_DELTA_PX;
        stableHits = settled ? stableHits + 1 : 0;
        lastRect = rect;
        if (stableHits >= 2) { finish(true); return; }
      } else {
        lastRect = null;
        stableHits = 0;
      }
      if (Date.now() >= deadline) { finish(lastRect !== null); return; }
      timer = globalThis.setTimeout(tick, POLL_INTERVAL_MS);
    };

    timer = globalThis.setTimeout(tick, POLL_INTERVAL_MS);
  });
}
