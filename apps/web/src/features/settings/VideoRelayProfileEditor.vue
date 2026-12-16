<script setup lang="ts">
import type {
  DryRunPreview,
  MediaTransportMode,
  PromptDialect,
  ProviderConfigPublic,
  VideoRelayChannelProfile,
  VideoWireProfileId,
} from '@cutdesk/shared';
import { Eye, Layers, Save } from 'lucide-vue-next';
import { computed, ref, watch } from 'vue';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useProvidersStore } from '../../stores/providers.store.js';
import { useSystemStore } from '../../stores/system.store.js';

const props = defineProps<{
  selectedChannel: ProviderConfigPublic | null;
}>();

const providers = useProvidersStore();
const system = useSystemStore();

const DEFAULT_CUSTOM_TEMPLATE_TEXT = JSON.stringify(
  {
    model: '{{model}}',
    prompt: '{{prompt}}',
    duration: '{{duration}}',
    ratio: '{{aspectRatio}}',
    reference_images: '{{refImageUrls}}',
  },
  null,
  2,
);

const videoChannels = computed(() => providers.configs.filter((c) => c.modality === 'video'));
const channelId = ref<string>('');
const wireProfileId = ref<VideoWireProfileId>('openai-videos-v1');
const transportMode = ref<MediaTransportMode>('inline-data-uri');
const signUrlTemplate = ref('https://relay.example.com/sign?name={filename}');
const filesPath = ref('/v1/files');
const bucketProfileId = ref('r2-default');
const dialectOverride = ref<PromptDialect>('auto');
const submitPath = ref('');
const pollPathTemplate = ref('');
const customTemplateText = ref(DEFAULT_CUSTOM_TEMPLATE_TEXT);

const previewModel = ref('seedance-2.5');
const previewResult = ref<DryRunPreview | null>(null);

function resetRelayFormDefaults(): void {
  wireProfileId.value = 'openai-videos-v1';
  transportMode.value = 'inline-data-uri';
  signUrlTemplate.value = 'https://relay.example.com/sign?name={filename}';
  filesPath.value = '/v1/files';
  bucketProfileId.value = 'r2-default';
  dialectOverride.value = 'auto';
  submitPath.value = '';
  pollPathTemplate.value = '';
  customTemplateText.value = DEFAULT_CUSTOM_TEMPLATE_TEXT;
  previewResult.value = null;
}

function syncFromChannel(cfg: ProviderConfigPublic | null): void {
  if (!cfg) {
    channelId.value = '';
    resetRelayFormDefaults();
    return;
  }
  channelId.value = cfg.id;
  previewModel.value = cfg.defaultModel ?? 'seedance-2.5';
  // 先重置再覆盖，杜绝跨渠道切换时的脏表单残留
  resetRelayFormDefaults();
  const relay = cfg.relayProfile;
  if (!relay) return;
  wireProfileId.value = relay.wireProfileId;
  transportMode.value = relay.mediaTransport.mode;
  if (relay.mediaTransport.mode === 'presigned-put') {
    signUrlTemplate.value = relay.mediaTransport.signUrlTemplate;
  } else if (relay.mediaTransport.mode === 'openai-files-api') {
    filesPath.value = relay.mediaTransport.filesPath ?? '/v1/files';
  } else if (relay.mediaTransport.mode === 's3-compatible-staging') {
    bucketProfileId.value = relay.mediaTransport.bucketProfileId;
  }
  dialectOverride.value = relay.promptDialectOverride ?? 'auto';
  submitPath.value = relay.endpointOverrides?.submitPath ?? '';
  pollPathTemplate.value = relay.endpointOverrides?.pollPathTemplate ?? '';
  if (relay.endpointOverrides?.customBodyTemplate) {
    customTemplateText.value = JSON.stringify(relay.endpointOverrides.customBodyTemplate, null, 2);
  }
}

watch(
  () => props.selectedChannel,
  (next) => {
    if (next) syncFromChannel(next);
  },
  { immediate: true },
);

watch(
  videoChannels,
  (list) => {
    if (!channelId.value && list[0]) {
      syncFromChannel(list[0]);
    }
  },
  { immediate: true },
);

function buildProfileFromForm(): VideoRelayChannelProfile {
  const mediaTransport: VideoRelayChannelProfile['mediaTransport'] =
    transportMode.value === 'presigned-put'
      ? { mode: 'presigned-put', signUrlTemplate: signUrlTemplate.value.trim() }
      : transportMode.value === 'openai-files-api'
        ? { mode: 'openai-files-api', filesPath: filesPath.value.trim() || '/v1/files' }
        : transportMode.value === 's3-compatible-staging'
          ? { mode: 's3-compatible-staging', bucketProfileId: bucketProfileId.value.trim() }
          : { mode: 'inline-data-uri', maxImagePx: 1920 };

  const endpointOverrides: VideoRelayChannelProfile['endpointOverrides'] = {};
  if (submitPath.value.trim()) endpointOverrides.submitPath = submitPath.value.trim();
  if (pollPathTemplate.value.trim()) endpointOverrides.pollPathTemplate = pollPathTemplate.value.trim();
  if (wireProfileId.value === 'custom-json-template') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(customTemplateText.value);
    } catch {
      throw new Error('万能 JSON 模板格式不合法，请检查 JSON 语法。');
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('万能 JSON 模板根节点必须是普通 JSON 对象（不能是数组或基本类型）。');
    }
    endpointOverrides.customBodyTemplate = parsed as Record<string, unknown>;
  }

  return {
    wireProfileId: wireProfileId.value,
    mediaTransport,
    promptDialectOverride: dialectOverride.value,
    ...(Object.keys(endpointOverrides).length > 0 ? { endpointOverrides } : {}),
  };
}

async function handleSaveProfile(): Promise<void> {
  if (!channelId.value) return;
  try {
    const relayProfile = buildProfileFromForm();
    await providers.updateProvider(channelId.value, { relayProfile });
    system.pushToast('已保存 5 层视频中转协议配置', 'success');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '保存中转配置失败', 'error', 3500);
  }
}

async function handleDryRun(): Promise<void> {
  if (!channelId.value) return;
  try {
    const relayProfile = buildProfileFromForm();
    previewResult.value = await providers.dryRunVideo(channelId.value, {
      modelId: previewModel.value,
      semanticPrompt: '@陆小凡 在 #青云大殿广场 暴雨中拔剑破阵',
      durationSec: 8,
      relayProfileOverride: relayProfile,
    });
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '干跑预检失败', 'error', 3500);
  }
}

const { onKeydown: onInputEnter } = useImeSafeEnter({
  onSubmit: () => {
    void handleSaveProfile();
  },
});

const { onKeydown: onDryRunEnter } = useImeSafeEnter({
  onSubmit: () => {
    void handleDryRun();
  },
});
</script>

<template>
  <div class="space-y-4 text-xs">
    <div
      v-if="videoChannels.length === 0"
      class="rounded-2xl border border-dashed border-[var(--cd-border-strong)] py-12 text-center text-[var(--cd-text-muted)]"
    >
      尚未创建视频渠道，请先在「AI 服务与模型」中添加视频渠道。
    </div>

    <template v-else>
      <section class="cd-card space-y-4 p-4">
        <div class="flex items-center gap-2">
          <Layers class="h-4 w-4 text-[var(--cd-accent-text)]" />
          <h3 class="text-sm font-semibold text-[var(--cd-text-primary)]">5 层正交视频中转协议编排</h3>
        </div>

        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label class="flex flex-col gap-1">
            <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">目标视频渠道</span>
            <select
              :value="channelId"
              class="cd-select"
              @change="syncFromChannel(videoChannels.find((c) => c.id === ($event.target as HTMLSelectElement).value) ?? null)"
            >
              <option v-for="c in videoChannels" :key="c.id" :value="c.id">{{ c.name }}</option>
            </select>
          </label>

          <label class="flex flex-col gap-1">
            <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">L4 网关报文规范（5 套正交规范）</span>
            <select v-model="wireProfileId" class="cd-select">
              <option value="openai-videos-v1">openai-videos-v1（/v1/videos）</option>
              <option value="newapi-video-generations">newapi-video-generations（/v1/videos/generations）</option>
              <option value="volcengine-ark-tasks">volcengine-ark-tasks（火山方舟 Ark）</option>
              <option value="dashscope-video-synthesis">dashscope-video-synthesis（阿里百炼/万相）</option>
              <option value="custom-json-template">custom-json-template（万能自定义模板）</option>
            </select>
          </label>

          <label class="flex flex-col gap-1">
            <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">L3 本地素材投递策略（4 套正交策略）</span>
            <select v-model="transportMode" class="cd-select">
              <option value="inline-data-uri">策略 A · 压缩后 Data URI 直传</option>
              <option value="presigned-put">策略 B · 声明式预签名 PUT 直传（90m 缓存）</option>
              <option value="openai-files-api">策略 C · /v1/files Multipart 上传</option>
              <option value="s3-compatible-staging">策略 D · 自配 S3 / R2 / OSS 临时桶</option>
            </select>
          </label>

          <label class="flex flex-col gap-1">
            <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">L2 提示词方言覆写</span>
            <select v-model="dialectOverride" class="cd-select">
              <option value="auto">auto（按模型家族自动匹配）</option>
              <option value="seedance-native">seedance-native（@图片1..N）</option>
              <option value="wan-native">wan-native（图1..N）</option>
              <option value="indexed-en">indexed-en（@image_1..N）</option>
              <option value="pure-frame-i2v">pure-frame-i2v（纯首尾帧）</option>
            </select>
          </label>

          <label v-if="transportMode === 'presigned-put'" class="flex flex-col gap-1 sm:col-span-2">
            <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">预签名签发模板 URL（支持 {filename} / {sha256}）</span>
            <input v-model="signUrlTemplate" type="url" class="cd-input font-mono" @keydown="onInputEnter" />
          </label>

          <label v-if="transportMode === 'openai-files-api'" class="flex flex-col gap-1 sm:col-span-2">
            <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">文件上传相对路径</span>
            <input v-model="filesPath" type="text" class="cd-input font-mono" @keydown="onInputEnter" />
          </label>

          <label v-if="transportMode === 's3-compatible-staging'" class="flex flex-col gap-1 sm:col-span-2">
            <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">关联 S3 临时桶配置 ID（在「S3 临时桶与通用赠金」标签创建）</span>
            <input v-model="bucketProfileId" type="text" class="cd-input font-mono" @keydown="onInputEnter" />
          </label>

          <label class="flex flex-col gap-1">
            <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">可选自定义提交路径覆盖</span>
            <input v-model="submitPath" type="text" placeholder="留空采用规范默认路径" class="cd-input font-mono" @keydown="onInputEnter" />
          </label>

          <label class="flex flex-col gap-1">
            <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">可选自定义轮询模板覆盖</span>
            <input v-model="pollPathTemplate" type="text" placeholder="如 /v1/tasks/{taskId}" class="cd-input font-mono" @keydown="onInputEnter" />
          </label>

          <label v-if="wireProfileId === 'custom-json-template'" class="flex flex-col gap-1 sm:col-span-2">
            <span v-pre class="text-[11px] font-medium text-[var(--cd-text-secondary)]">万能 JSON 请求模板（变量：{{model}} / {{prompt}} / {{duration}} / {{refImageUrls}}）</span>
            <textarea v-model="customTemplateText" rows="6" class="cd-textarea font-mono text-[11px]" />
          </label>
        </div>

        <div class="flex flex-wrap items-end justify-between gap-3 border-t border-[var(--cd-border)] pt-3">
          <label class="flex flex-col gap-1">
            <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">L5 干跑预检模型 ID</span>
            <input v-model="previewModel" type="text" class="cd-input w-56 font-mono" @keydown="onDryRunEnter" />
          </label>
          <div class="flex flex-wrap items-center gap-2">
            <button type="button" class="cd-btn" @click="handleDryRun">
              <Eye class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" />
              <span>不扣费 Dry-Run 预览</span>
            </button>
            <button type="button" class="cd-btn cd-btn-primary" @click="handleSaveProfile">
              <Save class="h-3.5 w-3.5" />
              <span>保存 5 层配置</span>
            </button>
          </div>
        </div>
      </section>

      <section v-if="previewResult" class="cd-card border-[var(--cd-accent-border)] p-4">
        <div class="mb-2.5 flex flex-wrap items-center justify-between gap-2 font-mono text-[11.5px]">
          <span class="font-semibold text-[var(--cd-accent-text)]">{{ previewResult.method }} {{ previewResult.submitUrl }}</span>
          <span class="text-[var(--cd-text-secondary)]">
            轮询：{{ previewResult.pollUrlTemplate }} · 方言：{{ previewResult.dialect }}
          </span>
        </div>
        <pre class="max-h-72 overflow-auto rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-input)] p-3 font-mono text-[11px] text-[var(--cd-text-primary)]">{{
          JSON.stringify({ headers: previewResult.sanitizedHeaders, body: previewResult.body }, null, 2)
        }}</pre>
      </section>
    </template>
  </div>
</template>
