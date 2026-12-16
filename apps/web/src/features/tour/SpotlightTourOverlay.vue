<script setup lang="ts">
import { ArrowLeft, ArrowRight, Check, Clapperboard, Compass, Lightbulb, Loader2, Sparkles, X } from 'lucide-vue-next';
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { useTourStore } from '../../stores/tour.store.js';
import {
  computeTourCardLayout,
  diffTourLayoutChange,
  easeOutQuart,
  isRectNearlyEqual,
  lerpRect,
  measureTargetSpotlightRect,
  prefersReducedMotion,
  scrollTargetIntoViewIfNeeded,
  type SpotlightRect,
  type TourCardLayout,
  type TourLayoutSnapshot,
} from './tour-geometry.js';

const SPOTLIGHT_TWEEN_MS = 300;
const INITIAL_FALLBACK_RECT: SpotlightRect = { left: 0, top: 0, width: 0, height: 0 };

const tour = useTourStore();
const cardRef = ref<HTMLElement | null>(null);
const displayRect = ref<SpotlightRect>(INITIAL_FALLBACK_RECT);
const spotlightVisible = ref(false);
const cardMotionEnabled = ref(false);
const cardLayout = ref<TourCardLayout>({
  width: 448,
  x: typeof window !== 'undefined' ? Math.round((window.innerWidth - 448) / 2) : 416,
  y: typeof window !== 'undefined' ? Math.round((window.innerHeight - 252) / 2) : 260,
});

let resizeObserver: ResizeObserver | null = null;
let measureRafId: number | null = null;
let tweenRafId: number | null = null;
let lastLayoutSnapshot: TourLayoutSnapshot | null = null;

const isCenterMode = computed(() => !tour.currentStep?.targetSelector || !spotlightVisible.value);
const isJourneyWelcome = computed(() => tour.isJourneyMode && tour.stepIndex === 0);
const stepCounterLabel = computed(() => `${String(tour.stepIndex + 1).padStart(2, '0')} / ${String(Math.max(1, tour.totalSteps)).padStart(2, '0')}`);
const progressPercent = computed(() => (tour.totalSteps > 0 ? Math.round(((tour.stepIndex + 1) / tour.totalSteps) * 100) : 0));
const isLastStep = computed(() => tour.stepIndex >= tour.totalSteps - 1);

const primaryActionLabel = computed(() => {
  if (tour.navigating) return '切换工作面...';
  if (isLastStep.value) return tour.isJourneyMode ? '完成闭环，开始创作' : '完成体验';
  if (isJourneyWelcome.value) return '开始全流程引导';
  return '下一步';
});
const secondaryActionLabel = computed(() => (isJourneyWelcome.value ? '暂不引导' : '跳过'));

const ringStyle = computed<Record<string, string>>(() => ({
  transform: `translate3d(${displayRect.value.left.toFixed(1)}px, ${displayRect.value.top.toFixed(1)}px, 0)`,
  width: `${Math.max(0, displayRect.value.width).toFixed(1)}px`,
  height: `${Math.max(0, displayRect.value.height).toFixed(1)}px`,
  opacity: spotlightVisible.value ? '1' : '0',
}));

const cardOuterStyle = computed<Record<string, string>>(() => ({
  width: `${cardLayout.value.width}px`,
  transform: `translate3d(${cardLayout.value.x}px, ${cardLayout.value.y}px, 0)`,
}));

function stopSpotlightTween(): void {
  if (tweenRafId !== null) {
    window.cancelAnimationFrame(tweenRafId);
    tweenRafId = null;
  }
}

function animateSpotlightTo(next: SpotlightRect, shouldTween: boolean): void {
  stopSpotlightTween();
  if (!shouldTween || prefersReducedMotion() || !spotlightVisible.value || isRectNearlyEqual(displayRect.value, next)) {
    displayRect.value = next;
    spotlightVisible.value = true;
    return;
  }
  const from = { ...displayRect.value };
  const startTime = performance.now();
  const stepFrame = (now: number): void => {
    const progress = Math.min(1, (now - startTime) / SPOTLIGHT_TWEEN_MS);
    displayRect.value = lerpRect(from, next, easeOutQuart(progress));
    if (progress < 1) {
      tweenRafId = window.requestAnimationFrame(stepFrame);
    } else {
      displayRect.value = next;
      tweenRafId = null;
    }
  };
  tweenRafId = window.requestAnimationFrame(stepFrame);
}

function readCurrentSnapshot(): TourLayoutSnapshot {
  const step = tour.currentStep;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const targetRect = measureTargetSpotlightRect(step?.targetSelector, step?.padding ?? 8, vw, vh);
  const cardHeight = cardRef.value && cardRef.value.offsetHeight > 40 ? cardRef.value.offsetHeight : 248;
  return { targetRect, viewportWidth: vw, viewportHeight: vh, cardHeight };
}

function updateCardPosition(spotlight: SpotlightRect | null, cardHeight: number, animateCard: boolean): void {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const step = tour.currentStep;
  const center = !step?.targetSelector || spotlight === null;
  cardMotionEnabled.value = animateCard && !prefersReducedMotion();
  cardLayout.value = computeTourCardLayout({
    vw,
    vh,
    cardHeight,
    isCenterMode: center,
    placement: step?.placement,
    spotlight,
  });
}

function syncGeometry(animate: boolean): void {
  if (!tour.isActive || tour.navigating) return;
  const snap = readCurrentSnapshot();
  lastLayoutSnapshot = snap;
  if (snap.targetRect) {
    animateSpotlightTo(snap.targetRect, animate);
  } else {
    stopSpotlightTween();
    spotlightVisible.value = false;
  }
  updateCardPosition(snap.targetRect, snap.cardHeight, animate);
}

/** 仅在目标几何、视口尺寸或卡片高度真实变更时同步，绝不因 ResizeObserver 首次无变化回调打断在途补间 */
function syncOnLayoutMutation(): void {
  if (!tour.isActive || tour.navigating) return;
  const next = readCurrentSnapshot();
  const diff = diffTourLayoutChange(lastLayoutSnapshot, next);
  if (!diff.targetChanged && !diff.viewportChanged && !diff.cardHeightChanged) return;
  lastLayoutSnapshot = next;

  if (diff.targetChanged || diff.viewportChanged) {
    if (next.targetRect) {
      animateSpotlightTo(next.targetRect, false);
    } else {
      stopSpotlightTween();
      spotlightVisible.value = false;
    }
    updateCardPosition(next.targetRect, next.cardHeight, false);
    return;
  }
  // 仅卡片自身高度微调时平滑更新卡片坐标，绝不中断正在进行的聚光灯补间动画
  updateCardPosition(next.targetRect, next.cardHeight, cardMotionEnabled.value);
}

function scheduleImmediateSync(): void {
  if (measureRafId !== null) return;
  measureRafId = window.requestAnimationFrame(() => {
    measureRafId = null;
    syncOnLayoutMutation();
  });
}

function disconnectObserver(): void {
  if (resizeObserver) {
    resizeObserver.disconnect();
    resizeObserver = null;
  }
}

function bindObserverForCurrentStep(): void {
  disconnectObserver();
  if (!tour.isActive || tour.navigating || typeof ResizeObserver === 'undefined') return;
  resizeObserver = new ResizeObserver(() => scheduleImmediateSync());
  const target = tour.currentStep?.targetSelector ? document.querySelector(tour.currentStep.targetSelector) : null;
  if (target) resizeObserver.observe(target);
  if (cardRef.value) resizeObserver.observe(cardRef.value);
}

function handleKeydown(event: KeyboardEvent): void {
  if (!tour.isActive || event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Escape') { event.preventDefault(); void tour.skipTour(); return; }
  if (tour.navigating) return;
  if (event.key === 'ArrowRight') { event.preventDefault(); tour.nextStep(); }
  else if (event.key === 'ArrowLeft') { event.preventDefault(); tour.prevStep(); }
  else if (event.key === 'Enter') {
    const active = document.activeElement;
    if (active && cardRef.value?.contains(active) && active.tagName === 'BUTTON') return;
    event.preventDefault();
    tour.nextStep();
  }
}

watch(
  () => [tour.isActive, tour.activeTourId, tour.stepIndex, tour.navigating] as const,
  async ([active, , , navigating], prev) => {
    const wasActive = prev?.[0] ?? false;
    if (!active) {
      disconnectObserver();
      stopSpotlightTween();
      if (measureRafId !== null) { window.cancelAnimationFrame(measureRafId); measureRafId = null; }
      spotlightVisible.value = false;
      cardMotionEnabled.value = false;
      lastLayoutSnapshot = null;
      return;
    }
    if (navigating) {
      // 跨页切换中保留卡片在原位不猛跳回中央，仅柔和淡出旧聚光灯洞口
      disconnectObserver();
      stopSpotlightTween();
      if (measureRafId !== null) { window.cancelAnimationFrame(measureRafId); measureRafId = null; }
      spotlightVisible.value = false;
      lastLayoutSnapshot = null;
      return;
    }
    const scrolled = scrollTargetIntoViewIfNeeded(tour.currentStep?.targetSelector, window.innerHeight);
    await nextTick();
    // 先记录目标几何并启动补间，再绑定 ResizeObserver，确保其首次回调因快照未变而被忽略不打断补间
    syncGeometry(wasActive && !scrolled);
    bindObserverForCurrentStep();
  },
  { immediate: true },
);

onMounted(() => {
  window.addEventListener('resize', scheduleImmediateSync, { passive: true });
  window.addEventListener('scroll', scheduleImmediateSync, { capture: true, passive: true });
  window.addEventListener('keydown', handleKeydown);
});

onUnmounted(() => {
  disconnectObserver();
  stopSpotlightTween();
  lastLayoutSnapshot = null;
  if (measureRafId !== null) { window.cancelAnimationFrame(measureRafId); measureRafId = null; }
  window.removeEventListener('resize', scheduleImmediateSync);
  window.removeEventListener('scroll', scheduleImmediateSync, true);
  window.removeEventListener('keydown', handleKeydown);
});
</script>

<template>
  <Teleport to="body">
    <Transition name="cd-tour-overlay">
      <div v-if="tour.isActive && tour.currentStep" class="fixed inset-0 z-[260]" role="region" aria-label="实景页面指引">
        <!-- 全屏平滑遮罩 + 60fps rAF 逐帧同步挖孔（零重排、零白缝缩放） -->
        <svg class="cd-tour-scrim fixed inset-0 h-full w-full" aria-hidden="true">
          <defs>
            <mask id="cutdesk-tour-spotlight-mask">
              <rect x="0" y="0" width="100%" height="100%" fill="white" />
              <rect
                class="cd-tour-cutout-fade"
                :x="displayRect.left"
                :y="displayRect.top"
                :width="Math.max(0, displayRect.width)"
                :height="Math.max(0, displayRect.height)"
                :opacity="spotlightVisible ? 1 : 0"
                rx="14"
                ry="14"
                fill="black"
              />
            </mask>
          </defs>
          <rect x="0" y="0" width="100%" height="100%" fill="var(--cd-scrim)" mask="url(#cutdesk-tour-spotlight-mask)" />
        </svg>

        <!-- GPU 合成层高亮光环（与 SVG 挖孔同帧同步，纯 transform/opacity 呼吸脉冲） -->
        <div
          class="cd-tour-ring pointer-events-none fixed left-0 top-0 rounded-[14px]"
          :class="{ 'is-visible': spotlightVisible }"
          :style="ringStyle"
        />

        <!-- GPU translate3d 滑行外框（定位层与进场缩放层分离，绝不互相打架） -->
        <div
          class="cd-tour-card-pos fixed left-0 top-0"
          :class="{ 'is-animated': cardMotionEnabled }"
          :style="cardOuterStyle"
        >
          <section
            ref="cardRef"
            class="cd-tour-card-shell flex flex-col overflow-hidden rounded-2xl border border-[var(--cd-accent-border)] shadow-[var(--cd-shadow-panel),var(--cd-inset-highlight)]"
            style="background: var(--cd-overlay-bg)"
          >
            <div class="h-1 w-full bg-[var(--cd-seg-track)]">
              <div
                class="h-full bg-gradient-to-r from-[#6366f1] via-[#818cf8] to-[#a855f7] transition-[width] duration-300 ease-out"
                :style="{ width: `${progressPercent}%` }"
              />
            </div>

            <div class="space-y-3.5 p-5">
              <div class="flex items-center justify-between gap-2">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-white shadow-[0_4px_14px_rgba(99,102,241,0.42)]" style="background: var(--cd-accent-gradient)">
                    <Clapperboard v-if="isCenterMode" class="h-3.5 w-3.5" />
                    <Sparkles v-else class="h-3.5 w-3.5" />
                  </span>
                  <span v-if="tour.currentStep.stageLabel" class="inline-flex items-center gap-1 rounded-full border border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] px-2.5 py-0.5 text-[11.5px] font-semibold text-[var(--cd-accent-text)]">
                    <Compass class="h-3 w-3 shrink-0" />
                    <span>{{ tour.currentStep.stageLabel }}</span>
                  </span>
                  <span class="cd-pill cd-pill-accent cd-tabular font-mono !py-0.5 !text-[11.5px]">{{ stepCounterLabel }}</span>
                  <span v-if="!tour.currentStep.stageLabel && tour.currentStep.badge" class="font-mono text-[11.5px] font-semibold tracking-wider text-[var(--cd-text-muted)]">{{ tour.currentStep.badge }}</span>
                </div>
                <button type="button" class="rounded-lg p-1 text-[var(--cd-text-muted)] transition hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]" title="关闭并跳过指引 (Esc)" @click="tour.skipTour()">
                  <X class="h-4 w-4" />
                </button>
              </div>

              <!-- 步骤正文即时落位 + 轻盈淡入（无 out-in 空窗，首帧高度即精准） -->
              <div :key="tour.currentStep.id" class="cd-tour-step-in space-y-2.5">
                <div class="space-y-1.5">
                  <h3 class="text-[16px] font-bold leading-snug tracking-tight text-[var(--cd-text-primary)]">{{ tour.currentStep.title }}</h3>
                  <p class="text-[13.5px] leading-relaxed text-[var(--cd-text-secondary)]">{{ tour.currentStep.description }}</p>
                </div>
                <div v-if="tour.currentStep.tip" class="flex items-start gap-2 rounded-xl border border-[var(--cd-accent-border)]/45 bg-[var(--cd-accent-muted)] px-3 py-2 text-[12.5px] leading-relaxed text-[var(--cd-accent-text)]">
                  <Lightbulb class="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{{ tour.currentStep.tip }}</span>
                </div>
              </div>

              <div class="flex flex-wrap items-center justify-between gap-2.5 border-t border-[var(--cd-border)] pt-3.5">
                <div class="flex items-center gap-1">
                  <button
                    v-for="(stepItem, idx) in tour.activeSteps"
                    :key="stepItem.id"
                    type="button"
                    :disabled="tour.navigating"
                    class="h-1.5 rounded-full transition-[width,background-color] duration-200 disabled:cursor-not-allowed disabled:opacity-50"
                    :class="idx === tour.stepIndex ? 'w-5 bg-[var(--cd-accent)]' : idx < tour.stepIndex ? 'w-2 bg-[var(--cd-accent)]/55 hover:bg-[var(--cd-accent)]' : 'w-1.5 bg-[var(--cd-border-strong)] hover:bg-[var(--cd-text-muted)]'"
                    :title="`跳转到第 ${idx + 1} 步：${stepItem.title}`"
                    @click="tour.goToStep(idx)"
                  />
                </div>

                <div class="flex items-center gap-1.5">
                  <button type="button" class="cd-btn cd-btn-sm cd-btn-ghost" @click="tour.skipTour()">{{ secondaryActionLabel }}</button>
                  <button v-if="tour.stepIndex > 0" type="button" class="cd-btn cd-btn-sm" :disabled="tour.navigating" @click="tour.prevStep()">
                    <ArrowLeft class="h-3.5 w-3.5" /><span>上一步</span>
                  </button>
                  <button type="button" class="cd-btn cd-btn-sm cd-btn-primary" :disabled="tour.navigating" @click="tour.nextStep()">
                    <Loader2 v-if="tour.navigating" class="h-3.5 w-3.5 animate-spin" />
                    <span>{{ primaryActionLabel }}</span>
                    <Check v-if="!tour.navigating && isLastStep" class="h-3.5 w-3.5" />
                    <ArrowRight v-else-if="!tour.navigating" class="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            </div>
          </section>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
/* 遮罩纯 opacity 柔缓淡入，绝不对全屏 SVG 施加 scale 造成四周露白边 */
.cd-tour-overlay-enter-active, .cd-tour-overlay-leave-active { transition: opacity 240ms cubic-bezier(0.22, 1, 0.36, 1); }
.cd-tour-overlay-enter-from, .cd-tour-overlay-leave-to { opacity: 0; }
.cd-tour-overlay-enter-active .cd-tour-card-shell, .cd-tour-overlay-leave-active .cd-tour-card-shell {
  transition: transform 260ms cubic-bezier(0.22, 1, 0.36, 1), opacity 220ms cubic-bezier(0.22, 1, 0.36, 1);
}
.cd-tour-overlay-enter-from .cd-tour-card-shell { opacity: 0; transform: translate3d(0, 10px, 0) scale(0.975); }
.cd-tour-overlay-leave-to .cd-tour-card-shell { opacity: 0; transform: translate3d(0, 4px, 0) scale(0.985); }
.cd-tour-cutout-fade { transition: opacity 180ms cubic-bezier(0.22, 1, 0.36, 1); }
.cd-tour-ring {
  border: 2px solid rgba(129, 140, 248, 0.9);
  box-shadow: 0 0 0 1px rgba(99, 102, 241, 0.25), 0 0 22px rgba(99, 102, 241, 0.35);
  transition: opacity 180ms cubic-bezier(0.22, 1, 0.36, 1);
  will-change: transform, opacity;
}
.cd-tour-ring::after {
  content: '';
  position: absolute;
  inset: -4px;
  border-radius: 17px;
  border: 2px solid rgba(129, 140, 248, 0.42);
  opacity: 0;
  pointer-events: none;
}
.cd-tour-ring.is-visible::after { animation: cdTourGlowBreath 2.4s ease-in-out infinite; }
.cd-tour-card-pos { will-change: transform; }
.cd-tour-card-pos.is-animated { transition: transform 300ms cubic-bezier(0.22, 1, 0.36, 1), width 260ms cubic-bezier(0.22, 1, 0.36, 1); }
.cd-tour-card-shell { backdrop-filter: blur(12px) saturate(140%); -webkit-backdrop-filter: blur(12px) saturate(140%); }
.cd-tour-step-in { animation: cdTourStepIn 200ms cubic-bezier(0.22, 1, 0.36, 1) both; }
@keyframes cdTourStepIn {
  from { opacity: 0; transform: translate3d(0, 5px, 0); }
  to { opacity: 1; transform: translate3d(0, 0, 0); }
}
@keyframes cdTourGlowBreath {
  0%, 100% { opacity: 0.22; transform: scale(1); }
  50% { opacity: 0.72; transform: scale(1.015); }
}
</style>
