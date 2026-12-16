import type { DirectorChoreographyEvent } from '@cutdesk/shared';

export interface FocusEntityPayload {
  entityType?: 'asset' | 'shot' | 'take' | 'canvas_node' | 'episode';
  entityId?: string;
  label?: string;
}

/** 将总导演面板内实体定位请求构造成统一编排事件 */
export function buildFocusEntityChoreography(
  payload: FocusEntityPayload,
  projectId: string | undefined,
): DirectorChoreographyEvent {
  const label = payload.label ? `定位「${payload.label}」` : undefined;
  if (payload.entityType === 'asset' && payload.entityId) {
    return { action: 'focus_asset', surface: 'pipeline', pipelineStage: 'assets', projectId, entityType: 'asset', entityId: payload.entityId, label, respectUserActivityLock: false };
  }
  if (payload.entityType === 'shot' && payload.entityId) {
    return { action: 'focus_shot', surface: 'pipeline', pipelineStage: 'storyboard', projectId, entityType: 'shot', entityId: payload.entityId, label, respectUserActivityLock: false };
  }
  if (payload.entityType === 'canvas_node' && payload.entityId) {
    return { action: 'focus_canvas_node', surface: 'canvas', projectId, entityType: 'canvas_node', entityId: payload.entityId, label, respectUserActivityLock: false };
  }
  if (payload.entityType === 'episode' && payload.entityId) {
    return { action: 'navigate', surface: 'pipeline', pipelineStage: 'script', projectId, episodeId: payload.entityId, label, respectUserActivityLock: false };
  }
  return { action: 'navigate', surface: 'pipeline', pipelineStage: 'storyboard', projectId, label, respectUserActivityLock: false };
}

/** 读取本地图片文件为纯 Base64 字符串（剥离 Data URL 前缀） */
export function readImageFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== 'string') return reject(new Error('读取图片内容失败'));
      const idx = reader.result.indexOf(',');
      resolve(idx >= 0 ? reader.result.slice(idx + 1) : reader.result);
    };
    reader.onerror = () => reject(new Error(`读取图片「${file.name || '截图'}」失败`));
    reader.readAsDataURL(file);
  });
}
