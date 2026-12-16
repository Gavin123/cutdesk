<script setup lang="ts">
import type {
  MarketPartnerItem, Modality, ProviderConfigInput,
  ProviderConfigPublic, VideoRelayChannelProfile, VideoWireProfileId,
} from '@cutdesk/shared';
import { Save, Sparkles, X } from 'lucide-vue-next';
import { computed, ref, watch } from 'vue';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useProvidersStore } from '../../stores/providers.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import {
  extractChannelModels,
  normalizeModelIdList,
  resolveProviderEnabledModels,
} from '../../utils/colab-warm-filter.js';
import {
  normalizeReasoningEffort,
  type ReasoningEffortLevel,
} from '../../utils/reasoning-effort.js';
import {
  GCP_RECOMMENDED_MODELS, GROK_RECOMMENDED_MODELS,
  QUICK_PROVIDER_TEMPLATES, type QuickProviderTemplate,
} from './provider-presets.js';
import ProviderGcpCredentialSection from './ProviderGcpCredentialSection.vue';
import ProviderModalModelPicker from './ProviderModalModelPicker.vue';
import ProviderReasoningEffortField from './ProviderReasoningEffortField.vue';

const props = defineProps<{
  open: boolean;
  editing: ProviderConfigPublic | null;
  marketPreset?: MarketPartnerItem | null;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'saved', config: ProviderConfigPublic): void;
}>();

const providers = useProvidersStore();
const system = useSystemStore();

const formProviderId = ref('openai-compat');
const formModality = ref<Modality>('text');
const formName = ref('');
const formBaseUrl = ref('');
const formApiKey = ref('');
const formDefaultModel = ref('');
const formEnabledModels = ref<string[]>([]);
const formAvailableModels = ref<string[]>([]);
const formGcpProject = ref('');
const formGcpLocation = ref('us-central1');
const formWire = ref<VideoWireProfileId>('openai-videos-v1');
const formConcurrency = ref(2);
const formLocal = ref(false);
const formEnabled = ref(true);
const formReasoningEffort = ref<ReasoningEffortLevel>('medium');
const presetRelayBase = ref<VideoRelayChannelProfile | null>(null);
const parsedSaEmail = ref('');
const saving = ref(false);

const isEditMode = computed(() => props.editing !== null);
const isGcp = computed(() => formProviderId.value === 'gemini-vertex');
const isGrok = computed(() => formProviderId.value === 'grok-build');
const isMock = computed(() => formProviderId.value === 'mock-studio');
const boundGcpEmail = computed(() => {
  if (parsedSaEmail.value) return parsedSaEmail.value;
  const email = props.editing?.extraConfig['gcpClientEmail'];
  return typeof email === 'string' ? email : '';
});

const ALL_GCP_MODELS = new Set<string>(Object.values(GCP_RECOMMENDED_MODELS).flat());
const ALL_GROK_MODELS = new Set<string>(Object.values(GROK_RECOMMENDED_MODELS).flat());

/** 切换适配器或模态时自动补全推荐旗舰模型与初始勾选集 */
watch([formProviderId, formModality], ([pid, mod]) => {
  if (isEditMode.value) return;
  if (pid === 'grok-build') {
    if (mod === 'tts') {
      formModality.value = 'text';
      return;
    }
    if (!formBaseUrl.value.trim()) formBaseUrl.value = 'https://api.x.ai/v1';
    const recs = [...GROK_RECOMMENDED_MODELS[mod]];
    if (!formDefaultModel.value.trim() || ALL_GROK_MODELS.has(formDefaultModel.value) || ALL_GCP_MODELS.has(formDefaultModel.value)) {
      formDefaultModel.value = recs[0] ?? '';
    }
    formAvailableModels.value = recs;
    formEnabledModels.value = formDefaultModel.value ? [formDefaultModel.value] : [];
  } else if (pid === 'gemini-vertex') {
    const recs = [...GCP_RECOMMENDED_MODELS[mod]];
    if (!formDefaultModel.value.trim() || ALL_GCP_MODELS.has(formDefaultModel.value) || ALL_GROK_MODELS.has(formDefaultModel.value)) {
      formDefaultModel.value = recs[0] ?? '';
    }
    formAvailableModels.value = recs;
    formEnabledModels.value = formDefaultModel.value ? [formDefaultModel.value] : [];
  }
});

function applyTemplate(tpl: QuickProviderTemplate): void {
  formProviderId.value = tpl.providerId;
  formModality.value = tpl.modality;
  formName.value = tpl.name;
  formBaseUrl.value = tpl.baseUrl;
  formDefaultModel.value = tpl.defaultModel;
  const presetCatalog =
    tpl.providerId === 'gemini-vertex'
      ? [...GCP_RECOMMENDED_MODELS[tpl.modality]]
      : tpl.providerId === 'grok-build' && tpl.modality !== 'tts'
        ? [...GROK_RECOMMENDED_MODELS[tpl.modality]]
        : [tpl.defaultModel];
  formAvailableModels.value = presetCatalog;
  formEnabledModels.value = tpl.defaultModel ? [tpl.defaultModel] : [];
  presetRelayBase.value = null;
}

function initForm(): void {
  parsedSaEmail.value = '';
  formApiKey.value = '';
  if (props.editing) {
    const cfg = props.editing;
    formProviderId.value = cfg.providerId; formModality.value = cfg.modality;
    formName.value = cfg.name; formBaseUrl.value = cfg.baseUrl ?? '';
    formDefaultModel.value = cfg.defaultModel ?? ''; formConcurrency.value = cfg.concurrencyLimit;
    formLocal.value = cfg.isLocalService; formEnabled.value = cfg.enabled;
    formAvailableModels.value = extractChannelModels(cfg);
    formEnabledModels.value = resolveProviderEnabledModels(cfg);
    const rawProject = cfg.extraConfig['gcpProject'] ?? cfg.extraConfig['gcpProjectId'];
    formGcpProject.value = typeof rawProject === 'string' ? rawProject : '';
    const rawLoc = cfg.extraConfig['gcpLocation'];
    formGcpLocation.value = typeof rawLoc === 'string' && rawLoc ? rawLoc : 'us-central1';
    formReasoningEffort.value = normalizeReasoningEffort(cfg.extraConfig['reasoningEffort'], 'medium');
    formWire.value = cfg.relayProfile?.wireProfileId ?? 'openai-videos-v1';
    presetRelayBase.value = cfg.relayProfile ? (JSON.parse(JSON.stringify(cfg.relayProfile)) as VideoRelayChannelProfile) : null;
    return;
  }
  if (props.marketPreset) {
    const p = props.marketPreset;
    formProviderId.value = p.presetProviderId; formName.value = p.name; formBaseUrl.value = p.presetBaseUrl;
    formModality.value = p.supportedModalities.includes('video') ? 'video' : (p.supportedModalities[0] ?? 'text');
    formDefaultModel.value = p.highlightModels[0] ?? '';
    formAvailableModels.value = [...p.highlightModels];
    formEnabledModels.value = [...p.highlightModels];
    formWire.value = p.presetRelayProfile?.wireProfileId ?? 'openai-videos-v1';
    presetRelayBase.value = p.presetRelayProfile ? (JSON.parse(JSON.stringify(p.presetRelayProfile)) as VideoRelayChannelProfile) : null;
  } else {
    applyTemplate(QUICK_PROVIDER_TEMPLATES[0]!);
  }
  formConcurrency.value = 2; formLocal.value = false; formEnabled.value = true;
  formGcpProject.value = ''; formGcpLocation.value = 'us-central1';
  formReasoningEffort.value = 'medium';
}

watch(() => [props.open, props.editing, props.marketPreset], () => {
  if (props.open) initForm();
}, { immediate: true });

/** 用户手动修改默认模型 ID 时自动并入已勾选集合与候选池 */
function syncManualDefaultModel(): void {
  const trimmed = formDefaultModel.value.trim();
  if (!trimmed) return;
  if (!formAvailableModels.value.includes(trimmed)) {
    formAvailableModels.value = [trimmed, ...formAvailableModels.value];
  }
  if (!formEnabledModels.value.includes(trimmed)) {
    formEnabledModels.value = [trimmed, ...formEnabledModels.value];
  }
}

async function handleSubmit(): Promise<void> {
  if (!formName.value.trim()) {
    system.pushToast('请填写渠道名称', 'warn');
    return;
  }
  saving.value = true;
  try {
    const cleanedEnabled = normalizeModelIdList(formEnabledModels.value);
    const typedDefault = formDefaultModel.value.trim();
    const nextDefault =
      cleanedEnabled.length > 0
        ? (typedDefault && cleanedEnabled.includes(typedDefault) ? typedDefault : cleanedEnabled[0]!)
        : (typedDefault || null);
    const mergedAvailable = normalizeModelIdList([
      ...formAvailableModels.value,
      ...cleanedEnabled,
      ...(nextDefault ? [nextDefault] : []),
    ]);

    const baseExtra: Record<string, unknown> = {
      ...(props.editing ? props.editing.extraConfig : {}),
      enabledModels: cleanedEnabled,
      availableModels: mergedAvailable,
    };
    if (isGcp.value) {
      if (formGcpProject.value.trim()) baseExtra['gcpProject'] = formGcpProject.value.trim();
      else delete baseExtra['gcpProject'];
      baseExtra['gcpLocation'] = formGcpLocation.value;
    }
    if (formModality.value === 'text') baseExtra['reasoningEffort'] = formReasoningEffort.value;

    const relayProfile: VideoRelayChannelProfile | null =
      formModality.value === 'video'
        ? { ...(presetRelayBase.value ?? { mediaTransport: { mode: 'inline-data-uri' } }), wireProfileId: formWire.value }
        : null;
    const baseUrl = isMock.value ? null : formBaseUrl.value.trim() || null;
    const apiKey = isMock.value || isGrok.value ? undefined : formApiKey.value.trim() || undefined;

    let saved: ProviderConfigPublic;
    if (props.editing) {
      const patch: Partial<ProviderConfigInput> = {
        name: formName.value.trim(), baseUrl, ...(apiKey ? { apiKey } : {}),
        isLocalService: formLocal.value, defaultModel: nextDefault, enabled: formEnabled.value,
        concurrencyLimit: formConcurrency.value, relayProfile, extraConfig: baseExtra,
      };
      saved = await providers.updateProvider(props.editing.id, patch);
      const currentGlobal = providers.defaultByModality[saved.modality];
      if (currentGlobal && currentGlobal.providerConfigId === saved.id) {
        const modelChanged =
          cleanedEnabled.length > 0 && nextDefault
          && (!cleanedEnabled.includes(currentGlobal.modelId) || currentGlobal.modelId !== nextDefault);
        if (saved.modality === 'text') {
          await providers.setModalityDefault(
            'text',
            saved.id,
            modelChanged && nextDefault ? nextDefault : currentGlobal.modelId,
            { ...currentGlobal.defaultParams, reasoningEffort: formReasoningEffort.value },
          );
        } else if (modelChanged && nextDefault) {
          await providers.setModalityDefault(saved.modality, saved.id, nextDefault, currentGlobal.defaultParams);
        }
      }
    } else {
      saved = await providers.createProvider({
        providerId: formProviderId.value, name: formName.value.trim(), modality: formModality.value,
        baseUrl, apiKey, isLocalService: formLocal.value, defaultModel: nextDefault, enabled: formEnabled.value,
        concurrencyLimit: formConcurrency.value, relayProfile, extraConfig: baseExtra,
      });
    }
    await providers.loadAll();
    system.pushToast(props.editing ? `渠道「${saved.name}」已更新` : `渠道「${saved.name}」已加密保存`, 'success');
    emit('saved', saved);
    emit('close');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '保存渠道配置失败', 'error', 3600);
  } finally {
    saving.value = false;
  }
}

const { onKeydown: onFormEnter } = useImeSafeEnter({ onSubmit: () => void handleSubmit() });
const { onKeydown: onDefaultModelEnter } = useImeSafeEnter({
  onSubmit: () => {
    syncManualDefaultModel();
    void handleSubmit();
  },
});
</script>

<template>
  <div v-if="open" class="fixed inset-0 z-50 flex items-center justify-center bg-[var(--cd-scrim)] p-4 backdrop-blur-sm" @click.self="emit('close')">
    <div class="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-[var(--cd-border-strong)] bg-[var(--cd-overlay-bg)] shadow-[var(--cd-shadow-panel)]">
      <div class="flex items-center justify-between border-b border-[var(--cd-border)] px-5 py-4">
        <div class="flex items-center gap-2.5">
          <Sparkles class="h-4.5 w-4.5 text-[var(--cd-accent-text)]" />
          <h2 class="text-[17px] font-semibold text-[var(--cd-text-primary)]">{{ isEditMode ? `编辑渠道 · ${editing!.name}` : '新增 AI 模型渠道' }}</h2>
        </div>
        <button type="button" class="cd-btn cd-btn-sm cd-btn-ghost" aria-label="关闭弹窗" @click="emit('close')">
          <X class="h-4 w-4" />
        </button>
      </div>

      <div class="flex-1 space-y-4 overflow-y-auto px-5 py-4 text-[13.5px]">
        <div v-if="!isEditMode" class="space-y-2">
          <span class="text-[13px] font-medium text-[var(--cd-text-secondary)]">快捷厂商模板</span>
          <div class="flex flex-wrap gap-2">
            <button
              v-for="tpl in QUICK_PROVIDER_TEMPLATES" :key="tpl.label" type="button" class="cd-btn cd-btn-sm"
              :class="formProviderId === tpl.providerId ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]' : ''"
              @click="applyTemplate(tpl)"
            >
              {{ tpl.label }}
            </button>
          </div>
        </div>

        <div class="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
          <label class="flex flex-col gap-1.5">
            <span class="text-[13px] font-medium text-[var(--cd-text-secondary)]">渠道适配器 (Provider)</span>
            <select v-model="formProviderId" class="cd-select" :disabled="isEditMode">
              <option value="gemini-vertex">gemini-vertex（Google Vertex AI / AI Studio）</option>
              <option value="openai-codex">openai-codex（OpenAI ChatGPT 订阅）</option>
              <option value="grok-build">grok-build（xAI SuperGrok OAuth 订阅）</option>
              <option value="claude-oauth">claude-oauth（Anthropic Claude Pro/Max 订阅）</option>
              <option value="openai-compat">openai-compat（OpenAI 兼容官方/中转/CLIProxyAPI）</option>
              <option value="fish-audio">fish-audio（Fish Audio 角色配音）</option>
              <option value="mock-studio">mock-studio（本地零密钥演示）</option>
            </select>
          </label>
          <label class="flex flex-col gap-1.5">
            <span class="text-[13px] font-medium text-[var(--cd-text-secondary)]">业务模态 (Modality)</span>
            <select v-model="formModality" class="cd-select" :disabled="isEditMode">
              <option value="text">文本对话与推理 (text)</option>
              <option value="image">图像生成 (image)</option>
              <option value="video">视频生成 (video)</option>
              <option value="tts" :disabled="isGrok">语音合成 (tts){{ isGrok ? '（Grok 暂不支持）' : '' }}</option>
            </select>
          </label>
          <label class="flex flex-col gap-1.5">
            <span class="text-[13px] font-medium text-[var(--cd-text-secondary)]">渠道显示名称</span>
            <input v-model="formName" type="text" placeholder="如：Vertex 主力视频通道" class="cd-input" @keydown="onFormEnter" />
          </label>
          <label class="flex flex-col gap-1.5">
            <span class="text-[13px] font-medium text-[var(--cd-text-secondary)]">默认模型 ID</span>
            <input
              v-model="formDefaultModel"
              type="text"
              placeholder="输入或在下方点星标指定"
              class="cd-input font-mono"
              @change="syncManualDefaultModel"
              @keydown="onDefaultModelEnter"
            />
          </label>
        </div>

        <div v-if="isGrok" class="space-y-3 rounded-xl border border-violet-400/40 bg-violet-500/10 p-4">
          <div class="space-y-1">
            <h3 class="text-[14px] font-semibold text-[var(--cd-text-primary)]">SuperGrok OAuth 订阅零密钥驱动</h3>
            <p class="text-[13px] text-[var(--cd-text-secondary)]">
              支持 text / image / video 三模态，直接复用设置中心「SuperGrok 订阅直连中枢」的本机加密 OAuth 令牌并自动续期，无需填写 API Key。
            </p>
          </div>
          <label class="flex flex-col gap-1.5">
            <span class="text-[13px] font-medium text-[var(--cd-text-secondary)]">API Base URL（默认 https://api.x.ai/v1）</span>
            <input v-model="formBaseUrl" type="url" placeholder="https://api.x.ai/v1" class="cd-input font-mono" @keydown="onFormEnter" />
          </label>
        </div>

        <ProviderGcpCredentialSection
          v-else-if="isGcp" v-model:api-key="formApiKey" v-model:gcp-project="formGcpProject" v-model:gcp-location="formGcpLocation"
          v-model:base-url="formBaseUrl" :is-edit-mode="isEditMode" :bound-gcp-email="boundGcpEmail" :on-form-enter="onFormEnter"
          @sa-email="parsedSaEmail = $event"
        />

        <div v-else-if="!isMock" class="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
          <label class="flex flex-col gap-1.5">
            <span class="text-[13px] font-medium text-[var(--cd-text-secondary)]">API Base URL</span>
            <input v-model="formBaseUrl" type="url" placeholder="https://api.openai.com" class="cd-input font-mono" @keydown="onFormEnter" />
          </label>
          <label class="flex flex-col gap-1.5">
            <span class="text-[13px] font-medium text-[var(--cd-text-secondary)]">
              API Key{{ isEditMode && editing?.maskedApiKey ? `（已存 ${editing.maskedApiKey}，留空不变）` : '（AES-256-GCM 加密）' }}
            </span>
            <input v-model="formApiKey" type="password" placeholder="sk-..." class="cd-input font-mono" @keydown="onFormEnter" />
          </label>
        </div>

        <ProviderModalModelPicker
          v-model:default-model="formDefaultModel" v-model:enabled-models="formEnabledModels" v-model:available-models="formAvailableModels"
          :provider-id="formProviderId" :modality="formModality" :editing-id="editing?.id ?? null"
        />
        <ProviderReasoningEffortField v-if="formModality === 'text'" v-model="formReasoningEffort" />

        <label v-if="formModality === 'video' && !isGrok && !isGcp" class="flex flex-col gap-1.5">
          <span class="text-[13px] font-medium text-[var(--cd-text-secondary)]">L4 视频网关报文规范</span>
          <select v-model="formWire" class="cd-select">
            <option value="openai-videos-v1">openai-videos-v1（/v1/videos）</option>
            <option value="newapi-video-generations">newapi-video-generations（NewAPI）</option>
            <option value="volcengine-ark-tasks">volcengine-ark-tasks（火山方舟 Ark）</option>
            <option value="dashscope-video-synthesis">dashscope-video-synthesis（阿里百炼/万相）</option>
            <option value="custom-json-template">custom-json-template（自定义模板）</option>
          </select>
        </label>

        <div class="flex flex-wrap items-center gap-4 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-4 py-3">
          <label class="flex items-center gap-2">
            <span class="text-[13px] font-medium text-[var(--cd-text-secondary)]">并发上限</span>
            <input v-model.number="formConcurrency" type="number" min="1" max="32" class="cd-input w-20 text-center font-mono" />
          </label>
          <label class="flex cursor-pointer items-center gap-2 text-[13px] text-[var(--cd-text-secondary)]">
            <input v-model="formLocal" type="checkbox" class="accent-[var(--cd-accent)]" />
            <span>本机推理服务（放行 127.0.0.1）</span>
          </label>
          <label class="flex cursor-pointer items-center gap-2 text-[13px] text-[var(--cd-text-secondary)]">
            <input v-model="formEnabled" type="checkbox" class="accent-[var(--cd-accent)]" />
            <span>启用渠道</span>
          </label>
        </div>
      </div>

      <div class="flex items-center justify-end gap-2.5 border-t border-[var(--cd-border)] px-5 py-3.5">
        <button type="button" class="cd-btn cd-btn-ghost" @click="emit('close')">取消</button>
        <button type="button" class="cd-btn cd-btn-primary" :disabled="saving" @click="handleSubmit">
          <Save class="h-4 w-4" />
          <span>{{ saving ? '保存中...' : isEditMode ? '保存修改' : '加密保存渠道' }}</span>
        </button>
      </div>
    </div>
  </div>
</template>
