<script setup lang="ts">
import {
  BookOpen, Check, ChevronDown, ChevronUp, CloudDownload, Copy, FileCode2,
  FolderOpen, HardDrive, Layers, RefreshCw, Save, Sparkles, Trash2, Upload,
} from 'lucide-vue-next';
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useColabStore, type ColabAdultLevel } from '../../stores/colab.store.js';
import { useProvidersStore } from '../../stores/providers.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import ColabDriveWeightsPanel from './ColabDriveWeightsPanel.vue';

const colab = useColabStore();
const providers = useProvidersStore();
const system = useSystemStore();

const showSpecRef = ref(false);
const metaText = ref('');
const workflowText = ref('');
const saving = ref(false);
const deletingId = ref<string | null>(null);
const copiedToken = ref('');
const metaFileInputRef = ref<HTMLInputElement | null>(null);
const workflowFileInputRef = ref<HTMLInputElement | null>(null);
let copyResetTimer: number | null = null;

const guide = computed(() => colab.customSpecGuide);
const customWorkflows = computed(() =>
  (colab.catalog?.models ?? []).filter((m) => m.source !== 'builtin'),
);

function adultBadgeMeta(level: ColabAdultLevel): { label: string; cls: string } {
  if (level === 'nsfw') return { label: '18+ 成人向', cls: 'cw-pill-nsfw' };
  if (level === 'capable') return { label: '支持成人向', cls: 'cw-pill-capable' };
  return { label: '通用创作', cls: 'cd-pill' };
}

/** 同步 Google Drive 自定义工作流并刷新渠道模型列表 */
async function handleSyncDriveWorkflows(): Promise<void> {
  try {
    const res = await colab.syncDriveWorkflows();
    await providers.loadAll();
    system.pushToast(
      `已从 Drive 同步：拉取 ${res.syncedFiles.length} 个 JSON（共 ${res.customDriveCount} 套 Drive 工作流）`,
      'success',
      3600,
    );
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '从 Drive 同步失败', 'error', 4000);
  }
}

/** 扫描 Google Drive models 权重子目录 */
async function handleScanDriveModels(): Promise<void> {
  try {
    const scan = await colab.scanDriveModels();
    system.pushToast(`Drive 权重目录扫描完成：共发现 ${scan.totalFiles} 个权重文件`, 'success', 3400);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '扫描权重失败', 'error', 4000);
  }
}

/** 一键载入后端下发的官方示例 .meta.json 与 ComfyUI API 工作流 JSON */
function handleLoadExample(): void {
  if (!guide.value) {
    system.pushToast('自定义工作流规范尚未加载完成', 'warn');
    return;
  }
  metaText.value = JSON.stringify(guide.value.exampleMeta, null, 2);
  workflowText.value = JSON.stringify(guide.value.exampleWorkflowJson, null, 2);
  system.pushToast('已载入官方示例模板，可按需修改后保存', 'info', 2400);
}

/** 点击占位符芯片复制到剪贴板 */
async function handleCopyPlaceholder(token: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(token);
    copiedToken.value = token;
    system.pushToast(`已复制占位符 ${token}`, 'success', 1800);
    if (copyResetTimer !== null) window.clearTimeout(copyResetTimer);
    copyResetTimer = window.setTimeout(() => {
      copiedToken.value = '';
      copyResetTimer = null;
    }, 1600);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '复制失败，请手动复制', 'warn', 2600);
  }
}

/** 读取本地 .meta.json 或 ComfyUI .json 文件填充到对应编辑框 */
function handleReadLocalJson(event: Event, target: 'meta' | 'workflow'): void {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const raw = typeof reader.result === 'string' ? reader.result.trim() : '';
    input.value = '';
    if (!raw) return;
    if (target === 'meta') metaText.value = raw;
    else workflowText.value = raw;
    system.pushToast(`已载入本地文件：${file.name}`, 'success', 2400);
  };
  reader.onerror = () => {
    input.value = '';
    system.pushToast(`读取本地文件 ${file.name} 失败`, 'error', 3200);
  };
  reader.readAsText(file);
}

/** 本地校验 JSON 合法性并提交保存自定义工作流，同步刷新全站渠道 */
async function handleSaveCustom(): Promise<void> {
  const rawMeta = metaText.value.trim();
  const rawWorkflow = workflowText.value.trim();
  if (!rawMeta || !rawWorkflow) {
    system.pushToast('请同时填写 .meta.json 元数据与 ComfyUI API 工作流 JSON', 'warn', 3200);
    return;
  }
  let parsedMeta: Record<string, unknown>;
  let parsedWorkflow: Record<string, unknown>;
  try {
    parsedMeta = JSON.parse(rawMeta) as Record<string, unknown>;
  } catch (err) {
    system.pushToast(err instanceof Error ? `.meta.json 语法错误：${err.message}` : '.meta.json 不是合法 JSON', 'error', 3600);
    return;
  }
  try {
    parsedWorkflow = JSON.parse(rawWorkflow) as Record<string, unknown>;
  } catch (err) {
    system.pushToast(err instanceof Error ? `工作流 JSON 语法错误：${err.message}` : '工作流不是合法 JSON', 'error', 3600);
    return;
  }
  saving.value = true;
  try {
    const saved = await colab.saveCustomWorkflow({ meta: parsedMeta, workflowJson: parsedWorkflow });
    await providers.loadAll();
    system.pushToast(`已保存自定义工作流「${saved.name}」(${saved.id})`, 'success', 3400);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '保存自定义工作流失败', 'error', 3800);
  } finally {
    saving.value = false;
  }
}

/** 删除指定本地自定义工作流并同步刷新渠道列表 */
async function handleDeleteCustom(id: string, name: string): Promise<void> {
  if (!window.confirm(`确定删除本地工作流「${name}」？`)) return;
  deletingId.value = id;
  try {
    await colab.deleteCustomWorkflow(id);
    await providers.loadAll();
    system.pushToast(`已删除自定义工作流「${name}」`, 'info', 2800);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '删除自定义工作流失败', 'error', 3400);
  } finally {
    deletingId.value = null;
  }
}

onMounted(() => {
  if (!colab.customSpecGuide) {
    void colab.loadWorkflows().catch((err: unknown) => {
      system.pushToast(err instanceof Error ? err.message : '加载自定义工作流规范失败', 'error', 3400);
    });
  }
});

onUnmounted(() => {
  if (copyResetTimer !== null) {
    window.clearTimeout(copyResetTimer);
    copyResetTimer = null;
  }
});
</script>

<template>
  <div class="space-y-3 p-3 sm:p-5 text-[13.5px]">
    <!-- 1. 存放目录、Drive 同步/权重扫描与规范速查顶栏 -->
    <section class="cd-card-hero flex flex-wrap items-start justify-between gap-3 p-4.5">
      <div class="space-y-1.5">
        <div class="flex flex-wrap items-center gap-2">
          <FolderOpen class="h-4.5 w-4.5 text-[var(--cd-accent-text)]" />
          <h3 class="text-[16px] font-semibold text-[var(--cd-text-primary)]">ComfyUI 工作流</h3>
          <span v-if="guide" class="cd-pill cd-pill-accent font-mono">Spec v{{ guide.version }}</span>
        </div>
        <div v-if="guide && showSpecRef" class="space-y-1 break-all text-[var(--cd-text-secondary)]">
          <p>{{ guide.fileConvention }}</p>
          <code>{{ guide.storageDir }}</code>
        </div>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <button type="button" class="cd-btn cd-btn-sm" :disabled="colab.syncingDrive" @click="handleSyncDriveWorkflows">
          <RefreshCw v-if="colab.syncingDrive" class="h-3.5 w-3.5 animate-spin text-[var(--cd-accent-text)]" />
          <CloudDownload v-else class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" />
          <span>{{ colab.syncingDrive ? '同步中...' : '从 Drive 同步' }}</span>
        </button>
        <button type="button" class="cd-btn cd-btn-sm" :disabled="colab.scanningDriveModels" @click="handleScanDriveModels">
          <RefreshCw v-if="colab.scanningDriveModels" class="h-3.5 w-3.5 animate-spin text-[var(--cd-ok)]" />
          <HardDrive v-else class="h-3.5 w-3.5 text-[var(--cd-ok)]" />
          <span>{{ colab.scanningDriveModels ? '扫描中...' : '扫描权重' }}</span>
        </button>
        <button type="button" class="cd-btn cd-btn-sm" @click="showSpecRef = !showSpecRef">
          <BookOpen class="h-3.5 w-3.5" />
          <span>{{ showSpecRef ? '收起速查' : '展开速查' }}</span>
          <ChevronUp v-if="showSpecRef" class="h-3.5 w-3.5" />
          <ChevronDown v-else class="h-3.5 w-3.5" />
        </button>
      </div>
    </section>

    <!-- 1.5 Google Drive 权重扫描可展开目录面板 -->
    <ColabDriveWeightsPanel v-if="colab.driveModelScan" :scan="colab.driveModelScan" />

    <!-- 2. 规范速查双栏：.meta.json 字段规范表 + 标准运行时占位符芯片 -->
    <section v-if="showSpecRef && guide" class="grid grid-cols-1 gap-4 xl:grid-cols-12">
      <div class="cd-card overflow-hidden xl:col-span-7">
        <div class="border-b border-[var(--cd-border)] bg-[var(--cd-bg-surface)] px-4 py-2.5 text-[13.5px] font-semibold text-[var(--cd-text-primary)]">
          ① .meta.json 字段规范（兼容 camelCase 与 snake_case）
        </div>
        <div class="max-h-72 overflow-auto">
          <table class="w-full border-collapse text-left text-[12.5px]">
            <thead class="sticky top-0 bg-[var(--cd-bg-elevated)] text-[var(--cd-text-secondary)]">
              <tr class="border-b border-[var(--cd-border)]">
                <th class="px-3 py-2 font-semibold">字段名 / 蛇形别名</th>
                <th class="whitespace-nowrap px-2 py-2 font-semibold">必填</th>
                <th class="px-3 py-2 font-semibold">校验规则与说明</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-[var(--cd-border-subtle)]">
              <tr v-for="f in guide.metaFields" :key="f.field" class="hover:bg-[var(--cd-bg-hover)]">
                <td class="px-3 py-2 align-top font-mono text-[var(--cd-text-primary)]">
                  <div>{{ f.field }}</div>
                  <div v-if="f.snakeAlias !== f.field" class="text-[11.5px] text-[var(--cd-text-muted)]">{{ f.snakeAlias }}</div>
                </td>
                <td class="whitespace-nowrap px-2 py-2 align-top">
                  <span :class="f.required ? 'cd-pill cd-pill-accent whitespace-nowrap' : 'cd-pill whitespace-nowrap'">{{ f.required ? '必填' : '可选' }}</span>
                </td>
                <td class="px-3 py-2 align-top">
                  <div class="text-[var(--cd-text-primary)]">{{ f.description }}</div>
                  <div class="mt-0.5 font-mono text-[11.5px] text-[var(--cd-text-muted)]">{{ f.rule }}</div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <div class="cd-card flex flex-col gap-3 p-4 xl:col-span-5">
        <div>
          <h4 class="text-[14px] font-semibold text-[var(--cd-text-primary)]">② {{ guide.placeholders.length }} 个运行时占位符（点击复制）</h4>
          <p class="mt-0.5 text-[12.5px] text-[var(--cd-text-secondary)]">在 ComfyUI API 工作流节点输入中填入以下占位符，出片时自动替换。</p>
        </div>
        <div class="flex flex-wrap gap-1.5">
          <button
            v-for="ph in guide.placeholders"
            :key="ph.token"
            type="button"
            class="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-[var(--cd-border-strong)] bg-[var(--cd-bg-elevated)] px-2 py-1 font-mono text-[12px] text-[var(--cd-accent-text)] transition hover:border-[var(--cd-accent)] hover:bg-[var(--cd-accent-muted)]"
            :title="ph.description"
            @click="handleCopyPlaceholder(ph.token)"
          >
            <Check v-if="copiedToken === ph.token" class="h-3 w-3 text-[var(--cd-ok)]" />
            <Copy v-else class="h-3 w-3 opacity-75" />
            <span>{{ ph.token }}</span>
          </button>
        </div>
        <div class="mt-auto max-h-40 space-y-1 overflow-y-auto rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] p-2.5 text-[12px] text-[var(--cd-text-secondary)]">
          <div v-for="ph in guide.placeholders" :key="`${ph.token}-desc`" class="flex items-baseline gap-2">
            <code class="shrink-0 font-mono text-[var(--cd-text-primary)]">{{ ph.token }}</code>
            <span class="truncate text-[var(--cd-text-muted)]">{{ ph.description }}</span>
          </div>
        </div>
      </div>
    </section>

    <!-- 3. 交互式新建 / 本地导入编辑器 -->
    <section class="cd-card space-y-3.5 p-4.5">
      <div class="flex flex-wrap items-center justify-between gap-2.5">
        <div class="flex items-center gap-2">
          <FileCode2 class="h-4.5 w-4.5 text-[var(--cd-accent-text)]" />
          <h3 class="text-[15.5px] font-semibold text-[var(--cd-text-primary)]">新建或导入自定义工作流</h3>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <button type="button" class="cd-btn cd-btn-sm" @click="handleLoadExample">
            <Sparkles class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" />
            <span>一键载入官方示例模板</span>
          </button>
          <button type="button" class="cd-btn cd-btn-sm" @click="metaFileInputRef?.click()">
            <Upload class="h-3.5 w-3.5" />
            <span>导入 .meta.json</span>
          </button>
          <button type="button" class="cd-btn cd-btn-sm" @click="workflowFileInputRef?.click()">
            <Upload class="h-3.5 w-3.5" />
            <span>导入工作流 .json</span>
          </button>
          <input ref="metaFileInputRef" type="file" accept=".json,application/json" class="hidden" @change="handleReadLocalJson($event, 'meta')" />
          <input ref="workflowFileInputRef" type="file" accept=".json,application/json" class="hidden" @change="handleReadLocalJson($event, 'workflow')" />
        </div>
      </div>
      <div class="grid grid-cols-1 gap-3.5 lg:grid-cols-2">
        <label class="flex flex-col gap-1.5">
          <span class="text-[13px] font-medium text-[var(--cd-text-secondary)]">&lt;id&gt;.meta.json 元数据配置</span>
          <textarea v-model="metaText" rows="7" placeholder="点击「一键载入官方示例模板」或粘贴 / 导入 .meta.json..." class="cd-textarea font-mono text-[12.5px]" />
        </label>
        <label class="flex flex-col gap-1.5">
          <span class="text-[13px] font-medium text-[var(--cd-text-secondary)]">ComfyUI API &lt;id&gt;.json 工作流模板</span>
          <textarea v-model="workflowText" rows="7" placeholder="粘贴 ComfyUI「Save (API Format)」导出的节点 JSON..." class="cd-textarea font-mono text-[12.5px]" />
        </label>
      </div>
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="text-[12.5px] text-[var(--cd-text-muted)]">保存后立即合并进 Colab 预热目录，开机预热即可在全站选择器直接选用。</span>
        <button type="button" class="cd-btn cd-btn-primary text-[13.5px]" :disabled="saving" @click="handleSaveCustom">
          <Save class="h-4 w-4" />
          <span>{{ saving ? '校验并保存中...' : '校验并保存自定义工作流' }}</span>
        </button>
      </div>
    </section>

    <!-- 4. 已安装自定义工作流列表 -->
    <section class="cd-card space-y-3 p-4.5">
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <Layers class="h-4.5 w-4.5 text-[var(--cd-accent-text)]" />
          <h3 class="text-[15.5px] font-semibold text-[var(--cd-text-primary)]">已安装自定义工作流</h3>
        </div>
        <span class="cd-pill tabular-nums">共 {{ customWorkflows.length }} 套</span>
      </div>
      <div v-if="customWorkflows.length === 0" class="rounded-xl border border-dashed border-[var(--cd-border-strong)] py-8 text-center text-[13px] text-[var(--cd-text-muted)]">
        尚未安装自定义工作流，可点击上方「从 Drive 同步」或使用编辑器新建/导入。
      </div>
      <div v-else class="grid grid-cols-1 gap-3 md:grid-cols-2">
        <div v-for="item in customWorkflows" :key="item.id" class="flex flex-col justify-between gap-2.5 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] p-3.5">
          <div class="flex items-start justify-between gap-2">
            <div class="space-y-1">
              <div class="flex flex-wrap items-center gap-1.5">
                <span class="text-[14px] font-semibold text-[var(--cd-text-primary)]">{{ item.name }}</span>
                <span class="cd-pill cd-pill-accent">{{ item.mediaType === 'video' ? '视频' : '图像' }}</span>
                <span class="cd-pill" :class="item.source === 'custom_drive' ? 'cd-pill-ok' : 'cd-pill-accent'">
                  {{ item.source === 'custom_drive' ? 'Drive 同步' : '本地自定义' }}
                </span>
                <span :class="adultBadgeMeta(item.adultLevel).cls">{{ adultBadgeMeta(item.adultLevel).label }}</span>
                <span v-if="item.overridesBuiltin" class="cd-pill cd-pill-warn">已覆写内置</span>
              </div>
              <div class="font-mono text-[12px] text-[var(--cd-text-muted)]">{{ item.id }} · {{ item.family }}</div>
            </div>
            <button
              v-if="item.source === 'custom_local'"
              type="button"
              class="cd-btn cd-btn-sm cd-btn-danger shrink-0"
              :disabled="deletingId === item.id"
              @click="handleDeleteCustom(item.id, item.name)"
            >
              <Trash2 class="h-3.5 w-3.5" />
              <span>{{ deletingId === item.id ? '删除中...' : '删除' }}</span>
            </button>
          </div>
          <p class="text-[12.5px] text-[var(--cd-text-secondary)]">{{ item.summary }}</p>
          <p v-if="item.strengths" class="text-[12px] text-[var(--cd-text-primary)]">
            <strong class="font-medium text-[var(--cd-text-secondary)]">擅长：</strong>{{ item.strengths }}
          </p>
          <div class="flex flex-wrap items-center gap-1.5 text-[12px]">
            <span class="cd-pill font-mono">{{ item.steps }} 步</span>
            <span class="cd-pill font-mono">{{ item.defaultSize[0] }}×{{ item.defaultSize[1] }}</span>
            <span class="cd-pill cd-pill-warn font-mono">{{ item.vramLabel }}</span>
            <span class="cd-pill tabular-nums">依赖权重 {{ item.requiredModels.length }} 项</span>
            <span v-if="item.loraName" class="cd-pill font-mono">LoRA: {{ item.loraName }}</span>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.cw-pill-nsfw,
.cw-pill-capable {
  display: inline-flex; align-items: center; padding: 2px 9px; border-radius: 999px;
  font-size: 12px; font-weight: 600; border: 1px solid transparent;
}
.cw-pill-nsfw { border-color: rgba(244, 63, 94, 0.48); background: rgba(244, 63, 94, 0.16); color: #fda4af; }
.cw-pill-capable { border-color: rgba(168, 85, 247, 0.46); background: rgba(168, 85, 247, 0.16); color: #d8b4fe; }
:global([data-theme='light']) .cw-pill-nsfw { color: #be123c; background: rgba(225, 29, 72, 0.11); }
:global([data-theme='light']) .cw-pill-capable { color: #7e22ce; background: rgba(147, 51, 234, 0.11); }
</style>
