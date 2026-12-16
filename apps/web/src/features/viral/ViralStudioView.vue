<script setup lang="ts">
import type { Project, ViralFormulaReport } from '@cutdesk/shared';
import { Clapperboard, Film, Flame, Link2, Loader2, Scissors, Sparkles, Upload } from 'lucide-vue-next';
import { computed, onUnmounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { apiRequest, getApiAccessToken, withMediaAuthToken } from '../../api/http.js';
import WorkshopProjectSelect from '../../components/shared/WorkshopProjectSelect.vue';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useWorkshopContext } from '../../composables/useWorkshopContext.js';
import { useWorkshopSnapshotSync } from '../../composables/useWorkshopSnapshotSync.js';
import { useDirectorBridgeStore } from '../../stores/director-bridge.store.js';
import { useHistoryStore } from '../../stores/history.store.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import { useTelemetryStore } from '../../stores/telemetry.store.js';
import { useWorkshopDraftStore } from '../../stores/workshop-draft.store.js';
import DirectorPromoteToProjectModal from '../director/DirectorPromoteToProjectModal.vue';
import { viralSummary } from '../director/workshop-summary.js';
import ViralApplyRecipeModal from './ViralApplyRecipeModal.vue';
import ViralCinemaMonitor from './ViralCinemaMonitor.vue';
import { readProjectViralRecipes, resolveViralPreviewMediaId, writeProjectViralRecipes } from './viral-recipe-storage.js';
import ViralRecipeSidebar, { type SavedViralRecipe } from './ViralRecipeSidebar.vue';
import ViralReportStage from './ViralReportStage.vue';

const router = useRouter();
const graph = useProjectGraphStore();
const history = useHistoryStore();
const system = useSystemStore();
const telemetry = useTelemetryStore();
const bridge = useDirectorBridgeStore();
const draftStore = useWorkshopDraftStore();

const busy = ref(false);
const importingUrl = ref(false);
const stageDragOver = ref(false);
const applyModalOpen = ref(false);
const promoteModalOpen = ref(false);
const applyDraft = ref<{ title: string; theme: string } | null>(null);
const uploadedMediaId = ref<string | null>(null);
const importedSourceUrl = ref<string | null>(null);
const sourceLabel = ref('');
const videoUrlInput = ref('');
const threshold = ref(0.32);
const userEditedSource = ref(false);
const savedRecipes = ref<SavedViralRecipe[]>([]);
const activeRecipeId = ref<string | null>(null);
const activeSegmentIndex = ref<number | null>(null);
const localPreviewUrl = ref<string | null>(null);
const pendingLocalFile = ref<File | null>(null);
const pendingImportUrl = ref<string | null>(null);
const previewMonitorRef = ref<InstanceType<typeof ViralCinemaMonitor> | null>(null);
const reportStageRef = ref<InstanceType<typeof ViralReportStage> | null>(null);
let hydratingDraft = false;

const activeRecipe = computed(() => savedRecipes.value.find((r) => r.id === activeRecipeId.value) ?? null);
const activeReport = computed(() => activeRecipe.value?.report ?? null);
const previewSource = computed(() => resolveViralPreviewMediaId({ activeRecipe: activeRecipe.value, uploadedMediaId: uploadedMediaId.value }));
const previewVideoUrl = computed(() => {
  if (previewSource.value.mediaFileId) return withMediaAuthToken(`/api/v1/media/${previewSource.value.mediaFileId}/original`);
  return !activeRecipe.value ? localPreviewUrl.value : null;
});
const previewSourceBadge = computed(() => {
  if (activeRecipe.value?.sourceUrl) return 'URL 原片';
  if (activeRecipe.value) return '历史配方原片';
  if (importedSourceUrl.value) return 'URL 已入库';
  if (uploadedMediaId.value) return '本地原片已入库';
  if (localPreviewUrl.value) return '本地即时预览';
  return undefined;
});
const evidenceMeta = computed(() => {
  const m = activeReport.value?.meta as { evidenceLevel?: string; sampledFrameCount?: number; visualEvidenceUsed?: boolean } | undefined;
  return {
    visualUsed: Boolean(m?.visualEvidenceUsed || m?.evidenceLevel === 'ffmpeg_frames_and_cuts'),
    frameCount: typeof m?.sampledFrameCount === 'number' ? m.sampledFrameCount : 0,
  };
});

function setLocalPreviewFromFile(file: File | null): void {
  if (localPreviewUrl.value) { URL.revokeObjectURL(localPreviewUrl.value); localPreviewUrl.value = null; }
  if (file) localPreviewUrl.value = URL.createObjectURL(file);
}

function loadStoredRecipes(pid: string | null): void {
  if (!pid) { savedRecipes.value = []; activeRecipeId.value = null; return; }
  try { savedRecipes.value = readProjectViralRecipes(pid); activeRecipeId.value = savedRecipes.value[0]?.id ?? null; }
  catch (err) { system.pushToast(err instanceof Error ? err.message : '读取配方记录失败', 'warn', 2200); savedRecipes.value = []; }
}

function persistRecipes(pid: string): void {
  try { writeProjectViralRecipes(pid, savedRecipes.value); }
  catch (err) { system.pushToast(err instanceof Error ? err.message : '保存本地配方缓存失败', 'warn', 2200); }
}

const { projects, currentProjectId, invalidProjectError, bindCreatedProject, refreshProjects } = useWorkshopContext('viral', () => viralSummary({
  source: sourceLabel.value, threshold: threshold.value, uploaded: Boolean(uploadedMediaId.value),
  busy: busy.value || importingUrl.value, applying: applyModalOpen.value, draft: applyModalOpen.value ? applyDraft.value : null,
  report: activeReport.value, segmentIndex: activeSegmentIndex.value,
}));

const hasUnsavedDraft = computed(() => draftStore.hasUnsavedViralDraft(currentProjectId.value));

useWorkshopSnapshotSync(() => ({
  viral: {
    inputSourceLabel: sourceLabel.value,
    inputUploadedMediaFileId: uploadedMediaId.value,
    activeRecipeId: activeRecipeId.value,
    reportId: activeRecipe.value?.id ?? null,
    reportVersion: 1,
    reportMediaFileId: activeRecipe.value?.mediaFileId ?? null,
    report: activeReport.value,
    selectedSegmentIndex: activeSegmentIndex.value,
    playerPositionMs: reportStageRef.value?.getCurrentTimeMs() ?? previewMonitorRef.value?.getCurrentTimeMs() ?? null,
  },
}));

watch(
  () => [sourceLabel.value, uploadedMediaId.value, activeRecipeId.value, activeRecipe.value?.mediaFileId ?? null, activeSegmentIndex.value, applyModalOpen.value] as const,
  ([src, upId, recId, repMedId, segIdx, modalOpen]) => {
    telemetry.setWorkspaceFocus({
      kind: 'viral', inputSourceLabel: src.slice(0, 120), inputUploadedMediaFileId: upId,
      reportId: recId, reportMediaFileId: repMedId, selectedSegmentIndex: segIdx, applyModalOpen: modalOpen,
    });
  },
  { immediate: true },
);

function loadDraftForScope(pid: string | null): void {
  hydratingDraft = true;
  const d = draftStore.ensureViralDraft(pid);
  sourceLabel.value = d.sourceLabel; videoUrlInput.value = d.videoUrl ?? ''; threshold.value = d.threshold;
  uploadedMediaId.value = pid ? d.uploadedMediaId : null; userEditedSource.value = d.userEditedSource;
  loadStoredRecipes(pid);
  if (pid && d.activeRecipeId && savedRecipes.value.some((r) => r.id === d.activeRecipeId)) activeRecipeId.value = d.activeRecipeId;
  hydratingDraft = false;
}

watch(currentProjectId, (pid) => {
  loadDraftForScope(pid);
  if (pid && pendingLocalFile.value) { const f = pendingLocalFile.value; pendingLocalFile.value = null; void uploadVideoFile(f, pid); }
  else if (pid && pendingImportUrl.value) { const u = pendingImportUrl.value; pendingImportUrl.value = null; void importVideoByUrl(u, pid); }
}, { immediate: true });

watch([sourceLabel, videoUrlInput, threshold, uploadedMediaId, activeRecipeId, userEditedSource], () => {
  if (hydratingDraft) return;
  draftStore.updateViralDraft(currentProjectId.value, {
    sourceLabel: sourceLabel.value, videoUrl: videoUrlInput.value, threshold: threshold.value,
    uploadedMediaId: uploadedMediaId.value, activeRecipeId: activeRecipeId.value, userEditedSource: userEditedSource.value,
  });
});
watch(activeRecipeId, () => { activeSegmentIndex.value = null; });

async function uploadVideoFile(file: File, explicitPid?: string): Promise<void> {
  if (!file.type.startsWith('video/') && !/\.(mp4|mov|webm|m4v|mkv)$/i.test(file.name)) {
    system.pushToast('请上传 MP4 / MOV / WebM 等视频文件', 'warn', 2200); return;
  }
  setLocalPreviewFromFile(file); activeRecipeId.value = null; importedSourceUrl.value = null;
  sourceLabel.value = file.name.replace(/\.[^.]+$/, '');
  const pid = explicitPid ?? currentProjectId.value;
  if (!pid) {
    pendingLocalFile.value = file; promoteModalOpen.value = true;
    system.pushToast('原片已在右侧监视器就绪可播放；选择剧目后自动入库用于 AI 拉片', 'info', 3000);
    return;
  }
  busy.value = true;
  try {
    const fd = new FormData(); fd.append('file', file);
    const token = getApiAccessToken();
    const res = await fetch(`/api/v1/viral/projects/${pid}/upload`, {
      method: 'POST', headers: token ? { Authorization: `Bearer ${token}` } : undefined, body: fd,
    });
    const json = (await res.json()) as { ok: boolean; data?: { media: { id: string }; fileName: string }; error?: { message: string } };
    if (!json.ok || !json.data) throw new Error(json.error?.message ?? '上传视频失败');
    uploadedMediaId.value = json.data.media.id; sourceLabel.value = json.data.fileName.replace(/\.[^.]+$/, ''); activeRecipeId.value = null;
    system.pushToast(`视频已入库（${json.data.fileName}），可点击播放或立即开始 AI 拉片`, 'success', 2600);
  } catch (err) { system.pushToast(err instanceof Error ? err.message : '上传视频失败', 'error', 3000); }
  finally { busy.value = false; }
}

async function importVideoByUrl(rawUrl: string, explicitPid?: string): Promise<void> {
  const url = rawUrl.trim();
  if (!url) return;
  videoUrlInput.value = url;
  const pid = explicitPid ?? currentProjectId.value;
  if (!pid) {
    pendingImportUrl.value = url; promoteModalOpen.value = true;
    system.pushToast('导入在线视频需归属具体剧目，选定项目后将自动开始抓取', 'info', 2800);
    return;
  }
  importingUrl.value = true;
  try {
    const res = await apiRequest<{ media: { id: string }; fileName: string; title: string; sourceUrl: string }>(`/api/v1/viral/projects/${pid}/import-url`, {
      method: 'POST',
      body: { url, ...(userEditedSource.value && sourceLabel.value.trim() ? { sourceLabel: sourceLabel.value.trim() } : {}) },
    });
    setLocalPreviewFromFile(null);
    uploadedMediaId.value = res.media.id; importedSourceUrl.value = res.sourceUrl;
    sourceLabel.value = res.title || res.fileName.replace(/\.[^.]+$/, ''); activeRecipeId.value = null;
    system.pushToast(`已从链接导入原片《${sourceLabel.value}》，可点击播放或开始拆解`, 'success', 2600);
  } catch (err) { system.pushToast(err instanceof Error ? err.message : '导入视频链接失败', 'error', 3600); }
  finally { importingUrl.value = false; }
}

async function runAnalyze(): Promise<void> {
  const pid = currentProjectId.value;
  if (!pid) { promoteModalOpen.value = true; system.pushToast('拉片拆解结果将沉淀到剧目，请先选择或创建剧目', 'info', 2600); return; }
  if (!uploadedMediaId.value) { system.pushToast('请先拖入本地视频或导入视频链接，再执行 FFmpeg 切点与视觉拆解', 'warn', 2600); return; }
  busy.value = true;
  try {
    const res = await apiRequest<{ report: ViralFormulaReport; usedFfmpegDetection: boolean }>('/api/v1/viral/analyze', {
      method: 'POST',
      body: { projectId: pid, mediaFileId: uploadedMediaId.value, sourceLabel: sourceLabel.value.trim() || '爆款参考视频', threshold: threshold.value },
    });
    const entry: SavedViralRecipe = {
      id: `vrc_${Date.now()}`, projectId: pid, mediaFileId: uploadedMediaId.value,
      sourceLabel: res.report.sourceLabel, sourceUrl: importedSourceUrl.value, usedFfmpeg: res.usedFfmpegDetection,
      createdAt: new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }), report: res.report,
    };
    savedRecipes.value = [entry, ...savedRecipes.value]; activeRecipeId.value = entry.id; persistRecipes(pid);
    system.pushToast(`拉片拆解完成：共 ${res.report.segments.length} 个镜头节拍`, 'success', 2200);
  } catch (err) { system.pushToast(err instanceof Error ? err.message : '拉片拆解失败', 'error', 3000); }
  finally { busy.value = false; }
}

function deleteRecipe(id: string): void {
  savedRecipes.value = savedRecipes.value.filter((r) => r.id !== id);
  if (activeRecipeId.value === id) activeRecipeId.value = savedRecipes.value[0]?.id ?? null;
  if (currentProjectId.value) persistRecipes(currentProjectId.value);
}

function handleStageDrop(evt: DragEvent): void {
  stageDragOver.value = false;
  const file = evt.dataTransfer?.files?.[0];
  if (file) void uploadVideoFile(file);
}

async function handleApplyRecipe(payload: { episodeTitle: string; newThemePrompt: string }): Promise<void> {
  if (!activeReport.value) return;
  const pid = currentProjectId.value;
  if (!pid) { promoteModalOpen.value = true; return; }
  busy.value = true;
  try {
    const res = await apiRequest<{ episodeId: string }>(`/api/v1/viral/projects/${pid}/apply-recipe`, {
      method: 'POST', body: { episodeTitle: payload.episodeTitle, newThemePrompt: payload.newThemePrompt, report: activeReport.value },
    });
    applyModalOpen.value = false;
    await Promise.all([graph.loadProjectGraph(pid), history.loadHistory(pid)]);
    graph.selectEpisode(res.episodeId);
    system.pushToast('已套用爆款配方生成整集分镜骨架，正在进入制片台', 'success', 2500);
    void router.push(`/studio/${pid}`);
  } catch (err) { system.pushToast(err instanceof Error ? err.message : '套用配方失败', 'error', 3000); }
  finally { busy.value = false; }
}

function handleSourceLabelInput(val: string): void { sourceLabel.value = val; userEditedSource.value = true; }
function handleCopyDraftAndSwitch(targetPid: string | null): void { draftStore.copyViralDraftToScope(currentProjectId.value, targetPid); }
function handlePromoted(payload: { project: Project; created: boolean }): void { if (payload.created) void refreshProjects(); }
const { onKeydown: onHeroUrlEnter } = useImeSafeEnter({ onSubmit: () => { if (videoUrlInput.value.trim()) void importVideoByUrl(videoUrlInput.value); } });

watch(() => bridge.pendingFormFill, (fill) => {
  if (!fill || fill.formTarget !== 'viral_input') return;
  if (userEditedSource.value && sourceLabel.value.trim()) {
    system.pushToast('检测到您已手动填写拉片参考信息，已保护当前输入不被 AI 覆盖', 'warn', 3000);
    bridge.reportFormFillResult(fill.id, 'dirty_blocked', '拉片参考表单已有手动输入'); return;
  }
  const f = fill.formFields;
  if (typeof f['sourceLabel'] === 'string') sourceLabel.value = f['sourceLabel'];
  if (typeof f['videoUrl'] === 'string') videoUrlInput.value = f['videoUrl'];
  if (typeof f['threshold'] === 'number' && Number.isFinite(f['threshold'])) threshold.value = Math.min(0.8, Math.max(0.1, Number(f['threshold'].toFixed(2))));
  bridge.reportFormFillResult(fill.id, 'applied', '已预填爆款拉片参数');
  system.pushToast('AI 总导演已预填爆款拉片参数，请核对后开始拆解', 'info', 2600);
}, { immediate: true });

onUnmounted(() => { setLocalPreviewFromFile(null); });
</script>

<template>
  <div class="-mx-6 -my-6 flex h-[calc(100%+3rem)] overflow-hidden bg-[var(--cd-bg-base)]">
    <ViralRecipeSidebar
      v-model:threshold="threshold" :source-label="sourceLabel" :video-url="videoUrlInput" :recipes="savedRecipes"
      :active-recipe-id="activeRecipeId" :uploaded-media-id="uploadedMediaId" :has-local-preview="Boolean(localPreviewUrl)"
      :busy="busy" :importing-url="importingUrl"
      @update:source-label="handleSourceLabelInput" @update:video-url="videoUrlInput = $event"
      @upload-file="uploadVideoFile" @import-url="importVideoByUrl" @analyze="runAnalyze"
      @select-recipe="activeRecipeId = $event" @delete-recipe="deleteRecipe"
    />

    <div
      class="relative flex min-w-0 flex-1 flex-col overflow-hidden"
      @dragover.prevent="stageDragOver = true" @dragleave.self="stageDragOver = false" @drop.prevent="handleStageDrop"
    >
      <div v-if="stageDragOver" class="pointer-events-none absolute inset-4 z-40 flex flex-col items-center justify-center gap-3 rounded-3xl border-2 border-dashed border-[var(--cd-accent)] bg-[var(--cd-bg-base)]/85 backdrop-blur-md">
        <div class="flex h-14 w-14 items-center justify-center rounded-2xl bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)] shadow-[var(--cd-accent-glow)]"><Upload class="h-7 w-7" /></div>
        <div class="text-lg font-semibold text-[var(--cd-text-primary)]">松手即刻载入参考原片并开启播放预览</div>
      </div>

      <header class="cd-glass flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--cd-border)] bg-gradient-to-r from-[var(--cd-warn-bg)]/55 via-[var(--cd-bg-surface)] to-[var(--cd-bg-surface)] px-5 py-3 shadow-[var(--cd-inset-highlight)]">
        <div class="flex min-w-0 items-center gap-3">
          <div class="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl border border-[var(--cd-warn)]/40 bg-[var(--cd-warn-bg)] text-[var(--cd-warn)] shadow-[var(--cd-shadow-card)]"><Flame class="h-5 w-5" /></div>
          <div class="min-w-0">
            <div class="flex flex-wrap items-center gap-2">
              <h1 class="truncate text-[17px] font-semibold tracking-tight text-[var(--cd-text-primary)]">{{ activeReport ? activeReport.sourceLabel : '爆款拉片与复刻工作台' }}</h1>
              <WorkshopProjectSelect :projects="projects" :project-id="currentProjectId" :busy="busy || importingUrl" surface="viral" :has-unsaved-draft="hasUnsavedDraft" @created="bindCreatedProject" @copy-draft-and-switch="handleCopyDraftAndSwitch" @promote="promoteModalOpen = true" />
              <span v-if="activeRecipe?.usedFfmpeg && evidenceMeta.visualUsed" class="cd-pill cd-pill-ok">FFmpeg 切点 + 视觉真证（{{ evidenceMeta.frameCount }} 帧）</span>
              <span v-else-if="activeRecipe?.usedFfmpeg" class="cd-pill cd-pill-warn">仅 FFmpeg 切点</span>
              <span v-else-if="previewVideoUrl" class="cd-pill cd-pill-accent">原片已就绪 · 可播放预览</span>
            </div>
            <p class="truncate text-[12px] text-[var(--cd-text-secondary)]">本地拖拽或贴入视频链接 → 即时监看与 FFmpeg 视觉拉片 → 一键换壳复刻分镜</p>
          </div>
        </div>
        <button type="button" class="cd-btn cd-btn-primary !h-9 shrink-0" :disabled="(!activeReport && Boolean(currentProjectId)) || busy || importingUrl" @click="currentProjectId ? (applyModalOpen = true) : (promoteModalOpen = true)">
          <Clapperboard class="h-4 w-4" /><span>{{ currentProjectId ? '一键套用配方 → 生成新剧集' : '选择或创建项目以拉片' }}</span>
        </button>
      </header>

      <div v-if="invalidProjectError" class="mx-6 mt-4 rounded-xl border border-[var(--cd-warn)]/40 bg-[var(--cd-warn-bg)] px-4 py-2.5 text-[12.5px] text-[var(--cd-warn)]">{{ invalidProjectError }}</div>

      <div class="min-h-0 flex-1 overflow-y-auto p-6">
        <!-- 空态影院投放台 + 内联快捷 URL 输入 -->
        <div v-if="!activeReport && !previewVideoUrl" class="mx-auto mt-6 max-w-3xl">
          <div class="cd-card-hero overflow-hidden p-8 text-center">
            <div class="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border border-[var(--cd-warn)]/35 bg-[var(--cd-warn-bg)] text-[var(--cd-warn)] shadow-[var(--cd-shadow-card)]"><Film class="h-7 w-7" /></div>
            <h2 class="text-xl font-bold tracking-tight text-[var(--cd-text-primary)]">拖入爆款参考视频，或直接粘贴在线视频链接</h2>
            <p class="mx-auto mt-2 max-w-xl text-[13.5px] leading-relaxed text-[var(--cd-text-secondary)]">载入后立刻可在影院监视器点击播放原片；一键运行 FFmpeg 自动切点检测与多模态视觉拉片，秒级还原黄金 3 秒钩子与逐镜运镜节奏。</p>
            <div class="mx-auto mt-6 flex max-w-xl items-center gap-2 rounded-2xl border border-[var(--cd-border-strong)] bg-[var(--cd-bg-base)] p-1.5 shadow-inner">
              <Link2 class="ml-2.5 h-4 w-4 shrink-0 text-[var(--cd-text-muted)]" />
              <input v-model="videoUrlInput" type="url" placeholder="粘贴 MP4/MOV 视频直链或公开网页链接（Enter 抓取预览）..." class="min-w-0 flex-1 bg-transparent px-1.5 py-2 text-[13px] text-[var(--cd-text-primary)] placeholder:text-[var(--cd-text-muted)] focus:outline-none" @keydown="onHeroUrlEnter" />
              <button type="button" class="cd-btn cd-btn-primary !h-9 shrink-0 !px-4" :disabled="importingUrl || !videoUrlInput.trim()" @click="importVideoByUrl(videoUrlInput)">
                <Loader2 v-if="importingUrl" class="h-4 w-4 animate-spin" /><span>{{ importingUrl ? '抓取中...' : '抓取视频' }}</span>
              </button>
            </div>
            <div class="mt-6 grid gap-3 text-left sm:grid-cols-3">
              <div class="rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-surface)]/80 p-3.5"><div class="text-[12px] font-semibold text-[var(--cd-accent-text)]">01 · 多源秒级导入</div><p class="mt-1 text-[12px] leading-relaxed text-[var(--cd-text-secondary)]">支持本地拖拽 MP4/MOV 与公开视频链接，载入即刻播放。</p></div>
              <div class="rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-surface)]/80 p-3.5"><div class="text-[12px] font-semibold text-[var(--cd-ok)]">02 · 切点与视觉真证</div><p class="mt-1 text-[12px] leading-relaxed text-[var(--cd-text-secondary)]">FFmpeg 精确识别镜头切点，结合关键帧抽帧深度分析构图节奏。</p></div>
              <div class="rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-surface)]/80 p-3.5"><div class="text-[12px] font-semibold text-[var(--cd-warn)]">03 · 一键换壳复刻</div><p class="mt-1 text-[12px] leading-relaxed text-[var(--cd-text-secondary)]">保留爆款镜头节拍与钩子骨架，直接生成新题材整集分镜。</p></div>
            </div>
          </div>
        </div>

        <!-- 已导入原片未拆解态：宽银幕即时可播监视器 + 一键拉片行动条 -->
        <div v-else-if="!activeReport && previewVideoUrl" class="mx-auto max-w-4xl space-y-5">
          <ViralCinemaMonitor ref="previewMonitorRef" :video-url="previewVideoUrl" :title="sourceLabel || '已导入参考原片'" :source-badge="previewSourceBadge" />
          <div class="cd-card-hero flex flex-wrap items-center justify-between gap-4 p-5">
            <div class="min-w-0 space-y-1">
              <div class="flex items-center gap-2 text-[15px] font-semibold text-[var(--cd-text-primary)]"><Sparkles class="h-4 w-4 text-[var(--cd-accent-text)]" /><span>原片已就绪 · 点击上方画面即可播放审查</span></div>
              <p class="text-[13px] text-[var(--cd-text-secondary)]">当前切点灵敏度 <span class="font-mono font-semibold text-[var(--cd-text-primary)]">{{ threshold.toFixed(2) }}</span>，点击右侧按钮运行 FFmpeg 切点检测与 AI 爆款基因拆解。</p>
            </div>
            <button type="button" class="cd-btn cd-btn-primary !h-10 shrink-0 !px-5" :disabled="busy || importingUrl" @click="runAnalyze">
              <Loader2 v-if="busy" class="h-4 w-4 animate-spin" /><Scissors v-else class="h-4 w-4" />
              <span>{{ busy ? 'AI 拉片拆解中...' : currentProjectId ? '开始 AI 拉片拆解' : '选择剧目并拆解' }}</span>
            </button>
          </div>
        </div>

        <!-- 已拆解完整拉片诊断工作台 -->
        <ViralReportStage v-else-if="activeReport" ref="reportStageRef" :report="activeReport" :preview-video-url="previewVideoUrl" :source-badge="previewSourceBadge" :active-segment-index="activeSegmentIndex" @select-segment="activeSegmentIndex = $event" />
      </div>
    </div>

    <ViralApplyRecipeModal v-if="activeReport" :open="applyModalOpen" :busy="busy" :report="activeReport" :initial-title="`${activeReport.sourceLabel} · 换壳复刻第 1 集`" initial-theme="赛博古风悬疑短剧，青橙高对比电影光影" @draft="applyDraft = $event" @close="applyModalOpen = false" @confirm="handleApplyRecipe" />
    <DirectorPromoteToProjectModal v-model:open="promoteModalOpen" surface="viral" :projects="projects" @promoted="handlePromoted" />
  </div>
</template>
