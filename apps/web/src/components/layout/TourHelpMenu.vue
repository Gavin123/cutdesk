<script setup lang="ts">
import { CircleHelp, Compass, MapPin, RotateCcw } from 'lucide-vue-next';
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { resolveTourPageFromPath, TOUR_REGISTRY } from '../../features/tour/tour-registry.js';
import { useSystemStore } from '../../stores/system.store.js';
import { useTourStore } from '../../stores/tour.store.js';

const route = useRoute();
const router = useRouter();
const tour = useTourStore();
const system = useSystemStore();

const open = ref(false);
const rootRef = ref<HTMLElement | null>(null);

const currentTourId = computed(() => resolveTourPageFromPath(route.path));
const currentTourLabel = computed(() => (currentTourId.value ? TOUR_REGISTRY[currentTourId.value].label : '项目启动台'));

function handleStartClosedLoopJourney(): void {
  open.value = false;
  void tour.startClosedLoopJourney(router, { force: true });
}

function handleReplayCurrent(): void {
  open.value = false;
  if (currentTourId.value) {
    if (!tour.startTour(currentTourId.value, { force: true })) {
      system.pushToast('当前页面无可高亮引导元素，请稍后再试', 'warn', 2400);
    }
    return;
  }
  tour.pendingTourId = 'home';
  void router.push('/');
}

async function handleResetAllTours(): Promise<void> {
  open.value = false;
  await tour.resetAllTours();
  system.pushToast('已重置引导记录，下次进入时将自动呈现全流程实景闭环引导', 'success', 2600);
}

function handleDocumentPointerDown(event: PointerEvent): void {
  if (open.value && rootRef.value && event.target instanceof Node && !rootRef.value.contains(event.target)) {
    open.value = false;
  }
}

function handleDocumentKeydown(event: KeyboardEvent): void {
  if (open.value && event.key === 'Escape') open.value = false;
}

onMounted(() => {
  document.addEventListener('pointerdown', handleDocumentPointerDown);
  document.addEventListener('keydown', handleDocumentKeydown);
});

onUnmounted(() => {
  document.removeEventListener('pointerdown', handleDocumentPointerDown);
  document.removeEventListener('keydown', handleDocumentKeydown);
});
</script>

<template>
  <div ref="rootRef" class="relative" data-tour="shell-help-btn">
    <button
      type="button"
      class="flex h-9 w-9 items-center justify-center rounded-full border transition"
      :class="open ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]' : 'border-transparent text-[var(--cd-text-secondary)] hover:border-[var(--cd-border)] hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]'"
      title="全流程实景闭环引导与页面导览"
      @click="open = !open"
    >
      <CircleHelp class="h-4 w-4" />
    </button>

    <Transition name="cd-popover">
      <div
        v-if="open"
        class="cd-glass-popover absolute right-0 top-11 z-50 w-72 overflow-hidden rounded-2xl border border-[var(--cd-border-strong)] p-1.5 shadow-[var(--cd-shadow-panel)]"
        style="background: var(--cd-overlay-bg)"
      >
        <div class="px-2.5 pb-1.5 pt-1 text-[11.5px] font-semibold tracking-wider text-[var(--cd-text-muted)]">
          全流程实景引导
        </div>

        <button type="button" class="flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition hover:bg-[var(--cd-bg-hover)]" @click="handleStartClosedLoopJourney">
          <Compass class="mt-0.5 h-4 w-4 shrink-0 text-[var(--cd-accent-text)]" />
          <div class="min-w-0">
            <div class="text-[13px] font-medium text-[var(--cd-text-primary)]">开启全流程实景闭环引导</div>
            <div class="text-[11.5px] text-[var(--cd-text-muted)]">自动跨页穿行 6 大核心工作面（12 步）</div>
          </div>
        </button>

        <button type="button" class="flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition hover:bg-[var(--cd-bg-hover)]" @click="handleReplayCurrent">
          <MapPin class="mt-0.5 h-4 w-4 shrink-0 text-[var(--cd-ok)]" />
          <div class="min-w-0">
            <div class="text-[13px] font-medium text-[var(--cd-text-primary)]">仅导览当前页</div>
            <div class="text-[11.5px] text-[var(--cd-text-muted)]">{{ currentTourId ? `聚光灯导览 · ${currentTourLabel}` : '前往项目启动台并开启本页导览' }}</div>
          </div>
        </button>

        <div class="my-1 h-px bg-[var(--cd-border)]" />

        <button type="button" class="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] text-[var(--cd-text-secondary)] transition hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]" @click="handleResetAllTours">
          <RotateCcw class="h-3.5 w-3.5 shrink-0 text-[var(--cd-text-muted)]" />
          <span>重置引导记录</span>
        </button>
      </div>
    </Transition>
  </div>
</template>
