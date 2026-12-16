import type { ClientUiBeacon } from '@cutdesk/shared';

export const DEFAULT_WINDOW_OFFLINE_MS = 60_000;

export interface WindowBeaconRecord {
  beacon: ClientUiBeacon;
  clientInstanceId: string;
  workspaceId: string;
  seq: number;
  receivedAtMs: number;
  sessionId: string | null;
  projectId: string | null;
}

export interface WindowStateLookupResult {
  beacon: ClientUiBeacon | null;
  online: boolean;
  lastSeenAgoMs: number | null;
  clientInstanceId: string | null;
  workspaceId: string | null;
  seq: number | null;
  isLegacyFallback: boolean;
}

export interface BeaconUpdateResult {
  accepted: boolean;
  reason?: 'stale_seq' | 'seq_conflict';
  isHeartbeatRenewal?: boolean;
}

function stableBeaconContentKey(beacon: ClientUiBeacon): string {
  const { userActivity: _ua, workspace, ...rest } = beacon;
  return JSON.stringify({
    ...rest,
    workspace: workspace
      ? {
          workspaceId: workspace.workspaceId,
          scope: workspace.scope,
          focus: workspace.focus,
        }
      : undefined,
  });
}

/**
 * 窗口隔离的前端 UI 焦点信标纯内存缓存（零 SQLite 写盘开销）：
 * - 新协议信标（携带 workspace.clientInstanceId / workspaceId / seq）按窗口严格隔离，防乱序与跨窗口覆盖；
 * - 由服务端接收时间计算 60s 在线/失联状态，相同 seq 幂等续期不产生变化；
 * - 仅旧客户端无 workspace 元数据时保留 legacy 回退，新协议会话绝不读项目任意窗口缓存。
 */
export class SessionUiStateCache {
  private readonly byWindow = new Map<string, WindowBeaconRecord>();
  private readonly bySessionWindow = new Map<string, WindowBeaconRecord>();
  private readonly latestWindowBySession = new Map<string, string>();
  private readonly windowProtocolSessions = new Set<string>();

  // 仅用于向后兼容旧客户端/旧单测（未携带 workspace 字段）
  private readonly legacyBySession = new Map<string, { beacon: ClientUiBeacon; receivedAtMs: number }>();
  private readonly legacyByProject = new Map<string, { beacon: ClientUiBeacon; receivedAtMs: number }>();

  constructor(private readonly offlineThresholdMs = DEFAULT_WINDOW_OFFLINE_MS) {}

  private sessionWindowKey(sessionId: string, clientInstanceId: string): string {
    return `${sessionId}::${clientInstanceId}`;
  }

  updateBeacon(params: {
    projectId?: string | null;
    sessionId?: string | null;
    beacon: ClientUiBeacon;
    nowMs?: number;
  }): BeaconUpdateResult {
    const nowMs = params.nowMs ?? Date.now();
    const ws = params.beacon.workspace;
    const pid = params.projectId ?? params.beacon.activeIds.projectId ?? null;

    if (ws) {
      const existingWin = this.byWindow.get(ws.clientInstanceId);
      if (existingWin) {
        if (ws.seq < existingWin.seq) {
          return { accepted: false, reason: 'stale_seq' };
        }
        if (ws.seq === existingWin.seq) {
          if (stableBeaconContentKey(existingWin.beacon) !== stableBeaconContentKey(params.beacon)) {
            return { accepted: false, reason: 'seq_conflict' };
          }
          // 相同 seq 且内容一致：仅刷新服务端在线时间戳，不视为状态变更
          const renewed: WindowBeaconRecord = {
            ...existingWin,
            beacon: params.beacon,
            receivedAtMs: nowMs,
            sessionId: params.sessionId ?? existingWin.sessionId,
            projectId: pid,
          };
          this.byWindow.set(ws.clientInstanceId, renewed);
          if (params.sessionId) {
            this.windowProtocolSessions.add(params.sessionId);
            this.bySessionWindow.set(this.sessionWindowKey(params.sessionId, ws.clientInstanceId), renewed);
            this.latestWindowBySession.set(params.sessionId, ws.clientInstanceId);
          }
          return { accepted: true, isHeartbeatRenewal: true };
        }
      }

      const record: WindowBeaconRecord = {
        beacon: params.beacon,
        clientInstanceId: ws.clientInstanceId,
        workspaceId: ws.workspaceId,
        seq: ws.seq,
        receivedAtMs: nowMs,
        sessionId: params.sessionId ?? null,
        projectId: pid,
      };
      this.byWindow.set(ws.clientInstanceId, record);
      if (params.sessionId) {
        this.windowProtocolSessions.add(params.sessionId);
        this.bySessionWindow.set(this.sessionWindowKey(params.sessionId, ws.clientInstanceId), record);
        this.latestWindowBySession.set(params.sessionId, ws.clientInstanceId);
      }
      return { accepted: true, isHeartbeatRenewal: false };
    }

    // 旧协议兼容分支（无 workspace 元数据）
    if (params.sessionId) {
      this.legacyBySession.set(params.sessionId, { beacon: params.beacon, receivedAtMs: nowMs });
    }
    if (pid) {
      this.legacyByProject.set(pid, { beacon: params.beacon, receivedAtMs: nowMs });
    }
    return { accepted: true, isHeartbeatRenewal: false };
  }

  /** 仅基于前端编排回执修补已存在记录的实际视图状态与在线时间，绝不篡改客户端单调 seq */
  patchWindowStateFromAck(params: {
    sessionId?: string | null;
    projectId?: string | null;
    clientInstanceId?: string | null;
    actualState: {
      surface: ClientUiBeacon['surface'];
      pipelineStage: ClientUiBeacon['activeIds']['pipelineStage'];
      activeTab: string | null;
      activeModal: ClientUiBeacon['activeModal'];
    };
    nowMs?: number;
  }): void {
    const nowMs = params.nowMs ?? Date.now();
    const applyPatch = (beacon: ClientUiBeacon): ClientUiBeacon => ({
      ...beacon,
      surface: params.actualState.surface,
      activeIds: { ...beacon.activeIds, pipelineStage: params.actualState.pipelineStage },
      activeTab: params.actualState.activeTab,
      activeModal: params.actualState.activeModal,
    });

    const targetWinId =
      params.clientInstanceId ??
      (params.sessionId ? this.latestWindowBySession.get(params.sessionId) ?? null : null);

    if (targetWinId) {
      const existing = this.byWindow.get(targetWinId);
      if (existing) {
        const patched: WindowBeaconRecord = {
          ...existing,
          beacon: applyPatch(existing.beacon),
          receivedAtMs: nowMs,
        };
        this.byWindow.set(targetWinId, patched);
        const sid = params.sessionId ?? existing.sessionId;
        if (sid) {
          this.bySessionWindow.set(this.sessionWindowKey(sid, targetWinId), patched);
        }
        return;
      }
    }

    if (params.sessionId && !this.windowProtocolSessions.has(params.sessionId)) {
      const legacy = this.legacyBySession.get(params.sessionId);
      if (legacy) {
        this.legacyBySession.set(params.sessionId, {
          beacon: applyPatch(legacy.beacon),
          receivedAtMs: nowMs,
        });
      }
    }
    if (params.projectId) {
      const legacyProj = this.legacyByProject.get(params.projectId);
      if (legacyProj) {
        this.legacyByProject.set(params.projectId, {
          beacon: applyPatch(legacyProj.beacon),
          receivedAtMs: nowMs,
        });
      }
    }
  }

  /** 读取指定窗口的最新实时记录（不跨窗口回退） */
  getWindowRecord(clientInstanceId: string): WindowBeaconRecord | null {
    return this.byWindow.get(clientInstanceId) ?? null;
  }

  /** 按会话与窗口精确解析前端在线态与最新信标 */
  getWindowState(params: {
    sessionId?: string | null;
    projectId?: string | null;
    clientInstanceId?: string | null;
    nowMs?: number;
  }): WindowStateLookupResult {
    const nowMs = params.nowMs ?? Date.now();

    // 1. 显式指定窗口 ID：严格读取该窗口，绝不回退其他窗口或项目缓存
    if (params.clientInstanceId) {
      const win = this.byWindow.get(params.clientInstanceId);
      if (!win) {
        return {
          beacon: null,
          online: false,
          lastSeenAgoMs: null,
          clientInstanceId: params.clientInstanceId,
          workspaceId: null,
          seq: null,
          isLegacyFallback: false,
        };
      }
      const ago = Math.max(0, nowMs - win.receivedAtMs);
      return {
        beacon: win.beacon,
        online: ago <= this.offlineThresholdMs,
        lastSeenAgoMs: ago,
        clientInstanceId: win.clientInstanceId,
        workspaceId: win.workspaceId,
        seq: win.seq,
        isLegacyFallback: false,
      };
    }

    // 2. 按会话查找最近活跃窗口（新协议优先）
    if (params.sessionId) {
      const latestWinId = this.latestWindowBySession.get(params.sessionId);
      if (latestWinId) {
        const hit =
          this.bySessionWindow.get(this.sessionWindowKey(params.sessionId, latestWinId)) ??
          this.byWindow.get(latestWinId);
        if (hit) {
          const ago = Math.max(0, nowMs - hit.receivedAtMs);
          return {
            beacon: hit.beacon,
            online: ago <= this.offlineThresholdMs,
            lastSeenAgoMs: ago,
            clientInstanceId: hit.clientInstanceId,
            workspaceId: hit.workspaceId,
            seq: hit.seq,
            isLegacyFallback: false,
          };
        }
      }
      // 已接入新协议的会话绝不回退读取项目任意窗口缓存
      if (this.windowProtocolSessions.has(params.sessionId)) {
        return {
          beacon: null,
          online: false,
          lastSeenAgoMs: null,
          clientInstanceId: null,
          workspaceId: null,
          seq: null,
          isLegacyFallback: false,
        };
      }
      const legacySess = this.legacyBySession.get(params.sessionId);
      if (legacySess) {
        const ago = Math.max(0, nowMs - legacySess.receivedAtMs);
        return {
          beacon: legacySess.beacon,
          online: ago <= this.offlineThresholdMs,
          lastSeenAgoMs: ago,
          clientInstanceId: null,
          workspaceId: null,
          seq: null,
          isLegacyFallback: true,
        };
      }
    }

    // 3. 仅旧项目会话无新协议数据时允许回退 legacyByProject
    if (params.projectId) {
      const legacyProj = this.legacyByProject.get(params.projectId);
      if (legacyProj) {
        const ago = Math.max(0, nowMs - legacyProj.receivedAtMs);
        return {
          beacon: legacyProj.beacon,
          online: ago <= this.offlineThresholdMs,
          lastSeenAgoMs: ago,
          clientInstanceId: null,
          workspaceId: null,
          seq: null,
          isLegacyFallback: true,
        };
      }
    }

    return {
      beacon: null,
      online: false,
      lastSeenAgoMs: null,
      clientInstanceId: null,
      workspaceId: null,
      seq: null,
      isLegacyFallback: false,
    };
  }

  getBeacon(params: {
    sessionId?: string | null;
    projectId?: string | null;
    clientInstanceId?: string | null;
  }): ClientUiBeacon | null {
    return this.getWindowState(params).beacon;
  }

  getDirtyEntityIds(params: {
    sessionId?: string | null;
    projectId?: string | null;
    clientInstanceId?: string | null;
  }): string[] {
    return this.getBeacon(params)?.dirtyEntityIds ?? [];
  }
}
