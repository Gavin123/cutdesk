<script setup lang="ts">
import type { BuiltinMcpServerRecord, CommunityMcpPreset } from '@cutdesk/shared';
import { Globe, KeyRound, Play, Power, Sparkles, Wrench } from 'lucide-vue-next';
import { onMounted, ref } from 'vue';
import { apiRequest } from '../../api/http.js';
import { useSystemStore } from '../../stores/system.store.js';

const emit = defineEmits<{
  (e: 'apply-preset', preset: CommunityMcpPreset): void;
}>();

const system = useSystemStore();
const builtins = ref<BuiltinMcpServerRecord[]>([]);
const presets = ref<CommunityMcpPreset[]>([]);
const loading = ref(false);
const probingId = ref<string | null>(null);
const probeSummary = ref<Record<string, string>>({});
const editingKeyId = ref<string | null>(null);
const secretDrafts = ref<Record<string, Record<string, string>>>({});

async function loadBuiltins(): Promise<void> {
  loading.value = true;
  try {
    const res = await apiRequest<{ builtins: BuiltinMcpServerRecord[]; presets: CommunityMcpPreset[] }>(
      '/api/v1/mcp-clients/builtins',
    );
    builtins.value = res.builtins;
    presets.value = res.presets;
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '加载内置 MCP 套件失败', 'error', 3000);
  } finally {
    loading.value = false;
  }
}

async function handleToggle(item: BuiltinMcpServerRecord): Promise<void> {
  try {
    const updated = await apiRequest<BuiltinMcpServerRecord>(`/api/v1/mcp-clients/builtins/${item.id}`, {
      method: 'PATCH',
      body: { enabled: !item.enabled },
    });
    builtins.value = builtins.value.map((x) => (x.id === updated.id ? updated : x));
    system.pushToast(updated.enabled ? `已启用「${updated.name}」` : `已停用「${updated.name}」`, 'info', 2000);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '切换内置 MCP 失败', 'error', 3000);
  }
}

async function handleProbe(item: BuiltinMcpServerRecord): Promise<void> {
  probingId.value = item.id;
  try {
    const res = await apiRequest<{ ok: boolean; summary: string }>(
      `/api/v1/mcp-clients/builtins/${item.id}/probe`,
      { method: 'POST' },
    );
    probeSummary.value[item.id] = res.summary;
    system.pushToast(res.ok ? `探测成功：${res.summary}` : `探测未命中：${res.summary}`, res.ok ? 'success' : 'warn', 3200);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '内置 MCP 探测失败', 'error', 3200);
  } finally {
    probingId.value = null;
  }
}

function toggleSecretEditor(item: BuiltinMcpServerRecord): void {
  if (editingKeyId.value === item.id) {
    editingKeyId.value = null;
    return;
  }
  editingKeyId.value = item.id;
  const draft: Record<string, string> = {};
  for (const field of item.optionalSecrets) draft[field.key] = '';
  secretDrafts.value[item.id] = draft;
}

async function handleSaveSecrets(item: BuiltinMcpServerRecord): Promise<void> {
  const draft = secretDrafts.value[item.id] ?? {};
  const payload: Record<string, string> = {};
  for (const [k, v] of Object.entries(draft)) {
    if (v.trim()) payload[k] = v.trim();
  }
  if (Object.keys(payload).length === 0) {
    system.pushToast('请先输入待保存的可选增强 Key，或点击右侧清除', 'warn', 2200);
    return;
  }
  try {
    const updated = await apiRequest<BuiltinMcpServerRecord>(`/api/v1/mcp-clients/builtins/${item.id}`, {
      method: 'PATCH',
      body: { secrets: payload },
    });
    builtins.value = builtins.value.map((x) => (x.id === updated.id ? updated : x));
    editingKeyId.value = null;
    system.pushToast('可选增强 Key 已加密保存并热生效', 'success', 2400);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '保存增强 Key 失败', 'error', 3000);
  }
}

async function handleClearSecret(item: BuiltinMcpServerRecord, key: string): Promise<void> {
  try {
    const updated = await apiRequest<BuiltinMcpServerRecord>(`/api/v1/mcp-clients/builtins/${item.id}`, {
      method: 'PATCH',
      body: { secrets: { [key]: '' } },
    });
    builtins.value = builtins.value.map((x) => (x.id === updated.id ? updated : x));
    system.pushToast('已清除该增强 Key，自动切回零密钥模式', 'info', 2200);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '清除增强 Key 失败', 'error', 3000);
  }
}

onMounted(() => {
  void loadBuiltins();
});
</script>

<template>
  <section class="cd-card space-y-3.5 p-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex items-center gap-2">
        <Globe class="h-4 w-4 text-[var(--cd-accent-text)]" />
        <div>
          <h3 class="text-sm font-semibold text-[var(--cd-text-primary)]">
            导演台内置实用 MCP 工具套件（零子进程 · 开箱即用）
          </h3>
          <p class="mt-0.5 text-[11.5px] text-[var(--cd-text-secondary)]">
            全局与项目总导演直接可用联网检索、网页正文阅读、维基百科考据与时间工具，100% 经 SSRF 网关受控出站。
          </p>
        </div>
      </div>
    </div>

    <div v-if="loading" class="py-4 text-center text-[var(--cd-text-muted)]">加载内置套件...</div>
    <div v-else class="grid grid-cols-1 gap-3 lg:grid-cols-2">
      <div
        v-for="item in builtins"
        :key="item.id"
        class="space-y-2.5 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] p-3.5"
      >
        <div class="flex flex-wrap items-start justify-between gap-2">
          <div class="space-y-1">
            <div class="flex flex-wrap items-center gap-1.5">
              <Sparkles v-if="item.category === 'web_search'" class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" />
              <Wrench v-else class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" />
              <span class="font-semibold text-[var(--cd-text-primary)]">{{ item.name }}</span>
              <span class="cd-pill cd-pill-ok">零密钥可用</span>
            </div>
            <p class="text-[11px] leading-relaxed text-[var(--cd-text-secondary)]">{{ item.description }}</p>
            <div class="text-[11px] text-[var(--cd-text-muted)]">当前通道：{{ item.activeEngineHint }}</div>
          </div>
          <div class="flex items-center gap-1.5">
            <button type="button" class="cd-btn cd-btn-sm" @click="handleToggle(item)">
              <Power class="h-3 w-3" :class="item.enabled ? 'text-[var(--cd-ok)]' : 'text-[var(--cd-text-muted)]'" />
              <span>{{ item.enabled ? '已启用' : '已停用' }}</span>
            </button>
            <button
              type="button"
              class="cd-btn cd-btn-sm"
              :disabled="probingId === item.id"
              @click="handleProbe(item)"
            >
              <Play class="h-3 w-3" />
              <span>{{ probingId === item.id ? '探测中...' : '实网探测' }}</span>
            </button>
            <button
              v-if="item.optionalSecrets.length > 0"
              type="button"
              class="cd-btn cd-btn-sm cd-btn-ghost"
              title="配置可选增强 API Key"
              @click="toggleSecretEditor(item)"
            >
              <KeyRound class="h-3 w-3" />
              <span>增强 Key</span>
            </button>
          </div>
        </div>

        <div class="flex flex-wrap gap-1.5">
          <span
            v-for="tool in item.tools"
            :key="tool.name"
            class="cd-pill cd-pill-accent font-mono"
            :title="tool.description"
          >
            {{ tool.name }} · {{ tool.label }}
          </span>
        </div>

        <div
          v-if="probeSummary[item.id]"
          class="rounded-lg border border-[var(--cd-border)] bg-[var(--cd-bg-input)] px-2.5 py-1.5 text-[11px] text-[var(--cd-ok)]"
        >
          {{ probeSummary[item.id] }}
        </div>

        <div
          v-if="editingKeyId === item.id && item.optionalSecrets.length > 0"
          class="space-y-2 rounded-lg border border-[var(--cd-accent-border)] bg-[var(--cd-bg-input)] p-2.5"
        >
          <div v-for="field in item.optionalSecrets" :key="field.key" class="space-y-1">
            <div class="flex items-center justify-between text-[11px]">
              <span class="font-medium text-[var(--cd-text-secondary)]">{{ field.label }}</span>
              <span v-if="field.configured" class="flex items-center gap-1.5 font-mono text-[10.5px] text-[var(--cd-ok)]">
                已配置 {{ field.maskedValue }}
                <button
                  type="button"
                  class="text-[var(--cd-danger)] underline"
                  @click="handleClearSecret(item, field.key)"
                >
                  清除
                </button>
              </span>
            </div>
            <input
              v-model="secretDrafts[item.id]![field.key]"
              type="password"
              autocomplete="off"
              :placeholder="field.placeholder"
              class="cd-input font-mono text-[11px]"
            />
          </div>
          <div class="flex justify-end gap-2">
            <button type="button" class="cd-btn cd-btn-sm cd-btn-ghost" @click="editingKeyId = null">取消</button>
            <button type="button" class="cd-btn cd-btn-sm cd-btn-primary" @click="handleSaveSecrets(item)">
              加密保存
            </button>
          </div>
        </div>
      </div>
    </div>

    <div v-if="presets.length > 0" class="space-y-2 border-t border-[var(--cd-border)] pt-3">
      <div class="text-[11px] font-medium text-[var(--cd-text-secondary)]">
        常用社区外部 MCP 一键预设（点击自动填充下方外部 MCP 表单）
      </div>
      <div class="flex flex-wrap gap-2">
        <button
          v-for="preset in presets"
          :key="preset.id"
          type="button"
          class="cd-btn cd-btn-sm cd-btn-ghost border border-[var(--cd-border)]"
          :title="`${preset.description}${preset.requiresApiKeyHint ? `（${preset.requiresApiKeyHint}）` : ''}`"
          @click="emit('apply-preset', preset)"
        >
          <span>+ {{ preset.name }}</span>
        </button>
      </div>
    </div>
  </section>
</template>
