import type { TtsDurationMode } from '@cutdesk/shared';
import { onUnmounted, watch, type Ref } from 'vue';
import { useDirectorBridgeStore } from '../../stores/director-bridge.store.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import { useTelemetryStore } from '../../stores/telemetry.store.js';
import { sanitizeTargetDurationSec } from './voice-tts-api.js';

export type AssetFilterTab = 'all' | 'character' | 'scene' | 'prop';

export interface VoiceBindingPrefillTargets {
  selectedConfigId: Ref<string>;
  selectedVoiceId: Ref<string>;
  selectedVoiceName: Ref<string>;
  baseSpeed: Ref<number>;
  stylePrompt: Ref<string>;
  durationMode: Ref<TtsDurationMode>;
  targetDurationSec: Ref<number | null>;
}

/** 安全解析并应用总导演下发的角色音色绑定预填字段 */
export function applyVoiceBindingPrefill(fields: Record<string, unknown>, targets: VoiceBindingPrefillTargets): void {
  const cfgId = fields['providerConfigId'];
  if (typeof cfgId === 'string' && cfgId.trim()) targets.selectedConfigId.value = cfgId.trim();

  const voiceId = fields['voiceId'];
  const hasNewVoiceId = typeof voiceId === 'string' && voiceId.trim().length > 0;
  if (hasNewVoiceId) targets.selectedVoiceId.value = voiceId.trim();

  if (typeof fields['voiceName'] === 'string') {
    targets.selectedVoiceName.value = fields['voiceName'].trim();
  } else if (hasNewVoiceId) {
    targets.selectedVoiceName.value = '';
  }

  const speed = fields['baseSpeed'];
  if (typeof speed === 'number' && Number.isFinite(speed)) {
    targets.baseSpeed.value = Math.min(2, Math.max(0.5, speed));
  }
  if (typeof fields['stylePrompt'] === 'string') targets.stylePrompt.value = fields['stylePrompt'].trim();

  const mode = fields['durationMode'];
  const hasExplicitMode = mode === 'natural' || mode === 'fit' || mode === 'stretch';
  if (hasExplicitMode) targets.durationMode.value = mode;

  if ('targetDurationSec' in fields) {
    const rawDur = fields['targetDurationSec'];
    if (rawDur === null) {
      targets.targetDurationSec.value = null;
    } else {
      const safeDur = sanitizeTargetDurationSec(rawDur as number | string | null);
      if (safeDur !== null) {
        targets.targetDurationSec.value = safeDur;
        if (!hasExplicitMode && targets.durationMode.value === 'natural') targets.durationMode.value = 'fit';
      }
    }
  }
}

export interface AssetDirectorBridgeOptions {
  filterType: Ref<AssetFilterTab>;
  searchQuery: Ref<string>;
  selectedAssetId: Ref<string | null>;
  showCreateForm: Ref<boolean>;
  createType: Ref<'character' | 'scene' | 'prop'>;
  newAssetName: Ref<string>;
  newAssetBrief: Ref<string>;
  editName: Ref<string>;
  editPrompt: Ref<string>;
  editBrief: Ref<string>;
  isDirty: Ref<boolean>;
  markDirty: () => void;
}

const VALID_TABS = new Set<AssetFilterTab>(['all', 'character', 'scene', 'prop']);

/** 资产阶段总导演联动桥：监听焦点定位自动切 Tab、安全消费新建与属性预填表单 */
export function useAssetDirectorBridge(opts: AssetDirectorBridgeOptions): void {
  const graph = useProjectGraphStore();
  const telemetry = useTelemetryStore();
  const system = useSystemStore();
  const bridge = useDirectorBridgeStore();

  watch(() => opts.filterType.value, (tab) => telemetry.setActiveTab(tab), { immediate: true });

  // 响应总导演 focus_asset 自动切换分类 Tab 并选中该资产
  watch(() => [telemetry.selectedAssetIds[0] ?? null, graph.assetList] as const, ([focusedId, assets]) => {
    if (!focusedId || focusedId === opts.selectedAssetId.value) return;
    const target = assets.find((a) => a.id === focusedId);
    if (!target) return;
    opts.filterType.value = target.assetType === 'character' || target.assetType === 'scene' || target.assetType === 'prop' ? target.assetType : 'all';
    if (opts.searchQuery.value.trim()) opts.searchQuery.value = '';
    opts.selectedAssetId.value = target.id;
  }, { immediate: true });

  // 响应 set_control 切换资产分类筛选标签
  watch(() => bridge.pendingControl, (ctrl) => {
    if (!ctrl || (ctrl.controlKey !== 'asset_filter' && ctrl.controlKey !== 'asset_tab')) return;
    const val = typeof ctrl.controlValue === 'string' ? ctrl.controlValue : '';
    if (VALID_TABS.has(val as AssetFilterTab)) {
      opts.filterType.value = val as AssetFilterTab;
      bridge.reportControlResult(ctrl.id, 'applied', `已切换资产筛选为 ${val}`);
    } else {
      bridge.reportControlResult(ctrl.id, 'invalid_target', `非法资产筛选标签 "${val}"`);
    }
  }, { immediate: true });

  // 消费 asset_create 与 asset_meta 安全预填，严格保护未保存草稿；voice_binding 负责先切到目标角色挂载抽屉
  watch(() => [bridge.pendingFormFill, opts.selectedAssetId.value, graph.assetList.length] as const, ([fill]) => {
    if (!fill) return;
    const f = fill.formFields;
    if (fill.formTarget === 'voice_binding') {
      if (fill.entityId) {
        const hit = graph.assetsById[fill.entityId];
        if (hit) {
          if (opts.filterType.value !== 'all' && opts.filterType.value !== hit.assetType) opts.filterType.value = 'character';
          if (opts.searchQuery.value.trim()) opts.searchQuery.value = '';
          if (opts.selectedAssetId.value !== hit.id) opts.selectedAssetId.value = hit.id;
        }
      } else {
        const cur = opts.selectedAssetId.value ? graph.assetsById[opts.selectedAssetId.value] : null;
        if (cur?.assetType !== 'character' && graph.characterAssets[0]) {
          if (opts.filterType.value !== 'all' && opts.filterType.value !== 'character') opts.filterType.value = 'character';
          if (opts.searchQuery.value.trim()) opts.searchQuery.value = '';
          opts.selectedAssetId.value = graph.characterAssets[0].id;
        }
      }
      return;
    }
    if (fill.formTarget === 'asset_create') {
      opts.showCreateForm.value = true;
      if (opts.newAssetName.value.trim() || opts.newAssetBrief.value.trim()) {
        system.pushToast('新建资产表单已有未提交内容，已保留当前输入未覆盖', 'warn', 3000);
        bridge.reportFormFillResult(fill.id, 'dirty_blocked', '新建资产表单已有未提交手稿');
        return;
      }
      if (f['assetType'] === 'character' || f['assetType'] === 'scene' || f['assetType'] === 'prop') opts.createType.value = f['assetType'];
      if (typeof f['name'] === 'string') opts.newAssetName.value = f['name'];
      if (typeof f['continuityBrief'] === 'string') opts.newAssetBrief.value = f['continuityBrief'];
      bridge.reportFormFillResult(fill.id, 'applied', '已预填新建资产表单');
      system.pushToast('AI 总导演已预填新建资产表单，请核对后确认', 'info', 2600);
      return;
    }
    if (fill.formTarget === 'asset_meta') {
      if (fill.entityId && fill.entityId !== opts.selectedAssetId.value && !opts.isDirty.value) {
        const hit = graph.assetsById[fill.entityId];
        if (hit) { opts.selectedAssetId.value = hit.id; return; }
      }
      if (opts.isDirty.value) {
        system.pushToast('当前资产设定有未保存修改，已保护手稿不被 AI 预填覆盖', 'warn', 3200);
        bridge.reportFormFillResult(fill.id, 'dirty_blocked', '当前资产设定存在未保存修改');
        return;
      }
      if (typeof f['name'] === 'string') opts.editName.value = f['name'];
      if (typeof f['portraitGenPrompt'] === 'string') opts.editPrompt.value = f['portraitGenPrompt'];
      if (typeof f['continuityBrief'] === 'string') opts.editBrief.value = f['continuityBrief'];
      opts.markDirty();
      bridge.reportFormFillResult(fill.id, 'applied', '已预填资产设定草稿');
      system.pushToast('AI 总导演已预填资产设定，请核对后保存', 'info', 2600);
    }
  }, { immediate: true });

  onUnmounted(() => telemetry.setActiveTab(null));
}
