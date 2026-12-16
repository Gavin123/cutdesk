<script setup lang="ts">
import type {
  AutoHealGrant, DirectorAttachmentRef, DirectorRichMediaItem, DirectorSessionDetail,
  DirectorSessionSummary, ProductionChecklistItem, Project,
} from '@cutdesk/shared';
import { BookMarked, Brain, Eye, EyeOff, GitFork, History, Maximize2, Minimize2, Plus, Sparkles, Trash2, X } from 'lucide-vue-next';
import { computed, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { apiRequest } from '../../api/http.js';
import { useDirectorBridgeStore } from '../../stores/director-bridge.store.js';
import { useDirectorStore } from '../../stores/director.store.js';
import { useHistoryStore } from '../../stores/history.store.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { useProvidersStore } from '../../stores/providers.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import { useTelemetryStore } from '../../stores/telemetry.store.js';
import { adoptDirectorMedia, uploadDirectorAttachment, writeSavedSessionIdForScope } from './director-api.js';
import { buildFocusEntityChoreography, readImageFileAsBase64, type FocusEntityPayload } from './director-panel-helpers.js';
import DirectorChecklistCard from './DirectorChecklistCard.vue';
import DirectorComposer from './DirectorComposer.vue';
import DirectorContextBar from './DirectorContextBar.vue';
import DirectorHistoryDrawer from './DirectorHistoryDrawer.vue';
import DirectorMemoryDrawer from './DirectorMemoryDrawer.vue';
import DirectorMessageFeed from './DirectorMessageFeed.vue';
import DirectorPromoteToProjectModal from './DirectorPromoteToProjectModal.vue';
import DirectorSkillsPopover from './DirectorSkillsPopover.vue';

const MAX_ATTACHMENTS = 4;
const MAX_ATTACHMENT_BYTES = 12 * 1024 * 1024;
const DEFAULT_ATTACHMENT_PROMPT = '请结合参考图帮我分析并给出创作建议';

const router = useRouter();
const system = useSystemStore();
const telemetry = useTelemetryStore();
const graph = useProjectGraphStore();
const history = useHistoryStore();
const providers = useProvidersStore();
const director = useDirectorStore();
const bridge = useDirectorBridgeStore();

const draftInput = ref('');
const draftAttachments = ref<DirectorAttachmentRef[]>([]);
const uploadingAttachment = ref(false);
const showMemoryDrawer = ref(false);
const showHistoryDrawer = ref(false);
const promoteModalOpen = ref(false);
const promoteProjects = ref<Project[]>([]);
const diffBusy = ref(false);

const activeProjectId = computed(() =>
  director.currentScope.scope === 'project' ? director.currentScope.projectId : null,
);
const inWorkshop = computed(() => telemetry.surface === 'writer' || telemetry.surface === 'viral');
const defaultTextModelLabel = computed(() => providers.defaultByModality.text?.modelId ?? '未配置文本模型');

const focusSummary = computed(() => {
  if (inWorkshop.value) return telemetry.pageContextSummary ?? '实时感知工坊草稿';
  if (telemetry.selectedShotIds.length > 0) {
    const first = graph.shotsById[telemetry.selectedShotIds[0]!];
    const head = first ? `镜头 #${first.shotNo}` : '已选镜头';
    return telemetry.selectedShotIds.length > 1 ? `${head} 等 ${telemetry.selectedShotIds.length} 镜` : head;
  }
  if (telemetry.selectedAssetIds.length > 0) {
    const first = graph.assetsById[telemetry.selectedAssetIds[0]!];
    const head = first ? first.name : '已选资产';
    return telemetry.selectedAssetIds.length > 1 ? `${head} 等 ${telemetry.selectedAssetIds.length} 项` : head;
  }
  if (activeProjectId.value && graph.project?.id === activeProjectId.value) return graph.project.title;
  return telemetry.pageContextSummary ?? '全局自由协同中';
});

const statusMeta = computed(() => {
  if (director.isRunning) return { dot: 'bg-[var(--cd-accent)] animate-pulse', label: '实时流式生成中' };
  if (director.status === 'awaiting_approval') return { dot: 'bg-[var(--cd-warn)] animate-pulse', label: '待您确认计划' };
  if (director.status === 'watching_batch') return { dot: 'bg-[var(--cd-accent)] animate-pulse', label: '监制批次中' };
  return { dot: 'bg-[var(--cd-ok)]', label: '实时感知就绪' };
});

const selectionLabels = computed(() => [
  ...telemetry.selectedShotIds.map((sid) => (graph.shotsById[sid] ? `镜头 #${graph.shotsById[sid]!.shotNo}` : '已选镜头')),
  ...telemetry.selectedAssetIds.map((aid) => graph.assetsById[aid]?.name ?? '已选资产'),
]);

// 作用域切换由 AppShell 中唯一权威协调器 useDirectorWorkspace 驱动；面板仅负责清理切域草稿附件与项目抽屉
watch(
  () => `${director.currentScope.scope}:${director.currentScope.projectId ?? ''}`,
  () => {
    draftAttachments.value = [];
    if (director.isGlobalScope) showMemoryDrawer.value = false;
  },
);

async function openPromoteModal(): Promise<void> {
  try {
    promoteProjects.value = await apiRequest<Project[]>('/api/v1/projects');
  } catch {
    promoteProjects.value = [];
  }
  promoteModalOpen.value = true;
}

function handleFocusEntity(payload: FocusEntityPayload): void {
  const evt = buildFocusEntityChoreography(payload, activeProjectId.value ?? undefined);
  bridge.executeChoreography(evt, { router, fallbackProjectId: activeProjectId.value });
}

function handleApplyQueuedOperation(): void {
  director.deferredChoreography = null;
  bridge.applyQueuedNow({ router, fallbackProjectId: activeProjectId.value });
}

async function runPanelAction(task: () => Promise<unknown>, fallbackMsg: string): Promise<void> {
  try { await task(); } catch (err) { system.pushToast(err instanceof Error ? err.message : fallbackMsg, 'error', 3000); }
}

function handleAddAttachment(refItem: DirectorAttachmentRef): boolean {
  if (director.isGlobalScope) {
    system.pushToast('全局对话暂不支持附加项目图片，进入剧目后可用', 'warn', 2400);
    return false;
  }
  const dup = draftAttachments.value.some((x) => (refItem.mediaFileId ? x.mediaFileId === refItem.mediaFileId : x.url === refItem.url));
  if (dup) { system.pushToast(`「${refItem.label}」已在参考垫图中`, 'info', 1800); return false; }
  if (draftAttachments.value.length >= MAX_ATTACHMENTS) { system.pushToast(`最多支持挂载 ${MAX_ATTACHMENTS} 张参考垫图`, 'warn', 2200); return false; }
  draftAttachments.value = [...draftAttachments.value, refItem];
  return true;
}

function handleRemoveAttachment(id: string): void {
  draftAttachments.value = draftAttachments.value.filter((item) => item.id !== id);
}

async function handleUploadFiles(files: File[], source: 'upload' | 'paste' = 'upload'): Promise<void> {
  const pid = activeProjectId.value;
  if (!pid) { system.pushToast('全局对话暂不支持附加项目图片，进入剧目后可用', 'warn', 2400); return; }
  const remaining = MAX_ATTACHMENTS - draftAttachments.value.length;
  if (remaining <= 0) { system.pushToast(`最多支持挂载 ${MAX_ATTACHMENTS} 张参考垫图，请先移除已有图片`, 'warn', 2400); return; }
  const queue = files.slice(0, remaining);
  uploadingAttachment.value = true;
  try {
    const session = director.activeSession?.projectId === pid ? director.activeSession : await director.createSession({ scope: 'project', projectId: pid });
    for (const file of queue) {
      if (!file.type.startsWith('image/')) { system.pushToast(`「${file.name || '文件'}」不是受支持的图片格式`, 'warn', 2200); continue; }
      if (file.size === 0 || file.size > MAX_ATTACHMENT_BYTES) { system.pushToast(`「${file.name || '图片'}」大小须在 12MB 以内`, 'warn', 2400); continue; }
      const uploaded = await uploadDirectorAttachment(session.id, {
        projectId: pid, dataBase64: await readImageFileAsBase64(file), mimeType: file.type,
        fileName: file.name || '粘贴参考图.png', label: file.name || '参考垫图', source,
      });
      handleAddAttachment(uploaded);
    }
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '上传参考垫图失败', 'error', 3000);
  } finally { uploadingAttachment.value = false; }
}

function handleUseAsRef(item: DirectorRichMediaItem): void {
  const added = handleAddAttachment({
    id: item.mediaFileId ? `att_${item.mediaFileId}` : `att_${item.id}`,
    mediaFileId: item.mediaFileId ?? null,
    url: item.url,
    thumbUrl: item.thumbUrl ?? item.url,
    label: item.label || '聊天生成图',
    source: 'chat',
  });
  if (added) system.pushToast('已设为参考垫图，可直接描述修改要求', 'success', 2200);
}

async function handleAdoptMedia(payload: { item: DirectorRichMediaItem; target: 'canvas' | 'asset_portrait' | 'shot_first_frame' }): Promise<void> {
  const pid = activeProjectId.value;
  if (!pid) { system.pushToast('请先进入对应剧目后再采纳素材', 'warn', 2400); return; }
  if (!payload.item.mediaFileId) { system.pushToast('该媒体缺少本地文件记录，暂不支持反哺到工作台', 'warn', 2400); return; }
  const assetId = payload.target === 'asset_portrait' ? telemetry.selectedAssetIds[0] : undefined;
  if (payload.target === 'asset_portrait' && !assetId) { system.pushToast('请先在资产区点选目标角色、场景或道具', 'warn', 2600); return; }
  const shotId = payload.target === 'shot_first_frame' ? telemetry.selectedShotIds[0] : undefined;
  if (payload.target === 'shot_first_frame' && !shotId) { system.pushToast('请先在分镜区点选目标镜头', 'warn', 2600); return; }
  await runPanelAction(async () => {
    await adoptDirectorMedia({
      projectId: pid, mediaFileId: payload.item.mediaFileId!, target: payload.target,
      assetId, shotId, label: payload.item.label, prompt: payload.item.prompt,
    });
    await graph.refreshCurrent();
    await history.loadHistory(pid);
    const msg = payload.target === 'canvas' ? '已投放到无限画布自由节点，切至无限画布即可查看'
      : payload.target === 'asset_portrait' ? '已更新为当前选中资产的主定妆图' : '已设为当前选中镜头的首帧';
    system.pushToast(msg, 'success', 2600);
  }, '采纳媒体到工作台失败');
}

async function handleQuickPrompt(text: string): Promise<void> {
  const trimmed = text.trim();
  if (!trimmed) return;
  await runPanelAction(() => director.sendMessage(trimmed), '发送给总导演失败');
}

function handleRunChecklistItem(item: ProductionChecklistItem): void {
  const refPart = item.entityId ? `（关联实体 ${item.entityId}）` : '';
  void handleQuickPrompt(`请优先推进制片任务清单中的待办 [${item.id}]「${item.title}」${refPart}，完成后同步更新任务板状态。`);
}

async function handleSend(): Promise<void> {
  const trimmed = draftInput.value.trim();
  const attachments = director.isGlobalScope ? [] : [...draftAttachments.value];
  if (!trimmed && attachments.length === 0) return;
  const savedInput = draftInput.value;
  draftInput.value = '';
  draftAttachments.value = [];
  try {
    await director.sendMessage(trimmed || DEFAULT_ATTACHMENT_PROMPT, attachments.length > 0 ? attachments : undefined);
  } catch (err) {
    // 若发送因作用域切换中止，保留用户输入避免丢失
    draftInput.value = savedInput;
    draftAttachments.value = attachments;
    system.pushToast(err instanceof Error ? err.message : '发送给总导演失败', 'error', 3000);
  }
}

function handleSelectSkill(skillId: string): void {
  const skill = director.skills.find((item) => item.id === skillId);
  const phrase = skill ? `请运用「${skill.name}」协助我：` : '请运用专项技能协助我：';
  draftInput.value = draftInput.value ? `${draftInput.value} ${phrase}` : phrase;
}

function toggleHistoryDrawer(): void { showHistoryDrawer.value = !showHistoryDrawer.value; showMemoryDrawer.value = false; }
function toggleMemoryDrawer(): void { showMemoryDrawer.value = !showMemoryDrawer.value; showHistoryDrawer.value = false; }
function toggleFollowDirector(): void { telemetry.followDirectorEnabled = !telemetry.followDirectorEnabled; }
function handleSessionSelect(event: Event): void { void runPanelAction(() => director.selectSession((event.target as HTMLSelectElement).value), '切换会话失败'); }

async function handleCreateNewSession(): Promise<void> {
  await runPanelAction(() => director.createSession(director.currentScope), '新建会话失败');
}

async function handleForkSession(): Promise<void> {
  const session = director.activeSession;
  if (!session) return;
  await runPanelAction(async () => {
    const forked = await apiRequest<DirectorSessionDetail>(`/api/v1/director/sessions/${encodeURIComponent(session.id)}/fork`, {
      method: 'POST',
      body: { fromTurnIndex: Math.max(0, session.transcript.turns.length - 1), title: `${session.title} · 分支` },
    });
    await director.refreshSessionLists(director.currentScope);
    await director.selectSession(forked.id);
    system.pushToast('已分叉出新会话', 'success', 2000);
  }, '分叉会话失败');
}

async function handleClearSession(): Promise<void> {
  await runPanelAction(async () => {
    if (director.activeSession) await director.deleteSession(director.activeSession.id);
    await director.createSession(director.currentScope);
    draftAttachments.value = [];
    system.pushToast('已开启全新清空会话', 'info', 1800);
  }, '清空会话失败');
}

async function handleCrossScopeSelect(item: DirectorSessionSummary): Promise<void> {
  if (item.scope === 'global') {
    writeSavedSessionIdForScope({ scope: 'global', projectId: null }, item.id);
    await router.push('/');
  } else {
    writeSavedSessionIdForScope({ scope: 'project', projectId: item.projectId }, item.id);
    await router.push(`/studio/${encodeURIComponent(item.projectId)}`);
  }
}

async function handleApprove(payload: { selectedItemIds: string[]; allowAutoHealOnce: Partial<AutoHealGrant> }): Promise<void> {
  await runPanelAction(async () => { await director.resolveApproval({ approved: true, ...payload }); system.pushToast('已批准计划并派发后台批次任务', 'success', 2200); }, '审批执行失败');
}
async function handleReject(): Promise<void> {
  await runPanelAction(async () => { await director.resolveApproval({ approved: false }); system.pushToast('已取消本次批量执行计划', 'info', 2000); }, '驳回计划失败');
}

async function runDiffAction(task: () => Promise<void>, okMsg: string, kind: 'success' | 'info', errMsg: string): Promise<void> {
  diffBusy.value = true;
  try { await task(); system.pushToast(okMsg, kind, 2200); } catch (err) { system.pushToast(err instanceof Error ? err.message : errMsg, 'error', 3000); } finally { diffBusy.value = false; }
}
async function handleAcceptDiff(diffId: string): Promise<void> {
  await runDiffAction(async () => { await director.acceptDiff(diffId); await graph.refreshCurrent(); if (activeProjectId.value) await history.loadHistory(activeProjectId.value); }, '已采纳导演修改（支持 ⌘Z 单步撤销）', 'success', '采纳建议失败');
}
async function handleRejectDiff(diffId: string): Promise<void> {
  await runDiffAction(() => director.rejectDiff(diffId), '已保留您的当前手稿', 'info', '驳回建议失败');
}
</script>

<template>
  <div class="relative flex h-full min-h-0 flex-1 flex-col bg-[var(--cd-bg-surface)] text-[var(--cd-text-primary)]">
    <!-- 渐变顶栏 -->
    <div class="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--cd-border)] bg-gradient-to-r from-[var(--cd-accent-muted)] via-[var(--cd-bg-surface)] to-[var(--cd-bg-surface)] px-3.5 py-2.5 shadow-[var(--cd-inset-highlight)]">
      <div class="flex min-w-0 items-center gap-2">
        <div class="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-white" style="background: var(--cd-accent-gradient); box-shadow: var(--cd-accent-glow)">
          <Sparkles class="h-4 w-4" />
        </div>
        <div class="min-w-0">
          <div class="truncate text-[14.5px] font-semibold tracking-tight">AI 制片总导演</div>
          <div class="truncate text-[11.5px] text-[var(--cd-text-secondary)]">
            {{ director.isGlobalScope ? '全态感知 · 独立工坊自由协作 · 严格隔离项目数据' : '全态感知 · 多模态垫图 · 计费先确认' }}
          </div>
        </div>
      </div>

      <div class="flex shrink-0 items-center gap-0.5">
        <button type="button" class="rounded-lg p-1.5 transition" :class="director.showProcessDetails ? 'bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]' : 'text-[var(--cd-text-secondary)] hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]'" :title="director.showProcessDetails ? '显示深度思考与工具轨迹（当前：显示）' : '显示深度思考与工具轨迹（当前：隐藏）'" @click="director.toggleProcessDetails()">
          <Brain class="h-4 w-4" />
        </button>
        <button type="button" class="flex items-center gap-1 rounded-lg px-2 py-1 text-[12px] font-medium transition" :class="showHistoryDrawer ? 'bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]' : 'text-[var(--cd-text-secondary)] hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]'" title="查看历史对话记录" @click="toggleHistoryDrawer">
          <History class="h-3.5 w-3.5" /><span class="cd-tabular rounded-full bg-[var(--cd-bg-elevated)] px-1.5 py-0.2 text-[11px]">{{ director.allSessions.length }}</span>
        </button>
        <button v-if="!director.isGlobalScope" type="button" class="rounded-lg p-1.5 transition hover:bg-[var(--cd-bg-hover)]" :class="showMemoryDrawer ? 'bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]' : 'text-[var(--cd-text-secondary)]'" title="项目记忆与长期指令" @click="toggleMemoryDrawer">
          <BookMarked class="h-4 w-4" />
        </button>
        <button type="button" class="rounded-lg p-1.5 text-[var(--cd-text-secondary)] hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]" :title="system.directorMode === 'docked' ? '切换悬浮窗' : '停靠右侧'" @click="system.toggleDirectorMode()">
          <Maximize2 v-if="system.directorMode === 'docked'" class="h-4 w-4" /><Minimize2 v-else class="h-4 w-4" />
        </button>
        <button type="button" class="rounded-lg p-1.5 text-[var(--cd-text-secondary)] hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)] disabled:opacity-35" :disabled="!director.activeSession" title="分叉会话" @click="handleForkSession">
          <GitFork class="h-4 w-4" />
        </button>
        <button type="button" class="rounded-lg p-1.5 text-[var(--cd-text-secondary)] hover:bg-[var(--cd-danger-bg)] hover:text-[var(--cd-danger)]" title="清空并新建会话" @click="handleClearSession">
          <Trash2 class="h-4 w-4" />
        </button>
        <button type="button" class="rounded-lg p-1.5 text-[var(--cd-text-secondary)] hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]" title="关闭 (⇧⌘D)" @click="system.toggleDirector()">
          <X class="h-4 w-4" />
        </button>
      </div>
    </div>

    <!-- 顶栏工具组：当前作用域会话切换 + 技能库 + 新会话 + 聚焦跟随 -->
    <div class="flex shrink-0 items-center gap-1.5 border-b border-[var(--cd-border)] px-3.5 py-2">
      <select v-if="director.sessions.length > 0" :value="director.activeSession?.id ?? ''" class="cd-select !h-8 min-w-0 flex-1 !text-[12.5px]" @change="handleSessionSelect">
        <option v-for="s in director.sessions" :key="s.id" :value="s.id">
          {{ s.title }}（{{ s.turnCount }} 轮）
        </option>
      </select>
      <div v-else class="flex-1 truncate text-[12.5px] text-[var(--cd-text-muted)]">
        {{ director.isGlobalScope ? '新全局会话就绪，随时开始对话' : '新剧目会话就绪' }}
      </div>
      <div class="cd-topbar-skills shrink-0">
        <DirectorSkillsPopover :skills="director.skills" :project-id="activeProjectId" @select="handleSelectSkill" />
      </div>
      <button type="button" class="cd-btn cd-btn-sm !h-8 shrink-0 !px-2" title="在当前作用域新建会话" @click="handleCreateNewSession">
        <Plus class="h-3.5 w-3.5" /><span>新会话</span>
      </button>
      <button type="button" class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--cd-border)] hover:bg-[var(--cd-bg-hover)]" :class="telemetry.followDirectorEnabled ? 'text-[var(--cd-ok)]' : 'text-[var(--cd-text-muted)]'" :title="telemetry.followDirectorEnabled ? '已开启画面自动聚焦跟随' : '已暂停自动聚焦跟随'" @click="toggleFollowDirector">
        <Eye v-if="telemetry.followDirectorEnabled" class="h-4 w-4" /><EyeOff v-else class="h-4 w-4" />
      </button>
    </div>

    <!-- 透明双徽标 + 可展开「导演现在能看到什么」状态条 -->
    <DirectorContextBar
      :scope="director.currentScope"
      :focus-summary="focusSummary"
      :status-meta="statusMeta"
      @apply-queued="handleApplyQueuedOperation"
      @promote="openPromoteModal"
    />

    <DirectorMemoryDrawer v-if="showMemoryDrawer && activeProjectId" :project-id="activeProjectId" @close="showMemoryDrawer = false" />
    <DirectorChecklistCard v-if="activeProjectId" :project-id="activeProjectId" @focus-entity="handleFocusEntity" @run-item="handleRunChecklistItem" />

    <DirectorMessageFeed
      :diff-busy="diffBusy" @prefill="draftInput = $event" @retry="handleQuickPrompt" @send-prompt="handleQuickPrompt"
      @use-as-ref="handleUseAsRef" @adopt-media="handleAdoptMedia" @approve="handleApprove" @reject="handleReject"
      @accept-diff="handleAcceptDiff" @reject-diff="handleRejectDiff" @focus-entity="handleFocusEntity"
    />

    <DirectorComposer
      v-model="draftInput" :is-running="director.isRunning" :sending="director.sending" :text-model-label="defaultTextModelLabel"
      :selection-labels="selectionLabels" :attachments="draftAttachments" :uploading-attachment="uploadingAttachment"
      :allow-attachments="!director.isGlobalScope"
      @submit="handleSend" @abort="runPanelAction(async () => { await director.abortCurrent(); system.pushToast('已停止生成', 'info', 1800); }, '中止任务失败')"
      @upload-files="handleUploadFiles" @pick-attachment="handleAddAttachment" @remove-attachment="handleRemoveAttachment"
    />

    <Transition name="cd-drawer">
      <DirectorHistoryDrawer
        v-if="showHistoryDrawer"
        :current-scope="director.currentScope"
        @close="showHistoryDrawer = false"
        @create-new="handleCreateNewSession"
        @request-cross-scope-select="handleCrossScopeSelect"
      />
    </Transition>

    <DirectorPromoteToProjectModal
      v-if="inWorkshop"
      v-model:open="promoteModalOpen"
      :surface="telemetry.surface === 'viral' ? 'viral' : 'writer'"
      :projects="promoteProjects"
    />
  </div>
</template>

<style scoped>
.cd-topbar-skills :deep(.cd-glass-popover) { top: 100%; right: 0; bottom: auto; margin-top: 0.5rem; margin-bottom: 0; }
</style>
