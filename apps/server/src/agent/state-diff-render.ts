import {
  GLOBAL_MODAL_LABELS,
  type ClientUiBeacon,
  type ContinuityIssue,
  type EntityChip,
  type GlobalModalId,
  type ModalityRouteHealth,
  type VoiceBinding,
} from '@cutdesk/shared';
import { and, eq, inArray } from 'drizzle-orm';
import type { CutDeskDb } from '../db/client.js';
import { canvasNodes } from '../db/schema/agent.js';
import { assets, episodes, shots, takes } from '../db/schema/production.js';
import type { projects } from '../db/schema/foundation.js';
import { isTakeInProject } from './scope-guard.js';

/** 构造前端当前框选实体胶囊芯片（严格按 projectId 过滤防跨项目泄露；全局模式不查项目实体） */
export function buildSelectionChips(
  db: CutDeskDb,
  beacon: ClientUiBeacon | null,
  projectId: string | null = null,
): EntityChip[] {
  if (!beacon || !projectId) return [];
  const chips: EntityChip[] = [];

  if (beacon.selection.shotIds.length > 0) {
    const rows = db
      .select({ shot: shots })
      .from(shots)
      .innerJoin(episodes, eq(shots.episodeId, episodes.id))
      .where(and(inArray(shots.id, beacon.selection.shotIds.slice(0, 12)), eq(episodes.projectId, projectId)))
      .all();
    for (const { shot: s } of rows) {
      chips.push({
        entityType: 'shot',
        entityId: s.id,
        label: `镜头#${s.shotNo}`,
        subtitle: `${s.durationSec}s · ${s.shotSize}`,
      });
    }
  }

  if (beacon.selection.assetIds.length > 0) {
    const rows = db
      .select()
      .from(assets)
      .where(and(inArray(assets.id, beacon.selection.assetIds.slice(0, 8)), eq(assets.projectId, projectId)))
      .all();
    for (const a of rows) {
      chips.push({
        entityType: 'asset',
        entityId: a.id,
        label: a.name,
        subtitle: a.assetType,
      });
    }
  }

  if (beacon.selection.canvasNodeIds.length > 0) {
    const targetIds = beacon.selection.canvasNodeIds.slice(0, 8);
    const rows = db
      .select()
      .from(canvasNodes)
      .where(and(inArray(canvasNodes.id, targetIds), eq(canvasNodes.projectId, projectId)))
      .all();
    const rowMap = new Map(rows.map((r) => [r.id, r]));
    for (const nodeId of targetIds) {
      const node = rowMap.get(nodeId);
      if (!node) continue;
      chips.push({
        entityType: 'canvas_node',
        entityId: nodeId,
        label: `画布节点(${node.nodeKind === 'freeform' ? '自由' : (node.refEntityType ?? '投影')})`,
        subtitle: node.refEntityId ?? undefined,
      });
    }
  }

  if (beacon.selection.activeTakeId) {
    const take = db
      .select()
      .from(takes)
      .where(inArray(takes.id, [beacon.selection.activeTakeId]))
      .get();
    if (take && isTakeInProject(db, projectId, take)) {
      chips.push({
        entityType: 'take',
        entityId: beacon.selection.activeTakeId,
        label: `版本v${take.versionNo}(${take.modality})`,
        subtitle: take.ownerId,
      });
    }
  }

  return chips;
}

/** 拼接工作台视图路径（仅 pipeline 视图拼接 pipelineStage，避免 settings/script/... 误导） */
export function formatWorkspaceViewPath(
  surface: ClientUiBeacon['surface'],
  pipelineStage: ClientUiBeacon['activeIds']['pipelineStage'],
  activeTab: string | null,
): string {
  return [
    surface,
    surface === 'pipeline' ? (pipelineStage ?? undefined) : undefined,
    activeTab ? `tab:${activeTab}` : undefined,
  ]
    .filter(Boolean)
    .join('/');
}

/** 渲染包含剧集列表与资产名录的紧凑全态感知 <workspace_baseline> XML */
export function renderWorkspaceBaselineXml(params: {
  seq: number;
  projectId: string;
  project: typeof projects.$inferSelect | undefined;
  surface: ClientUiBeacon['surface'];
  pipelineStage: ClientUiBeacon['activeIds']['pipelineStage'];
  activeTab: string | null;
  activeModal: GlobalModalId | null;
  formSummary: string | null;
  pageContextSummary: string | null;
  activeEpisodeId: string | null;
  epRows: ReadonlyArray<typeof episodes.$inferSelect>;
  projAssets: ReadonlyArray<typeof assets.$inferSelect>;
  shotStatsSummary: string;
  checklistPendingCount: number;
  checklistOpenPreview?: readonly string[];
  activeBatchIds: readonly string[];
  modalityRoutes: readonly ModalityRouteHealth[];
  videoCapsSummary: string;
  selectionChips: readonly EntityChip[];
  dirtyEntityIds: readonly string[];
  continuityIssues: readonly ContinuityIssue[];
  recentErr: ClientUiBeacon['recentClientError'];
}): string {
  const { project } = params;
  const viewPath = formatWorkspaceViewPath(params.surface, params.pipelineStage, params.activeTab);

  const lines: string[] = [
    `<workspace_baseline seq="${params.seq}">`,
    `- 剧目：${project ? `${project.title} (${project.id}, ${project.aspectRatio}, 风格:${project.visualStylePreset || '默认'})` : params.projectId}；当前视图：${viewPath}；活跃剧集：${params.activeEpisodeId ?? '无'}`,
    `- 完片进度：${params.shotStatsSummary}；待办任务板未完项：${params.checklistPendingCount}；活跃批次：${params.activeBatchIds.length > 0 ? params.activeBatchIds.join(',') : '无'}`,
    ...(params.checklistOpenPreview && params.checklistOpenPreview.length > 0
      ? [`- 待办明细：${params.checklistOpenPreview.join(' | ')}`]
      : []),
    `- 2x2 路由：${params.modalityRoutes.map((r) => `${r.modality}=${r.modelId ?? '未配'}(${r.healthy ? '就绪' : '停用/缺失'},排队${r.queuedJobs})`).join(' | ')}`,
    `- 视频能力契约：${params.videoCapsSummary}`,
  ];

  if (params.activeModal) {
    lines.push(`- 当前打开弹窗：${params.activeModal}（${GLOBAL_MODAL_LABELS[params.activeModal]}）`);
  }
  if (params.pageContextSummary) {
    lines.push(`- 当前页面状态：${params.pageContextSummary}`);
  }
  if (params.formSummary) {
    lines.push(`- 当前界面表单上下文：${params.formSummary}`);
  }

  if (params.surface === 'writer' || params.surface === 'viral') {
    lines.push('- 工作面优先级：当前位于独立工坊，以上工坊草稿/报告为第一真相；下方已入库剧集列表仅作背景参考。');
  }

  if (params.epRows.length > 0) {
    const epSummary = params.epRows
      .slice(0, 8)
      .map((e) => {
        const mark = e.id === params.activeEpisodeId ? '*' : '';
        return `${mark}E${e.episodeNo}「${e.title}」(${e.id},${e.rawScript.length}字)`;
      })
      .join(' | ');
    lines.push(`<episodes total="${params.epRows.length}">${epSummary}</episodes>`);
  }

  if (params.projAssets.length > 0) {
    const rosterItems = params.projAssets.slice(0, 16).map((a) => {
      const imgFlag = a.identityPortraitMediaId ? '有图' : '缺图';
      if (a.assetType === 'character') {
        let voiceFlag = '缺音色';
        if (a.voiceBindingJson) {
          try {
            const vb = JSON.parse(a.voiceBindingJson) as VoiceBinding;
            voiceFlag = vb.voiceId ? `有音色:${vb.voiceName || vb.voiceId}` : '缺音色';
          } catch {
            voiceFlag = '缺音色';
          }
        }
        return `${a.semanticTag}(${a.id})[${imgFlag},${voiceFlag}]`;
      }
      return `${a.semanticTag}(${a.id})[${imgFlag}]`;
    });
    lines.push(`<asset_roster total="${params.projAssets.length}">${rosterItems.join(' | ')}</asset_roster>`);
  }

  if (params.selectionChips.length > 0) {
    lines.push(
      `- 当前框选：${params.selectionChips.map((c) => `${c.label}[${c.entityId}]`).join('、')}`,
    );
  }
  if (params.dirtyEntityIds.length > 0) {
    lines.push(
      `- 未保存手稿锁（严禁覆盖，修改将自动转建议卡）：${params.dirtyEntityIds.join(', ')}`,
    );
  }
  if (params.continuityIssues.length > 0) {
    lines.push(
      `- 一致性病灶(${params.continuityIssues.length})：${params.continuityIssues
        .slice(0, 6)
        .map((i) => `[${i.severity}]${i.code}(${i.entityId}):${i.message.slice(0, 48)}`)
        .join('；')}`,
    );
  }
  if (params.recentErr) {
    lines.push(`- 前端近期报错：${params.recentErr.code ?? 'ERR'} ${params.recentErr.message.slice(0, 120)}`);
  }
  lines.push('</workspace_baseline>');
  return lines.join('\n');
}

/** 渲染全局作用域全态感知基线（严禁包含任何具体项目的剧集、资产、记忆或任务板数据） */
export function renderGlobalWorkspaceBaselineXml(params: {
  seq: number;
  surface: ClientUiBeacon['surface'];
  activeTab: string | null;
  activeModal: GlobalModalId | null;
  formSummary: string | null;
  pageContextSummary: string | null;
  windowOnline: boolean;
  modalityRoutes: readonly ModalityRouteHealth[];
  videoCapsSummary: string;
  recentErr: ClientUiBeacon['recentClientError'];
}): string {
  const viewPath = formatWorkspaceViewPath(params.surface, null, params.activeTab);
  const lines: string[] = [
    `<workspace_baseline scope="global" seq="${params.seq}">`,
    `- 作用域：全局总导演（未绑定具体剧目）；当前视图：${viewPath}；窗口连接态：${params.windowOnline ? '在线' : '离线/未同步'}`,
    `- 2x2 路由：${params.modalityRoutes.map((r) => `${r.modality}=${r.modelId ?? '未配'}(${r.healthy ? '就绪' : '停用/缺失'})`).join(' | ')}`,
    `- 视频能力契约：${params.videoCapsSummary}`,
  ];
  if (params.activeModal) {
    lines.push(`- 当前打开弹窗：${params.activeModal}（${GLOBAL_MODAL_LABELS[params.activeModal]}）`);
  }
  if (params.pageContextSummary) {
    lines.push(`- 当前页面状态：${params.pageContextSummary}`);
  }
  if (params.formSummary) {
    lines.push(`- 当前界面表单上下文：${params.formSummary}`);
  }
  if (params.recentErr) {
    lines.push(`- 前端近期报错：${params.recentErr.code ?? 'ERR'} ${params.recentErr.message.slice(0, 120)}`);
  }
  lines.push('</workspace_baseline>');
  return lines.join('\n');
}
