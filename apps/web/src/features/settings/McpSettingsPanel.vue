<script setup lang="ts">
import type { CommunityMcpPreset, McpServerRecord, McpTransportType } from '@cutdesk/shared';
import { Copy, Play, Plus, Power, ShieldCheck, Trash2, Upload } from 'lucide-vue-next';
import { onMounted, ref } from 'vue';
import { apiRequest } from '../../api/http.js';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useSystemStore } from '../../stores/system.store.js';
import McpBuiltinSection from './McpBuiltinSection.vue';

const system = useSystemStore();
const servers = ref<McpServerRecord[]>([]);
const loading = ref(false);
const probingId = ref<string | null>(null);
const probeResults = ref<Record<string, Array<{ name: string; description: string }>>>({});

const formName = ref('');
const formTransport = ref<McpTransportType>('stdio');
const formCommand = ref('npx');
const formArgs = ref('-y @modelcontextprotocol/server-filesystem /tmp');
const formUrl = ref('http://127.0.0.1:8788/mcp');
const importJsonText = ref('');
const showImportBox = ref(false);

const CUTDESK_CLAUDE_SNIPPET = JSON.stringify(
  {
    mcpServers: {
      cutdesk: {
        command: 'node',
        args: ['apps/server/dist/mcp-stdio.js'],
        env: { CUTDESK_DATA_DIR: '~/.cutdesk' },
      },
    },
  },
  null,
  2,
);

async function loadServers(): Promise<void> {
  loading.value = true;
  try {
    servers.value = await apiRequest<McpServerRecord[]>('/api/v1/mcp-clients');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '加载 MCP 列表失败', 'error', 3000);
  } finally {
    loading.value = false;
  }
}

async function handleCreate(): Promise<void> {
  if (!formName.value.trim()) {
    system.pushToast('请填写 MCP 服务名称', 'warn', 2000);
    return;
  }
  const config =
    formTransport.value === 'stdio'
      ? {
          command: formCommand.value.trim(),
          args: formArgs.value.trim() ? formArgs.value.trim().split(/\s+/) : [],
          env: {},
          headers: {},
          allowLocalService: false,
          timeoutMs: 30_000,
          maxOutputBytes: 24_576,
        }
      : {
          url: formUrl.value.trim(),
          args: [],
          env: {},
          headers: {},
          allowLocalService: /^https?:\/\/(127\.0\.0\.1|localhost)/i.test(formUrl.value.trim()),
          timeoutMs: 30_000,
          maxOutputBytes: 24_576,
        };
  try {
    await apiRequest('/api/v1/mcp-clients', {
      method: 'POST',
      body: {
        name: formName.value.trim(),
        transport: formTransport.value,
        config,
        enabled: true,
      },
    });
    formName.value = '';
    await loadServers();
    system.pushToast('已添加外部 MCP 配置（默认启用沙箱白名单清洗）', 'success', 2200);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '新增 MCP 失败', 'error', 3000);
  }
}

const { onKeydown: onFormEnter } = useImeSafeEnter({
  onSubmit: () => {
    void handleCreate();
  },
});

async function handleImportJson(): Promise<void> {
  if (!importJsonText.value.trim()) return;
  try {
    const res = await apiRequest<{ importedCount: number }>('/api/v1/mcp-clients/import-json', {
      method: 'POST',
      body: { rawJson: importJsonText.value },
    });
    importJsonText.value = '';
    showImportBox.value = false;
    await loadServers();
    system.pushToast(`成功批量导入 ${res.importedCount} 个外部 MCP 服务`, 'success', 2500);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '导入 JSON 失败', 'error', 3000);
  }
}

async function handleProbe(id: string): Promise<void> {
  probingId.value = id;
  try {
    const res = await apiRequest<{ tools: Array<{ name: string; description: string }> }>(
      `/api/v1/mcp-clients/${id}/probe`,
      { method: 'POST' },
    );
    probeResults.value[id] = res.tools;
    await loadServers();
    system.pushToast(`探测成功，共发现 ${res.tools.length} 个可用 MCP 工具`, 'success', 2200);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '探测失败', 'error', 3200);
  } finally {
    probingId.value = null;
  }
}

async function handleToggleEnabled(srv: McpServerRecord): Promise<void> {
  try {
    const nextEnabled = !srv.enabled;
    await apiRequest(`/api/v1/mcp-clients/${srv.id}`, {
      method: 'PATCH',
      body: { enabled: nextEnabled },
    });
    await loadServers();
    system.pushToast(nextEnabled ? `已启用「${srv.name}」` : `已停用「${srv.name}」`, 'info', 2000);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '更新 MCP 启停状态失败', 'error', 3000);
  }
}

async function handleDelete(id: string): Promise<void> {
  try {
    await apiRequest(`/api/v1/mcp-clients/${id}`, { method: 'DELETE' });
    await loadServers();
    system.pushToast('已移除外部 MCP 配置', 'info', 2000);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '删除 MCP 失败', 'error', 3000);
  }
}

async function copyBridgeSnippet(): Promise<void> {
  await navigator.clipboard.writeText(CUTDESK_CLAUDE_SNIPPET);
  system.pushToast('已复制薄代理桥 mcpServers 配置片段', 'success', 2000);
}

function applyCommunityPreset(preset: CommunityMcpPreset): void {
  formName.value = preset.name;
  formTransport.value = preset.transport;
  if (preset.transport === 'stdio') {
    formCommand.value = preset.command ?? 'npx';
    formArgs.value = preset.args.join(' ');
  } else {
    formUrl.value = preset.url ?? '';
  }
  system.pushToast(`已填充「${preset.name}」参数，确认后点击添加即可`, 'info', 2400);
}

onMounted(() => {
  void loadServers();
});
</script>

<template>
  <div class="space-y-4 text-xs">
    <!-- 导演台内置实用 MCP 工具套件（开箱即用 WebSearch / WebFetch / Wiki / 时间） -->
    <McpBuiltinSection @apply-preset="applyCommunityPreset" />

    <!-- 本机对外 MCP Server（薄代理桥 + Streamable HTTP） -->
    <section class="cd-card p-4">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <ShieldCheck class="h-4 w-4 text-[var(--cd-ok)]" />
          <h3 class="text-sm font-semibold text-[var(--cd-text-primary)]">
            CutDesk 对外 MCP Server（唯一 Core Server · 零写锁脑裂）
          </h3>
        </div>
        <button type="button" class="cd-btn cd-btn-sm" @click="copyBridgeSnippet">
          <Copy class="h-3.5 w-3.5" />
          <span>复制 Claude / Cursor 接入配置</span>
        </button>
      </div>
      <p class="mt-1.5 text-[11.5px] text-[var(--cd-text-secondary)]">
        Streamable HTTP 端点：<code class="font-mono text-[var(--cd-accent-text)]">/api/v1/mcp</code>；外部 CLI 使用薄转发桥
        <code class="font-mono text-[var(--cd-accent-text)]">mcp-stdio.js</code> 自动读取
        <code class="font-mono text-[var(--cd-accent-text)]">server.runtime.json</code>，绝不直连 SQLite。
      </p>
      <pre class="mt-2.5 overflow-x-auto rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-input)] p-3 font-mono text-[11px] text-[var(--cd-text-primary)]">{{ CUTDESK_CLAUDE_SNIPPET }}</pre>
    </section>

    <!-- 外部沙箱化 MCP Client 管理 -->
    <section class="cd-card space-y-3.5 p-4">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 class="text-sm font-semibold text-[var(--cd-text-primary)]">外部沙箱化 MCP Client 列表</h3>
          <p class="mt-0.5 text-[11.5px] text-[var(--cd-text-secondary)]">
            Stdio 子进程自动剥离敏感密钥环境变量、补全 nvm/Homebrew PATH，强制 30s 超时与 24KB 输出截断。
          </p>
        </div>
        <button type="button" class="cd-btn cd-btn-sm" @click="showImportBox = !showImportBox">
          <Upload class="h-3.5 w-3.5" />
          <span>粘贴 mcpServers JSON 批量导入</span>
        </button>
      </div>

      <div
        v-if="showImportBox"
        class="space-y-2.5 rounded-xl border border-[var(--cd-accent-border)] bg-[var(--cd-bg-elevated)] p-3"
      >
        <label class="flex flex-col gap-1">
          <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">标准 mcpServers JSON 片段</span>
          <textarea
            v-model="importJsonText"
            rows="5"
            placeholder="粘贴标准 mcpServers JSON 片段，例如 { &quot;mcpServers&quot;: { &quot;my-tool&quot;: { &quot;command&quot;: &quot;npx&quot; } } }"
            class="cd-textarea font-mono text-[11px]"
          />
        </label>
        <div class="flex justify-end gap-2">
          <button type="button" class="cd-btn cd-btn-sm cd-btn-ghost" @click="showImportBox = false">取消</button>
          <button type="button" class="cd-btn cd-btn-sm cd-btn-primary" @click="handleImportJson">确认解析导入</button>
        </div>
      </div>

      <!-- 新增外部 MCP 表单 -->
      <div class="grid grid-cols-1 gap-2.5 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] p-3.5 md:grid-cols-12">
        <label class="flex flex-col gap-1 md:col-span-3">
          <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">服务名称</span>
          <input v-model="formName" type="text" placeholder="如 filesystem" class="cd-input" @keydown="onFormEnter" />
        </label>
        <label class="flex flex-col gap-1 md:col-span-2">
          <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">传输协议</span>
          <select v-model="formTransport" class="cd-select">
            <option value="stdio">stdio（沙箱子进程）</option>
            <option value="streamable_http">streamable_http</option>
            <option value="sse">sse</option>
          </select>
        </label>
        <template v-if="formTransport === 'stdio'">
          <label class="flex flex-col gap-1 md:col-span-2">
            <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">执行命令</span>
            <input v-model="formCommand" type="text" placeholder="npx / uvx" class="cd-input font-mono" @keydown="onFormEnter" />
          </label>
          <label class="flex flex-col gap-1 md:col-span-3">
            <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">命令行参数（空格分隔）</span>
            <input v-model="formArgs" type="text" placeholder="-y @modelcontextprotocol/..." class="cd-input font-mono" @keydown="onFormEnter" />
          </label>
        </template>
        <template v-else>
          <label class="flex flex-col gap-1 md:col-span-5">
            <span class="text-[11px] font-medium text-[var(--cd-text-secondary)]">HTTP / SSE 服务地址</span>
            <input v-model="formUrl" type="url" placeholder="http://127.0.0.1:8788/mcp" class="cd-input font-mono" @keydown="onFormEnter" />
          </label>
        </template>
        <div class="flex items-end md:col-span-2">
          <button type="button" class="cd-btn cd-btn-primary w-full" @click="handleCreate">
            <Plus class="h-3.5 w-3.5" />
            <span>添加 MCP</span>
          </button>
        </div>
      </div>

      <!-- 列表 -->
      <div v-if="loading" class="py-6 text-center text-[var(--cd-text-muted)]">加载中...</div>
      <div
        v-else-if="servers.length === 0"
        class="rounded-xl border border-dashed border-[var(--cd-border-strong)] py-8 text-center text-[var(--cd-text-muted)]"
      >
        暂未配置外部 MCP Client，可直接在上方添加或批量粘贴 mcpServers JSON。
      </div>
      <div v-else class="space-y-2.5">
        <div
          v-for="srv in servers"
          :key="srv.id"
          class="rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] p-3"
        >
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-2">
              <span class="font-semibold text-[var(--cd-text-primary)]">{{ srv.name }}</span>
              <span class="cd-pill cd-pill-accent font-mono">{{ srv.transport }}</span>
              <span class="font-mono text-[11px] text-[var(--cd-text-secondary)]">
                {{ srv.transport === 'stdio' ? `${srv.config.command ?? ''} ${(srv.config.args ?? []).join(' ')}` : srv.config.url }}
              </span>
            </div>
            <div class="flex items-center gap-1.5">
              <button type="button" class="cd-btn cd-btn-sm" @click="handleToggleEnabled(srv)">
                <Power class="h-3 w-3" :class="srv.enabled ? 'text-[var(--cd-ok)]' : 'text-[var(--cd-text-muted)]'" />
                <span>{{ srv.enabled ? '已启用' : '已停用' }}</span>
              </button>
              <button type="button" class="cd-btn cd-btn-sm" :disabled="probingId === srv.id" @click="handleProbe(srv.id)">
                <Play class="h-3 w-3" />
                <span>{{ probingId === srv.id ? '探测中...' : '沙箱探测工具' }}</span>
              </button>
              <button type="button" class="cd-btn cd-btn-sm cd-btn-danger" title="删除" @click="handleDelete(srv.id)">
                <Trash2 class="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
          <div v-if="probeResults[srv.id]" class="mt-2 flex flex-wrap gap-1.5">
            <span
              v-for="tool in probeResults[srv.id]"
              :key="tool.name"
              class="cd-pill cd-pill-ok font-mono"
              :title="tool.description"
            >
              {{ tool.name }}
            </span>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>
