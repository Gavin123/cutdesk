import type { Modality, ModalityDefault, ProviderConfigPublic } from '@cutdesk/shared';
import type { ColabRuntimeStatus } from '../../stores/colab-types.js';

export interface ColabWarmGuardResult {
  unwarmed: boolean;
  modelId: string | null;
  channelName: string | null;
  modalityLabel: string;
}

/** 检测指定模态当前默认路由是否指向尚未在 Colab GPU 预热的模型 */
export function getModalityColabWarmIssue(
  modality: Extract<Modality, 'image' | 'video'>,
  configs: ProviderConfigPublic[],
  defaultByModality: Partial<Record<Modality, ModalityDefault>>,
  colabStatus: ColabRuntimeStatus | null,
): ColabWarmGuardResult {
  const modalityLabel = modality === 'video' ? '视频' : '图像';
  const def = defaultByModality[modality];
  if (!def) {
    return { unwarmed: false, modelId: null, channelName: null, modalityLabel };
  }
  const cfg = configs.find((c) => c.id === def.providerConfigId);
  if (!cfg || cfg.providerId !== 'colab-bridge') {
    return { unwarmed: false, modelId: null, channelName: null, modalityLabel };
  }
  const modelId = def.modelId || cfg.defaultModel || '';
  const warmedModes =
    colabStatus?.comfyReady === true
      ? modality === 'video'
        ? colabStatus.warmedVideoModes
        : colabStatus.warmedImageModes
      : [];
  const isWarmed =
    colabStatus?.comfyReady === true && Boolean(modelId) && warmedModes.includes(modelId);
  return {
    unwarmed: !isWarmed,
    modelId: modelId || null,
    channelName: cfg.name,
    modalityLabel,
  };
}
