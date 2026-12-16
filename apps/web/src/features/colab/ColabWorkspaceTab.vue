<script setup lang="ts">
import {
  ArrowLeft, ChevronDown, ChevronRight, Clock, Copy, Cpu, Layers, LogIn,
  Play, Save, SlidersHorizontal, Terminal, Trash2, X,
} from 'lucide-vue-next';
import { computed, nextTick, ref, watch } from 'vue';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import {
  useColabStore, type ColabCatalogSnapshot, type ColabRuntimeStatus, type ColabSuiteConfig,
} from '../../stores/colab.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import ColabGpuOptions from './ColabGpuOptions.vue';
import ColabModelPicker from './ColabModelPicker.vue';
import ColabQualityOptions from './ColabQualityOptions.vue';
import ColabRuntimeStatusCard from './ColabRuntimeStatusCard.vue';
import { changeModel, createPlan, hasH3Video, submitPlan, planError, type ColabPage } from './colab-plan.js';

const props = defineProps<{ config: ColabSuiteConfig; catalog: ColabCatalogSnapshot; status: ColabRuntimeStatus }>();
const emit = defineEmits<{ connect: [] }>();
const busy = defineModel<boolean>('busy', { required: true });
const page = defineModel<ColabPage | null>('page', { required: true });
const expanded = ref<ColabPage | null>(null);
const logBoxes = ref<HTMLElement[]>([]);
const colab = useColabStore();
const system = useSystemStore();
const plan = ref(createPlan(props.config));
const invalid = computed(() => planError(plan.value, props.catalog));
const dirty = computed(() => JSON.stringify(plan.value) !== JSON.stringify(createPlan(props.config)));
const running = computed(() => props.status.bootProgress.active || props.status.autoAcquire.active ||
  props.status.runtimeState === 'starting' || props.status.runtimeState === 'stopping');
const showRuntime = computed(() => running.value || props.status.activeRuntime || props.status.bootProgress.error ||
  props.status.autoAcquire.phase !== 'idle' || props.status.keepAliveHold);
const modelNames = computed(() => plan.value.selectedModes.map((id) =>
  props.catalog.models.find((item) => item.id === id)?.name ?? '已失效 · ' + id));

const showQuality = computed(() => hasH3Video(plan.value.selectedModes, props.catalog.models));
watch(showQuality, (visible) => {
  if (visible) return;
  plan.value.h3Preset = { ...props.config.h3Preset };
  if (page.value === 'quality') page.value = null;
  if (expanded.value === 'quality') expanded.value = null;
});

// v-for 内的模板引用是数组，环形日志满载后长度不再变化。
watch([() => logBoxes.value[0], () => props.status.logs.at(-1), () => props.status.logs.length], ([box]) => {
  if (box) box.scrollTop = box.scrollHeight;
}, { flush: 'post' });

function updateModes(modes: string[]) {
  if (!running.value && !busy.value) plan.value.selectedModes = modes;
}

async function focusModel(id: string) {
  page.value = 'models';
  await nextTick();
  const button = document.getElementById('colab-model-' + id)?.querySelector('button');
  if (button) {
    button.focus({ preventScroll: true });
    button.scrollIntoView({ block: 'center' });
  }
}

const rows = computed(() => {
  const { h3Preset, autoAcquire, gpuPriority } = plan.value;
  const recipe = props.catalog.h3Recipes.find((item) => item.id === h3Preset.presetId);
  const strategy = props.catalog.gpuStrategies.find((item) => item.id === autoAcquire.strategyPreset);
  const logs = props.status.logs;
  return [
    { id: 'models', title: '预热模型', icon: Layers, action: '选择模型',
      label: modelNames.value[0], extra: modelNames.value.length > 1 ? '+' + (modelNames.value.length - 1) : '' },
    { id: 'quality', title: 'H3 专属预设', icon: SlidersHorizontal, action: '调整参数',
      label: recipe?.name ?? h3Preset.presetId, extra: h3Preset.precision.toUpperCase() + ' · ' + h3Preset.steps + ' 步' },
    { id: 'gpu', title: 'GPU 策略', icon: Cpu, action: '配置策略',
      label: gpuPriority.length === 1 ? '仅申请 ' + gpuPriority[0] : gpuPriority.join(' → '),
      extra: strategy?.name },
    { id: 'logs', title: '实时运行日志', icon: Terminal, action: '全屏日志',
      label: logs.at(-1) ?? '暂无日志（点击底部立即开机或安全排队后实时输出）', extra: logs.length ? logs.length + ' 条' : '' },
  ] as const;
});
const visibleRows = computed(() => rows.value.filter((row) => (row.id !== 'quality' || showQuality.value) && (!page.value || row.id === page.value)));

async function save(action: 'save' | 'queue' | 'start') {
  if (busy.value || invalid.value || running.value) return;
  busy.value = true;
  try {
    await submitPlan(colab, plan.value, action);
    if (action === 'queue') {
      expanded.value = 'logs';
      system.pushToast('已开始安全自动申请 GPU', 'success');
    } else if (action === 'start') {
      expanded.value = 'logs';
      system.pushToast('已提交开机与 ComfyUI 预热请求', 'success');
    } else {
      page.value = null;
      expanded.value = null;
      system.pushToast('预热配置已保存', 'success');
    }
  } catch (error) {
    system.pushToast(error instanceof Error ? error.message : '提交预热配置失败', 'error');
  } finally {
    busy.value = false;
  }
}

const { onKeydown } = useImeSafeEnter({ onSubmit: () => void save('save') });
function handleKey(event: KeyboardEvent) {
  if (event.target instanceof HTMLInputElement && event.target.type === 'number') onKeydown(event);
}

async function handleLogs(clear: boolean) {
  try {
    if (clear) {
      if (!window.confirm('确定清空全部运行日志？')) return;
      await colab.clearLogs();
    } else {
      await navigator.clipboard.writeText(props.status.logs.join('\n'));
      system.pushToast('已复制全部日志', 'success');
    }
  } catch (error) {
    system.pushToast(error instanceof Error ? error.message : '日志操作失败', 'error');
  }
}

const logColorClass = (line: string): string => {
  if (/熔断|失败|异常|错误|ERROR:/i.test(line)) return 'text-[var(--cd-danger)]';
  if (/成功|已就绪|复用|鉴权通过|校验就绪|ready on/i.test(line)) return 'text-[var(--cd-ok)]';
  if (/退避|限流|暂不可用|暂无空闲|429|等待|上限|WARN:|停顿|轮换/i.test(line)) return 'text-[var(--cd-warn)]';
  return 'text-[var(--cd-text-secondary)]';
};
</script>

<template>
  <div class="flex min-h-0 flex-col">
    <div v-if="page" class="flex items-center gap-3 border-b border-[var(--cd-border)] px-4 py-2">
      <button class="cd-btn cd-btn-sm cd-btn-ghost" @click="page = null"><ArrowLeft :size="15" />返回总览</button>
      <ChevronRight :size="13" class="text-[var(--cd-text-muted)]" />
      <strong>{{ visibleRows[0]!.title }}</strong>
    </div>
    <div :key="page ?? 'overview'" class="min-h-0 space-y-3 overflow-y-auto overscroll-contain bg-[var(--cd-bg-base)] p-3 sm:p-5">
      <ColabRuntimeStatusCard v-if="!page && showRuntime" @open-logs="expanded = 'logs'" />
      <p v-if="status.probeError" class="break-all text-[var(--cd-warn)]">{{ status.probeError }}</p>
      <section v-for="row in visibleRows" :key="row.id" :class="{ 'cd-card': !page }">
        <div v-if="!page" class="flex items-center gap-1 py-2 pr-2 sm:pr-4">
          <div class="summary">
            <span class="icon" :class="row.id"><component :is="row.icon" :size="17" /></span>
            <button class="toggle font-semibold" :aria-expanded="expanded === row.id" @click="expanded = expanded === row.id ? null : row.id">{{ row.title }}</button>
            <div v-if="row.id === 'models' && expanded !== 'models'" class="flex min-w-0 flex-wrap items-center gap-1.5">
              <span v-for="(id, index) in plan.selectedModes" :key="id" class="cd-pill relative max-w-full" :class="{ 'cd-pill-accent': index === 0 }">
                <button class="truncate" :title="modelNames[index]" @click="focusModel(id)">
                  {{ index + 1 }} · {{ modelNames[index] }}
                </button>
                <button
                  v-if="plan.selectedModes.length > 1 && !running" :disabled="busy" class="p-1" :aria-label="'移除 ' + id"
                  @click="plan.selectedModes = changeModel(plan.selectedModes, id)"
                ><X :size="12" /></button>
              </span>
            </div>
            <span v-else class="flex min-w-0 items-center gap-2 text-[var(--cd-text-secondary)]">
              <span class="truncate" :class="{ 'font-mono text-xs': row.id === 'logs' }" :title="row.label">{{ row.label }}</span>
              <span v-if="row.extra" class="hidden shrink-0 text-xs text-[var(--cd-text-muted)] sm:inline">{{ row.extra }}</span>
            </span>
            <ChevronDown :size="15" class="text-[var(--cd-text-muted)] transition" :class="{ 'rotate-180': expanded === row.id }" />
          </div>
          <button class="cd-btn cd-btn-ghost cd-btn-sm" @click="page = row.id">
            {{ running && row.id === 'models' ? '查看模型' : row.action }} <ChevronRight :size="14" />
          </button>
        </div>
        <fieldset
          v-if="page || expanded === row.id" :disabled="busy || (running && row.id !== 'logs')" class="min-w-0"
          :class="{ 'border-t border-[var(--cd-border)] p-3 sm:p-4': !page }" @keydown="handleKey"
        >
          <p v-if="row.id === 'gpu' && status.activeRuntime" class="mb-3 text-[var(--cd-warn)]">
            当前正在使用 {{ status.activeRuntime.accelerator }}。更换卡型需先关机，再按新策略申请。
          </p>
          <p v-if="running && row.id !== 'logs'" class="mb-3 text-[var(--cd-warn)]">当前任务已锁定预热配置，结束或取消后可修改。</p>
          <p v-if="row.id === 'quality'" class="mb-3 text-[var(--cd-text-secondary)]">仅保存 MiniMax-H3 视频参数，不影响其他模型。预热只同步权重，不执行采样。</p>
          <ColabModelPicker v-if="row.id === 'models'" :model-value="plan.selectedModes" :catalog="catalog" :compact="!page" :warmed="status.warmedModes" @update:model-value="updateModes" />
          <ColabQualityOptions v-else-if="row.id === 'quality'" v-model="plan.h3Preset" :catalog="catalog" :compact="!page" />
          <ColabGpuOptions v-else-if="row.id === 'gpu'" v-model="plan" :catalog="catalog" :compact="!page" />
          <div v-else class="space-y-2">
            <div class="flex flex-wrap items-center gap-2">
              <span class="mr-auto text-xs text-[var(--cd-text-secondary)]">共 {{ status.logs.length }} 条 · 实时滚动至最新</span>
              <button class="cd-btn cd-btn-sm" :disabled="!status.logs.length" @click="handleLogs(false)"><Copy :size="13" />复制全部</button>
              <button class="cd-btn cd-btn-sm" :disabled="!status.logs.length" @click="handleLogs(true)"><Trash2 :size="13" />清空</button>
            </div>
            <div
              ref="logBoxes"
              class="space-y-0.5 overflow-y-auto rounded-lg bg-[var(--cd-bg-input)] p-3 font-mono text-xs leading-5"
              :class="page === 'logs' ? 'max-h-[60dvh]' : 'max-h-72'"
            >
              <template v-if="status.logs.length">
                <div v-for="(line, idx) in status.logs" :key="`${idx}-${line}`" class="break-all" :class="logColorClass(line)">
                  {{ line }}
                </div>
              </template>
              <div v-else class="text-[var(--cd-text-muted)]">（暂无运行日志；选好模型并点击底部「立即开机」或「安全排队」后在此实时显示进度）</div>
            </div>
          </div>
        </fieldset>
      </section>
    </div>
    <footer class="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-[var(--cd-border)] p-3 sm:px-5 sm:py-4">
      <div class="mr-auto flex flex-wrap items-center gap-2 text-[var(--cd-text-secondary)]">
        <span v-if="invalid" role="alert" class="text-[var(--cd-warn)]">{{ invalid }}</span>
        <template v-else>
          <span>{{ plan.selectedModes.length }} 个模型 · 首选 {{ plan.gpuPriority[0] }}</span>
          <span v-if="dirty" class="cd-pill cd-pill-warn">未保存</span>
        </template>
      </div>
      <button v-if="page" class="cd-btn" @click="page = null">返回总览</button>
      <button
        v-if="page !== 'logs'" class="cd-btn" :class="{ 'cd-btn-primary': page }"
        :disabled="busy || !!invalid || running" @click="save('save')"
      >
        <Save :size="15" />{{ page ? '保存并返回' : '保存配置' }}
      </button>
      <template v-if="!page && !running">
        <button v-if="status.runtimeState === 'offline'" class="cd-btn cd-btn-primary" :disabled="busy" @click="emit('connect')">
          <LogIn :size="15" />连接账号
        </button>
        <template v-else>
          <button v-if="status.runtimeState === 'idle'" class="cd-btn" :disabled="busy || !!invalid" @click="save('queue')">
            <Clock :size="15" />安全排队
          </button>
          <button class="cd-btn cd-btn-primary" :disabled="busy || !!invalid" @click="save('start')">
            <Play :size="15" />{{ status.runtimeState === 'ready' || status.runtimeState === 'running_warming' ? '重新预热' : '立即开机' }}
          </button>
        </template>
      </template>
    </footer>
  </div>
</template>

<style scoped>
.toggle { text-align: left; }
.toggle::after { content: ''; position: absolute; inset: 0; }
.summary {
  position: relative;
  display: grid;
  grid-template-columns: 34px 96px minmax(0, 1fr) 18px;
  align-items: center;
  gap: 12px;
  flex: 1;
  min-width: 0;
  padding: 10px 14px 10px 18px;
  text-align: left;
  font-size: 14px;
}
.icon {
  display: grid;
  place-items: center;
  width: 34px;
  height: 34px;
  border-radius: 10px;
  color: var(--cd-accent-text);
  background: var(--cd-accent-muted);
}
.icon.quality { color: light-dark(#8849be, #c89cff); background: #ac72ff1c; }
.icon.gpu { color: light-dark(#107c70, #50cfb8); background: #2fc1a51c; }
.icon.logs { color: var(--cd-text-secondary); background: var(--cd-bg-hover); }
.toggle:hover, :deep(.choice:hover) { color: var(--cd-accent-text); }
:deep(.choice) {
  border-radius: 10px;
  border: 1px solid var(--cd-border);
  background: var(--cd-bg-card);
  padding: 12px;
  text-align: left;
  font-weight: 600;
}
:deep(.choice[aria-pressed=true]) {
  background: var(--cd-accent-muted);
  border-color: var(--cd-accent-border);
  color: var(--cd-accent-text);
}
:deep(.choice small) {
  display: block;
  margin-top: 5px;
  font-weight: 400;
  font-size: 12px;
  color: var(--cd-text-secondary);
}
@media (max-width: 640px) {
  .summary { grid-template-columns: 34px minmax(0, 1fr) 14px; gap: 2px 9px; padding: 5px 8px; font-size: 13px; }
  .summary > :first-child, .summary > :last-child { grid-row: 1 / 3; }
  .summary > :last-child { grid-column: 3; }
}
</style>
