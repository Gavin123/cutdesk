<script setup lang="ts">
import { Check, ChevronLeft, ChevronRight, KeyRound, Loader2, RefreshCw, Search, Square, Volume2 } from 'lucide-vue-next';
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useSystemStore } from '../../stores/system.store.js';
import {
  formatVoiceGender,
  formatVoiceTaskCount,
  isFishCloneVoiceId,
  playExclusiveSampleAudio,
  searchTtsVoices,
  stopExclusiveSampleAudio,
  type TtsVoiceItem,
} from './voice-tts-api.js';

const QUICK_TAGS = ['女声', '男声', '御姐', '少女', '少年', '大叔', '古风', '温柔', '霸总', '旁白'] as const;
const LANGUAGE_OPTIONS = [
  { value: '', label: '全部语种' },
  { value: 'zh', label: '中文' },
  { value: 'en', label: '英文' },
  { value: 'ja', label: '日语' },
] as const;

const props = defineProps<{ providerConfigId: string; providerId: string; selectedVoiceId: string }>();
const emit = defineEmits<{ (e: 'select', voice: { voiceId: string; voiceName: string }): void }>();
const system = useSystemStore();

const query = ref('');
const language = ref('');
const activeTag = ref('');
const selfOnly = ref(false);
const page = ref(1);
const pageSize = 12;
const loading = ref(false);
const cached = ref(false);
const errorMsg = ref('');
const voices = ref<TtsVoiceItem[]>([]);
const playingVoiceId = ref<string | null>(null);

let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let requestSeq = 0;

const isFishChannel = computed(() => props.providerId === 'fish-audio');
const detectedCloneId = computed(() => (isFishCloneVoiceId(query.value) ? query.value.trim() : ''));
const hasNextPage = computed(() => voices.value.length >= pageSize);

function clearDebounceTimer(): void {
  if (!debounceTimer) return;
  clearTimeout(debounceTimer);
  debounceTimer = null;
}

async function runSearch(options?: { resetPage?: boolean; refresh?: boolean }): Promise<void> {
  if (!props.providerConfigId) return;
  if (options?.resetPage) page.value = 1;
  const currentSeq = ++requestSeq;
  loading.value = true;
  errorMsg.value = '';
  try {
    const res = await searchTtsVoices({
      providerConfigId: props.providerConfigId,
      q: query.value.trim() || undefined,
      language: language.value || undefined,
      tag: activeTag.value || undefined,
      selfOnly: isFishChannel.value ? selfOnly.value : false,
      page: page.value,
      pageSize,
      refresh: options?.refresh,
    });
    if (currentSeq !== requestSeq) return;
    voices.value = res.voices;
    cached.value = res.cached;
  } catch (err) {
    if (currentSeq !== requestSeq) return;
    errorMsg.value = err instanceof Error ? err.message : '搜索音色失败';
    voices.value = [];
  } finally {
    if (currentSeq === requestSeq) loading.value = false;
  }
}

function scheduleDebouncedSearch(): void {
  clearDebounceTimer();
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    void runSearch({ resetPage: true });
  }, 300);
}

function toggleTag(tag: string): void {
  activeTag.value = activeTag.value === tag ? '' : tag;
  clearDebounceTimer();
  void runSearch({ resetPage: true });
}

function handleFilterChange(): void {
  clearDebounceTimer();
  void runSearch({ resetPage: true });
}

function goPage(delta: -1 | 1): void {
  const next = page.value + delta;
  if (next < 1) return;
  page.value = next;
  void runSearch();
}

function applyDetectedCloneId(): void {
  const id = detectedCloneId.value;
  if (!id) return;
  emit('select', { voiceId: id, voiceName: `克隆音色 ${id.slice(0, 8)}` });
  system.pushToast(`已应用克隆音色 ID：${id.slice(0, 10)}...`, 'success', 2200);
}

function selectVoice(voice: TtsVoiceItem): void {
  emit('select', { voiceId: voice.voiceId, voiceName: voice.name });
}

function toggleSamplePlay(voice: TtsVoiceItem): void {
  if (!voice.previewUrl) return;
  const audioKey = `${props.providerConfigId}:${voice.voiceId}`;
  if (playingVoiceId.value === voice.voiceId) {
    stopExclusiveSampleAudio(audioKey);
    playingVoiceId.value = null;
    return;
  }
  playingVoiceId.value = voice.voiceId;
  playExclusiveSampleAudio(audioKey, voice.previewUrl, {
    onStop: () => {
      if (playingVoiceId.value === voice.voiceId) playingVoiceId.value = null;
    },
    onError: (msg) => system.pushToast(msg, 'warn', 2800),
  });
}

const { onKeydown: onSearchEnter } = useImeSafeEnter({
  onSubmit: () => {
    clearDebounceTimer();
    void runSearch({ resetPage: true });
  },
});

watch(() => props.providerConfigId, () => {
  stopExclusiveSampleAudio();
  playingVoiceId.value = null;
  selfOnly.value = false;
  void runSearch({ resetPage: true });
});

onMounted(() => void runSearch({ resetPage: true }));
onUnmounted(() => {
  clearDebounceTimer();
  stopExclusiveSampleAudio();
});
</script>

<template>
  <div class="space-y-3 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-card)]/75 p-3.5">
    <div class="flex flex-wrap items-center gap-2.5">
      <div class="relative min-w-[180px] flex-1">
        <Search class="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-[var(--cd-text-muted)]" />
        <input v-model="query" type="text" placeholder="搜索音色名、人设或粘贴 Fish 克隆 ID..." class="cd-input !h-8.5 !pl-8 !text-[12.5px]" @input="scheduleDebouncedSearch" @keydown="onSearchEnter" />
      </div>
      <select v-model="language" class="cd-select !h-8.5 !w-28 !text-[12.5px]" @change="handleFilterChange">
        <option v-for="opt in LANGUAGE_OPTIONS" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
      </select>
      <label v-if="isFishChannel" class="flex cursor-pointer items-center gap-1.5 text-[12px] text-[var(--cd-text-secondary)]">
        <input v-model="selfOnly" type="checkbox" class="h-3.5 w-3.5 accent-[var(--cd-accent)]" @change="handleFilterChange" />
        <span>仅看我的克隆</span>
      </label>
    </div>

    <div v-if="detectedCloneId" class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] px-2.5 py-1.5 text-[12px]">
      <span class="flex min-w-0 items-center gap-1.5 text-[var(--cd-accent-text)]">
        <KeyRound class="h-3.5 w-3.5 shrink-0" /><span class="truncate font-mono">识别到 Fish 克隆 ID：{{ detectedCloneId }}</span>
      </span>
      <button type="button" class="cd-btn cd-btn-primary cd-btn-sm !h-7 !px-2.5 !text-[11.5px]" @click="applyDetectedCloneId">一键应用此克隆 ID</button>
    </div>

    <div class="flex flex-wrap items-center gap-1.5">
      <button
        v-for="tag in QUICK_TAGS"
        :key="tag"
        type="button"
        class="rounded-full border px-2 py-0.5 text-[11px] transition"
        :class="activeTag === tag ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] font-medium text-[var(--cd-accent-text)]' : 'border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] text-[var(--cd-text-secondary)] hover:border-[var(--cd-border-strong)]'"
        @click="toggleTag(tag)"
      >
        {{ tag }}
      </button>
    </div>

    <div v-if="loading" class="flex items-center justify-center gap-2 py-6 text-[12px] text-[var(--cd-text-muted)]">
      <Loader2 class="h-4 w-4 animate-spin text-[var(--cd-accent-text)]" /><span>正在检索音色库...</span>
    </div>
    <div v-else-if="errorMsg" class="rounded-lg border border-[var(--cd-danger)]/35 bg-[var(--cd-danger-bg)] px-3 py-2 text-[12px] text-[var(--cd-danger)]">{{ errorMsg }}</div>
    <div v-else-if="voices.length === 0" class="rounded-lg border border-dashed border-[var(--cd-border)] py-5 text-center text-[12px] text-[var(--cd-text-muted)]">
      未找到匹配音色，可更换关键词或取消标签筛选。
    </div>

    <div v-else class="grid max-h-64 grid-cols-1 gap-2 overflow-y-auto pr-1 lg:grid-cols-2">
      <div
        v-for="v in voices"
        :key="v.voiceId"
        class="flex items-start justify-between gap-2.5 rounded-xl border p-2.5 transition"
        :class="selectedVoiceId === v.voiceId ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)]/70' : 'border-[var(--cd-border-subtle)] bg-[var(--cd-bg-elevated)]/70 hover:border-[var(--cd-border-strong)]'"
      >
        <div class="min-w-0 flex-1 space-y-1">
          <div class="flex flex-wrap items-center gap-1.5">
            <span class="truncate text-[12.5px] font-medium text-[var(--cd-text-primary)]">{{ v.name }}</span>
            <span v-if="formatVoiceGender(v.gender)" class="cd-pill !px-1.5 !py-0 text-[10px]">{{ formatVoiceGender(v.gender) }}</span>
            <span v-for="t in (v.tags ?? []).slice(0, 3)" :key="t" class="rounded bg-[var(--cd-bg-card)] px-1.5 py-0 text-[10px] text-[var(--cd-text-muted)]">{{ t }}</span>
          </div>
          <p v-if="v.description" class="line-clamp-1 text-[11px] text-[var(--cd-text-muted)]">{{ v.description }}</p>
          <div class="flex flex-wrap items-center gap-2 text-[10.5px] text-[var(--cd-text-muted)]">
            <span v-if="v.authorName">作者：{{ v.authorName }}</span>
            <span v-if="formatVoiceTaskCount(v.taskCount)" class="font-mono">热度 {{ formatVoiceTaskCount(v.taskCount) }}</span>
          </div>
        </div>
        <div class="flex shrink-0 items-center gap-1">
          <button v-if="v.previewUrl" type="button" class="cd-btn cd-btn-ghost cd-btn-sm !h-7 !px-2 !text-[11px]" :title="playingVoiceId === v.voiceId ? '停止样本试听' : '免费试听官方样本'" @click="toggleSamplePlay(v)">
            <Square v-if="playingVoiceId === v.voiceId" class="h-3 w-3 text-[var(--cd-warn)]" /><Volume2 v-else class="h-3.5 w-3.5 text-[var(--cd-ok)]" />
            <span>{{ playingVoiceId === v.voiceId ? '停止' : '样本' }}</span>
          </button>
          <button type="button" class="cd-btn cd-btn-sm !h-7 !px-2 !text-[11px]" :class="selectedVoiceId === v.voiceId ? 'cd-btn-primary' : ''" @click="selectVoice(v)">
            <Check v-if="selectedVoiceId === v.voiceId" class="h-3 w-3" /><span>{{ selectedVoiceId === v.voiceId ? '已选' : '选用' }}</span>
          </button>
        </div>
      </div>
    </div>

    <div class="flex items-center justify-between border-t border-[var(--cd-border-subtle)] pt-2 text-[11.5px] text-[var(--cd-text-muted)]">
      <div class="flex items-center gap-1.5">
        <button type="button" class="cd-btn cd-btn-ghost cd-btn-sm !h-7 !px-2" :disabled="loading || page <= 1" @click="goPage(-1)"><ChevronLeft class="h-3.5 w-3.5" /><span>上一页</span></button>
        <span class="font-mono tabular-nums">第 {{ page }} 页</span>
        <button type="button" class="cd-btn cd-btn-ghost cd-btn-sm !h-7 !px-2" :disabled="loading || !hasNextPage" @click="goPage(1)"><span>下一页</span><ChevronRight class="h-3.5 w-3.5" /></button>
      </div>
      <div class="flex items-center gap-2">
        <span v-if="cached" class="text-[10.5px]">缓存命中</span>
        <button type="button" class="cd-btn cd-btn-ghost cd-btn-sm !h-7 !px-2" :disabled="loading" title="强制刷新音色缓存" @click="runSearch({ refresh: true })">
          <RefreshCw class="h-3 w-3" :class="{ 'animate-spin': loading }" /><span>刷新缓存</span>
        </button>
      </div>
    </div>
  </div>
</template>
