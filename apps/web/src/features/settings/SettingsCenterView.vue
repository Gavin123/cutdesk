<script setup lang="ts">
import { isSettingsSection, type ProviderConfigPublic, type SettingsSection } from '@cutdesk/shared';
import {
  ArrowUpRight,
  BookOpen,
  Compass,
  Layers,
  MonitorCog,
  Palette,
  Plug,
  SlidersHorizontal,
  TerminalSquare,
} from 'lucide-vue-next';
import { computed, onMounted, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { useDirectorBridgeStore } from '../../stores/director-bridge.store.js';
import { useTelemetryStore } from '../../stores/telemetry.store.js';
import DesktopAndDiagnosticsPanel from './DesktopAndDiagnosticsPanel.vue';
import McpSettingsPanel from './McpSettingsPanel.vue';
import ModalityRoutingMatrix from './ModalityRoutingMatrix.vue';
import S3AndBudgetPanel from './S3AndBudgetPanel.vue';
import SkillsManagementPanel from './SkillsManagementPanel.vue';
import StylePresetsPanel from './StylePresetsPanel.vue';
import VideoRelayProfileEditor from './VideoRelayProfileEditor.vue';

type RelaySubTab = 'relay' | 's3_budget';

const NAV_ITEMS: ReadonlyArray<{
  id: SettingsSection;
  label: string;
  title: string;
  subtitle?: string;
}> = [
  {
    id: 'ai_models',
    label: 'AI 服务与模型',
    title: 'AI 服务与模型',
  },
  {
    id: 'skills',
    label: '技能管理',
    title: '技能管理',
    subtitle: '官方内置技能与用户/剧目三层无损热覆盖、Markdown 与 L3 模型方言切片可视化编辑与启停控制',
  },
  {
    id: 'styles',
    label: '影视画风',
    title: '影视画风与视频风格预设',
    subtitle: '18 套双轨影视画风（真人实拍棚拍防漂移 + 15~28 字纯正向中文视频光影短语）可视化定制与双通道预览',
  },
  {
    id: 'agent_mcp',
    label: 'Agent 与 MCP',
    title: 'Agent 与 MCP 扩展',
    subtitle: '本机对外 MCP Server 薄转发桥接与外部沙箱化 MCP Client 工具治理',
  },
  {
    id: 'relay_storage',
    label: '中转与存储',
    title: '视频中转协议与 S3 临时桶',
    subtitle: '5 层解耦视频中转 Dry-Run 预检、通用 S3/R2/OSS 临时桶及通用云赠金基线管理',
  },
  {
    id: 'general_desktop',
    label: '通用设置',
    title: '通用偏好、双主题与桌面诊断',
    subtitle: '暗色影院 / 亮色编辑双主题切换、LGPL FFmpeg 检测、跨磁盘无损迁移与脱敏诊断导出',
  },
];

const route = useRoute();
const router = useRouter();
const telemetry = useTelemetryStore();
const bridge = useDirectorBridgeStore();
const activeSection = ref<SettingsSection>('ai_models');
const relaySubTab = ref<RelaySubTab>('relay');
const editingVideoChannel = ref<ProviderConfigPublic | null>(null);

watch(
  () => route.query['section'],
  (raw) => {
    activeSection.value = isSettingsSection(raw) ? raw : 'ai_models';
  },
  { immediate: true },
);

// 仅由真实渲染中的分区状态上报信标，杜绝非法参数伪造 activeTab
watch(
  activeSection,
  (section) => {
    telemetry.setActiveTab(section);
  },
  { immediate: true },
);

// 响应总导演 set_control(settings_relay_tab) 切换中转协议与 S3 赠金子页签
watch(
  () => bridge.pendingControl,
  (ctrl) => {
    if (!ctrl || ctrl.controlKey !== 'settings_relay_tab') return;
    if (ctrl.controlValue === 'relay' || ctrl.controlValue === 's3_budget') {
      selectSection('relay_storage');
      relaySubTab.value = ctrl.controlValue;
      bridge.reportControlResult(ctrl.id, 'applied');
    } else {
      bridge.reportControlResult(ctrl.id, 'invalid_target', `无效的中转子页签 "${String(ctrl.controlValue)}"`);
    }
  },
  { immediate: true },
);

const activeMeta = computed(() => NAV_ITEMS.find((item) => item.id === activeSection.value) ?? NAV_ITEMS[0]!);

function selectSection(section: SettingsSection): void {
  activeSection.value = section;
  if (route.query['section'] !== section) {
    void router.replace({ query: { ...route.query, section } });
  }
}

function handleSelectVideoChannel(cfg: ProviderConfigPublic): void {
  editingVideoChannel.value = cfg;
  selectSection('relay_storage');
  relaySubTab.value = 'relay';
}

onMounted(() => {
  telemetry.surface = 'settings';
});
</script>

<template>
  <div class="mx-auto flex w-full max-w-[1440px] flex-col gap-6 lg:flex-row lg:items-start">
    <!-- 左侧 216px 固定导航侧栏 -->
    <aside
      data-tour="settings-nav"
      class="flex shrink-0 flex-col justify-between gap-4 min-w-0 border-[var(--cd-border)] lg:sticky lg:top-2 lg:w-[216px] lg:border-r lg:pr-5 lg:pt-1"
    >
      <div class="space-y-2">
        <div class="px-3 pb-3 text-base font-semibold">系统设置</div>
        <nav class="flex flex-row gap-1 overflow-x-auto lg:flex-col">
          <button
            v-for="item in NAV_ITEMS"
            :key="item.id"
            type="button"
            class="flex shrink-0 items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-[13.5px] font-medium transition"
            :class="
              activeSection === item.id
                ? 'bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)] shadow-[var(--cd-inset-highlight)]'
                : 'text-[var(--cd-text-secondary)] hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]'
            "
            @click="selectSection(item.id)"
          >
            <SlidersHorizontal v-if="item.id === 'ai_models'" class="h-4 w-4 shrink-0" />
            <BookOpen v-else-if="item.id === 'skills'" class="h-4 w-4 shrink-0" />
            <Palette v-else-if="item.id === 'styles'" class="h-4 w-4 shrink-0" />
            <Plug v-else-if="item.id === 'agent_mcp'" class="h-4 w-4 shrink-0" />
            <Layers v-else-if="item.id === 'relay_storage'" class="h-4 w-4 shrink-0" />
            <MonitorCog v-else class="h-4 w-4 shrink-0" />
            <span class="truncate">{{ item.label }}</span>
          </button>
        </nav>
      </div>

      <div class="space-y-1 border-t border-[var(--cd-border)] pt-3">
        <RouterLink
          to="/marketplace"
          class="flex w-full items-center justify-between rounded-lg px-3 py-2.5 text-[13px] text-[var(--cd-text-secondary)] transition hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]"
        >
          <span class="flex items-center gap-2">
            <Compass class="h-4 w-4 text-[var(--cd-ok)]" />
            <span>模型与算力广场</span>
          </span>
          <ArrowUpRight class="h-4 w-4 text-[var(--cd-text-muted)]" />
        </RouterLink>
        <RouterLink
          to="/dev-workbench"
          class="flex w-full items-center justify-between rounded-lg px-3 py-2.5 text-[13px] text-[var(--cd-text-secondary)] transition hover:bg-[var(--cd-bg-hover)] hover:text-[var(--cd-text-primary)]"
        >
          <span class="flex items-center gap-2">
            <TerminalSquare class="h-4 w-4" />
            <span>研发联调面板</span>
          </span>
          <ArrowUpRight class="h-4 w-4 text-[var(--cd-text-muted)]" />
        </RouterLink>
      </div>
    </aside>

    <!-- 右侧 1180px 舒展内容画布 -->
    <div data-tour="settings-main-canvas" class="min-w-0 max-w-[1180px] flex-1 space-y-4">
      <header v-if="activeSection !== 'ai_models'" class="flex flex-wrap items-end justify-between gap-3 border-b border-[var(--cd-border)] pb-4">
        <div>
          <h1 class="text-[20px] font-semibold tracking-tight text-[var(--cd-text-primary)]">
            {{ activeMeta.title }}
          </h1>
          <p v-if="activeMeta.subtitle" class="mt-1 text-[13.5px] text-[var(--cd-text-secondary)]">
            {{ activeMeta.subtitle }}
          </p>
        </div>

        <div v-if="activeSection === 'relay_storage'" class="cd-seg">
          <button
            type="button"
            class="cd-seg-btn"
            :class="relaySubTab === 'relay' ? 'cd-seg-btn-active' : ''"
            @click="relaySubTab = 'relay'"
          >
            5 层视频中转与 Dry-Run
          </button>
          <button
            type="button"
            class="cd-seg-btn"
            :class="relaySubTab === 's3_budget' ? 'cd-seg-btn-active' : ''"
            @click="relaySubTab = 's3_budget'"
          >
            S3 临时桶与通用赠金
          </button>
        </div>
      </header>

      <ModalityRoutingMatrix
        v-if="activeSection === 'ai_models'"
        :title="activeMeta.title"
        @select-video-channel="handleSelectVideoChannel"
      />
      <SkillsManagementPanel v-else-if="activeSection === 'skills'" />
      <StylePresetsPanel v-else-if="activeSection === 'styles'" />
      <McpSettingsPanel v-else-if="activeSection === 'agent_mcp'" />
      <template v-else-if="activeSection === 'relay_storage'">
        <VideoRelayProfileEditor
          v-if="relaySubTab === 'relay'"
          :selected-channel="editingVideoChannel"
        />
        <S3AndBudgetPanel v-else />
      </template>
      <DesktopAndDiagnosticsPanel v-else />
    </div>
  </div>
</template>
