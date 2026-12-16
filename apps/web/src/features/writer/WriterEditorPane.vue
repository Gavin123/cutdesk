<script setup lang="ts">
import type {
  WriterDoctorReport,
  WriterEpisodeOutline,
  WriterSparkOption,
  WriterStoryBible,
} from '@cutdesk/shared';
import {
  ArrowRight,
  BookOpen,
  CheckCircle2,
  FileText,
  Layers,
  Plus,
  Sparkles,
  Stethoscope,
  Trash2,
} from 'lucide-vue-next';
import { computed, ref } from 'vue';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';

const props = defineProps<{
  stage: 1 | 2 | 3 | 4;
  busy: boolean;
  sparks: WriterSparkOption[];
  selectedSpark: WriterSparkOption | null;
  bible: WriterStoryBible | null;
  outlines: WriterEpisodeOutline[];
  selectedOutline: WriterEpisodeOutline | null;
  scriptText: string;
  episodeTitle: string;
  doctorReport: WriterDoctorReport | null;
}>();

const emit = defineEmits<{
  (e: 'select-spark', spark: WriterSparkOption): void;
  (e: 'build-bible-from-spark', spark: WriterSparkOption): void;
  (e: 'create-blank-bible'): void;
  (e: 'update:bible', val: WriterStoryBible): void;
  (e: 'build-outlines'): void;
  (e: 'select-outline', outline: WriterEpisodeOutline): void;
  (e: 'update:outlines', val: WriterEpisodeOutline[]): void;
  (e: 'build-script-from-outline', outline: WriterEpisodeOutline): void;
  (e: 'update:scriptText', val: string): void;
  (e: 'update:episodeTitle', val: string): void;
  (e: 'generate-sparks'): void;
  (e: 'apply-revised-excerpt', excerpt: string): void;
}>();

const newRuleText = ref('');

const scriptStats = computed(() => {
  const chars = props.scriptText.replace(/\s+/g, '').length;
  return { chars, estMin: Math.max(1, Math.round(chars / 220)) };
});

const scoreTone = computed(() => {
  const s = props.doctorReport?.score ?? 0;
  if (s >= 80) return 'border-[var(--cd-ok)]/40 bg-[var(--cd-ok-bg)] text-[var(--cd-ok)]';
  if (s >= 60) return 'border-[var(--cd-warn)]/40 bg-[var(--cd-warn-bg)] text-[var(--cd-warn)]';
  return 'border-[var(--cd-danger)]/40 bg-[var(--cd-danger-bg)] text-[var(--cd-danger)]';
});

function patchBible(patch: Partial<WriterStoryBible>): void {
  if (!props.bible) return;
  emit('update:bible', { ...props.bible, ...patch });
}

function updateRule(idx: number, val: string): void {
  if (!props.bible) return;
  const rules = props.bible.worldRules.map((r, i) => (i === idx ? val : r));
  patchBible({ worldRules: rules });
}

function addWorldRule(): void {
  const text = newRuleText.value.trim();
  if (!props.bible || !text) return;
  patchBible({ worldRules: [...props.bible.worldRules, text] });
  newRuleText.value = '';
}

function removeWorldRule(idx: number): void {
  if (!props.bible) return;
  patchBible({ worldRules: props.bible.worldRules.filter((_, i) => i !== idx) });
}

function addCharacter(): void {
  if (!props.bible) return;
  patchBible({
    characters: [...props.bible.characters, { name: '新角色', role: '核心配角', arc: '', visualAnchor: '' }],
  });
}

function patchCharacter(idx: number, patch: Partial<WriterStoryBible['characters'][number]>): void {
  if (!props.bible) return;
  patchBible({
    characters: props.bible.characters.map((ch, i) => (i === idx ? { ...ch, ...patch } : ch)),
  });
}

function removeCharacter(idx: number): void {
  if (!props.bible) return;
  patchBible({ characters: props.bible.characters.filter((_, i) => i !== idx) });
}

function patchOutline(episodeNo: number, patch: Partial<WriterEpisodeOutline>): void {
  emit(
    'update:outlines',
    props.outlines.map((o) => (o.episodeNo === episodeNo ? { ...o, ...patch } : o)),
  );
}

const { onKeydown: onRuleKeydown } = useImeSafeEnter({ onSubmit: addWorldRule });
</script>

<template>
  <div class="min-h-0 flex-1 overflow-y-auto bg-[var(--cd-bg-base)] p-6">
    <!-- Tab 1: 01 企划定调 -->
    <div v-if="props.stage === 1" class="mx-auto max-w-5xl space-y-4">
      <div v-if="props.sparks.length === 0" class="cd-card-hero flex flex-col items-center justify-center gap-4 p-12 text-center">
        <div class="flex h-14 w-14 items-center justify-center rounded-2xl text-white" style="background: var(--cd-accent-gradient); box-shadow: var(--cd-accent-glow)">
          <Sparkles class="h-7 w-7" />
        </div>
        <div class="text-lg font-semibold tracking-tight text-[var(--cd-text-primary)]">从一句创意开启你的爆款短剧企划</div>
        <p class="max-w-lg text-[14px] leading-relaxed text-[var(--cd-text-secondary)]">
          在左侧填写题材、核心爽点与规划集数，点击「生成 3 套灵感方案」，即可产出强冲突、高完播率的可选方向。
        </p>
        <button type="button" class="cd-btn cd-btn-primary cd-btn-lg mt-1" :disabled="props.busy" @click="emit('generate-sparks')">
          <Sparkles class="h-4 w-4" />立即生成 3 套灵感方案
        </button>
      </div>

      <div v-else class="grid gap-4 md:grid-cols-3">
        <div
          v-for="sp in props.sparks"
          :key="sp.id"
          class="cd-card cd-card-hover flex cursor-pointer flex-col justify-between p-5"
          :class="props.selectedSpark?.id === sp.id ? '!border-[var(--cd-accent)] ring-1 ring-[var(--cd-accent)]' : ''"
          @click="emit('select-spark', sp)"
        >
          <div class="space-y-3">
            <div class="flex items-start justify-between gap-2">
              <span class="text-[15px] font-semibold tracking-tight text-[var(--cd-text-primary)]">{{ sp.title }}</span>
              <CheckCircle2 v-if="props.selectedSpark?.id === sp.id" class="h-5 w-5 shrink-0 text-[var(--cd-ok)]" />
            </div>
            <div class="cd-pill cd-pill-accent">{{ sp.genre }} · {{ sp.conflictCore }}</div>
            <p class="text-[13.5px] leading-relaxed text-[var(--cd-text-secondary)]">{{ sp.logline }}</p>
            <div class="rounded-xl border border-[var(--cd-ok)]/25 bg-[var(--cd-ok-bg)] px-3 py-2 text-[12.5px] leading-relaxed text-[var(--cd-ok)]">
              开场钩子：{{ sp.hook }}
            </div>
          </div>
          <button type="button" class="cd-btn cd-btn-primary mt-5 w-full" :disabled="props.busy" @click.stop="emit('build-bible-from-spark', sp)">
            <span>以此构建故事圣经</span>
            <ArrowRight class="h-4 w-4" />
          </button>
        </div>
      </div>
    </div>

    <!-- Tab 2: 02 故事圣经（实时不可变更新） -->
    <div v-else-if="props.stage === 2" class="mx-auto max-w-5xl space-y-4">
      <div v-if="!props.bible" class="cd-card flex flex-col items-center justify-center gap-4 p-12 text-center">
        <BookOpen class="h-10 w-10 text-[var(--cd-accent-text)] opacity-85" />
        <div class="text-lg font-semibold tracking-tight">尚未构建故事圣经</div>
        <p class="max-w-lg text-[14px] leading-relaxed text-[var(--cd-text-secondary)]">可先从「01 企划定调」选定灵感自动生成，也可直接创建空白圣经自由撰写。</p>
        <div class="flex items-center gap-2.5">
          <button type="button" class="cd-btn" @click="emit('create-blank-bible')">新建空白圣经</button>
          <button v-if="props.selectedSpark" type="button" class="cd-btn cd-btn-primary" :disabled="props.busy" @click="emit('build-bible-from-spark', props.selectedSpark)">
            由已选灵感生成圣经
          </button>
        </div>
      </div>

      <template v-else>
        <div class="cd-card space-y-4 p-5">
          <div class="flex flex-wrap items-center justify-between gap-2.5">
            <div class="flex items-center gap-2 text-[15px] font-semibold tracking-tight">
              <BookOpen class="h-4 w-4 text-[var(--cd-accent-text)]" />
              <span>故事圣经（实时编辑，转正后自动沉淀为总导演长期记忆）</span>
            </div>
            <button type="button" class="cd-btn cd-btn-primary" :disabled="props.busy" @click="emit('build-outlines')">
              <span>生成 {{ props.bible.episodeCount }} 集分集大纲</span>
              <ArrowRight class="h-4 w-4" />
            </button>
          </div>
          <div class="grid gap-3.5 md:grid-cols-2">
            <div>
              <label class="mb-1.5 block text-[12.5px] font-medium text-[var(--cd-text-secondary)]">剧目名称</label>
              <input :value="props.bible.title" type="text" class="cd-input" @input="patchBible({ title: ($event.target as HTMLInputElement).value })" />
            </div>
            <div>
              <label class="mb-1.5 block text-[12.5px] font-medium text-[var(--cd-text-secondary)]">视觉基调与影调</label>
              <input :value="props.bible.styleTone" type="text" placeholder="如：青橙电影感、冷峻雨夜..." class="cd-input" @input="patchBible({ styleTone: ($event.target as HTMLInputElement).value })" />
            </div>
          </div>
          <div>
            <label class="mb-1.5 block text-[12.5px] font-medium text-[var(--cd-text-secondary)]">核心梗概 (Logline)</label>
            <textarea :value="props.bible.logline" rows="2" class="cd-textarea" @input="patchBible({ logline: ($event.target as HTMLTextAreaElement).value })" />
          </div>
        </div>

        <div class="grid gap-4 lg:grid-cols-2">
          <div class="cd-card space-y-3 p-5">
            <div class="text-[14.5px] font-semibold text-[var(--cd-text-primary)]">世界观与画风铁律 ({{ props.bible.worldRules.length }})</div>
            <div class="space-y-2">
              <div v-for="(rule, idx) in props.bible.worldRules" :key="idx" class="flex items-center gap-2">
                <input :value="rule" type="text" class="cd-input !h-9 flex-1" @input="updateRule(idx, ($event.target as HTMLInputElement).value)" />
                <button type="button" class="rounded-lg p-1.5 text-[var(--cd-text-muted)] hover:bg-[var(--cd-danger-bg)] hover:text-[var(--cd-danger)]" @click="removeWorldRule(idx)">
                  <Trash2 class="h-4 w-4" />
                </button>
              </div>
            </div>
            <div class="flex gap-2 pt-1">
              <input v-model="newRuleText" type="text" placeholder="新增一条世界观/画风规则（Enter 添加）..." class="cd-input !h-9 flex-1" @keydown="onRuleKeydown" />
              <button type="button" class="cd-btn !h-9 !px-3" @click="addWorldRule"><Plus class="h-4 w-4" /></button>
            </div>
          </div>

          <div class="cd-card space-y-3 p-5">
            <div class="flex items-center justify-between">
              <span class="text-[14.5px] font-semibold text-[var(--cd-text-primary)]">核心角色与视觉锚点 ({{ props.bible.characters.length }})</span>
              <button type="button" class="cd-btn cd-btn-sm" @click="addCharacter"><Plus class="h-3.5 w-3.5" />添加角色</button>
            </div>
            <div class="space-y-3">
              <div v-for="(ch, idx) in props.bible.characters" :key="idx" class="space-y-2 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-base)] p-3">
                <div class="flex items-center gap-2">
                  <input :value="ch.name" type="text" placeholder="姓名" class="cd-input !h-8 w-32 font-semibold" @input="patchCharacter(idx, { name: ($event.target as HTMLInputElement).value })" />
                  <input :value="ch.role" type="text" placeholder="角色定位" class="cd-input !h-8 flex-1" @input="patchCharacter(idx, { role: ($event.target as HTMLInputElement).value })" />
                  <button type="button" class="rounded-lg p-1 text-[var(--cd-text-muted)] hover:text-[var(--cd-danger)]" @click="removeCharacter(idx)">
                    <Trash2 class="h-4 w-4" />
                  </button>
                </div>
                <input :value="ch.arc" type="text" placeholder="人物弧光 / 核心动机" class="cd-input !h-8" @input="patchCharacter(idx, { arc: ($event.target as HTMLInputElement).value })" />
                <input :value="ch.visualAnchor" type="text" placeholder="视觉定妆锚点（服饰、发型、标识物）" class="cd-input !h-8" @input="patchCharacter(idx, { visualAnchor: ($event.target as HTMLInputElement).value })" />
              </div>
            </div>
          </div>
        </div>
      </template>
    </div>

    <!-- Tab 3: 03 分集大纲 -->
    <div v-else-if="props.stage === 3" class="mx-auto max-w-5xl space-y-4">
      <div v-if="props.outlines.length === 0" class="cd-card flex flex-col items-center justify-center gap-4 p-12 text-center">
        <Layers class="h-10 w-10 text-emerald-500 opacity-85" />
        <div class="text-lg font-semibold tracking-tight">尚未生成分集大纲</div>
        <p class="max-w-lg text-[14px] leading-relaxed text-[var(--cd-text-secondary)]">完成故事圣经后即可一键规划全部集数的黄金钩子、节拍推进与尾镜悬念。</p>
        <button type="button" class="cd-btn cd-btn-primary cd-btn-lg" :disabled="props.busy || !props.bible" @click="emit('build-outlines')">
          生成全剧分集大纲
        </button>
      </div>

      <div
        v-for="out in props.outlines"
        :key="out.episodeNo"
        class="cd-card space-y-3 p-5 transition"
        :class="props.selectedOutline?.episodeNo === out.episodeNo ? '!border-[var(--cd-accent)] ring-1 ring-[var(--cd-accent)]' : ''"
        @click="emit('select-outline', out)"
      >
        <div class="flex flex-wrap items-center justify-between gap-2.5">
          <div class="flex min-w-0 flex-1 items-center gap-2.5">
            <span class="cd-pill cd-pill-accent font-mono">EP {{ String(out.episodeNo).padStart(2, '0') }}</span>
            <input :value="out.title" type="text" class="cd-input !h-9 max-w-md font-semibold" @input="patchOutline(out.episodeNo, { title: ($event.target as HTMLInputElement).value })" />
          </div>
          <button type="button" class="cd-btn cd-btn-primary cd-btn-sm !h-9" :disabled="props.busy" @click.stop="emit('build-script-from-outline', out)">
            <FileText class="h-4 w-4" />生成本集直拍剧本
          </button>
        </div>
        <div class="grid gap-3 md:grid-cols-2">
          <div>
            <label class="mb-1.5 block text-[12.5px] font-medium text-[var(--cd-ok)]">开场黄金钩子</label>
            <input :value="out.hook" type="text" class="cd-input !h-9" @input="patchOutline(out.episodeNo, { hook: ($event.target as HTMLInputElement).value })" />
          </div>
          <div>
            <label class="mb-1.5 block text-[12.5px] font-medium text-[var(--cd-warn)]">尾镜留存悬念</label>
            <input :value="out.cliffhanger" type="text" class="cd-input !h-9" @input="patchOutline(out.episodeNo, { cliffhanger: ($event.target as HTMLInputElement).value })" />
          </div>
        </div>
        <div>
          <label class="mb-1.5 block text-[12.5px] font-medium text-[var(--cd-text-secondary)]">剧情核心节拍（每行一条）</label>
          <textarea
            :value="out.beats.join('\n')"
            rows="3"
            class="cd-textarea !text-[13.5px] !leading-relaxed"
            @input="patchOutline(out.episodeNo, { beats: ($event.target as HTMLTextAreaElement).value.split('\n').map((s) => s.trim()).filter(Boolean) })"
          />
        </div>
      </div>
    </div>

    <!-- Tab 4: 04 标准剧本 + 毒舌审稿诊断卡 -->
    <div v-else class="mx-auto max-w-5xl space-y-4">
      <div class="cd-card space-y-3.5 p-5">
        <div class="flex flex-wrap items-center justify-between gap-2.5">
          <input
            :value="props.episodeTitle"
            type="text"
            placeholder="本集剧集标题（转正入剧时自动使用）"
            class="cd-input !h-10 max-w-md !text-[15px] font-semibold"
            @input="emit('update:episodeTitle', ($event.target as HTMLInputElement).value)"
          />
          <span class="cd-pill tabular-nums">{{ scriptStats.chars }} 字 · 约 {{ scriptStats.estMin }} 分钟</span>
        </div>

        <textarea
          :value="props.scriptText"
          rows="14"
          placeholder="可由分集大纲一键生成，或直接在此手写标准分场直拍剧本（支持场次、画面、动作与人物台词）..."
          class="cd-textarea min-h-[320px] font-mono !text-[14px] !leading-relaxed"
          @input="emit('update:scriptText', ($event.target as HTMLTextAreaElement).value)"
        />
      </div>

      <div v-if="props.doctorReport" class="cd-card overflow-hidden border-[var(--cd-warn)]/40">
        <div class="flex items-center justify-between border-b border-[var(--cd-border)] bg-[var(--cd-warn-bg)]/60 px-5 py-3.5">
          <div class="flex items-center gap-2">
            <Stethoscope class="h-5 w-5 text-[var(--cd-warn)]" />
            <span class="text-[15px] font-semibold text-[var(--cd-text-primary)]">毒舌剧本医生诊断报告</span>
          </div>
          <div class="rounded-full border px-3.5 py-1 font-mono text-[15px] font-bold tabular-nums" :class="scoreTone">
            {{ props.doctorReport.score }} / 100
          </div>
        </div>

        <div class="space-y-3.5 p-5">
          <div v-if="props.doctorReport.strengths.length > 0" class="flex flex-wrap gap-2">
            <span v-for="(st, i) in props.doctorReport.strengths" :key="i" class="cd-pill cd-pill-ok">✓ {{ st }}</span>
          </div>
          <div class="grid gap-3 md:grid-cols-2">
            <div v-for="(iss, idx) in props.doctorReport.issues" :key="idx" class="rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-base)] p-3.5">
              <div class="flex items-center justify-between gap-2">
                <span class="text-[14px] font-semibold text-[var(--cd-text-primary)]">{{ iss.category }}</span>
                <span class="cd-pill" :class="iss.severity === 'high' ? 'cd-pill-danger' : iss.severity === 'medium' ? 'cd-pill-warn' : 'cd-pill'">
                  {{ iss.severity === 'high' ? '高危病灶' : iss.severity === 'medium' ? '中度建议' : '轻度优化' }}
                </span>
              </div>
              <p class="mt-2 text-[13.5px] leading-relaxed text-[var(--cd-text-secondary)]">{{ iss.detail }}</p>
              <p class="mt-2 rounded-lg bg-[var(--cd-accent-muted)] px-3 py-1.5 text-[12.5px] leading-relaxed text-[var(--cd-accent-text)]">改稿建议：{{ iss.fixSuggestion }}</p>
            </div>
          </div>
          <div v-if="props.doctorReport.revisedExcerpt" class="rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] p-4">
            <div class="mb-2 flex items-center justify-between">
              <span class="text-[14px] font-semibold text-[var(--cd-text-primary)]">示范改写片段</span>
              <button type="button" class="cd-btn cd-btn-sm cd-btn-primary" @click="emit('apply-revised-excerpt', props.doctorReport.revisedExcerpt!)">
                追加至剧本末尾
              </button>
            </div>
            <p class="whitespace-pre-wrap font-mono text-[13px] leading-relaxed text-[var(--cd-text-secondary)]">{{ props.doctorReport.revisedExcerpt }}</p>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
