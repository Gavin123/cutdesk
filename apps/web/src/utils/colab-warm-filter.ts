import type { Modality, ProviderConfigPublic } from '@cutdesk/shared';
import type {
  ColabAdultLevel,
  ColabRuntimeStatus,
  ColabWorkflowModelItem,
  ColabWorkflowSource,
} from '../stores/colab.store.js';

export interface ModelHubSelectableItem {
  key: string;
  providerConfigId: string;
  providerId: string;
  channelName: string;
  modelId: string;
  displayLabel: string;
  badge?: string;
  badgeTone?: 'ok' | 'warn' | 'accent';
  adultLevel?: ColabAdultLevel;
  strengths?: string;
  tags?: string[];
  source?: ColabWorkflowSource;
  disabled?: boolean;
  actionType?: 'open-colab-modal';
}

/** 清洗并去重模型 ID 字符串列表 */
export function normalizeModelIdList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/** 解析用户批量输入的自定义模型 ID（支持逗号、中文逗号、分号与换行分隔） */
export function parseCustomModelIds(raw: string): string[] {
  const parts = raw
    .split(/[\n,，;；]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return Array.from(new Set(parts));
}

/** 判断渠道是否已显式启用「精选模型模式」（extraConfig.enabledModels 为数组） */
export function isProviderCuratedMode(cfg: ProviderConfigPublic): boolean {
  return Array.isArray(cfg.extraConfig['enabledModels']);
}

/**
 * 解析渠道最终允许使用的精选模型清单（全站唯一真源）：
 * 1. 已配置 extraConfig.enabledModels（数组）：严格仅返回其中模型；空数组代表主动隐藏该渠道；
 * 2. 旧配置尚未配置 enabledModels（undefined）：兼容回退为 availableModels（如非空），否则 [defaultModel]。
 */
export function resolveProviderEnabledModels(cfg: ProviderConfigPublic): string[] {
  const rawEnabled = cfg.extraConfig['enabledModels'];
  if (Array.isArray(rawEnabled)) {
    return normalizeModelIdList(rawEnabled);
  }
  const available = normalizeModelIdList(cfg.extraConfig['availableModels']);
  if (available.length > 0) return available;
  const fallback = cfg.defaultModel?.trim();
  return fallback ? [fallback] : [];
}

/** 读取渠道下所有已知候选模型全集（合并 availableModels、enabledModels 与 defaultModel） */
export function extractChannelModels(cfg: ProviderConfigPublic): string[] {
  const merged: string[] = [];
  const append = (id: string | null | undefined): void => {
    const trimmed = id?.trim();
    if (trimmed && !merged.includes(trimmed)) merged.push(trimmed);
  };
  for (const item of normalizeModelIdList(cfg.extraConfig['availableModels'])) append(item);
  for (const item of normalizeModelIdList(cfg.extraConfig['enabledModels'])) append(item);
  append(cfg.defaultModel);
  return merged;
}

/**
 * 全局「精选搭配 + Colab 所热即所得」统一模型过滤器：
 * - 非 colab-bridge 渠道：严格按 resolveProviderEnabledModels(cfg) 产出可选项，绝不泄露未勾选模型；
 * - colab-bridge 渠道：先按 comfyReady + warmedModes 取已预热模型；若渠道配置了 enabledModels，
 *   再取「已预热 ∩ 已勾选」交集；未预热时以 open-colab-modal 引导条替代冷模型。
 */
export function buildModalitySelectableModels(params: {
  modality: Modality;
  configs: ProviderConfigPublic[];
  colabStatus: ColabRuntimeStatus | null;
  colabModels: ColabWorkflowModelItem[];
}): ModelHubSelectableItem[] {
  const enabled = params.configs.filter((c) => c.modality === params.modality && c.enabled);
  const nonColab = enabled.filter((c) => c.providerId !== 'colab-bridge');
  const colabChannels = enabled.filter((c) => c.providerId === 'colab-bridge');

  const items: ModelHubSelectableItem[] = [];
  for (const cfg of nonColab) {
    const models = resolveProviderEnabledModels(cfg);
    for (const modelId of models) {
      items.push({
        key: `${cfg.id}:${modelId}`,
        providerConfigId: cfg.id,
        providerId: cfg.providerId,
        channelName: cfg.name,
        modelId,
        displayLabel: modelId,
        ...(cfg.providerId === 'grok-build'
          ? { badge: 'SuperGrok', badgeTone: 'accent' as const }
          : cfg.providerId === 'gemini-vertex'
            ? { badge: 'Vertex', badgeTone: 'accent' as const }
            : {}),
      });
    }
  }

  if (colabChannels.length === 0) return items;
  if (params.modality !== 'video' && params.modality !== 'image') return items;

  const firstColab = colabChannels[0]!;
  const colabCuratedMode = isProviderCuratedMode(firstColab);
  const colabCuratedList = colabCuratedMode ? resolveProviderEnabledModels(firstColab) : [];
  // 用户明确清空了 Colab 渠道的启用模型时直接隐藏
  if (colabCuratedMode && colabCuratedList.length === 0) return items;

  const st = params.colabStatus;
  const warmedIds = st?.comfyReady
    ? params.modality === 'image'
      ? st.warmedImageModes
      : st.warmedVideoModes
    : [];

  const curatedSet = colabCuratedMode && colabCuratedList.length > 0 ? new Set(colabCuratedList) : null;
  const effectiveWarmedIds = curatedSet ? warmedIds.filter((id) => curatedSet.has(id)) : warmedIds;

  if (st?.comfyReady && effectiveWarmedIds.length > 0) {
    const metaById = new Map(params.colabModels.map((m) => [m.id, m]));
    const gpuTag = st.runningGpu ?? 'GPU';
    for (const modeId of effectiveWarmedIds) {
      const meta = metaById.get(modeId);
      items.push({
        key: `${firstColab.id}:${modeId}`,
        providerConfigId: firstColab.id,
        providerId: 'colab-bridge',
        channelName: firstColab.name,
        modelId: modeId,
        displayLabel: meta?.name ?? modeId,
        badge: modeId === st.activeWarmedMode ? `已预热 · ${gpuTag}` : `已就绪 · ${gpuTag}`,
        badgeTone: 'ok',
        ...(meta
          ? {
              adultLevel: meta.adultLevel,
              ...(meta.strengths ? { strengths: meta.strengths } : {}),
              tags: meta.tags,
              source: meta.source,
            }
          : {}),
      });
    }
    return items;
  }

  const isStarting = st?.runtimeState === 'starting';
  const warmMismatch = Boolean(st?.comfyReady && warmedIds.length > 0 && effectiveWarmedIds.length === 0);
  const modalityLabel = params.modality === 'image' ? '图像' : '视频';
  items.push({
    key: `__colab_boot__:${params.modality}`,
    providerConfigId: firstColab.id,
    providerId: 'colab-bridge',
    channelName: 'Google Colab 云端算力',
    modelId: '__colab_unwarmed__',
    displayLabel: isStarting
      ? '云端显卡正在开机预热模型…'
      : warmMismatch
        ? `已勾选的 Colab ${modalityLabel}模型尚未预热（点击去切换预热）`
        : `Colab GPU 尚未预热${modalityLabel}模型（点击去开机）`,
    badge: isStarting ? '预热中 →' : '未预热 →',
    badgeTone: 'warn',
    actionType: 'open-colab-modal',
  });

  return items;
}
