import type {
  AutoHealGrant,
  CanonicalTurnContentPart,
  CanonicalTurnRecord,
  ClientUiBeacon,
  ClientWorkspaceSnapshotUpsert,
  DirectorAttachmentRef,
  DirectorChoreographyAck,
  DirectorMemory,
  DirectorMemoryCategory,
  DirectorSessionDetail,
  DirectorSessionSummary,
  ProductionChecklist,
  ProposedDiffCard,
  SkillCatalogIndexItem,
} from '@cutdesk/shared';
import { apiRequest } from '../../api/http.js';
export {
  clearSavedSessionIdEverywhere,
  pickPreferredSessionId,
  pickPreferredSessionIdForScope,
  readSavedSessionId,
  readSavedSessionIdForScope,
  readShowProcessDetails,
  writeSavedSessionId,
  writeSavedSessionIdForScope,
  writeShowProcessDetails,
} from './director-session-storage.js';

export interface ActiveToolStatus {
  toolCallId: string;
  toolName: string;
  status: 'running' | 'done' | 'error';
  progressPct?: number;
  summary?: string;
}

export interface UploadDirectorAttachmentPayload {
  projectId: string;
  dataBase64: string;
  mimeType: string;
  fileName?: string;
  label?: string;
  source?: 'upload' | 'paste';
}

export interface AdoptDirectorMediaPayload {
  projectId: string;
  mediaFileId: string;
  target: 'canvas' | 'asset_portrait' | 'shot_first_frame';
  assetId?: string;
  shotId?: string;
  label?: string;
  prompt?: string;
}

export interface AdoptDirectorMediaResult {
  target: string;
  entityId: string;
  route?: string;
}

type AdoptDirectorMediaRawResponse =
  | { target: 'canvas'; nodeId: string; takeId: string; mediaFileId: string; route: string }
  | { target: 'asset_portrait'; assetId: string; takeId: string; mediaFileId: string }
  | { target: 'shot_first_frame'; shotId: string; takeId: string; mediaFileId: string };

/** 构造 0ms 本地乐观用户消息气泡记录（含可选参考图附件） */
export function createOptimisticUserTurn(
  turnIndex: number,
  text: string,
  attachments?: DirectorAttachmentRef[],
): CanonicalTurnRecord {
  const parts: CanonicalTurnContentPart[] = [{ kind: 'text', text }];
  if (attachments && attachments.length > 0) {
    parts.push({ kind: 'attachments', items: attachments });
  }
  return {
    turnId: `opt_u_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    turnIndex,
    role: 'user',
    parts,
    createdAt: new Date().toISOString(),
  };
}

/** 从会话详情中追加或回滚单条乐观 turn（返回新不可变引用） */
export function withSessionTurns(
  session: DirectorSessionDetail,
  turns: CanonicalTurnRecord[],
): DirectorSessionDetail {
  return { ...session, transcript: { ...session.transcript, turns } };
}

/** 向总导演发送用户消息并透传可选参考图附件 */
export function postDirectorMessage(
  sessionId: string,
  content: string,
  attachments?: DirectorAttachmentRef[],
  options?: { mode?: 'steer' | 'follow_up'; beacon?: ClientUiBeacon; waitForTurn?: boolean },
): Promise<{ mode: string; detail: DirectorSessionDetail }> {
  return apiRequest<{ mode: string; detail: DirectorSessionDetail }>(
    `/api/v1/director/sessions/${encodeURIComponent(sessionId)}/messages`,
    {
      method: 'POST',
      body: {
        text: content,
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
        ...(options?.mode ? { mode: options.mode } : {}),
        ...(options?.beacon ? { beacon: options.beacon } : {}),
        waitForTurn: options?.waitForTurn ?? false,
      },
    },
  );
}

/** 上传或粘贴参考图附件并落盘返回引用 */
export function uploadDirectorAttachment(
  sessionId: string,
  payload: UploadDirectorAttachmentPayload,
): Promise<DirectorAttachmentRef> {
  return apiRequest<DirectorAttachmentRef>(
    `/api/v1/director/sessions/${encodeURIComponent(sessionId)}/attachments`,
    {
      method: 'POST',
      body: payload,
    },
  );
}

/** 将总导演聊天产物一键反哺采纳到无限画布、角色主定妆或分镜首帧 */
export async function adoptDirectorMedia(
  payload: AdoptDirectorMediaPayload,
): Promise<AdoptDirectorMediaResult> {
  const raw = await apiRequest<AdoptDirectorMediaRawResponse>('/api/v1/director/media/adopt', {
    method: 'POST',
    body: payload,
  });
  if (raw.target === 'canvas') {
    return { target: raw.target, entityId: raw.nodeId, route: raw.route };
  }
  if (raw.target === 'asset_portrait') {
    return { target: raw.target, entityId: raw.assetId };
  }
  return { target: raw.target, entityId: raw.shotId };
}

/** 总导演 REST API 客户端集合（与 director.store.ts 解耦保持单文件 < 340 行） */
export const directorApi = {
  listAllSessions: (limit = 50) =>
    apiRequest<DirectorSessionSummary[]>(`/api/v1/director/sessions?scope=all&limit=${limit}`),

  listGlobalSessions: (limit = 50) =>
    apiRequest<DirectorSessionSummary[]>(`/api/v1/director/sessions?scope=global&limit=${limit}`),

  listProjectSessions: (projectId: string) =>
    apiRequest<DirectorSessionSummary[]>(
      `/api/v1/director/sessions?scope=project&projectId=${encodeURIComponent(projectId)}`,
    ),

  createGlobalSession: (title?: string) =>
    apiRequest<DirectorSessionDetail>('/api/v1/director/sessions', {
      method: 'POST',
      body: { scope: 'global', projectId: null, ...(title ? { title } : {}) },
    }),

  createSession: (projectId: string, title?: string) =>
    apiRequest<DirectorSessionDetail>('/api/v1/director/sessions', {
      method: 'POST',
      body: { scope: 'project', projectId, ...(title ? { title } : {}) },
    }),

  getSession: (sessionId: string) =>
    apiRequest<DirectorSessionDetail>(`/api/v1/director/sessions/${encodeURIComponent(sessionId)}`),

  renameSession: (sessionId: string, title: string) =>
    apiRequest<DirectorSessionDetail>(`/api/v1/director/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'PATCH',
      body: { title },
    }),

  deleteSession: (sessionId: string) =>
    apiRequest(`/api/v1/director/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' }),

  forkSession: (sessionId: string, fromTurnIndex: number, title?: string) =>
    apiRequest<DirectorSessionDetail>(
      `/api/v1/director/sessions/${encodeURIComponent(sessionId)}/fork`,
      {
        method: 'POST',
        body: { fromTurnIndex, ...(title ? { title } : {}) },
      },
    ),

  sendMessage: (
    sessionId: string,
    body: {
      text: string;
      mode?: 'steer' | 'follow_up';
      beacon?: ClientUiBeacon;
      waitForTurn?: boolean;
      attachments?: DirectorAttachmentRef[];
    },
  ) =>
    apiRequest<{ mode: string; detail: DirectorSessionDetail }>(
      `/api/v1/director/sessions/${encodeURIComponent(sessionId)}/messages`,
      { method: 'POST', body },
    ),

  uploadAttachment: uploadDirectorAttachment,
  adoptMedia: adoptDirectorMedia,

  resolveApproval: (
    sessionId: string,
    body: {
      approved: boolean;
      selectedItemIds?: string[];
      allowAutoHealOnce?: Partial<AutoHealGrant>;
    },
  ) =>
    apiRequest<DirectorSessionDetail>(
      `/api/v1/director/sessions/${encodeURIComponent(sessionId)}/approve`,
      { method: 'POST', body },
    ),

  abortSession: (sessionId: string) =>
    apiRequest<DirectorSessionDetail>(
      `/api/v1/director/sessions/${encodeURIComponent(sessionId)}/abort`,
      { method: 'POST' },
    ),

  listDiffs: (projectId: string) =>
    apiRequest<ProposedDiffCard[]>(
      `/api/v1/commands/diffs?projectId=${encodeURIComponent(projectId)}`,
    ),

  acceptDiff: (diffId: string) =>
    apiRequest(`/api/v1/commands/diffs/${encodeURIComponent(diffId)}/accept`, { method: 'POST' }),

  rejectDiff: (diffId: string) =>
    apiRequest(`/api/v1/commands/diffs/${encodeURIComponent(diffId)}/reject`, { method: 'POST' }),

  listMemories: (projectId: string) =>
    apiRequest<DirectorMemory[]>(
      `/api/v1/director/memories?projectId=${encodeURIComponent(projectId)}`,
    ),

  addMemory: (projectId: string, category: DirectorMemoryCategory, content: string) =>
    apiRequest<DirectorMemory>('/api/v1/director/memories', {
      method: 'POST',
      body: { projectId, category, content },
    }),

  toggleMemory: (memoryId: string, enabled: boolean) =>
    apiRequest<DirectorMemory>(`/api/v1/director/memories/${encodeURIComponent(memoryId)}`, {
      method: 'PATCH',
      body: { enabled },
    }),

  updateMemory: (
    memoryId: string,
    patch: { category?: DirectorMemoryCategory; content?: string; enabled?: boolean },
  ) =>
    apiRequest<DirectorMemory>(`/api/v1/director/memories/${encodeURIComponent(memoryId)}`, {
      method: 'PATCH',
      body: patch,
    }),

  deleteMemory: (memoryId: string) =>
    apiRequest(`/api/v1/director/memories/${encodeURIComponent(memoryId)}`, { method: 'DELETE' }),

  getChecklist: (projectId: string) =>
    apiRequest<ProductionChecklist | null>(
      `/api/v1/director/checklist?projectId=${encodeURIComponent(projectId)}`,
    ),

  saveChecklist: (body: {
    projectId: string;
    episodeId: string | null;
    directorSessionId: string | null;
    items: ProductionChecklist['items'];
  }) => apiRequest<ProductionChecklist>('/api/v1/director/checklist', { method: 'PUT', body }),

  listSkills: (projectId?: string | null) =>
    apiRequest<SkillCatalogIndexItem[]>(
      projectId
        ? `/api/v1/director/skills?projectId=${encodeURIComponent(projectId)}`
        : '/api/v1/director/skills',
    ),

  sendBeacon: (body: { sessionId: string | null; projectId: string | null; beacon: ClientUiBeacon }) =>
    apiRequest<{ receivedAt: string; accepted?: boolean; reason?: string }>('/api/v1/director/beacon', {
      method: 'POST',
      body,
    }),

  upsertWorkspaceSnapshot: (body: ClientWorkspaceSnapshotUpsert) =>
    apiRequest<{ receivedAt: string; writerRevision: number | null; viralReportVersion: number | null }>(
      '/api/v1/director/workspace-snapshot',
      { method: 'POST', body },
    ),

  sendChoreographyAck: (ack: DirectorChoreographyAck) =>
    apiRequest<{ accepted: boolean; matched: boolean }>('/api/v1/director/choreography-ack', {
      method: 'POST',
      body: ack,
    }),

  loadGlobalBundle: (limit = 50) =>
    Promise.all([
      apiRequest<DirectorSessionSummary[]>(`/api/v1/director/sessions?scope=global&limit=${limit}`),
      apiRequest<DirectorSessionSummary[]>(`/api/v1/director/sessions?scope=all&limit=${limit}`),
      apiRequest<SkillCatalogIndexItem[]>('/api/v1/director/skills'),
    ]),

  loadProjectBundle: (projectId: string) =>
    Promise.all([
      apiRequest<DirectorSessionSummary[]>(
        `/api/v1/director/sessions?scope=project&projectId=${encodeURIComponent(projectId)}`,
      ),
      apiRequest<DirectorSessionSummary[]>('/api/v1/director/sessions?scope=all&limit=50'),
      apiRequest<ProposedDiffCard[]>(
        `/api/v1/commands/diffs?projectId=${encodeURIComponent(projectId)}`,
      ),
      apiRequest<DirectorMemory[]>(
        `/api/v1/director/memories?projectId=${encodeURIComponent(projectId)}`,
      ),
      apiRequest<ProductionChecklist | null>(
        `/api/v1/director/checklist?projectId=${encodeURIComponent(projectId)}`,
      ),
      apiRequest<SkillCatalogIndexItem[]>(
        `/api/v1/director/skills?projectId=${encodeURIComponent(projectId)}`,
      ),
    ]),
};
