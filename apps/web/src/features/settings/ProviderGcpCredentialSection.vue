<script setup lang="ts">
import { KeyRound, Upload } from 'lucide-vue-next';
import { ref } from 'vue';
import { useSystemStore } from '../../stores/system.store.js';
import { GCP_LOCATIONS } from './provider-presets.js';

defineProps<{
  isEditMode: boolean;
  boundGcpEmail: string;
  apiKey: string;
  gcpProject: string;
  gcpLocation: string;
  baseUrl: string;
  onFormEnter: (event: KeyboardEvent) => void;
}>();

const emit = defineEmits<{
  (e: 'update:apiKey', value: string): void;
  (e: 'update:gcpProject', value: string): void;
  (e: 'update:gcpLocation', value: string): void;
  (e: 'update:baseUrl', value: string): void;
  (e: 'sa-email', value: string): void;
}>();

const system = useSystemStore();
const saFileInputRef = ref<HTMLInputElement | null>(null);

function handleSaFileChange(event: Event): void {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const raw = typeof reader.result === 'string' ? reader.result.trim() : '';
    input.value = '';
    if (!raw) return;
    emit('update:apiKey', raw);
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (typeof parsed['project_id'] === 'string' && parsed['project_id'].trim()) {
        emit('update:gcpProject', parsed['project_id'].trim());
      }
      if (typeof parsed['client_email'] === 'string' && parsed['client_email'].trim()) {
        emit('sa-email', parsed['client_email'].trim());
      }
      system.pushToast('已载入 GCP Service Account JSON 并提取项目信息', 'success');
    } catch (err) {
      system.pushToast(err instanceof Error ? `JSON 解析失败：${err.message}` : '文件不是合法 JSON', 'error', 3200);
    }
  };
  reader.readAsText(file);
}
</script>

<template>
  <div class="space-y-3 rounded-xl border border-[var(--cd-accent-border)] bg-[var(--cd-bg-elevated)] p-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div>
        <h3 class="text-[14px] font-semibold text-[var(--cd-text-primary)]">Google Vertex AI / GCP 专属凭证</h3>
        <p class="text-[13px] text-[var(--cd-text-secondary)]">支持上传 Service Account .json 或粘贴 AI Studio API Key，Base URL 留空自动推导。</p>
      </div>
      <button type="button" class="cd-btn cd-btn-sm" @click="saFileInputRef?.click()">
        <Upload class="h-3.5 w-3.5" />
        <span>上传 .json 密钥</span>
      </button>
      <input ref="saFileInputRef" type="file" accept=".json,application/json" class="hidden" @change="handleSaFileChange" />
    </div>
    <div v-if="boundGcpEmail" class="cd-pill cd-pill-ok">
      <KeyRound class="h-3.5 w-3.5" />
      <span>已绑定 Service Account：{{ boundGcpEmail }}</span>
    </div>
    <label class="flex flex-col gap-1.5">
      <span class="text-[13px] font-medium text-[var(--cd-text-secondary)]">
        Service Account JSON 或 API Key（AES-256-GCM 加密{{ isEditMode ? ' · 留空保持原密文' : '' }}）
      </span>
      <textarea
        :value="apiKey"
        rows="3"
        placeholder="粘贴 Service Account JSON 或 AIza... API Key"
        class="cd-textarea font-mono text-[12.5px]"
        @input="emit('update:apiKey', ($event.target as HTMLTextAreaElement).value)"
      />
    </label>
    <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <label class="flex flex-col gap-1.5">
        <span class="text-[13px] font-medium text-[var(--cd-text-secondary)]">GCP Project ID</span>
        <input
          :value="gcpProject"
          type="text"
          placeholder="my-gcp-project-id"
          class="cd-input font-mono"
          @input="emit('update:gcpProject', ($event.target as HTMLInputElement).value)"
          @keydown="onFormEnter"
        />
      </label>
      <label class="flex flex-col gap-1.5">
        <span class="text-[13px] font-medium text-[var(--cd-text-secondary)]">GCP Region / Location</span>
        <select
          :value="gcpLocation"
          class="cd-select font-mono"
          @change="emit('update:gcpLocation', ($event.target as HTMLSelectElement).value)"
        >
          <option v-for="loc in GCP_LOCATIONS" :key="loc" :value="loc">{{ loc }}</option>
        </select>
      </label>
    </div>
    <label class="flex flex-col gap-1.5">
      <span class="text-[13px] font-medium text-[var(--cd-text-secondary)]">可选 Base URL（留空自动推导 Vertex AI 区域端点）</span>
      <input
        :value="baseUrl"
        type="url"
        placeholder="留空自动推导"
        class="cd-input font-mono"
        @input="emit('update:baseUrl', ($event.target as HTMLInputElement).value)"
        @keydown="onFormEnter"
      />
    </label>
  </div>
</template>
