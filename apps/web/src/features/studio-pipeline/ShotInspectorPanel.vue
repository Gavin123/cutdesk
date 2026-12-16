<script setup lang="ts">
import type { Asset, DialogueLine, MutationReceipt, Shot } from '@cutdesk/shared';
import { Code2, Eye, Pencil, RefreshCw, Save, Sparkles, Trash2 } from 'lucide-vue-next';
import { computed, onUnmounted, ref, watch } from 'vue';
import { apiRequest } from '../../api/http.js';
import MentionEditor from '../../components/shared/MentionEditor.vue';
import StudioSplitter from '../../components/shared/StudioSplitter.vue';
import { useDirectorBridgeStore } from '../../stores/director-bridge.store.js';
import { useHistoryStore } from '../../stores/history.store.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { useProvidersStore } from '../../stores/providers.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import { useTelemetryStore } from '../../stores/telemetry.store.js';
import ShotCinemaStage from './ShotCinemaStage.vue';
import ShotDialogueEditor from './ShotDialogueEditor.vue';
import { sanitizeDialogueLines } from './voice-tts-api.js';

interface CompiledPreviewData {
  modelId: string; dialect: string; resolvedDurationSec: number; compiledPrompt: string;
  hasFirstFrame?: boolean; orderedImageSlots: Array<{ index: number; role: string; label: string }>; warnings: string[];
}

const props = defineProps<{ shot: Shot; shotIndex: number; totalShots: number }>();

const emit = defineEmits<{ (e: 'generate-single', kind: 'image' | 'video' | 'tts'): void; (e: 'navigate', delta: -1 | 1): void }>();

const graph = useProjectGraphStore();
const history = useHistoryStore();
const providers = useProvidersStore();
const system = useSystemStore();
const telemetry = useTelemetryStore();
const bridge = useDirectorBridgeStore();

const rightWidthPx = ref(392);
const effectiveRightWidthPx = computed(() => (system.directorOpen ? Math.min(rightWidthPx.value, 336) : rightWidthPx.value));
const promptMode = ref<'edit' | 'preview'>('edit');

const durationSec = ref(5);
const shotSize = ref('中景');
const cameraMove = ref('固定镜头');
const spatialBlocking = ref('');
const visualPrompt = ref('');
const dialogueLines = ref<DialogueLine[]>([]);
const continuityMode = ref<'independent' | 'chain_prev_tail'>('independent');
const tailFrameFromShotId = ref<string | null>(null);

const isDirty = ref(false);
const syncedShotId = ref<string | null>(null);
const baseRevision = ref<number | null>(null);
const notifiedRevision = ref<number | null>(null);
const saving = ref(false);
const compiling = ref(false);
const extractingTail = ref(false);
const compiledPreview = ref<CompiledPreviewData | null>(null);
const pendingAiShot = ref<{ id: string; fields: Record<string, unknown> } | null>(null);

const upstreamCandidates = computed(() => graph.activeEpisodeShots.filter((s) => s.id !== props.shot.id));
const linkedShotRefs = computed(() => graph.shotRefsByShotId[props.shot.id] ?? []);
const defaultVideoModelLabel = computed(() => providers.defaultByModality.video?.modelId ?? '默认视频模型');

function syncFieldsFromShot(s: Shot): void {
  durationSec.value = s.durationSec; shotSize.value = s.shotSize; cameraMove.value = s.cameraMove;
  spatialBlocking.value = s.spatialBlocking; visualPrompt.value = s.visualPrompt;
  dialogueLines.value = s.dialogueLines.map((line) => ({ ...line }));
  continuityMode.value = s.continuityMode; tailFrameFromShotId.value = s.tailFrameFromShotId;
}

function clearDirtyLock(): void { if (syncedShotId.value && isDirty.value) telemetry.setDirtyEntity(syncedShotId.value, false); }

watch(() => props.shot, (next) => {
  if (syncedShotId.value !== next.id) {
    clearDirtyLock(); syncedShotId.value = next.id; baseRevision.value = next.revision; notifiedRevision.value = next.revision;
    syncFieldsFromShot(next); isDirty.value = false; compiledPreview.value = null; promptMode.value = 'edit'; telemetry.selectedShotIds = [next.id];
    return;
  }
  // 后台 SSE 刷新同镜：脏态绝不覆写草稿与 baseRevision，确保乐观锁保护生效
  if (isDirty.value) {
    if (notifiedRevision.value !== next.revision) {
      notifiedRevision.value = next.revision;
      system.pushToast(`后台检测到第 ${next.shotNo} 镜有更新，已保留您的未保存草稿`, 'warn', 3000);
    }
    return;
  }
  if (baseRevision.value !== next.revision) { baseRevision.value = next.revision; notifiedRevision.value = next.revision; syncFieldsFromShot(next); }
}, { immediate: true });

onUnmounted(() => { clearDirtyLock(); telemetry.setFormSummary(null); });
watch([() => props.shot.shotNo, durationSec, shotSize, isDirty], ([no, dur, size, dirty]) => {
  telemetry.setFormSummary(`正在编辑镜头#${no}(时长${dur}s, ${size || '中景'}${dirty ? ', 已修改' : ', 未修改'})`);
}, { immediate: true });

function applyAiShotFields(fields: Record<string, unknown>): void {
  if (typeof fields['visualPrompt'] === 'string') visualPrompt.value = fields['visualPrompt'];
  if (typeof fields['spatialBlocking'] === 'string') spatialBlocking.value = fields['spatialBlocking'];
  if (typeof fields['shotSize'] === 'string') shotSize.value = fields['shotSize'];
  if (typeof fields['cameraMove'] === 'string') cameraMove.value = fields['cameraMove'];
  const rawDur = fields['durationSec'];
  if (typeof rawDur === 'number' && Number.isFinite(rawDur) && rawDur >= 1 && rawDur <= 60) durationSec.value = rawDur;
  markDirty();
}
function adoptPendingAiShot(): void {
  if (!pendingAiShot.value) return;
  applyAiShotFields(pendingAiShot.value.fields);
  bridge.consumeFormFill(pendingAiShot.value.id);
  pendingAiShot.value = null;
  system.pushToast('已采纳 AI 分镜预填参数，请核对后保存', 'success', 2400);
}
function dismissPendingAiShot(): void {
  if (!pendingAiShot.value) return;
  bridge.consumeFormFill(pendingAiShot.value.id);
  pendingAiShot.value = null;
}
watch(() => [bridge.pendingFormFill, props.shot.id] as const, ([fill, shotId]) => {
  if (!fill || fill.formTarget !== 'shot_editor' || (fill.entityId && fill.entityId !== shotId)) return;
  const f = fill.formFields;
  const hasValid = ['visualPrompt', 'spatialBlocking', 'shotSize', 'cameraMove'].some((k) => typeof f[k] === 'string')
    || (typeof f['durationSec'] === 'number' && Number.isFinite(f['durationSec']) && f['durationSec'] >= 1 && f['durationSec'] <= 60);
  if (!hasValid) { bridge.reportFormFillResult(fill.id, 'invalid_target', '未提供有效的分镜编辑预填字段'); return; }
  if (isDirty.value) {
    pendingAiShot.value = { id: fill.id, fields: fill.formFields };
    bridge.reportFormFillResult(fill.id, 'dirty_blocked', '当前分镜存在未保存修改，AI 预填已暂存待确认');
    system.pushToast('当前分镜有未保存修改，AI 预填参数已暂存至顶部待确认', 'warn', 3200);
    return;
  }
  applyAiShotFields(fill.formFields);
  bridge.reportFormFillResult(fill.id, 'applied', '已安全预填分镜参数（未保存）');
  system.pushToast('AI 总导演已预填分镜参数，请核对后保存', 'info', 2600);
}, { immediate: true });

function markDirty(): void {
  if (isDirty.value) return;
  isDirty.value = true;
  telemetry.setDirtyEntity(props.shot.id, true);
}

function handleContinuityModeChange(mode: 'independent' | 'chain_prev_tail'): void {
  continuityMode.value = mode;
  if (mode === 'chain_prev_tail' && !tailFrameFromShotId.value) {
    const prevShot = graph.activeEpisodeShots.filter((s) => s.shotNo < props.shot.shotNo).slice(-1)[0];
    tailFrameFromShotId.value = prevShot?.id ?? upstreamCandidates.value[0]?.id ?? null;
  } else if (mode === 'independent') {
    tailFrameFromShotId.value = null;
  }
  markDirty();
}

function handleTailSourceChange(shotId: string | null): void {
  tailFrameFromShotId.value = shotId;
  markDirty();
}

function addDialogueLine(): void {
  const firstChar = graph.characterAssets[0] ?? null;
  dialogueLines.value.push({ lineId: `line_${Date.now().toString(36)}_${dialogueLines.value.length + 1}`, characterAssetId: firstChar?.id ?? null, speakerName: firstChar?.name ?? '旁白', text: '' });
  markDirty();
}

function removeDialogueLine(idx: number): void {
  dialogueLines.value.splice(idx, 1);
  markDirty();
}

function handleSpeakerChange(line: DialogueLine, assetId: string): void {
  if (!assetId) {
    line.characterAssetId = null;
    if (!line.speakerName.trim()) line.speakerName = '旁白';
  } else {
    const matched = graph.assetsById[assetId];
    line.characterAssetId = assetId;
    if (matched) line.speakerName = matched.name;
  }
  markDirty();
}

function insertAssetMention(asset: Asset): void {
  const token = `${asset.assetType === 'character' ? '@' : '#'}${asset.semanticTag}`;
  const current = visualPrompt.value.trimEnd();
  visualPrompt.value = current ? `${current} ${token} ` : `${token} `;
  promptMode.value = 'edit';
  markDirty();
}

function buildSanitizedDialogues(): DialogueLine[] {
  return sanitizeDialogueLines(dialogueLines.value);
}

async function handleSaveShot(): Promise<boolean> {
  const pid = graph.project?.id;
  if (!pid) return false;
  saving.value = true;
  try {
    const res = await apiRequest<{ receipt: MutationReceipt }>(`/api/v1/studio/shots/${props.shot.id}`, {
      method: 'PATCH',
      body: { durationSec: durationSec.value, shotSize: shotSize.value.trim() || '中景', cameraMove: cameraMove.value.trim() || '固定镜头', spatialBlocking: spatialBlocking.value, visualPrompt: visualPrompt.value, dialogueLines: buildSanitizedDialogues(), continuityMode: continuityMode.value, tailFrameFromShotId: continuityMode.value === 'chain_prev_tail' ? tailFrameFromShotId.value : null, expectedRevision: baseRevision.value ?? props.shot.revision },
    });
    if (res.receipt.status === 'proposed_diff') {
      system.pushToast('检测到并发版本冲突，已生成对比建议卡（原稿零覆写）', 'warn', 3500);
      return false;
    }
    isDirty.value = false;
    telemetry.setDirtyEntity(props.shot.id, false);
    await Promise.all([graph.refreshCurrent(), history.loadHistory(pid)]);
    system.pushToast(`已保存第 ${props.shot.shotNo} 镜`, 'success');
    return true;
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '保存分镜失败', 'error', 3500);
    return false;
  } finally {
    saving.value = false;
  }
}

async function handleCompilePreview(): Promise<void> {
  if (isDirty.value && !(await handleSaveShot())) return;
  compiling.value = true;
  try {
    compiledPreview.value = await apiRequest<CompiledPreviewData>(`/api/v1/studio/shots/${props.shot.id}/compile-preview`, { method: 'POST', body: {} });
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '编译下发预览失败', 'error', 3500);
  } finally {
    compiling.value = false;
  }
}

function switchPromptMode(mode: 'edit' | 'preview'): void {
  promptMode.value = mode;
  if (mode === 'preview') void handleCompilePreview();
}

async function handleExtractTailFrame(): Promise<void> {
  if (isDirty.value && !(await handleSaveShot())) return;
  extractingTail.value = true;
  try {
    await apiRequest(`/api/v1/studio/shots/${props.shot.id}/extract-tail-frame`, { method: 'POST' });
    system.pushToast('已派发上游尾帧抽帧任务', 'info', 2600);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '抽取上游尾帧失败', 'error', 3500);
  } finally {
    extractingTail.value = false;
  }
}

async function handleDeleteShot(): Promise<void> {
  const pid = graph.project?.id;
  if (!pid) return;
  try {
    await apiRequest(`/api/v1/studio/shots/${props.shot.id}`, { method: 'DELETE' });
    await Promise.all([graph.refreshCurrent(), history.loadHistory(pid)]);
    system.pushToast(`已删除第 ${props.shot.shotNo} 镜（可按 ⌘Z 恢复）`, 'info');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '删除分镜失败', 'error', 3500);
  }
}
</script>

<template>
  <div class="flex min-h-0 min-w-0 flex-1 overflow-hidden">
    <!-- 中栏：剧情描述、内联台词与 Hero 视频提示词编辑器 -->
    <section class="cd-card flex min-h-0 min-w-[296px] flex-1 flex-col overflow-hidden">
      <div class="flex shrink-0 items-center justify-between gap-2.5 border-b border-[var(--cd-border)] px-4 py-3">
        <div class="flex items-center gap-2">
          <span class="text-[15px] font-semibold tracking-tight text-[var(--cd-text-primary)]">第 {{ shot.shotNo }} 镜脚本与提示词</span>
          <span v-if="isDirty" class="cd-pill cd-pill-warn">未保存</span>
        </div>
        <div class="flex items-center gap-2">
          <button type="button" class="cd-btn cd-btn-primary cd-btn-sm" :disabled="saving || !isDirty" @click="handleSaveShot">
            <Save class="h-3.5 w-3.5" /><span>{{ saving ? '保存中...' : '保存' }}</span>
          </button>
          <button type="button" class="cd-btn cd-btn-ghost cd-btn-sm !px-2 hover:!text-[var(--cd-danger)]" title="删除此镜" @click="handleDeleteShot">
            <Trash2 class="h-4 w-4" />
          </button>
        </div>
      </div>

      <div class="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
        <div v-if="pendingAiShot" class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--cd-warn)]/40 bg-[var(--cd-warn-bg)] px-3 py-2 text-[12.5px]">
          <span class="font-medium text-[var(--cd-warn)]">AI 总导演推送了分镜参数预填（当前有未保存修改，未覆盖）</span>
          <div class="flex items-center gap-1.5">
            <button type="button" class="cd-btn cd-btn-primary cd-btn-sm !h-7 !px-2.5 !text-[12px]" @click="adoptPendingAiShot">采纳 AI 预填</button>
            <button type="button" class="cd-btn cd-btn-ghost cd-btn-sm !h-7 !px-2 !text-[12px]" @click="dismissPendingAiShot">忽略</button>
          </div>
        </div>
        <div class="grid grid-cols-3 gap-3">
          <label class="flex flex-col gap-1.5">
            <span class="text-[12.5px] font-medium text-[var(--cd-text-secondary)]">景别</span>
            <input v-model="shotSize" type="text" class="cd-input !h-9" @input="markDirty" />
          </label>
          <label class="flex flex-col gap-1.5">
            <span class="text-[12.5px] font-medium text-[var(--cd-text-secondary)]">镜头动作 / 运镜</span>
            <input v-model="cameraMove" type="text" class="cd-input !h-9" @input="markDirty" />
          </label>
          <label class="flex flex-col gap-1.5">
            <span class="text-[12.5px] font-medium text-[var(--cd-text-secondary)]">时长（秒）</span>
            <input v-model.number="durationSec" type="number" min="1" max="60" step="0.5" class="cd-input !h-9 font-mono" @input="markDirty" />
          </label>
        </div>

        <label class="flex flex-col gap-1.5">
          <span class="text-[12.5px] font-medium text-[var(--cd-text-secondary)]">空间调度与站位（多人同框防串脸）</span>
          <input v-model="spatialBlocking" type="text" placeholder="如：左侧前景 @陆小凡 持剑在前，右侧中景 @苏灵儿 提灯呼应" class="cd-input !h-9" @input="markDirty" />
        </label>

        <!-- Hero 视频提示词卡片 -->
        <div class="cd-card-hero overflow-hidden">
          <div class="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--cd-border)] bg-[var(--cd-bg-card)]/75 px-3.5 py-2.5">
            <span class="flex items-center gap-2 text-[14px] font-semibold text-[var(--cd-text-primary)]">
              <Sparkles class="h-4 w-4 text-[var(--cd-accent-text)]" /><span>视频画面提示词</span>
            </span>
            <div class="flex items-center gap-2">
              <div class="cd-seg !p-0.5">
                <button type="button" class="cd-seg-btn !h-7 !px-2.5 !text-[12px]" :class="{ 'cd-seg-btn-active': promptMode === 'edit' }" @click="switchPromptMode('edit')">
                  <Pencil class="h-3.5 w-3.5" /><span>原文编辑</span>
                </button>
                <button type="button" class="cd-seg-btn !h-7 !px-2.5 !text-[12px]" :class="{ 'cd-seg-btn-active': promptMode === 'preview' }" @click="switchPromptMode('preview')">
                  <Eye class="h-3.5 w-3.5" /><span>下发预览</span>
                </button>
              </div>
              <button v-if="promptMode === 'preview'" type="button" class="cd-btn cd-btn-ghost cd-btn-sm !h-7 !px-2" :disabled="compiling" @click="handleCompilePreview">
                <RefreshCw class="h-3.5 w-3.5" :class="{ 'animate-spin': compiling }" />
              </button>
            </div>
          </div>

          <div class="space-y-3 p-3.5">
            <MentionEditor v-if="promptMode === 'edit'" v-model="visualPrompt" :assets="graph.assetList" :rows="5" @dirty="markDirty" />
            <div v-else class="space-y-2.5">
              <div v-if="compiling" class="py-5 text-center text-[13px] text-[var(--cd-text-muted)]">正在编译下发参数与参考槽...</div>
              <template v-else-if="compiledPreview">
                <div class="flex flex-wrap items-center gap-2 font-mono text-[12px]">
                  <span class="cd-pill cd-pill-accent"><Code2 class="h-3.5 w-3.5" />{{ compiledPreview.modelId }}</span>
                  <span class="cd-pill">{{ compiledPreview.dialect }}</span>
                  <span class="cd-pill">{{ compiledPreview.resolvedDurationSec }}s</span>
                </div>
                <div v-if="compiledPreview.orderedImageSlots.length > 0" class="flex flex-wrap gap-1.5">
                  <span v-for="slot in compiledPreview.orderedImageSlots" :key="slot.index" class="cd-pill cd-pill-ok font-mono">
                    @图片{{ slot.index }} · {{ slot.label }}
                  </span>
                </div>
                <pre class="whitespace-pre-wrap rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-input)] p-3 font-mono text-[13px] leading-relaxed text-[var(--cd-text-primary)]">{{ compiledPreview.compiledPrompt }}</pre>
                <div v-if="compiledPreview.warnings.length > 0" class="rounded-xl border border-[var(--cd-warn)]/35 bg-[var(--cd-warn-bg)] px-3 py-2 text-[12.5px] text-[var(--cd-warn)]">
                  {{ compiledPreview.warnings.join('；') }}
                </div>
              </template>
            </div>

            <div class="space-y-2 border-t border-[var(--cd-border-subtle)] pt-2.5">
              <div v-if="linkedShotRefs.length > 0" class="flex flex-wrap items-center gap-1.5">
                <span class="text-[12px] text-[var(--cd-text-muted)]">已绑定参考：</span>
                <span v-for="refItem in linkedShotRefs" :key="refItem.id" class="cd-pill cd-pill-accent">
                  {{ graph.assetsById[refItem.assetId]?.assetType === 'character' ? '@' : '#' }}{{ graph.assetsById[refItem.assetId]?.semanticTag ?? refItem.assetId }}
                  <template v-if="refItem.wardrobeId && graph.wardrobesById[refItem.wardrobeId]"> · {{ graph.wardrobesById[refItem.wardrobeId]!.name }}</template>
                </span>
              </div>
              <div v-if="graph.assetList.length > 0" class="flex flex-wrap items-center gap-1.5">
                <span class="text-[12px] text-[var(--cd-text-muted)]">点击插入：</span>
                <button
                  v-for="a in graph.assetList.slice(0, 10)"
                  :key="a.id"
                  type="button"
                  class="rounded-full border border-[var(--cd-border)] bg-[var(--cd-bg-card)] px-2.5 py-0.5 font-mono text-[12px] text-[var(--cd-text-secondary)] transition hover:border-[var(--cd-accent-border)] hover:text-[var(--cd-accent-text)]"
                  @click="insertAssetMention(a)"
                >
                  {{ a.assetType === 'character' ? '@' : '#' }}{{ a.semanticTag }}
                </button>
              </div>
            </div>
          </div>
        </div>

        <ShotDialogueEditor :lines="dialogueLines" :shot-duration-sec="durationSec" @add="addDialogueLine" @remove="removeDialogueLine" @speaker-change="handleSpeakerChange" @dirty="markDirty" />
      </div>
    </section>

    <StudioSplitter orientation="vertical" :hud-text="`${effectiveRightWidthPx}px`" @drag-delta="(d) => (rightWidthPx = Math.min(620, Math.max(296, rightWidthPx - d)))" />

    <div class="flex min-h-0 shrink-0 flex-col overflow-hidden" :style="{ width: `${effectiveRightWidthPx}px` }">
      <ShotCinemaStage :shot="shot" :shot-index="shotIndex" :total-shots="totalShots" :continuity-mode="continuityMode" :tail-frame-from-shot-id="tailFrameFromShotId" :upstream-candidates="upstreamCandidates" :extracting-tail="extractingTail" :default-video-model-label="defaultVideoModelLabel" @navigate="(d) => emit('navigate', d)" @change-continuity-mode="handleContinuityModeChange" @change-tail-source="handleTailSourceChange" @extract-tail="handleExtractTailFrame" @generate-single="(k) => emit('generate-single', k)" />
    </div>
  </div>
</template>
