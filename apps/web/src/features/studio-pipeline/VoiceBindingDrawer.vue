<script setup lang="ts">
import type { Asset, TtsDurationMode } from '@cutdesk/shared';
import { AudioLines, ChevronDown, ChevronUp, Loader2, Play, RefreshCw, Save, Search, Sparkles, Unlink } from 'lucide-vue-next';
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useDirectorBridgeStore } from '../../stores/director-bridge.store.js';
import { useHistoryStore } from '../../stores/history.store.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import { applyVoiceBindingPrefill } from './useAssetDirectorBridge.js';
import VoiceSearchPicker from './VoiceSearchPicker.vue';
import {
  buildVoiceBindingPayload, fetchCharacterVoiceSuggest, fetchTtsChannels, formatVoiceGender,
  previewTtsVoice, sanitizeTargetDurationSec, saveAssetVoiceBinding, stopExclusiveSampleAudio,
  type CharacterVoiceSuggestion, type ScoredVoiceCandidate, type TtsChannelWithVoices, type TtsPreviewResponse,
} from './voice-tts-api.js';

const STYLE_CHIPS = ['冷静克制', '温柔细腻', '霸气威严', '紧张低沉'] as const;
const DURATION_PRESETS = [3, 5, 8, 10, 15] as const;
const DURATION_MODES: ReadonlyArray<{ id: TtsDurationMode; label: string }> = [
  { id: 'natural', label: '自然语速' },
  { id: 'fit', label: '精准控时·保音高' },
  { id: 'stretch', label: '拉伸铺满' },
];

const props = defineProps<{ asset: Asset }>();
const bridge = useDirectorBridgeStore();
const graph = useProjectGraphStore();
const history = useHistoryStore();
const system = useSystemStore();

const channels = ref<TtsChannelWithVoices[]>([]);
const channelsLoaded = ref(false);
const loadingChannels = ref(false);
const selectedConfigId = ref('');
const selectedVoiceId = ref('');
const selectedVoiceName = ref('');
const customVoiceMode = ref(false);
const pickerOpen = ref(false);
const baseSpeed = ref(1.0);
const stylePrompt = ref('');
const durationMode = ref<TtsDurationMode>('natural');
const targetDurationSec = ref<number | null>(null);
const previewText = ref('山门阵眼已破，这一战你不可独行！');
const previewAudioUrl = ref<string | null>(null);
const previewMetrics = ref<Omit<TtsPreviewResponse, 'audioBase64' | 'mimeType'> | null>(null);
const previewAudioRef = ref<HTMLAudioElement | null>(null);
const previewing = ref(false);
const suggesting = ref(false);
const saving = ref(false);
const suggestion = ref<CharacterVoiceSuggestion | null>(null);

const activeChannel = computed(() => channels.value.find((c) => c.providerConfigId === selectedConfigId.value) ?? null);
const isVoiceInChannelList = computed(() => Boolean(activeChannel.value?.voices.some((v) => v.voiceId === selectedVoiceId.value)));
const displayVoiceName = computed(() => {
  if (selectedVoiceName.value.trim()) return selectedVoiceName.value.trim();
  return activeChannel.value?.voices.find((v) => v.voiceId === selectedVoiceId.value)?.name ?? '';
});

function stopPreviewAudio(): void {
  if (!previewAudioRef.value) return;
  previewAudioRef.value.pause();
  previewAudioRef.value.currentTime = 0;
}

function syncFromAsset(): void {
  stopPreviewAudio();
  stopExclusiveSampleAudio();
  const vb = props.asset.voiceBinding;
  const nextCfgId = vb?.providerConfigId ?? channels.value[0]?.providerConfigId ?? '';
  const ch = channels.value.find((c) => c.providerConfigId === nextCfgId);
  const nextVoiceId = vb?.voiceId ?? ch?.voices[0]?.voiceId ?? '';
  const safeDur = sanitizeTargetDurationSec(vb?.targetDurationSec);
  selectedConfigId.value = nextCfgId;
  selectedVoiceId.value = nextVoiceId;
  selectedVoiceName.value = vb?.voiceName ?? ch?.voices.find((v) => v.voiceId === nextVoiceId)?.name ?? '';
  customVoiceMode.value = false;
  baseSpeed.value = vb?.baseSpeed ?? 1.0;
  stylePrompt.value = vb?.stylePrompt ?? '';
  targetDurationSec.value = safeDur;
  durationMode.value = vb?.durationMode ?? (safeDur !== null ? 'fit' : 'natural');
  previewAudioUrl.value = null;
  previewMetrics.value = null;
}

function handleChannelChange(): void {
  const voices = activeChannel.value?.voices ?? [];
  if (!customVoiceMode.value && voices.length > 0 && !voices.some((v) => v.voiceId === selectedVoiceId.value)) {
    selectedVoiceId.value = voices[0]!.voiceId;
    selectedVoiceName.value = voices[0]!.name;
  }
}

function handleVoiceSelectChange(): void {
  const matched = activeChannel.value?.voices.find((v) => v.voiceId === selectedVoiceId.value);
  if (matched) selectedVoiceName.value = matched.name;
}

function pickVoice(voiceId: string, voiceName: string): void {
  selectedVoiceId.value = voiceId;
  selectedVoiceName.value = voiceName;
  customVoiceMode.value = false;
}

const applyCandidate = (cand: ScoredVoiceCandidate) => pickVoice(cand.voiceId, cand.name);
const setDurationMode = (mode: TtsDurationMode) => { durationMode.value = mode; if (mode !== 'natural' && targetDurationSec.value === null) targetDurationSec.value = 5; };
const handleTargetDurationInput = (event: Event) => { const raw = (event.target as HTMLInputElement).value.trim(); targetDurationSec.value = raw === '' ? null : Number(raw); };

async function loadTtsChannels(): Promise<void> {
  loadingChannels.value = true;
  try {
    channels.value = await fetchTtsChannels();
    syncFromAsset();
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '读取配音渠道失败', 'error', 3500);
  } finally {
    loadingChannels.value = false;
    channelsLoaded.value = true;
  }
}

async function handleSuggestVoice(): Promise<void> {
  suggesting.value = true;
  try {
    const res = await fetchCharacterVoiceSuggest(props.asset.id, { providerConfigId: selectedConfigId.value || undefined });
    suggestion.value = res;
    selectedConfigId.value = res.providerConfigId;
    pickVoice(res.voiceId, res.voiceName);
    baseSpeed.value = res.baseSpeed;
    stylePrompt.value = res.stylePrompt;
    if (res.sampleText.trim()) previewText.value = res.sampleText.trim();
    system.pushToast(`已推荐「${res.voiceName}」(${res.archetype})`, 'success', 2800);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '按剧本推荐音色失败', 'error', 3500);
  } finally {
    suggesting.value = false;
  }
}

async function handlePreviewVoice(): Promise<void> {
  if (!selectedConfigId.value || !selectedVoiceId.value.trim()) {
    system.pushToast('请先选择 TTS 渠道与音色 ID', 'warn', 2500);
    return;
  }
  const safeTarget = durationMode.value === 'natural' ? null : sanitizeTargetDurationSec(targetDurationSec.value);
  if (durationMode.value !== 'natural' && safeTarget === null) {
    system.pushToast('控时模式请填写 0.5 ~ 60 秒之间的目标时长', 'warn', 2600);
    return;
  }
  stopExclusiveSampleAudio();
  previewing.value = true;
  try {
    const res = await previewTtsVoice({
      providerConfigId: selectedConfigId.value,
      voiceId: selectedVoiceId.value.trim(),
      text: previewText.value.trim() || '你好，这是一段角色试听台词。',
      speed: baseSpeed.value,
      ...(stylePrompt.value.trim() ? { stylePrompt: stylePrompt.value.trim() } : {}),
      targetDurationSec: safeTarget,
      durationMode: safeTarget !== null ? durationMode.value : 'natural',
    });
    previewAudioUrl.value = `data:${res.mimeType};base64,${res.audioBase64}`;
    previewMetrics.value = { durationMs: res.durationMs, actualDurationSec: res.actualDurationSec, targetDurationSec: res.targetDurationSec, appliedSpeed: res.appliedSpeed, durationAdjusted: res.durationAdjusted };
    system.pushToast('试听音频已就绪', 'success', 2000);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '配音试听失败', 'error', 3500);
  } finally {
    previewing.value = false;
  }
}

async function persistVoiceBinding(nextBinding: ReturnType<typeof buildVoiceBindingPayload> | null, toastText: string, tone: 'success' | 'info'): Promise<void> {
  saving.value = true;
  try {
    await saveAssetVoiceBinding(props.asset.id, nextBinding);
    const pid = graph.project?.id;
    await Promise.all([graph.refreshCurrent(), ...(pid ? [history.loadHistory(pid)] : [])]);
    system.pushToast(toastText, tone);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '更新音色绑定失败', 'error', 3500);
  } finally {
    saving.value = false;
  }
}

async function handleSaveBinding(): Promise<void> {
  if (!selectedConfigId.value || !selectedVoiceId.value.trim()) {
    system.pushToast('请先选择有效的 TTS 渠道与音色', 'warn', 2500);
    return;
  }
  if (durationMode.value !== 'natural' && sanitizeTargetDurationSec(targetDurationSec.value) === null) {
    system.pushToast('控时模式请填写 0.5 ~ 60 秒之间的目标时长', 'warn', 2600);
    return;
  }
  const binding = buildVoiceBindingPayload({ providerConfigId: selectedConfigId.value, voiceId: selectedVoiceId.value, voiceName: displayVoiceName.value, baseSpeed: baseSpeed.value, stylePrompt: stylePrompt.value, targetDurationSec: targetDurationSec.value, durationMode: durationMode.value });
  await persistVoiceBinding(binding, `已绑定「${props.asset.name}」专属音色`, 'success');
}

const handleUnbindVoice = () => persistVoiceBinding(null, `已解绑「${props.asset.name}」的音色`, 'info');
const { onKeydown: onPreviewEnter } = useImeSafeEnter({ onSubmit: () => void handlePreviewVoice() });

watch(() => props.asset.id, () => {
  suggestion.value = null;
  pickerOpen.value = false;
  syncFromAsset();
});
watch(() => props.asset.revision, syncFromAsset);
watch(() => [bridge.pendingFormFill, props.asset.id, channelsLoaded.value] as const, ([fill, assetId, ready]) => {
  if (!ready || !fill || fill.formTarget !== 'voice_binding' || (fill.entityId && fill.entityId !== assetId)) return;
  const f = fill.formFields;
  const hasValid = ['providerConfigId', 'voiceId', 'voiceName', 'stylePrompt', 'baseSpeed', 'durationMode', 'targetDurationSec'].some((k) => f[k] !== undefined);
  if (!hasValid) {
    bridge.reportFormFillResult(fill.id, 'invalid_target', '未提供有效的角色音色预填字段');
    return;
  }
  applyVoiceBindingPrefill(fill.formFields, { selectedConfigId, selectedVoiceId, selectedVoiceName, baseSpeed, stylePrompt, durationMode, targetDurationSec });
  pickerOpen.value = true;
  bridge.reportFormFillResult(fill.id, 'applied', '已安全预填角色音色配置（未保存）');
  system.pushToast('AI 总导演已预填角色音色配置，请试听核对后绑定', 'info', 2800);
}, { immediate: true });
onMounted(() => void loadTtsChannels());
onUnmounted(() => {
  stopPreviewAudio();
  stopExclusiveSampleAudio();
});
</script>

<template>
  <div class="space-y-4 rounded-2xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)]/65 p-5 shadow-[var(--cd-shadow-card)]">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="flex flex-wrap items-center gap-2.5">
        <span class="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--cd-ok-bg)] text-[var(--cd-ok)]"><AudioLines class="h-4 w-4" /></span>
        <span class="text-[15px] font-semibold text-[var(--cd-text-primary)]">角色配音音色</span>
        <span v-if="asset.voiceBinding" class="cd-pill cd-pill-ok !py-0.5 text-[11.5px]">{{ asset.voiceBinding.voiceName || '已绑定' }}</span>
        <span v-else class="cd-pill !py-0.5 text-[11.5px] text-[var(--cd-text-muted)]">未绑定</span>
      </div>
      <div v-if="channels.length > 0" class="flex flex-wrap items-center gap-2">
        <button type="button" class="cd-btn cd-btn-sm" :disabled="suggesting" @click="handleSuggestVoice">
          <Loader2 v-if="suggesting" class="h-3.5 w-3.5 animate-spin" /><Sparkles v-else class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" />
          <span>{{ suggesting ? '分析剧本中...' : 'AI 剧本推荐' }}</span>
        </button>
        <button type="button" class="cd-btn cd-btn-ghost cd-btn-sm !px-2.5" :disabled="loadingChannels" title="刷新音色列表" @click="loadTtsChannels"><RefreshCw class="h-3.5 w-3.5" :class="{ 'animate-spin': loadingChannels }" /></button>
      </div>
    </div>

    <div v-if="channels.length === 0" class="rounded-xl border border-dashed border-[var(--cd-border)] px-4 py-4 text-[13px] leading-relaxed text-[var(--cd-text-muted)]">
      设置中心尚未启用配音渠道，请先前往「设置中心」配置并启用 TTS 渠道。
    </div>

    <template v-else>
      <div v-if="suggestion" class="space-y-2.5 rounded-xl border border-[var(--cd-accent-border)]/45 bg-[var(--cd-accent-muted)]/35 px-4 py-3">
        <div class="flex flex-wrap items-center gap-2 text-[12px]">
          <span class="cd-pill cd-pill-accent !py-0">{{ formatVoiceGender(suggestion.gender) }}</span>
          <span class="cd-pill !py-0">{{ suggestion.archetype }}</span>
          <span class="leading-relaxed text-[var(--cd-text-secondary)]">{{ suggestion.reason }}</span>
        </div>
        <div v-if="suggestion.candidates.length > 0" class="flex flex-wrap items-center gap-1.5">
          <span class="text-[11.5px] text-[var(--cd-text-muted)]">候选切换：</span>
          <button v-for="cand in suggestion.candidates.slice(0, 6)" :key="cand.voiceId" type="button" class="rounded-full border px-2.5 py-0.5 text-[11.5px] transition" :class="selectedVoiceId === cand.voiceId ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] font-medium text-[var(--cd-accent-text)]' : 'border-[var(--cd-border)] bg-[var(--cd-bg-card)] text-[var(--cd-text-secondary)] hover:border-[var(--cd-border-strong)]'" @click="applyCandidate(cand)">
            {{ cand.name }}<span v-if="cand.alreadyUsed" class="ml-1 text-[10px] text-[var(--cd-warn)]">已用</span>
          </button>
        </div>
      </div>

      <div class="space-y-3">
        <div class="grid grid-cols-1 gap-4 md:grid-cols-2">
          <label class="flex flex-col gap-1.5">
            <span class="text-[12.5px] font-medium text-[var(--cd-text-secondary)]">TTS 渠道</span>
            <select v-model="selectedConfigId" class="cd-select !h-9 !text-[13px]" @change="handleChannelChange">
              <option v-for="ch in channels" :key="ch.providerConfigId" :value="ch.providerConfigId">{{ ch.name }}</option>
            </select>
          </label>
          <div class="flex flex-col gap-1.5">
            <div class="flex items-center justify-between gap-2">
              <span class="text-[12.5px] font-medium text-[var(--cd-text-secondary)]">音色 / 克隆 ID</span>
              <label class="flex cursor-pointer items-center gap-1.5 text-[11.5px] text-[var(--cd-text-muted)] hover:text-[var(--cd-text-primary)]"><input v-model="customVoiceMode" type="checkbox" class="h-3.5 w-3.5 accent-[var(--cd-accent)]" /><span>手动输入 ID</span></label>
            </div>
            <select v-if="!customVoiceMode && activeChannel && activeChannel.voices.length > 0" v-model="selectedVoiceId" class="cd-select !h-9 !text-[13px]" @change="handleVoiceSelectChange">
              <option v-if="selectedVoiceId && !isVoiceInChannelList" :value="selectedVoiceId">{{ displayVoiceName || selectedVoiceId }}</option>
              <option v-for="v in activeChannel.voices" :key="v.voiceId" :value="v.voiceId">{{ v.name }}</option>
            </select>
            <input v-else v-model="selectedVoiceId" type="text" placeholder="输入音色 ID 或克隆 ID" class="cd-input !h-9 font-mono !text-[13px]" />
          </div>
        </div>

        <div class="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-[var(--cd-border-subtle)] bg-[var(--cd-bg-card)]/60 px-3.5 py-2.5 text-[12.5px]">
          <div class="flex min-w-0 flex-1 items-center gap-2">
            <span class="shrink-0 text-[var(--cd-text-muted)]">当前所选</span>
            <span class="truncate font-medium text-[var(--cd-text-primary)]">{{ displayVoiceName || '未命名音色' }}</span>
            <span v-if="selectedVoiceId" class="hidden truncate font-mono text-[11.5px] text-[var(--cd-text-muted)] sm:inline">{{ selectedVoiceId }}</span>
          </div>
          <button type="button" class="cd-btn cd-btn-ghost cd-btn-sm !h-7 !px-2.5 !text-[12px]" @click="pickerOpen = !pickerOpen">
            <Search class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" /><span>{{ pickerOpen ? '收起音色库' : '搜索音色库' }}</span>
            <ChevronUp v-if="pickerOpen" class="h-3.5 w-3.5" /><ChevronDown v-else class="h-3.5 w-3.5" />
          </button>
        </div>

        <VoiceSearchPicker v-if="pickerOpen && activeChannel" :provider-config-id="activeChannel.providerConfigId" :provider-id="activeChannel.providerId" :selected-voice-id="selectedVoiceId" @select="(v) => pickVoice(v.voiceId, v.voiceName)" />
      </div>

      <div class="grid grid-cols-1 gap-4 rounded-xl border border-[var(--cd-border-subtle)] bg-[var(--cd-bg-card)]/55 p-4 lg:grid-cols-2 lg:gap-5">
        <div class="flex flex-col gap-2">
          <span class="text-[12.5px] font-medium text-[var(--cd-text-secondary)]">情感语气词（可选）</span>
          <input v-model="stylePrompt" type="text" placeholder="如：清冷克制、略带低沉压迫感" class="cd-input !h-9 !text-[13px]" />
          <div class="flex flex-wrap items-center gap-1.5 pt-0.5">
            <button v-for="chip in STYLE_CHIPS" :key="chip" type="button" class="rounded-full border px-2.5 py-0.5 text-[11.5px] transition" :class="stylePrompt === chip ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] font-medium text-[var(--cd-accent-text)]' : 'border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] text-[var(--cd-text-secondary)] hover:border-[var(--cd-accent-border)] hover:text-[var(--cd-accent-text)]'" @click="stylePrompt = chip">{{ chip }}</button>
          </div>
        </div>

        <div class="flex flex-col justify-between gap-3.5 border-t border-[var(--cd-border-subtle)] pt-3.5 lg:border-l lg:border-t-0 lg:pl-5 lg:pt-0">
          <div class="space-y-1.5">
            <div class="flex items-center justify-between text-[12.5px]">
              <span class="font-medium text-[var(--cd-text-secondary)]">基准语速</span>
              <span class="font-mono font-medium tabular-nums text-[var(--cd-accent-text)]">{{ baseSpeed.toFixed(2) }}x</span>
            </div>
            <input v-model.number="baseSpeed" type="range" min="0.5" max="2" step="0.05" class="w-full accent-[var(--cd-accent)]" />
          </div>

          <div class="space-y-2">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="text-[12.5px] font-medium text-[var(--cd-text-secondary)]">生成声音时长</span>
              <div class="cd-seg !p-0.5">
                <button v-for="m in DURATION_MODES" :key="m.id" type="button" class="cd-seg-btn !h-7 !px-2.5 !text-[11.5px]" :class="{ 'cd-seg-btn-active': durationMode === m.id }" @click="setDurationMode(m.id)">{{ m.label }}</button>
              </div>
            </div>
            <div v-if="durationMode !== 'natural'" class="flex flex-wrap items-center gap-2 pt-0.5">
              <input :value="targetDurationSec ?? ''" type="number" min="0.5" max="60" step="0.5" placeholder="秒数" class="cd-input !h-8 !w-20 font-mono !text-[12.5px]" @input="handleTargetDurationInput" />
              <span class="text-[12px] text-[var(--cd-text-muted)]">秒</span>
              <div class="flex flex-wrap items-center gap-1.5">
                <button v-for="sec in DURATION_PRESETS" :key="sec" type="button" class="rounded-full border px-2.5 py-0.5 font-mono text-[11.5px] transition" :class="targetDurationSec === sec ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]' : 'border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] text-[var(--cd-text-secondary)]'" @click="targetDurationSec = sec">{{ sec }}s</button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div class="space-y-3 border-t border-[var(--cd-border-subtle)] pt-4">
        <div class="flex flex-col gap-2.5 sm:flex-row sm:items-center">
          <input v-model="previewText" type="text" placeholder="输入试听台词，按回车快速试听..." class="cd-input !h-9 flex-1 !text-[13px]" @keydown="onPreviewEnter" />
          <button type="button" class="cd-btn cd-btn-sm !h-9 shrink-0 !px-3.5" :disabled="previewing" @click="handlePreviewVoice"><Play class="h-3.5 w-3.5 text-[var(--cd-ok)]" /><span>{{ previewing ? '合成中...' : '试听效果' }}</span></button>
        </div>
        <div v-if="previewAudioUrl" class="flex flex-wrap items-center gap-3 rounded-xl bg-[var(--cd-bg-card)]/70 px-3 py-2">
          <audio ref="previewAudioRef" :src="previewAudioUrl" controls class="h-8 min-w-[200px] flex-1" />
          <span v-if="previewMetrics" class="cd-pill cd-pill-ok font-mono text-[11.5px]">
            实测 {{ previewMetrics.actualDurationSec.toFixed(2) }}s
            <template v-if="previewMetrics.targetDurationSec !== null"> · 目标 {{ previewMetrics.targetDurationSec }}s · {{ previewMetrics.durationAdjusted ? '已保音高控时' : '自然命中' }}</template>
            <template v-else> · 语速 {{ previewMetrics.appliedSpeed.toFixed(2) }}x</template>
          </span>
        </div>
        <div class="flex flex-wrap items-center justify-between gap-3 pt-0.5">
          <span class="text-[12px] text-[var(--cd-text-muted)]">台词框支持回车快速试听，满意后点击保存绑定至该角色。</span>
          <div class="flex items-center gap-2">
            <button v-if="asset.voiceBinding" type="button" class="cd-btn cd-btn-danger cd-btn-sm !h-9 !px-3" :disabled="saving" @click="handleUnbindVoice"><Unlink class="h-3.5 w-3.5" /><span>解绑音色</span></button>
            <button type="button" class="cd-btn cd-btn-primary cd-btn-sm !h-9 !px-4" :disabled="saving" @click="handleSaveBinding"><Save class="h-3.5 w-3.5" /><span>{{ saving ? '保存中...' : '保存绑定' }}</span></button>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>
