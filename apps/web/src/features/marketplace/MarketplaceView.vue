<script setup lang="ts">
import type { MarketPartnerCatalog, MarketPartnerItem, Modality } from '@cutdesk/shared';
import { ArrowLeft, ArrowUpRight, CheckCircle2, Compass, Download, RefreshCw } from 'lucide-vue-next';
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { apiRequest } from '../../api/http.js';
import { useNavigationStore } from '../../stores/navigation.store.js';
import { useProvidersStore } from '../../stores/providers.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import { useTelemetryStore } from '../../stores/telemetry.store.js';

type ModalityFilter = 'all' | Modality;

interface MarketCatalogResponse {
  catalog: MarketPartnerCatalog;
  source: 'remote' | 'fallback_neutral';
  fallbackReason?: string;
}

const FILTER_OPTIONS: ReadonlyArray<{ value: ModalityFilter; label: string }> = [
  { value: 'all', label: '全部模态' },
  { value: 'text', label: 'LLM 文本' },
  { value: 'image', label: '图像 IMG' },
  { value: 'video', label: '视频 VID' },
  { value: 'tts', label: '配音 TTS' },
];

const router = useRouter();
const nav = useNavigationStore();
const providers = useProvidersStore();
const system = useSystemStore();
const telemetry = useTelemetryStore();

const data = ref<MarketCatalogResponse | null>(null);
const loading = ref(false);
const loadError = ref('');
const modalityFilter = ref<ModalityFilter>('all');

const filteredPartners = computed(() => {
  const list = data.value?.catalog.partners ?? [];
  if (modalityFilter.value === 'all') return list;
  const target = modalityFilter.value;
  return list.filter((p) => p.supportedModalities.includes(target));
});

function isSafeHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

function normalizeHost(url: string | null): string {
  if (!url) return '';
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return url.trim().toLowerCase();
  }
}

function isPartnerConfigured(partner: MarketPartnerItem): boolean {
  const partnerHost = normalizeHost(partner.presetBaseUrl);
  return providers.configs.some((cfg) => {
    if (!cfg.enabled || cfg.providerId !== partner.presetProviderId) return false;
    if (partner.presetProviderId !== 'openai-compat') return true;
    return partnerHost.length > 0 && normalizeHost(cfg.baseUrl) === partnerHost;
  });
}

async function fetchCatalog(): Promise<void> {
  loading.value = true;
  loadError.value = '';
  try {
    data.value = await apiRequest<MarketCatalogResponse>('/api/v1/marketplace/catalog');
  } catch (err) {
    loadError.value = err instanceof Error ? err.message : '加载算力市场目录失败';
    system.pushToast(loadError.value, 'error', 3500);
  } finally {
    loading.value = false;
  }
}

async function usePresetInSettings(partner: MarketPartnerItem): Promise<void> {
  providers.applyMarketPreset(partner);
  system.pushToast(
    `已将「${partner.name}」的协议模板带入设置中心，请填入 API Key 保存`,
    'success',
    3000,
  );
  await router.push('/settings');
}

onMounted(() => {
  telemetry.surface = 'marketplace';
  void fetchCatalog();
});
</script>

<template>
  <div class="mx-auto max-w-[1260px] space-y-6 pb-10">
    <!-- 顶部横幅 -->
    <section class="cd-card-hero overflow-hidden p-6">
      <div
        class="pointer-events-none absolute -right-20 -top-20 h-56 w-56 rounded-full opacity-45 blur-3xl"
        style="background: radial-gradient(circle, rgba(16, 185, 129, 0.24) 0%, transparent 72%)"
      />
      <div class="relative flex flex-wrap items-center justify-between gap-4">
        <div class="flex items-center gap-4">
          <div
            class="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl border border-[var(--cd-ok)]/40 bg-[var(--cd-ok-bg)] text-[var(--cd-ok)] shadow-[0_6px_18px_rgba(16,185,129,0.2)]"
          >
            <Compass class="h-6 w-6" />
          </div>
          <div>
            <h1 class="text-[20px] font-bold tracking-tight text-[var(--cd-text-primary)]">
              开源中立 · 技能与模型算力广场
            </h1>
            <p class="mt-1 text-[14px] text-[var(--cd-text-secondary)]">
              自由接入官方 API、聚合中转站或本地算力；支持 <span class="font-mono text-[13px]">CUTDESK_MARKET_REGISTRY_URL</span> 热更新，离线零上报自动回退中立基线。
            </p>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            class="cd-btn cd-btn-ghost !h-10 !px-3.5"
            title="返回上一页 (⌘[ / Alt+←)"
            @click="void nav.goBack(router, '/')"
          >
            <ArrowLeft class="h-4 w-4" />
            <span>返回 {{ nav.previousLabel || '首页' }}</span>
          </button>
          <span v-if="data" class="cd-pill !px-3 !py-1.5 font-mono !text-[12.5px]">
            来源：{{ data.source === 'remote' ? '远端目录' : '内置中立基线' }}
          </span>
          <button type="button" class="cd-btn !h-10 !px-4" :disabled="loading" @click="fetchCatalog">
            <RefreshCw class="h-4 w-4" :class="loading ? 'animate-spin' : ''" />
            <span>刷新目录</span>
          </button>
        </div>
      </div>
    </section>

    <!-- 模态筛选胶囊条 -->
    <section class="flex flex-wrap items-center justify-between gap-3">
      <div class="cd-seg">
        <button
          v-for="opt in FILTER_OPTIONS"
          :key="opt.value"
          type="button"
          class="cd-seg-btn !h-9 !px-3.5 !text-[13.5px]"
          :class="modalityFilter === opt.value ? 'cd-seg-btn-active' : ''"
          @click="modalityFilter = opt.value"
        >
          {{ opt.label }}
        </button>
      </div>
      <span v-if="data" class="text-[13.5px] text-[var(--cd-text-muted)]">
        共匹配 <strong class="font-semibold text-[var(--cd-text-primary)]">{{ filteredPartners.length }}</strong> 个算力模板
      </span>
    </section>

    <div
      v-if="loadError"
      class="rounded-xl border border-[var(--cd-danger)]/40 bg-[var(--cd-danger-bg)] px-4 py-3 text-[13.5px] text-[var(--cd-danger)]"
    >
      {{ loadError }}
    </div>

    <div
      v-if="data?.fallbackReason"
      class="rounded-xl border border-[var(--cd-warn)]/40 bg-[var(--cd-warn-bg)] px-4 py-3 text-[13.5px] text-[var(--cd-warn)]"
    >
      {{ data.fallbackReason }}
    </div>

    <!-- 伙伴卡片网格 -->
    <section v-if="data && filteredPartners.length > 0" class="grid grid-cols-1 gap-5 md:grid-cols-2">
      <article
        v-for="partner in filteredPartners"
        :key="partner.id"
        class="cd-card cd-card-hover flex flex-col justify-between gap-4 p-5"
      >
        <div class="space-y-3">
          <div class="flex items-start justify-between gap-3">
            <div class="flex flex-wrap items-center gap-2">
              <h2 class="text-[16px] font-semibold text-[var(--cd-text-primary)]">{{ partner.name }}</h2>
              <span v-if="isPartnerConfigured(partner)" class="cd-pill cd-pill-ok">
                <CheckCircle2 class="h-3.5 w-3.5" />
                <span>已配置</span>
              </span>
            </div>
            <a
              v-if="isSafeHttpUrl(partner.websiteUrl)"
              :href="partner.websiteUrl"
              target="_blank"
              rel="noreferrer"
              class="flex shrink-0 items-center gap-1 text-[13px] font-medium text-[var(--cd-text-secondary)] transition hover:text-[var(--cd-accent-text)]"
            >
              <span>官网</span>
              <ArrowUpRight class="h-3.5 w-3.5" />
            </a>
          </div>

          <p class="text-[13.5px] leading-relaxed text-[var(--cd-text-secondary)]">{{ partner.tagline }}</p>

          <div class="flex flex-wrap gap-1.5">
            <span
              v-for="mod in partner.supportedModalities"
              :key="mod"
              class="cd-pill font-mono uppercase !text-[12px]"
            >
              {{ mod }}
            </span>
            <span
              v-if="partner.presetRelayProfile"
              class="cd-pill cd-pill-accent font-mono !text-[12px]"
            >
              {{ partner.presetRelayProfile.wireProfileId }}
            </span>
          </div>

          <div class="space-y-1.5 text-[13px] leading-relaxed text-[var(--cd-text-muted)]">
            <div v-if="partner.highlightModels.length > 0">
              代表模型：<span class="font-mono text-[var(--cd-text-secondary)]">{{ partner.highlightModels.join(' · ') }}</span>
            </div>
            <div v-if="partner.referencePricing">参考计价：{{ partner.referencePricing }}</div>
            <div v-if="partner.concurrencyNote">并发建议：{{ partner.concurrencyNote }}</div>
          </div>
        </div>

        <div class="flex items-center justify-between gap-3 border-t border-[var(--cd-border-subtle)] pt-3.5">
          <span class="truncate font-mono text-[12.5px] text-[var(--cd-text-muted)]">
            {{ partner.presetBaseUrl }}
          </span>
          <button
            type="button"
            class="cd-btn cd-btn-primary shrink-0"
            @click="usePresetInSettings(partner)"
          >
            <Download class="h-4 w-4" />
            <span>一键预填至设置</span>
          </button>
        </div>
      </article>
    </section>

    <section
      v-else-if="data && !loading"
      class="cd-card py-14 text-center text-[14px] text-[var(--cd-text-muted)]"
    >
      当前模态下暂无匹配的算力模板，可切换「全部模态」查看完整目录。
    </section>
  </div>
</template>
