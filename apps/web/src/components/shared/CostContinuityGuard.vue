<script setup lang="ts">
import type { ContinuityAuditReport } from '@cutdesk/shared';
import { AlertTriangle, CheckCircle2, Coins, Play, ShieldAlert, X } from 'lucide-vue-next';
import { computed, ref, watch } from 'vue';

export interface PreFlightAuditPayload {
  report: ContinuityAuditReport;
  kind?: 'video' | 'image' | 'tts';
  estimatedCostUsd?: number;
  estimatedCostNote?: string;
  estimatedVideoCostUsd: number;
  estimatedVideoCostNote: string;
  targetModelId?: string;
  targetVideoModelId: string;
  targetModelMaxDurationSec: number;
  targetModelMaxRefImages: number;
}

const props = defineProps<{
  audit: PreFlightAuditPayload;
  shotCount: number;
  kind: 'video' | 'image' | 'tts';
  kindLabel: string;
  submitting: boolean;
}>();

const emit = defineEmits<{
  (e: 'confirm'): void;
  (e: 'cancel'): void;
}>();

const ackBlockers = ref(false);

watch(
  () => props.audit.report.auditedAt,
  () => {
    ackBlockers.value = false;
  },
);

const displayModelId = computed(() => props.audit.targetModelId ?? props.audit.targetVideoModelId);
const displayCostUsd = computed(() => props.audit.estimatedCostUsd ?? props.audit.estimatedVideoCostUsd);
const hasBlockers = computed(() => props.audit.report.errorCount > 0);
const confirmDisabled = computed(() => props.submitting || (hasBlockers.value && !ackBlockers.value));
</script>

<template>
  <div class="space-y-3 rounded-lg border border-[#3B82F6]/45 bg-[var(--cd-bg-elevated)] p-3.5 text-xs shadow-lg">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex items-center gap-2">
        <ShieldAlert v-if="hasBlockers" class="h-4 w-4 text-[#EF4444]" />
        <AlertTriangle v-else-if="audit.report.warningCount > 0" class="h-4 w-4 text-[#F59E0B]" />
        <CheckCircle2 v-else class="h-4 w-4 text-[#22C55E]" />
        <span class="font-semibold">
          Pre-Flight 一致性雷达 + 费用预估（目标 {{ shotCount }} 镜 · {{ kindLabel }}）
        </span>
      </div>
      <button
        type="button"
        class="rounded p-1 text-[var(--cd-text-muted)] hover:bg-[var(--cd-bg-hover)]"
        @click="emit('cancel')"
      >
        <X class="h-3.5 w-3.5" />
      </button>
    </div>

    <!-- 费用与模态目标模型摘要条 -->
    <div class="grid grid-cols-2 gap-2 rounded border border-[var(--cd-border)] bg-[var(--cd-bg-base)] p-2.5 sm:grid-cols-4">
      <div>
        <div class="text-[10px] text-[var(--cd-text-muted)]">目标 {{ kindLabel }} 模型</div>
        <div class="font-mono font-medium">{{ displayModelId }}</div>
      </div>
      <div>
        <div class="text-[10px] text-[var(--cd-text-muted)]">
          {{ kind === 'video' ? '视频能力上限' : kind === 'image' ? '生图范围' : '配音约束' }}
        </div>
        <div class="font-mono">
          {{
            kind === 'video'
              ? `${audit.targetModelMaxDurationSec}s · ${audit.targetModelMaxRefImages}图`
              : kind === 'image'
                ? `${shotCount} 张首帧参考`
                : '严格按角色绑定渠道'
          }}
        </div>
      </div>
      <div>
        <div class="text-[10px] text-[var(--cd-text-muted)]">一致性雷达</div>
        <div class="font-mono">
          <span class="text-[#EF4444]">{{ audit.report.errorCount }} 阻断</span> ·
          <span class="text-[#F59E0B]">{{ audit.report.warningCount }} 预警</span>
        </div>
      </div>
      <div>
        <div class="flex items-center gap-1 text-[10px] text-[var(--cd-text-muted)]">
          <Coins class="h-3 w-3 text-[#F59E0B]" />
          <span>预估 {{ kindLabel }} 费用</span>
        </div>
        <div class="font-mono font-semibold text-[#22C55E]">
          ${{ displayCostUsd.toFixed(4) }}
        </div>
      </div>
    </div>

    <div
      v-if="kind === 'video' && audit.report.estimatedTruncationCount > 0"
      class="rounded border border-[#F59E0B]/40 bg-[#F59E0B]/10 px-2.5 py-1.5 text-[11px] text-[#FCD34D]"
    >
      检测到 {{ audit.report.estimatedTruncationCount }} 个镜头时长超出 {{ audit.targetVideoModelId }} 上限（{{ audit.targetModelMaxDurationSec }}s），提交时将触发时长自动收敛。
    </div>

    <!-- 具体病灶清单 -->
    <div v-if="audit.report.issues.length > 0" class="max-h-40 space-y-1 overflow-y-auto">
      <div
        v-for="(issue, idx) in audit.report.issues"
        :key="idx"
        class="rounded border px-2.5 py-1.5 text-[11px]"
        :class="
          issue.severity === 'error'
            ? 'border-[#EF4444]/40 bg-[#EF4444]/10 text-[#FCA5A5]'
            : issue.severity === 'warning'
              ? 'border-[#F59E0B]/35 bg-[#F59E0B]/10 text-[#FCD34D]'
              : 'border-[var(--cd-border)] bg-[var(--cd-bg-base)] text-[var(--cd-text-secondary)]'
        "
      >
        <div>{{ issue.message }}</div>
        <div v-if="issue.suggestedFix" class="mt-0.5 text-[10px] opacity-80">
          建议：{{ issue.suggestedFix }}
        </div>
      </div>
    </div>

    <!-- 存在阻断级错误时强制二次确认 -->
    <label
      v-if="hasBlockers"
      class="flex cursor-pointer items-center gap-2 rounded border border-[#EF4444]/40 bg-[#EF4444]/10 px-2.5 py-1.5 text-[11px] text-[#FCA5A5]"
    >
      <input v-model="ackBlockers" type="checkbox" class="accent-[#EF4444]" />
      <span>检测到 {{ audit.report.errorCount }} 项阻断级一致性问题，我已确认风险并仍要强制派发。</span>
    </label>

    <div class="flex items-center justify-end gap-2">
      <button
        type="button"
        class="rounded border border-[var(--cd-border-strong)] px-3 py-1.5 text-[var(--cd-text-secondary)] hover:bg-[var(--cd-bg-hover)]"
        @click="emit('cancel')"
      >
        取消检查
      </button>
      <button
        type="button"
        class="flex items-center gap-1 rounded px-3.5 py-1.5 font-semibold disabled:opacity-40"
        :class="
          hasBlockers
            ? 'bg-[#EF4444] text-white hover:bg-[#DC2626]'
            : 'bg-[#22C55E] text-[#0B0C10] hover:bg-[#16A34A]'
        "
        :disabled="confirmDisabled"
        @click="emit('confirm')"
      >
        <Play class="h-3.5 w-3.5" />
        <span>{{ submitting ? '派发中...' : hasBlockers ? '忽略阻断强制派发' : '确认派发批量生成' }}</span>
      </button>
    </div>
  </div>
</template>
