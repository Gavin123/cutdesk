<script setup lang="ts">
import type { ExecutionDigest, MutationReceipt } from '@cutdesk/shared';
import { CheckCircle2, Clock, Columns2, FileText, FileUp, Maximize2, Plus, Save, Sparkles, Wand2 } from 'lucide-vue-next';
import { computed, onUnmounted, ref, watch } from 'vue';
import { apiRequest } from '../../api/http.js';
import StudioSplitter from '../../components/shared/StudioSplitter.vue';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useDirectorBridgeStore } from '../../stores/director-bridge.store.js';
import { useHistoryStore } from '../../stores/history.store.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { useProvidersStore } from '../../stores/providers.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import { useTelemetryStore } from '../../stores/telemetry.store.js';
import BreakdownPreviewList from './BreakdownPreviewList.vue';
import { SAMPLE_EPISODE_SCRIPT } from './CreateEpisodeModal.vue';

const emit = defineEmits<{
  (e: 'next-stage'): void;
  (e: 'open-create-episode'): void;
}>();

const graph = useProjectGraphStore();
const history = useHistoryStore();
const providers = useProvidersStore();
const system = useSystemStore();
const telemetry = useTelemetryStore();
const bridge = useDirectorBridgeStore();

const DURATION_PRESETS = [
  { sec: 5, label: '快节奏 5s' }, { sec: 8, label: '标准 8s' }, { sec: 10, label: '电影感 10s' }, { sec: 15, label: '长镜头 15s' },
] as const;

const containerRef = ref<HTMLElement | null>(null);
const layoutMode = ref<'split' | 'focus'>('split');
const leftPanePct = ref(54);
const isDragOver = ref(false);

const draftTitle = ref('');
const draftScript = ref('');
const isDirty = ref(false);
const saving = ref(false);
const breakingDown = ref(false);
const maxShotDurationSec = ref(8);
const selectedTextProviderId = ref('');
const lastDigest = ref<ExecutionDigest | null>(null);
const pendingAiDraft = ref<{ id: string; title?: string; rawScript?: string; label?: string } | null>(null);

const syncedEpisodeId = ref<string | null>(null);
const baseRevision = ref<number | null>(null);
const notifiedRevision = ref<number | null>(null);

const textChannels = computed(() => providers.configs.filter((c) => c.modality === 'text' && c.enabled));
const charCount = computed(() => draftScript.value.replace(/\s+/g, '').length);
const estimatedReadLabel = computed(() => {
  if (charCount.value === 0) return '0s';
  const secs = Math.max(3, Math.round(charCount.value / 4.2));
  return secs < 60 ? `约 ${secs}s` : `约 ${Math.floor(secs / 60)}分${secs % 60 > 0 ? `${secs % 60}秒` : ''}`;
});

function clearDirtyLock(): void {
  if (syncedEpisodeId.value && isDirty.value) telemetry.setDirtyEntity(syncedEpisodeId.value, false);
}

watch(
  () => graph.activeEpisode,
  (ep) => {
    if (!ep) {
      clearDirtyLock();
      syncedEpisodeId.value = null;
      baseRevision.value = null;
      notifiedRevision.value = null;
      draftTitle.value = '';
      draftScript.value = '';
      isDirty.value = false;
      return;
    }
    if (syncedEpisodeId.value !== ep.id) {
      clearDirtyLock();
      syncedEpisodeId.value = ep.id;
      baseRevision.value = ep.revision;
      notifiedRevision.value = ep.revision;
      draftTitle.value = ep.title;
      draftScript.value = ep.rawScript;
      isDirty.value = false;
      lastDigest.value = null;
      return;
    }
    // 同剧集后台刷新：脏态绝不覆写草稿与 baseRevision，保留真实乐观锁冲突基线
    if (isDirty.value) {
      if (notifiedRevision.value !== ep.revision) {
        notifiedRevision.value = ep.revision;
        system.pushToast('后台检测到当前剧本有更新，已保留您的未保存草稿', 'warn', 3000);
      }
      return;
    }
    if (baseRevision.value !== ep.revision || draftTitle.value !== ep.title || draftScript.value !== ep.rawScript) {
      baseRevision.value = ep.revision;
      notifiedRevision.value = ep.revision;
      draftTitle.value = ep.title;
      draftScript.value = ep.rawScript;
    }
  },
  { immediate: true },
);

onUnmounted(() => { clearDirtyLock(); telemetry.setFormSummary(null); });
watch([() => graph.activeEpisode?.episodeNo ?? null, charCount, isDirty], ([epNo, count, dirty]) => {
  telemetry.setFormSummary(epNo ? `正在编辑第${epNo}集剧本草稿(${count}字, ${dirty ? '已修改' : '未修改'})` : null);
}, { immediate: true });

function applyAiScriptFields(data: { title?: string; rawScript?: string }): void {
  if (data.title !== undefined) draftTitle.value = data.title;
  if (data.rawScript !== undefined) draftScript.value = data.rawScript;
  markDraftDirty();
}
function adoptPendingAiDraft(): void {
  if (!pendingAiDraft.value) return;
  applyAiScriptFields(pendingAiDraft.value);
  bridge.consumeFormFill(pendingAiDraft.value.id);
  pendingAiDraft.value = null;
  system.pushToast('已采纳 AI 剧本预填稿，请核对后保存', 'success', 2400);
}
function dismissPendingAiDraft(): void {
  if (!pendingAiDraft.value) return;
  bridge.consumeFormFill(pendingAiDraft.value.id);
  pendingAiDraft.value = null;
}
watch(() => bridge.pendingFormFill, (fill) => {
  if (!fill || fill.formTarget !== 'script_draft') return;
  const f = fill.formFields;
  const title = typeof f['title'] === 'string' ? f['title'] : undefined;
  const rawScript = typeof f['rawScript'] === 'string' ? f['rawScript'] : typeof f['scriptDraft'] === 'string' ? f['scriptDraft'] : undefined;
  if (title === undefined && rawScript === undefined) {
    bridge.reportFormFillResult(fill.id, 'invalid_target', '未提供有效的剧本标题或正文预填字段');
    return;
  }
  if (isDirty.value) {
    pendingAiDraft.value = { id: fill.id, title, rawScript, label: fill.label };
    bridge.reportFormFillResult(fill.id, 'dirty_blocked', '检测到未保存剧本手稿，AI 填充稿已暂存至顶部待确认');
    system.pushToast('检测到未保存剧本手稿，AI 填充稿已暂存至编辑器顶部待确认', 'warn', 3200);
    return;
  }
  applyAiScriptFields({ title, rawScript });
  bridge.reportFormFillResult(fill.id, 'applied', '已安全预填剧本草稿（未保存）');
  system.pushToast('AI 总导演已预填剧本草稿，请核对后保存', 'info', 2600);
}, { immediate: true });

watch(textChannels, (list) => {
  if (!selectedTextProviderId.value) selectedTextProviderId.value = providers.defaultByModality.text?.providerConfigId ?? list[0]?.id ?? '';
}, { immediate: true });

function handleSplitDrag(deltaPx: number): void {
  const totalW = containerRef.value?.clientWidth ?? 1000;
  if (totalW > 0) leftPanePct.value = Math.min(72, Math.max(34, leftPanePct.value + (deltaPx / totalW) * 100));
}

function markDraftDirty(): void {
  const ep = graph.activeEpisode;
  if (!ep || isDirty.value) return;
  isDirty.value = true;
  telemetry.setDirtyEntity(ep.id, true);
}

async function importScriptFile(file: File): Promise<void> {
  if (!/\.(txt|md)$/i.test(file.name) && !file.type.startsWith('text/')) {
    system.pushToast('仅支持导入 .txt 或 .md 文本剧本文件', 'warn', 2800);
    return;
  }
  const content = await file.text();
  if (!content.trim()) {
    system.pushToast('导入的文件内容为空', 'warn', 2500);
    return;
  }
  draftScript.value = content;
  if (!draftTitle.value.trim()) draftTitle.value = file.name.replace(/\.(txt|md)$/i, '');
  markDraftDirty();
  system.pushToast(`已导入剧本「${file.name}」`, 'success', 2600);
}

async function handleFileInputChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  if (input.files?.[0]) await importScriptFile(input.files[0]);
  input.value = '';
}

async function handleDropFile(event: DragEvent): Promise<void> {
  isDragOver.value = false;
  if (event.dataTransfer?.files?.[0]) await importScriptFile(event.dataTransfer.files[0]);
}

function handleFillSample(): void {
  draftScript.value = SAMPLE_EPISODE_SCRIPT;
  if (!draftTitle.value.trim()) draftTitle.value = '雨夜夺简';
  markDraftDirty();
  system.pushToast('已填入示例分场剧本', 'info', 2200);
}

async function handleSaveScript(): Promise<boolean> {
  const ep = graph.activeEpisode;
  const pid = graph.project?.id;
  if (!ep || !pid) return false;
  saving.value = true;
  try {
    const res = await apiRequest<{ receipt: MutationReceipt }>(`/api/v1/studio/episodes/${ep.id}/script`, {
      method: 'PATCH',
      body: { title: draftTitle.value.trim() || ep.title, rawScript: draftScript.value, expectedRevision: baseRevision.value ?? ep.revision },
    });
    if (res.receipt.status === 'proposed_diff') {
      system.pushToast('检测到并发版本冲突，已生成对比建议卡（原稿零覆写）', 'warn', 3500);
      return false;
    }
    isDirty.value = false;
    telemetry.setDirtyEntity(ep.id, false);
    await Promise.all([graph.refreshCurrent(), history.loadHistory(pid)]);
    system.pushToast('剧本已保存（可按 ⌘Z 撤销）', 'success');
    return true;
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '保存剧本失败', 'error', 3500);
    return false;
  } finally {
    saving.value = false;
  }
}

async function handleRunBreakdown(): Promise<void> {
  const ep = graph.activeEpisode;
  const pid = graph.project?.id;
  if (!ep || !pid || (isDirty.value && !(await handleSaveScript()))) return;
  breakingDown.value = true;
  try {
    const res = await apiRequest<{ digest: ExecutionDigest; receipt: MutationReceipt; breakdown: { sceneCount: number; shotCount: number } }>(
      `/api/v1/studio/episodes/${ep.id}/breakdown`,
      { method: 'POST', body: { ...(selectedTextProviderId.value ? { providerConfigId: selectedTextProviderId.value } : {}), maxShotDurationSec: maxShotDurationSec.value } },
    );
    lastDigest.value = res.digest;
    layoutMode.value = 'split';
    await Promise.all([graph.refreshCurrent(), history.loadHistory(pid)]);
    system.pushToast(`拆镜完成：${res.breakdown.sceneCount} 场 / ${res.breakdown.shotCount} 镜`, 'success', 3200);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '智能拆镜失败', 'error', 4500);
  } finally {
    breakingDown.value = false;
  }
}

const { onKeydown: onTitleEnter } = useImeSafeEnter({ onSubmit: () => void handleSaveScript() });
</script>

<template>
  <div data-tour="script-workspace" class="flex h-full min-h-0 flex-col gap-3.5 overflow-hidden">
    <div class="cd-glass flex shrink-0 flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--cd-border)] px-3.5 py-2.5 shadow-[var(--cd-shadow-card)]">
      <div class="flex flex-wrap items-center gap-2.5">
        <div class="cd-seg">
          <button type="button" class="cd-seg-btn" :class="{ 'cd-seg-btn-active': layoutMode === 'split' }" @click="layoutMode = 'split'">
            <Columns2 class="h-3.5 w-3.5" /><span>双栏对照</span>
          </button>
          <button type="button" class="cd-seg-btn" :class="{ 'cd-seg-btn-active': layoutMode === 'focus' }" @click="layoutMode = 'focus'">
            <Maximize2 class="h-3.5 w-3.5" /><span>专注剧本</span>
          </button>
        </div>
        <button type="button" class="cd-btn cd-btn-sm" @click="emit('open-create-episode')">
          <Plus class="h-3.5 w-3.5" /><span>新建剧集</span>
        </button>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <span class="cd-pill tabular-nums"><FileText class="h-3.5 w-3.5 text-[var(--cd-warn)]" /><span>{{ charCount }} 字</span></span>
        <span class="cd-pill tabular-nums"><Clock class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" /><span>口播 {{ estimatedReadLabel }}</span></span>
        <span v-if="isDirty" class="cd-pill cd-pill-warn">未保存草稿</span>
        <span v-else-if="graph.activeEpisode" class="cd-pill cd-pill-ok"><CheckCircle2 class="h-3.5 w-3.5" /><span>已保存</span></span>
      </div>
    </div>

    <div ref="containerRef" class="flex min-h-0 flex-1 overflow-hidden">
      <!-- 左卡：故事与剧本编辑器（暖琥珀渐变细边） -->
      <section
        class="cd-card relative flex min-h-0 min-w-0 flex-col overflow-hidden"
        :style="layoutMode === 'split' ? { width: `${leftPanePct}%` } : { flex: '1 1 0%' }"
        @dragover.prevent="isDragOver = true"
        @dragleave.self="isDragOver = false"
        @drop.prevent="handleDropFile"
      >
        <div class="h-[2.5px] w-full shrink-0 bg-gradient-to-r from-[#f59e0b] via-[#fbbf24] to-[#f97316]" />
        <template v-if="graph.activeEpisode">
          <div class="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-b border-[var(--cd-border)] px-4 py-3">
            <input
              v-model="draftTitle"
              type="text"
              placeholder="输入本集标题..."
              class="cd-input !h-9 min-w-[160px] flex-1 !border-transparent !bg-transparent !px-1 !text-[16px] font-semibold tracking-tight focus:!border-[var(--cd-accent)] focus:!bg-[var(--cd-bg-input)] focus:!px-3"
              @input="markDraftDirty"
              @keydown="onTitleEnter"
            />
            <div class="flex flex-wrap items-center gap-2">
              <label class="cd-btn cd-btn-sm">
                <FileUp class="h-3.5 w-3.5 text-[var(--cd-warn)]" /><span>导入 .txt/.md</span>
                <input type="file" accept=".txt,.md,text/plain,text/markdown" class="hidden" @change="handleFileInputChange" />
              </label>
              <button type="button" class="cd-btn cd-btn-sm" @click="handleFillSample">
                <Wand2 class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" /><span>填入示例</span>
              </button>
              <button type="button" class="cd-btn cd-btn-primary cd-btn-sm" :disabled="saving || !isDirty" @click="handleSaveScript">
                <Save class="h-3.5 w-3.5" /><span>{{ saving ? '保存中...' : '保存剧本' }}</span>
              </button>
            </div>
          </div>

          <div v-if="pendingAiDraft" class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--cd-warn)]/35 bg-[var(--cd-warn-bg)] px-4 py-2 text-[12.5px]">
            <span class="font-medium text-[var(--cd-warn)]">AI 总导演提交了新的剧本预填稿（因您有未保存手稿已暂存，未覆盖）</span>
            <div class="flex items-center gap-1.5">
              <button type="button" class="cd-btn cd-btn-primary cd-btn-sm !h-7 !px-2.5 !text-[12px]" @click="adoptPendingAiDraft">采纳 AI 填充稿</button>
              <button type="button" class="cd-btn cd-btn-ghost cd-btn-sm !h-7 !px-2 !text-[12px]" @click="dismissPendingAiDraft">忽略</button>
            </div>
          </div>

          <div class="relative flex min-h-0 flex-1 flex-col p-4">
            <textarea v-model="draftScript" placeholder="输入或直接拖入 .txt / .md 剧本文件：使用【第一场 外 · 场景名 · 雨夜】分场，@角色名 标记人物，角色名：台词 书写对白..." class="cd-textarea min-h-0 flex-1 resize-none font-mono !text-[14px] !leading-relaxed" @input="markDraftDirty" />
            <div v-if="isDragOver" class="pointer-events-none absolute inset-4 flex flex-col items-center justify-center gap-2.5 rounded-xl border-2 border-dashed border-[var(--cd-warn)] bg-[var(--cd-overlay-bg)]">
              <FileUp class="h-8 w-8 text-[var(--cd-warn)]" />
              <span class="text-[14px] font-semibold text-[var(--cd-text-primary)]">松开即可导入本地 .txt / .md 剧本</span>
            </div>
          </div>

          <div class="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-t border-[var(--cd-border)] bg-[var(--cd-bg-surface)] px-4 py-3">
            <div class="flex flex-wrap items-center gap-2">
              <span class="text-[12.5px] font-medium text-[var(--cd-text-secondary)]">单镜节奏：</span>
              <button v-for="preset in DURATION_PRESETS" :key="preset.sec" type="button" class="rounded-full border px-3 py-1 text-[12px] font-medium transition" :class="maxShotDurationSec === preset.sec ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]' : 'border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] text-[var(--cd-text-secondary)] hover:text-[var(--cd-text-primary)]'" @click="maxShotDurationSec = preset.sec">
                {{ preset.label }}
              </button>
            </div>
            <div class="flex items-center gap-2">
              <select v-model="selectedTextProviderId" class="cd-select !h-9 !w-auto max-w-[168px] !text-[13px]">
                <option value="">默认文本渠道</option>
                <option v-for="c in textChannels" :key="c.id" :value="c.id">{{ c.name }}</option>
              </select>
              <button type="button" class="cd-btn cd-btn-primary" :disabled="breakingDown || !draftScript.trim()" @click="handleRunBreakdown">
                <Sparkles class="h-4 w-4" /><span>{{ breakingDown ? '智能拆镜中...' : 'AI 智能拆镜' }}</span>
              </button>
            </div>
          </div>
        </template>
        <div v-else class="flex flex-1 flex-col items-center justify-center gap-3.5 p-8 text-center">
          <p class="text-[14px] text-[var(--cd-text-secondary)]">当前剧目尚无剧集，请先新建第一集。</p>
          <button type="button" class="cd-btn cd-btn-primary" @click="emit('open-create-episode')">
            <Plus class="h-4 w-4" /><span>新建第一集</span>
          </button>
        </div>
      </section>

      <StudioSplitter v-if="layoutMode === 'split'" orientation="vertical" :hud-text="`${Math.round(leftPanePct)}%`" @drag-delta="handleSplitDrag" />

      <!-- 右卡：AI 拆镜结果可视化预览（靛蓝→紫渐变细边） -->
      <aside v-if="layoutMode === 'split'" class="cd-card flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <div class="h-[2.5px] w-full shrink-0 bg-gradient-to-r from-[#6366f1] via-[#818cf8] to-[#a855f7]" />
        <div class="flex shrink-0 items-center justify-between border-b border-[var(--cd-border)] px-4 py-3">
          <div class="flex items-center gap-2">
            <Sparkles class="h-4 w-4 text-[var(--cd-accent-text)]" />
            <span class="text-[15px] font-semibold tracking-tight text-[var(--cd-text-primary)]">AI 拆镜可视化预览</span>
          </div>
          <span class="text-[12px] text-[var(--cd-text-muted)]">实时同步分镜表</span>
        </div>
        <div v-if="lastDigest" class="mx-4 mt-3.5 shrink-0 rounded-xl border border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] px-3.5 py-2.5 text-[13px] leading-relaxed text-[var(--cd-text-primary)]">
          {{ lastDigest.summary }}
        </div>
        <BreakdownPreviewList :scenes="graph.activeEpisodeScenes" :shots="graph.activeEpisodeShots" :breaking-down="breakingDown" @next-stage="emit('next-stage')" @run-breakdown="handleRunBreakdown" />
      </aside>
    </div>
  </div>
</template>
