<script setup lang="ts">
import type { DryRunPreview, Modality, VideoWireProfileId } from '@cutdesk/shared';
import { CheckCircle2, Eye, KeyRound, Plug, Plus, Trash2 } from 'lucide-vue-next';
import { ref, watch } from 'vue';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useProvidersStore } from '../../stores/providers.store.js';
import { useSystemStore } from '../../stores/system.store.js';

const providers = useProvidersStore();
const system = useSystemStore();

const formProviderId = ref<'openai-compat' | 'mock-studio'>('openai-compat');
const formModality = ref<Modality>('video');
const formName = ref('通用视频中转站');
const formBaseUrl = ref('https://relay.example.com');
const formApiKey = ref('');
const formDefaultModel = ref('seedance-2.5');
const formWireProfile = ref<VideoWireProfileId>('openai-videos-v1');
const submitting = ref(false);

const selectedDryRunId = ref<string | null>(null);
const dryRunWire = ref<'openai-videos-v1' | 'newapi-video-generations'>('openai-videos-v1');
const dryRunModel = ref('seedance-2.5');
const dryRunPreview = ref<DryRunPreview | null>(null);
const probeNotice = ref<Record<string, string>>({});

watch(formProviderId, (next) => {
  if (next === 'mock-studio') {
    if (formName.value === '通用视频中转站') formName.value = '模拟演练视频通道';
    if (formDefaultModel.value === 'seedance-2.5') formDefaultModel.value = 'mock-seedance-2.5';
  } else {
    if (formName.value === '模拟演练视频通道') formName.value = '通用视频中转站';
    if (formDefaultModel.value === 'mock-seedance-2.5') formDefaultModel.value = 'seedance-2.5';
  }
});

const { onKeydown: onFormEnter } = useImeSafeEnter({
  onSubmit: () => {
    if (!submitting.value) void handleCreate();
  },
});

async function handleCreate(): Promise<void> {
  submitting.value = true;
  try {
    const isMock = formProviderId.value === 'mock-studio';
    const created = await providers.createProvider({
      providerId: formProviderId.value,
      name: formName.value.trim() || (isMock ? '模拟演练视频通道' : '兼容视频中转'),
      modality: formModality.value,
      baseUrl: isMock ? null : formBaseUrl.value.trim() || null,
      apiKey: isMock ? undefined : formApiKey.value.trim() || undefined,
      isLocalService: false,
      defaultModel: formDefaultModel.value.trim() || (isMock ? 'mock-seedance-2.5' : 'seedance-2.5'),
      enabled: true,
      concurrencyLimit: 2,
      relayProfile:
        formModality.value === 'video'
          ? {
              wireProfileId: formWireProfile.value,
              mediaTransport: { mode: 'inline-data-uri' },
            }
          : null,
      extraConfig: {},
    });
    formApiKey.value = '';
    system.pushToast(`已添加渠道「${created.name}」（密钥已加密存储）`, 'success');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '添加渠道失败', 'error', 3500);
  } finally {
    submitting.value = false;
  }
}

async function handleBindDefault(id: string, modality: Modality, model: string | null): Promise<void> {
  try {
    await providers.setModalityDefault(modality, id, model ?? 'seedance-2.5');
    system.pushToast(`已设为 ${modality.toUpperCase()} 默认路由`, 'success');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '设置默认路由失败', 'error', 3500);
  }
}

async function handleProbe(id: string): Promise<void> {
  try {
    const res = await providers.probeProvider(id);
    probeNotice.value[id] = `${res.ok ? '连通' : '异常'} (${res.latencyMs}ms)：${res.message}`;
  } catch (err) {
    probeNotice.value[id] = err instanceof Error ? err.message : '探针执行失败';
  }
}

async function handleDryRun(id: string, syncFromConfig = false): Promise<void> {
  if (syncFromConfig) {
    const cfg = providers.configs.find((item) => item.id === id);
    const wire = cfg?.relayProfile?.wireProfileId;
    if (wire === 'openai-videos-v1' || wire === 'newapi-video-generations') {
      dryRunWire.value = wire;
    }
    if (cfg?.defaultModel) {
      dryRunModel.value = cfg.defaultModel;
    }
  }
  selectedDryRunId.value = id;
  try {
    dryRunPreview.value = await providers.dryRunVideo(id, {
      modelId: dryRunModel.value,
      semanticPrompt: '@陆小凡 持剑立于 #青云大殿 门前，风起云涌',
      durationSec: 8,
      relayProfileOverride: {
        wireProfileId: dryRunWire.value,
        mediaTransport: { mode: 'inline-data-uri' },
      },
    });
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '协议 Dry-Run 预检失败', 'error', 3500);
  }
}

async function handleDelete(id: string): Promise<void> {
  try {
    await providers.deleteProvider(id);
    if (selectedDryRunId.value === id) {
      selectedDryRunId.value = null;
      dryRunPreview.value = null;
    }
    system.pushToast('已删除渠道配置', 'info');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '删除渠道失败', 'error', 3500);
  }
}
</script>

<template>
  <section class="flex flex-col gap-3 rounded-lg border border-[var(--cd-border)] bg-[var(--cd-bg-surface)] p-3.5">
    <div class="flex items-center justify-between">
      <div class="flex items-center gap-2">
        <KeyRound class="h-4 w-4 text-[#3B82F6]" />
        <h2 class="text-xs font-semibold">渠道加密配置与 5 层中转 Dry-Run 报文预检</h2>
      </div>
      <span class="text-[11px] text-[var(--cd-text-muted)]">AES-256-GCM 密文落库 · 界面仅显掩码</span>
    </div>

    <!-- 新增渠道紧凑表单 -->
    <div class="grid grid-cols-2 gap-2 rounded border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] p-2.5 text-xs">
      <select
        v-model="formProviderId"
        class="rounded border border-[var(--cd-border-strong)] bg-[var(--cd-bg-base)] px-2 py-1.5 text-xs focus:outline-none"
      >
        <option value="openai-compat">openai-compat（兼容网关）</option>
        <option value="mock-studio">mock-studio（零密钥演练）</option>
      </select>
      <select
        v-model="formModality"
        class="rounded border border-[var(--cd-border-strong)] bg-[var(--cd-bg-base)] px-2 py-1.5 text-xs focus:outline-none"
      >
        <option value="video">video（视频生成）</option>
        <option value="image">image（图像生成）</option>
        <option value="text">text（文本导演）</option>
        <option value="tts">tts（角色配音）</option>
      </select>
      <input
        v-model="formName"
        type="text"
        placeholder="渠道名称"
        class="rounded border border-[var(--cd-border-strong)] bg-[var(--cd-bg-base)] px-2 py-1.5 text-xs focus:outline-none"
        @keydown="onFormEnter"
      />
      <input
        v-model="formDefaultModel"
        type="text"
        placeholder="默认模型（如 seedance-2.5）"
        class="rounded border border-[var(--cd-border-strong)] bg-[var(--cd-bg-base)] px-2 py-1.5 text-xs focus:outline-none"
        @keydown="onFormEnter"
      />
      <input
        v-if="formProviderId !== 'mock-studio'"
        v-model="formBaseUrl"
        type="url"
        placeholder="Base URL（如 https://relay.example.com）"
        class="rounded border border-[var(--cd-border-strong)] bg-[var(--cd-bg-base)] px-2 py-1.5 text-xs focus:outline-none"
        @keydown="onFormEnter"
      />
      <input
        v-if="formProviderId !== 'mock-studio'"
        v-model="formApiKey"
        type="password"
        placeholder="API Key（落库立即加密）"
        class="rounded border border-[var(--cd-border-strong)] bg-[var(--cd-bg-base)] px-2 py-1.5 text-xs focus:outline-none"
        @keydown="onFormEnter"
      />
      <div class="col-span-2 flex items-center justify-between gap-2 pt-0.5">
        <select
          v-if="formModality === 'video'"
          v-model="formWireProfile"
          class="rounded border border-[var(--cd-border-strong)] bg-[var(--cd-bg-base)] px-2 py-1 text-[11px] focus:outline-none"
        >
          <option value="openai-videos-v1">规范：/v1/videos</option>
          <option value="newapi-video-generations">规范：/v1/videos/generations</option>
        </select>
        <button
          type="button"
          class="ml-auto flex items-center gap-1 rounded bg-[#3B82F6] px-3 py-1.5 text-xs font-medium text-white transition hover:bg-[#2563EB] disabled:opacity-40"
          :disabled="submitting"
          @click="handleCreate"
        >
          <Plus class="h-3.5 w-3.5" />
          <span>保存渠道</span>
        </button>
      </div>
    </div>

    <!-- 已配置渠道卡片列表 -->
    <div class="space-y-2">
      <div
        v-if="providers.configs.length === 0"
        class="rounded border border-dashed border-[var(--cd-border)] py-5 text-center text-xs text-[var(--cd-text-muted)]"
      >
        尚未配置任何渠道，可在上方添加 openai-compat 或 mock-studio 通道
      </div>
      <div
        v-for="cfg in providers.configs"
        :key="cfg.id"
        class="rounded border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] p-2.5 text-xs"
      >
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-center gap-2">
            <span class="font-medium">{{ cfg.name }}</span>
            <span class="rounded bg-black/30 px-1.5 py-0.5 font-mono text-[10px] text-[var(--cd-text-secondary)]">
              {{ cfg.providerId }} · {{ cfg.modality }}
            </span>
            <span v-if="cfg.maskedApiKey" class="font-mono text-[11px] text-[#22C55E]">
              {{ cfg.maskedApiKey }}
            </span>
            <span
              v-if="providers.defaultByModality[cfg.modality]?.providerConfigId === cfg.id"
              class="rounded bg-[#22C55E]/15 px-1.5 py-0.5 text-[10px] font-medium text-[#22C55E]"
            >
              默认路由
            </span>
          </div>
          <div class="flex items-center gap-1.5">
            <button
              type="button"
              class="flex items-center gap-1 rounded border border-[var(--cd-border-strong)] px-2 py-0.5 text-[11px] hover:bg-[var(--cd-bg-hover)]"
              @click="handleBindDefault(cfg.id, cfg.modality, cfg.defaultModel)"
            >
              <CheckCircle2 class="h-3 w-3 text-[#22C55E]" />
              <span>设为默认</span>
            </button>
            <button
              type="button"
              class="flex items-center gap-1 rounded border border-[var(--cd-border-strong)] px-2 py-0.5 text-[11px] hover:bg-[var(--cd-bg-hover)]"
              @click="handleProbe(cfg.id)"
            >
              <Plug class="h-3 w-3" />
              <span>探针</span>
            </button>
            <button
              v-if="cfg.modality === 'video'"
              type="button"
              class="flex items-center gap-1 rounded border border-[#3B82F6]/50 bg-[#3B82F6]/10 px-2 py-0.5 text-[11px] text-[#93C5FD] hover:bg-[#3B82F6]/20"
              @click="handleDryRun(cfg.id, true)"
            >
              <Eye class="h-3 w-3" />
              <span>Dry-Run 预览</span>
            </button>
            <button
              type="button"
              class="rounded p-1 text-[var(--cd-text-muted)] hover:bg-[#EF4444]/15 hover:text-[#EF4444]"
              @click="handleDelete(cfg.id)"
            >
              <Trash2 class="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
        <div v-if="probeNotice[cfg.id]" class="mt-1.5 text-[11px] text-[var(--cd-text-secondary)]">
          {{ probeNotice[cfg.id] }}
        </div>
      </div>
    </div>

    <!-- Dry-Run 协议干跑实时切换预览区 -->
    <div
      v-if="selectedDryRunId && dryRunPreview"
      class="rounded border border-[#3B82F6]/35 bg-[var(--cd-bg-base)] p-3 text-xs"
    >
      <div class="mb-2 flex flex-wrap items-center justify-between gap-2">
        <span class="font-medium text-[#93C5FD]">不扣费协议 Dry-Run 报文预览</span>
        <div class="flex items-center gap-1.5">
          <select
            v-model="dryRunWire"
            class="rounded border border-[var(--cd-border-strong)] bg-[var(--cd-bg-surface)] px-2 py-1 text-[11px]"
            @change="handleDryRun(selectedDryRunId)"
          >
            <option value="openai-videos-v1">/v1/videos</option>
            <option value="newapi-video-generations">/v1/videos/generations</option>
          </select>
          <select
            v-model="dryRunModel"
            class="rounded border border-[var(--cd-border-strong)] bg-[var(--cd-bg-surface)] px-2 py-1 text-[11px]"
            @change="handleDryRun(selectedDryRunId)"
          >
            <option value="seedance-2.5">seedance-2.5</option>
            <option value="wan-2.1">wan-2.1</option>
            <option value="veo-3">veo-3</option>
          </select>
        </div>
      </div>
      <div class="mb-1.5 font-mono text-[11px] text-[var(--cd-text-secondary)]">
        {{ dryRunPreview.method }} {{ dryRunPreview.submitUrl }} · 方言 {{ dryRunPreview.dialect }} · 投递 {{ dryRunPreview.mediaTransportMode }}
      </div>
      <pre class="max-h-56 overflow-auto rounded bg-black/50 p-2 font-mono text-[11px] text-[#CBD5E1]">{{
        JSON.stringify({ headers: dryRunPreview.sanitizedHeaders, body: dryRunPreview.body }, null, 2)
      }}</pre>
    </div>
  </section>
</template>
