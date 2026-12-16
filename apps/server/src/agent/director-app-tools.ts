import { ProviderError } from '@cutdesk/providers';
import {
  AspectRatioSchema,
  DirectorChoreographyEventSchema,
  ID_PREFIXES,
  type Modality,
} from '@cutdesk/shared';
import { asc, desc, eq } from 'drizzle-orm';
import { createEntityId } from '../db/client.js';
import { jobs, modalityDefaults, projects, providerConfigs } from '../db/schema/foundation.js';
import { episodes } from '../db/schema/production.js';
import { toProjectRecord } from '../routes/projects.js';
import { listStylePresets } from '../styles/style-preset-store.js';
import { buildDirectorMediaAndCanvasTools } from './director-media-canvas-tools.js';
import type { DirectorToolBuildDeps } from './director-tools.js';
import { buildDirectorVoiceTool } from './director-voice-tool.js';
import type { EngineTool } from './pi-adapter/session-port.js';
import { assertJobInProject } from './scope-guard.js';

const MODALITIES: readonly Modality[] = ['text', 'image', 'video', 'tts'];

/** 构建贯穿全应用的剧目管理、画风模型查询、配音工坊、任务管理、导出预检、画布投影与媒体回显工具集 */
export function buildDirectorAppTools(deps: DirectorToolBuildDeps): EngineTool[] {
  const manageProject: EngineTool = {
    name: 'manage_project',
    label: '剧目管理与新建',
    description: '列出全部剧目（list）或新建剧目并自动创建第 1 集（create），默认派发页面导航切入新剧目。',
    safetyClass: 'reversible_mutation',
    executionMode: 'sequential',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'list'] },
        title: { type: 'string', description: '新建剧目名称（action=create 必填）' },
        aspectRatio: { type: 'string', enum: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'] },
        visualStylePreset: { type: 'string', description: '可选视觉画风预设 slug 或 id' },
        autoNavigate: { type: 'boolean', description: '新建后是否自动导航至新剧目，默认 true' },
      },
      required: ['action'],
    },
    execute: async (_callId, params) => {
      const action = String(params['action'] ?? '').trim();
      if (action === 'list') {
        const rows = deps.db.select().from(projects).orderBy(desc(projects.updatedAt)).limit(20).all();
        const epRows = deps.db.select({ id: episodes.id, projectId: episodes.projectId }).from(episodes).all();
        const epCountMap = new Map<string, number>();
        for (const e of epRows) epCountMap.set(e.projectId, (epCountMap.get(e.projectId) ?? 0) + 1);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                action,
                projects: rows.map((p) => ({ ...toProjectRecord(p), episodeCount: epCountMap.get(p.id) ?? 0 })),
              }),
            },
          ],
        };
      }
      if (action === 'create') {
        const title = typeof params['title'] === 'string' ? params['title'].trim().slice(0, 120) : '';
        if (!title) throw new ProviderError('VALIDATION_ERROR', '新建剧目必须提供 title。');
        const ratioParsed = AspectRatioSchema.safeParse(params['aspectRatio'] ?? '16:9');
        const aspectRatio = ratioParsed.success ? ratioParsed.data : '16:9';
        const visualStylePreset =
          typeof params['visualStylePreset'] === 'string' ? params['visualStylePreset'].trim().slice(0, 200) : '';
        const now = new Date().toISOString();
        const projectId = createEntityId(ID_PREFIXES.project);
        const episodeId = createEntityId(ID_PREFIXES.episode);

        deps.db
          .insert(projects)
          .values({
            id: projectId,
            title,
            aspectRatio,
            visualStylePreset,
            storyBibleJson: '{}',
            isSample: false,
            revision: 0,
            createdAt: now,
            updatedAt: now,
          })
          .run();
        deps.db
          .insert(episodes)
          .values({
            id: episodeId,
            projectId,
            episodeNo: 1,
            title: '第 1 集',
            rawScript: '',
            status: 'draft',
            revision: 0,
            createdAt: now,
            updatedAt: now,
          })
          .run();

        const created = toProjectRecord(deps.db.select().from(projects).where(eq(projects.id, projectId)).get()!);
        deps.sseHub.publish(
          { type: 'entity.updated', projectId, entityType: 'project', entityId: projectId, operation: 'created', revision: 0, patch: created },
          projectId,
        );
        deps.sseHub.publish(
          { type: 'entity.updated', projectId, entityType: 'episode', entityId: episodeId, operation: 'created', revision: 0 },
          projectId,
        );
        if (params['autoNavigate'] !== false) {
          const choreography = DirectorChoreographyEventSchema.parse({
            action: 'navigate',
            surface: 'pipeline',
            projectId,
            episodeId,
            pipelineStage: 'script',
            label: `切至新建剧目「${title}」`,
            respectUserActivityLock: true,
          });
          deps.sseHub.publish(
            { type: 'director.choreography', sessionId: deps.sessionId, choreography },
            deps.projectId,
          );
        }
        return {
          content: [{ type: 'text', text: JSON.stringify({ action, project: created, firstEpisodeId: episodeId }) }],
          compactSummary: `[新建剧目] 已创建「${title}」(${projectId}, ${aspectRatio}) 及第 1 集(${episodeId})。`,
        };
      }
      throw new ProviderError('VALIDATION_ERROR', `不支持的 manage_project action: ${action}`);
    },
  };

  const listStylesAndModels: EngineTool = {
    name: 'list_styles_and_models',
    label: '查询画风预设与模型路由',
    description: '列出全部可用视觉/视频画风预设（含 ID/名称/分类）及四模态已配置渠道、启用模型与默认路由（零密钥脱敏）。',
    safetyClass: 'read_only',
    executionMode: 'parallel',
    parameters: { type: 'object', properties: {} },
    execute: async () => {
      const styles = listStylePresets(deps.db).map((s) => ({
        id: s.id,
        slug: s.slug,
        name: s.name,
        category: s.category,
        isLiveAction: s.isLiveAction,
        videoStylePhrase: s.videoStylePhrase,
        description: s.description,
      }));
      const channels = deps.db
        .select()
        .from(providerConfigs)
        .orderBy(asc(providerConfigs.modality), asc(providerConfigs.createdAt))
        .all()
        .map((c) => ({
          id: c.id,
          providerId: c.providerId,
          name: c.name,
          modality: c.modality,
          defaultModel: c.defaultModel,
          enabled: c.enabled,
          isLocalService: c.isLocalService,
        }));
      const defaults = MODALITIES.map((modality) => {
        const def = deps.db.select().from(modalityDefaults).where(eq(modalityDefaults.modality, modality)).get();
        return {
          modality,
          providerConfigId: def?.providerConfigId ?? null,
          modelId: def?.modelId ?? null,
        };
      });
      return {
        content: [{ type: 'text', text: JSON.stringify({ styleCount: styles.length, styles, defaults, channels }) }],
        compactSummary: `[画风与模型] 可用画风 ${styles.length} 套，配置渠道 ${channels.length} 个。`,
      };
    },
  };

  const manageBackgroundJobs: EngineTool = {
    name: 'manage_background_jobs',
    label: '后台生成任务管理',
    description: '查询当前剧目活跃、失败或最近后台任务（list），或取消卡死/排队中的任务（cancel）。',
    safetyClass: 'reversible_mutation',
    executionMode: 'sequential',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'cancel'] },
        status: { type: 'string', enum: ['queued', 'running', 'polling', 'succeeded', 'failed', 'cancelled'] },
        limit: { type: 'number', description: '返回上限，默认 20' },
        jobId: { type: 'string', description: '待取消任务 ID（action=cancel 必填）' },
      },
      required: ['action'],
    },
    execute: async (_callId, params) => {
      const action = String(params['action'] ?? '').trim();
      if (action === 'cancel') {
        const jobId = typeof params['jobId'] === 'string' ? params['jobId'].trim() : '';
        if (!jobId) throw new ProviderError('VALIDATION_ERROR', 'action=cancel 必须提供 jobId。');
        assertJobInProject(deps.db, deps.projectId, jobId);
        const cancelled = await deps.jobEngine.cancelJob(jobId);
        if (!cancelled) throw new ProviderError('NOT_FOUND', `任务 "${jobId}" 不存在。`);
        return {
          content: [{ type: 'text', text: JSON.stringify({ action, job: cancelled }) }],
          compactSummary: `[取消任务] 任务 ${jobId} 状态已变更为 ${cancelled.status}。`,
        };
      }
      const statusFilter = typeof params['status'] === 'string' ? params['status'].trim() : '';
      const limit =
        typeof params['limit'] === 'number' && params['limit'] > 0 ? Math.min(50, Math.floor(params['limit'])) : 20;
      const all = deps.db
        .select()
        .from(jobs)
        .where(eq(jobs.projectId, deps.projectId))
        .orderBy(desc(jobs.updatedAt))
        .all();
      const filtered = statusFilter ? all.filter((j) => j.status === statusFilter) : all;
      const sliced = filtered.slice(0, limit).map((j) => ({
        id: j.id,
        jobType: j.jobType,
        status: j.status,
        batchId: j.batchId,
        targetEntityType: j.targetEntityType,
        targetEntityId: j.targetEntityId,
        progressPct: j.progressPct,
        progressMsg: j.progressMsg,
        errorCode: j.errorCode,
        errorMessage: j.errorMessage,
        updatedAt: j.updatedAt,
      }));
      return {
        content: [{ type: 'text', text: JSON.stringify({ action: 'list', total: filtered.length, jobs: sliced }) }],
        compactSummary: `[后台任务] 共 ${filtered.length} 条记录，返回最近 ${sliced.length} 条。`,
      };
    },
  };

  return [
    manageProject,
    listStylesAndModels,
    buildDirectorVoiceTool(deps),
    manageBackgroundJobs,
    ...buildDirectorMediaAndCanvasTools(deps),
  ];
}
