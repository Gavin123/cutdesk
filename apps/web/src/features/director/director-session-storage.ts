import type { DirectorScope, DirectorSessionSummary } from '@cutdesk/shared';

const LEGACY_LAST_SESSION_KEY = 'cutdesk:director:lastSessionId';
const SCOPED_LAST_SESSION_KEY = 'cutdesk:director:lastSessionByScope';
const SHOW_PROCESS_STORAGE_KEY = 'cutdesk:director-show-process';

interface SavedSessionByScopeMap {
  global?: string;
  projects: Record<string, string>;
}

function readScopeMap(): SavedSessionByScopeMap {
  try {
    const raw = window.localStorage.getItem(SCOPED_LAST_SESSION_KEY);
    if (!raw) return { projects: {} };
    const parsed = JSON.parse(raw) as Partial<SavedSessionByScopeMap>;
    return {
      ...(typeof parsed.global === 'string' && parsed.global ? { global: parsed.global } : {}),
      projects: parsed.projects && typeof parsed.projects === 'object' ? { ...parsed.projects } : {},
    };
  } catch {
    return { projects: {} };
  }
}

function writeScopeMap(map: SavedSessionByScopeMap): void {
  try {
    window.localStorage.setItem(SCOPED_LAST_SESSION_KEY, JSON.stringify(map));
  } catch {
    // 隐私模式或禁存储环境静默跳过
  }
}

/** 读取指定作用域下最近激活的总导演会话 ID（global 与各 project 互不污染） */
export function readSavedSessionIdForScope(scope: DirectorScope): string | null {
  const map = readScopeMap();
  if (scope.scope === 'global') return map.global ?? null;
  return map.projects[scope.projectId] ?? null;
}

/** 写入或清除指定作用域下最近激活的总导演会话 ID */
export function writeSavedSessionIdForScope(scope: DirectorScope, sessionId: string | null): void {
  const map = readScopeMap();
  if (scope.scope === 'global') {
    if (sessionId) map.global = sessionId;
    else delete map.global;
  } else if (sessionId) {
    map.projects[scope.projectId] = sessionId;
  } else {
    delete map.projects[scope.projectId];
  }
  writeScopeMap(map);
}

/** 删除会话时同步清除作用域映射与旧键中的残留引用 */
export function clearSavedSessionIdEverywhere(sessionId: string): void {
  const map = readScopeMap();
  let changed = false;
  if (map.global === sessionId) {
    delete map.global;
    changed = true;
  }
  for (const [pid, sid] of Object.entries(map.projects)) {
    if (sid === sessionId) {
      delete map.projects[pid];
      changed = true;
    }
  }
  if (changed) writeScopeMap(map);
  if (readSavedSessionId() === sessionId) writeSavedSessionId(null);
}

/** 读取旧版全局最近会话 ID（仅向后兼容旧单测） */
export function readSavedSessionId(): string | null {
  try {
    return window.localStorage.getItem(LEGACY_LAST_SESSION_KEY);
  } catch {
    return null;
  }
}

/** 写入或清除旧版最近会话 ID（仅向后兼容旧单测） */
export function writeSavedSessionId(sessionId: string | null): void {
  try {
    if (sessionId) window.localStorage.setItem(LEGACY_LAST_SESSION_KEY, sessionId);
    else window.localStorage.removeItem(LEGACY_LAST_SESSION_KEY);
  } catch {
    // 隐私模式或禁存储环境静默跳过
  }
}

/** 挑选同作用域列表中最应激活的会话 ID（保留当前同域 → 作用域记忆 → 首条） */
export function pickPreferredSessionIdForScope(
  list: DirectorSessionSummary[],
  currentId: string | null,
  scope: DirectorScope,
): string | null {
  if (list.length === 0) return null;
  if (currentId && list.some((s) => s.id === currentId)) return currentId;
  const savedId = readSavedSessionIdForScope(scope) ?? readSavedSessionId();
  if (savedId && list.some((s) => s.id === savedId)) return savedId;
  return list[0]!.id;
}

/** 兼容旧签名的首选会话挑选函数 */
export function pickPreferredSessionId(
  list: DirectorSessionSummary[],
  currentId: string | null,
): string | null {
  if (list.length === 0) return null;
  if (currentId && list.some((s) => s.id === currentId)) return currentId;
  const savedId = readSavedSessionId();
  if (savedId && list.some((s) => s.id === savedId)) return savedId;
  return list[0]!.id;
}

export function readShowProcessDetails(): boolean {
  try {
    return window.localStorage.getItem(SHOW_PROCESS_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function writeShowProcessDetails(value: boolean): void {
  try {
    window.localStorage.setItem(SHOW_PROCESS_STORAGE_KEY, value ? 'true' : 'false');
  } catch {
    // 禁存储环境忽略
  }
}
