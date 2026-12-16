<script setup lang="ts">
import type { AspectRatio, Project, WriterDoctorReport, WriterEpisodeOutline, WriterSparkOption, WriterStoryBible } from '@cutdesk/shared';
import { CheckCircle2, Clapperboard, Feather, Loader2, RotateCcw, Stethoscope } from 'lucide-vue-next';
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { apiRequest } from '../../api/http.js';
import StudioSplitter from '../../components/shared/StudioSplitter.vue';
import WorkshopProjectSelect from '../../components/shared/WorkshopProjectSelect.vue';
import { useWorkshopContext } from '../../composables/useWorkshopContext.js';
import { useWorkshopSnapshotSync } from '../../composables/useWorkshopSnapshotSync.js';
import { useDirectorBridgeStore } from '../../stores/director-bridge.store.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { useProvidersStore } from '../../stores/providers.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import { useTelemetryStore } from '../../stores/telemetry.store.js';
import { useWorkshopDraftStore } from '../../stores/workshop-draft.store.js';
import DirectorPromoteToProjectModal from '../director/DirectorPromoteToProjectModal.vue';
import { writerSummary } from '../director/workshop-summary.js';
import { applyWriterScriptPatch, parseWriterScriptPatch, type WriterScriptPatchProposal } from './writer-patch-helpers.js';
import WriterControlSidebar from './WriterControlSidebar.vue';
import WriterDraftProposalBanner from './WriterDraftProposalBanner.vue';
import WriterEditorPane from './WriterEditorPane.vue';

const router = useRouter();
const graph = useProjectGraphStore();
const providers = useProvidersStore();
const system = useSystemStore();
const telemetry = useTelemetryStore();
const bridge = useDirectorBridgeStore();
const draftStore = useWorkshopDraftStore();

const stage = ref<1 | 2 | 3 | 4>(1);
const busy = ref(false);
const sidebarWidth = ref(368);
const promoteModalOpen = ref(false);
const pendingPatchProposal = ref<WriterScriptPatchProposal | null>(null);
const undoScriptBackup = ref<string | null>(null);
const userEditedIdea = ref(false);
const idea = ref('');
const genre = ref('');
const episodeCount = ref(3);
const aspectRatio = ref<AspectRatio>('16:9');
const sparks = ref<WriterSparkOption[]>([]);
const selectedSpark = ref<WriterSparkOption | null>(null);
const bible = ref<WriterStoryBible | null>(null);
const outlines = ref<WriterEpisodeOutline[]>([]);
const selectedOutline = ref<WriterEpisodeOutline | null>(null);
const scriptText = ref('');
const episodeTitle = ref('');
const doctorReport = ref<WriterDoctorReport | null>(null);
let hydratingDraft = false;

const defaultTextModelLabel = computed(() => providers.defaultByModality.text?.modelId ?? '未配置文本模型');
const stepItems = computed(() => [
  { id: 1 as const, code: '01', label: '企划定调', done: sparks.value.length > 0 },
  { id: 2 as const, code: '02', label: '故事圣经', done: bible.value !== null },
  { id: 3 as const, code: '03', label: '分集大纲', done: outlines.value.length > 0 },
  { id: 4 as const, code: '04', label: '标准剧本', done: scriptText.value.trim().length > 0 },
]);
watch(episodeCount, (next) => { if (bible.value) bible.value.episodeCount = next; });

const { projects, currentProjectId, invalidProjectError, bindCreatedProject, refreshProjects } = useWorkshopContext('writer', () => writerSummary({
  stage: stage.value, step: stepItems.value[stage.value - 1]!.label, busy: busy.value,
  idea: idea.value, genre: genre.value, episodeCount: episodeCount.value, aspectRatio: aspectRatio.value,
  sparks: sparks.value, spark: selectedSpark.value, bible: bible.value, outlines: outlines.value,
  outline: selectedOutline.value, script: scriptText.value, title: episodeTitle.value, doctor: doctorReport.value,
}));

const hasUnsavedDraft = computed(() => draftStore.hasUnsavedWriterDraft(currentProjectId.value));
const currentDraftMeta = computed(() => draftStore.ensureWriterDraft(currentProjectId.value));

useWorkshopSnapshotSync(() => ({
  writer: {
    documentId: currentDraftMeta.value.documentId,
    revision: currentDraftMeta.value.revision,
    stage: stage.value,
    idea: idea.value,
    genre: genre.value,
    episodeCount: episodeCount.value,
    aspectRatio: aspectRatio.value,
    episodeTitle: episodeTitle.value,
    bible: bible.value,
    outlines: outlines.value,
    scriptText: scriptText.value,
  },
}));

watch(
  () => [stage.value, currentDraftMeta.value.documentId, currentDraftMeta.value.revision, scriptText.value.length] as const,
  ([st, docId, rev, len]) => {
    telemetry.setWorkspaceFocus({ kind: 'writer', stage: st, documentId: docId, revision: rev, textLength: len });
  },
  { immediate: true },
);

function loadDraftForScope(pid: string | null): void {
  hydratingDraft = true;
  const d = draftStore.ensureWriterDraft(pid);
  stage.value = d.stage; idea.value = d.idea; genre.value = d.genre;
  episodeCount.value = d.episodeCount; aspectRatio.value = d.aspectRatio;
  sparks.value = [...d.sparks]; selectedSpark.value = d.selectedSpark;
  bible.value = d.bible; outlines.value = [...d.outlines]; selectedOutline.value = d.selectedOutline;
  scriptText.value = d.scriptText; episodeTitle.value = d.episodeTitle;
  doctorReport.value = d.doctorReport; userEditedIdea.value = d.userEditedIdea;
  hydratingDraft = false;
}

watch(currentProjectId, (pid) => { loadDraftForScope(pid); }, { immediate: true });
watch([stage, idea, genre, episodeCount, aspectRatio, sparks, selectedSpark, bible, outlines, selectedOutline, scriptText, episodeTitle, doctorReport, userEditedIdea], () => {
  if (hydratingDraft) return;
  draftStore.updateWriterDraft(currentProjectId.value, {
    stage: stage.value, idea: idea.value, genre: genre.value, episodeCount: episodeCount.value,
    aspectRatio: aspectRatio.value, sparks: sparks.value, selectedSpark: selectedSpark.value,
    bible: bible.value, outlines: outlines.value, selectedOutline: selectedOutline.value,
    scriptText: scriptText.value, episodeTitle: episodeTitle.value,
    doctorReport: doctorReport.value, userEditedIdea: userEditedIdea.value,
  });
}, { deep: true });

watch(projects, (list) => {
  const project = list.find((item) => item.id === currentProjectId.value);
  if (project && !hasUnsavedDraft.value) aspectRatio.value = project.aspectRatio;
});

function onBeforeUnload(e: BeforeUnloadEvent): void {
  if (!hasUnsavedDraft.value && !draftStore.hasUnsavedWriterDraft(null)) return;
  e.preventDefault();
  e.returnValue = '';
}
onMounted(() => window.addEventListener('beforeunload', onBeforeUnload));
onBeforeUnmount(() => window.removeEventListener('beforeunload', onBeforeUnload));

function handleReset(): void {
  draftStore.resetWriterDraft(currentProjectId.value);
  loadDraftForScope(currentProjectId.value);
  system.pushToast('已重置剧本工坊，可开启新企划', 'info', 1800);
}

function handleCreateBlankBible(): void {
  bible.value = {
    title: '未命名剧目', logline: idea.value.trim(),
    worldRules: ['保持统一电影级光影与角色服化道一致'],
    styleTone: `${genre.value} · ${aspectRatio.value}`,
    characters: [{ name: '主角', role: '核心主角', arc: '', visualAnchor: '' }],
    episodeCount: episodeCount.value,
  };
  stage.value = 2;
}

async function generateSparks(): Promise<void> {
  if (!idea.value.trim()) return;
  busy.value = true;
  try {
    const res = await apiRequest<{ options: WriterSparkOption[] }>('/api/v1/writer/sparks', {
      method: 'POST', body: { idea: idea.value.trim(), genre: genre.value.trim() || '短剧' },
    });
    sparks.value = res.options; selectedSpark.value = res.options[0] ?? null; stage.value = 1;
    system.pushToast(`已生成 ${res.options.length} 套灵感方案`, 'success', 2000);
  } catch (err) { system.pushToast(err instanceof Error ? err.message : '生成灵感失败', 'error', 3000); }
  finally { busy.value = false; }
}

async function buildStoryBible(spark?: WriterSparkOption): Promise<void> {
  const target = spark ?? selectedSpark.value;
  if (!target) { system.pushToast('请先生成并选择一套灵感方案', 'warn', 2200); return; }
  selectedSpark.value = target; busy.value = true;
  try {
    const res = await apiRequest<{ bible: WriterStoryBible }>('/api/v1/writer/story-bible', {
      method: 'POST', body: { spark: target, episodeCount: episodeCount.value },
    });
    bible.value = res.bible; stage.value = 2;
    system.pushToast(`故事圣经《${res.bible.title}》构建完成`, 'success', 2000);
  } catch (err) { system.pushToast(err instanceof Error ? err.message : '生成故事圣经失败', 'error', 3000); }
  finally { busy.value = false; }
}

async function buildOutlines(): Promise<void> {
  if (!bible.value) return;
  busy.value = true;
  try {
    const res = await apiRequest<{ outlines: WriterEpisodeOutline[] }>('/api/v1/writer/outlines', {
      method: 'POST', body: { bible: { ...bible.value, episodeCount: episodeCount.value } },
    });
    outlines.value = res.outlines; selectedOutline.value = res.outlines[0] ?? null; stage.value = 3;
    system.pushToast(`已生成 ${res.outlines.length} 集分集大纲`, 'success', 2000);
  } catch (err) { system.pushToast(err instanceof Error ? err.message : '生成分集大纲失败', 'error', 3000); }
  finally { busy.value = false; }
}

async function buildScript(outline?: WriterEpisodeOutline): Promise<void> {
  const target = outline ?? selectedOutline.value ?? outlines.value[0];
  if (!bible.value || !target) return;
  selectedOutline.value = target; busy.value = true;
  try {
    const res = await apiRequest<{ scriptText: string }>('/api/v1/writer/script', {
      method: 'POST', body: { bible: bible.value, outline: target },
    });
    scriptText.value = res.scriptText; episodeTitle.value = target.title; doctorReport.value = null; stage.value = 4;
    system.pushToast(`《${target.title}》直拍剧本已就绪`, 'success', 2000);
  } catch (err) { system.pushToast(err instanceof Error ? err.message : '生成直拍剧本失败', 'error', 3000); }
  finally { busy.value = false; }
}

async function runDoctorDiagnose(): Promise<void> {
  if (scriptText.value.trim().length < 10) {
    system.pushToast('请先在「04 标准剧本」生成或撰写足够内容的剧本后再审稿', 'warn', 2400);
    stage.value = 4; return;
  }
  stage.value = 4; busy.value = true;
  try {
    const res = await apiRequest<{ report: WriterDoctorReport }>('/api/v1/writer/diagnose', {
      method: 'POST', body: { scriptText: scriptText.value, ...(bible.value ? { bible: bible.value } : {}) },
    });
    doctorReport.value = res.report;
    system.pushToast(`毒舌审稿完成：${res.report.score}/100 分`, 'success', 2200);
  } catch (err) { system.pushToast(err instanceof Error ? err.message : '剧本审稿失败', 'error', 3000); }
  finally { busy.value = false; }
}

async function commitToStudio(): Promise<void> {
  if (!currentProjectId.value) { promoteModalOpen.value = true; return; }
  if (!bible.value) { system.pushToast('请先完成故事圣经构建后再转正入剧', 'warn', 2400); stage.value = 2; return; }
  if (!scriptText.value.trim()) { system.pushToast('剧本正文不能为空', 'warn', 2200); stage.value = 4; return; }
  const pid = currentProjectId.value;
  busy.value = true;
  try {
    const res = await apiRequest<{ episode: { id: string }; memoriesAdded: number }>(`/api/v1/writer/projects/${pid}/commit`, {
      method: 'POST',
      body: {
        bible: bible.value,
        episodeTitle: episodeTitle.value.trim() || selectedOutline.value?.title || `${bible.value.title} 第 1 集`,
        rawScript: scriptText.value,
        syncToMemories: true,
      },
    });
    draftStore.updateWriterDraft(pid, { hasUnsavedDraft: false });
    await graph.loadProjectGraph(pid);
    graph.selectEpisode(res.episode.id);
    system.pushToast(`已转正入剧并沉淀 ${res.memoriesAdded} 条长期记忆，正在开拍`, 'success', 2500);
    void router.push(`/studio/${pid}`);
  } catch (err) { system.pushToast(err instanceof Error ? err.message : '转正入剧失败', 'error', 3000); }
  finally { busy.value = false; }
}

function handleApplyRevisedExcerpt(excerpt: string): void { scriptText.value = `${scriptText.value}\n\n${excerpt}`; }
function handleIdeaInput(val: string): void { idea.value = val; userEditedIdea.value = true; }
function handleCopyDraftAndSwitch(targetPid: string | null): void { draftStore.copyWriterDraftToScope(currentProjectId.value, targetPid); }
function handlePromoted(payload: { project: Project; created: boolean }): void { if (payload.created) void refreshProjects(); }

function handleAcceptScriptPatch(): void {
  if (!pendingPatchProposal.value) return;
  undoScriptBackup.value = scriptText.value;
  scriptText.value = applyWriterScriptPatch(scriptText.value, pendingPatchProposal.value);
  pendingPatchProposal.value = null;
  stage.value = 4;
  system.pushToast('已采纳 AI 剧本修订建议（支持单步撤销）', 'success', 2200);
}

function handleUndoScriptPatch(): void {
  if (undoScriptBackup.value === null) return;
  scriptText.value = undoScriptBackup.value;
  undoScriptBackup.value = null;
  system.pushToast('已恢复修订前的剧本草稿', 'info', 2000);
}

watch(() => bridge.pendingFormFill, (fill) => {
  if (!fill) return;
  if (fill.formTarget === 'writer_script_patch') {
    const parsed = parseWriterScriptPatch({
      id: fill.id,
      fields: fill.formFields,
      currentDocumentId: currentDraftMeta.value.documentId,
      currentRevision: currentDraftMeta.value.revision,
      currentScript: scriptText.value,
    });
    if (!parsed.ok) {
      system.pushToast(parsed.message, 'warn', 3000);
      bridge.reportFormFillResult(fill.id, parsed.status, parsed.message);
      return;
    }
    pendingPatchProposal.value = parsed.proposal;
    stage.value = 4;
    bridge.reportFormFillResult(fill.id, 'applied', '已展示局部剧本修订建议，等待创作者确认采纳');
    system.pushToast('AI 总导演已推送剧本局部修订建议，请审阅后确认采纳', 'info', 2800);
    return;
  }
  if (fill.formTarget !== 'writer_idea') return;
  if (userEditedIdea.value && idea.value.trim()) {
    system.pushToast('检测到您已手动编辑编剧灵感，已保护当前内容不被 AI 覆盖', 'warn', 3000);
    bridge.reportFormFillResult(fill.id, 'dirty_blocked', '编剧灵感表单已有手动编辑内容');
    return;
  }
  const f = fill.formFields;
  if (typeof f['idea'] === 'string') idea.value = f['idea'];
  if (typeof f['genre'] === 'string') genre.value = f['genre'];
  const epCnt = f['episodeCount'];
  if (typeof epCnt === 'number' && Number.isFinite(epCnt) && epCnt >= 1 && epCnt <= 30) episodeCount.value = Math.round(epCnt);
  const ar = f['aspectRatio'];
  if (typeof ar === 'string' && ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'].includes(ar)) aspectRatio.value = ar as AspectRatio;
  stage.value = 1;
  bridge.reportFormFillResult(fill.id, 'applied', '已预填编剧灵感表单');
  system.pushToast('AI 总导演已预填编剧灵感表单，请核对后生成', 'info', 2600);
}, { immediate: true });

watch(() => bridge.pendingControl, (ctrl) => {
  if (!ctrl || ctrl.controlKey !== 'writer_stage') return;
  const val = Number(ctrl.controlValue);
  if (val === 1 || val === 2 || val === 3 || val === 4) { stage.value = val; bridge.reportControlResult(ctrl.id, 'applied'); }
  else bridge.reportControlResult(ctrl.id, 'invalid_target', `无效的编剧阶段 "${String(ctrl.controlValue)}"`);
}, { immediate: true });
</script>

<template>
  <div class="-mx-6 -my-6 flex h-[calc(100%+3rem)] flex-col overflow-hidden bg-[var(--cd-bg-base)]">
    <header class="cd-glass shrink-0 border-b border-[var(--cd-border)] bg-gradient-to-r from-[var(--cd-accent-muted)]/70 via-[var(--cd-bg-surface)] to-[var(--cd-bg-surface)] px-5 py-3.5 shadow-[var(--cd-inset-highlight)]">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="flex items-center gap-3">
          <div class="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl text-white" style="background: var(--cd-accent-gradient); box-shadow: var(--cd-accent-glow)">
            <Feather class="h-5 w-5" />
          </div>
          <div>
            <div class="flex flex-wrap items-center gap-2.5">
              <h1 class="text-lg font-semibold tracking-tight text-[var(--cd-text-primary)]">AI 剧本工坊</h1>
              <WorkshopProjectSelect
                :projects="projects" :project-id="currentProjectId" :busy="busy" surface="writer"
                :has-unsaved-draft="hasUnsavedDraft" @created="bindCreatedProject"
                @copy-draft-and-switch="handleCopyDraftAndSwitch" @promote="promoteModalOpen = true"
              />
              <span class="cd-pill cd-pill-accent">金字塔四步剧作</span>
            </div>
            <p class="text-[12.5px] text-[var(--cd-text-secondary)]">灵感定调 · 故事圣经 · 分集大纲 · 直拍标准剧本</p>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <button type="button" class="cd-btn cd-btn-sm !h-9" title="清空当前编剧进度开启新企划" @click="handleReset">
            <RotateCcw class="h-3.5 w-3.5" /><span>新建/重置</span>
          </button>
          <button type="button" class="cd-btn !h-9 border-[var(--cd-warn)]/40 bg-[var(--cd-warn-bg)] text-[var(--cd-warn)] hover:brightness-110" :disabled="busy" @click="runDoctorDiagnose">
            <Loader2 v-if="busy" class="h-4 w-4 animate-spin" /><Stethoscope v-else class="h-4 w-4" /><span>毒舌审稿</span>
          </button>
          <button type="button" class="cd-btn cd-btn-primary !h-9" :disabled="busy" @click="commitToStudio">
            <Clapperboard class="h-4 w-4" /><span>{{ currentProjectId ? '一键转正入剧开拍' : '选择项目并转正' }}</span>
          </button>
        </div>
      </div>

      <div v-if="invalidProjectError" class="mt-2.5 rounded-xl border border-[var(--cd-warn)]/40 bg-[var(--cd-warn-bg)] px-3.5 py-2 text-[12.5px] text-[var(--cd-warn)]">
        {{ invalidProjectError }}
      </div>

      <div class="mt-3 grid grid-cols-2 gap-2.5 lg:grid-cols-4">
        <button v-for="s in stepItems" :key="s.id" type="button" class="flex items-center gap-2.5 rounded-xl border px-3.5 py-2 text-left transition" :class="stage === s.id ? 'border-[var(--cd-accent-border)] bg-[var(--cd-bg-card)] shadow-[var(--cd-shadow-card)]' : 'border-[var(--cd-border)] bg-[var(--cd-bg-surface)]/75 hover:border-[var(--cd-border-strong)] hover:bg-[var(--cd-bg-hover)]'" @click="stage = s.id">
          <span class="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg font-mono text-[12px] font-semibold" :class="s.done ? 'bg-[var(--cd-ok-bg)] text-[var(--cd-ok)]' : stage === s.id ? 'bg-[var(--cd-accent)] text-white' : 'bg-[var(--cd-bg-elevated)] text-[var(--cd-text-muted)]'">
            <CheckCircle2 v-if="s.done" class="h-4 w-4" /><span v-else>{{ s.code }}</span>
          </span>
          <span class="truncate text-[13.5px] font-semibold" :class="stage === s.id ? 'text-[var(--cd-text-primary)]' : 'text-[var(--cd-text-secondary)]'">{{ s.label }}</span>
        </button>
      </div>
    </header>

    <WriterDraftProposalBanner
      :proposal="pendingPatchProposal"
      :can-undo-last-apply="undoScriptBackup !== null"
      @accept="handleAcceptScriptPatch"
      @dismiss="pendingPatchProposal = null"
      @undo="handleUndoScriptPatch"
    />

    <div class="flex min-h-0 flex-1 overflow-hidden">
      <div class="h-full shrink-0" :style="{ width: `${sidebarWidth}px` }">
        <WriterControlSidebar
          v-model:genre="genre" v-model:episode-count="episodeCount" v-model:aspect-ratio="aspectRatio"
          :idea="idea" :busy="busy" :has-spark="selectedSpark !== null" :has-bible="bible !== null"
          :has-outline="selectedOutline !== null || outlines.length > 0" :text-model-label="defaultTextModelLabel"
          @update:idea="handleIdeaInput" @generate-sparks="generateSparks" @build-bible="buildStoryBible()"
          @build-outlines="buildOutlines" @build-script="buildScript()"
        />
      </div>
      <StudioSplitter orientation="vertical" :hud-text="`${sidebarWidth}px`" @drag-delta="(d) => (sidebarWidth = Math.max(300, Math.min(520, sidebarWidth + d)))" />
      <WriterEditorPane
        :stage="stage" :busy="busy" :sparks="sparks" :selected-spark="selectedSpark" :bible="bible"
        :outlines="outlines" :selected-outline="selectedOutline" :script-text="scriptText"
        :episode-title="episodeTitle" :doctor-report="doctorReport"
        @select-spark="selectedSpark = $event" @build-bible-from-spark="buildStoryBible"
        @create-blank-bible="handleCreateBlankBible" @update:bible="bible = $event" @build-outlines="buildOutlines"
        @select-outline="selectedOutline = $event" @update:outlines="outlines = $event"
        @build-script-from-outline="buildScript" @update:script-text="scriptText = $event"
        @update:episode-title="episodeTitle = $event" @generate-sparks="generateSparks"
        @apply-revised-excerpt="handleApplyRevisedExcerpt"
      />
    </div>

    <DirectorPromoteToProjectModal v-model:open="promoteModalOpen" surface="writer" :projects="projects" @promoted="handlePromoted" />
  </div>
</template>
