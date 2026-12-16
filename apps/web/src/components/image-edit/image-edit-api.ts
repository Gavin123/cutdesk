import type { AspectRatio, JobRecord, MediaAssetRef, Take } from '@cutdesk/shared';
import { apiRequest, withMediaAuthToken } from '../../api/http.js';
import type { AllowedLocalImageMime } from './local-image-upload.js';

export type ImageEditSlot = 'asset_portrait' | 'wardrobe' | 'shot_first_frame' | 'canvas_freeform';
export type ImageEditOwnerType = 'asset' | 'wardrobe' | 'shot' | 'canvas_node';

export const IMAGE_EDIT_SLOT_OWNER_MAP: Record<ImageEditSlot, ImageEditOwnerType> = {
  asset_portrait: 'asset',
  wardrobe: 'wardrobe',
  shot_first_frame: 'shot',
  canvas_freeform: 'canvas_node',
};

export interface SubmitImageEditInput {
  projectId: string;
  slot: ImageEditSlot;
  targetEntityId: string;
  sourceMediaId: string;
  prompt: string;
  negativePrompt?: string;
  maskDataBase64?: string;
  referenceMediaIds?: string[];
  aspectRatio?: AspectRatio;
  size?: string;
  providerConfigId?: string;
  modelId?: string;
  autoAdopt?: boolean;
}

export interface AdoptImageTakeInput {
  projectId: string;
  slot: ImageEditSlot;
  targetEntityId: string;
  takeId: string;
}

export interface ImageEditHistoryResponse {
  ownerType: ImageEditOwnerType;
  ownerId: string;
  takes: Take[];
  media: MediaAssetRef[];
}

export interface UploadAssetLocalImageInput {
  slot: 'asset_portrait' | 'wardrobe';
  wardrobeId?: string;
  mimeType: AllowedLocalImageMime;
  dataBase64: string;
}

export interface UploadReferenceImageInput {
  projectId: string;
  mimeType: AllowedLocalImageMime;
  dataBase64: string;
}

/** 派发 AI 图片二次精修异步任务（纯 JSON 对象传参，严禁手动 JSON.stringify） */
export async function submitImageEdit(input: SubmitImageEditInput): Promise<{ job: JobRecord }> {
  return apiRequest<{ job: JobRecord }>('/api/v1/studio/images/edit', {
    method: 'POST',
    body: input,
  });
}

/** 将历史或新生成的 Take 采纳为当前槽位正式主图 */
export async function adoptImageEditTake(
  input: AdoptImageTakeInput,
): Promise<{ adopted: true; takeId: string; mediaFileId: string }> {
  return apiRequest<{ adopted: true; takeId: string; mediaFileId: string }>(
    '/api/v1/studio/images/adopt-take',
    { method: 'POST', body: input },
  );
}

/** 查询目标实体槽位的全部图像历史 Take 与对应媒体引用 */
export async function fetchImageEditHistory(
  ownerType: ImageEditOwnerType,
  ownerId: string,
): Promise<ImageEditHistoryResponse> {
  const qs = `ownerType=${encodeURIComponent(ownerType)}&ownerId=${encodeURIComponent(ownerId)}`;
  return apiRequest<ImageEditHistoryResponse>(`/api/v1/studio/images/history?${qs}`);
}

/** 本地上传换图并归档不可变 Take 至指定资产或造型槽位 */
export async function uploadAssetLocalImage(
  assetId: string,
  input: UploadAssetLocalImageInput,
): Promise<{ take: Take; media: MediaAssetRef }> {
  return apiRequest<{ take: Take; media: MediaAssetRef }>(
    `/api/v1/studio/assets/${encodeURIComponent(assetId)}/upload-image`,
    { method: 'POST', body: input },
  );
}

/** 上传额外本地参考图入库至剧目媒体库 */
export async function uploadReferenceImage(input: UploadReferenceImageInput): Promise<MediaAssetRef> {
  return apiRequest<MediaAssetRef>('/api/v1/media/upload', {
    method: 'POST',
    body: {
      projectId: input.projectId,
      mediaKind: 'image',
      mimeType: input.mimeType,
      dataBase64: input.dataBase64,
    },
  });
}

/** 提取合法画幅枚举值，支持从带描述后缀的标签中抽取 */
export function parseEditAspectRatio(raw: string | undefined, fallback: AspectRatio = '16:9'): AspectRatio {
  const match = raw?.match(/\b(16:9|9:16|3:4|4:3|1:1)\b/);
  return match ? (match[1] as AspectRatio) : fallback;
}

/** Nano Banana / Gemini 3 系列默认输出 2K 清晰度，其余默认 1K */
export function defaultEditSizeForModel(modelId?: string): '1K' | '2K' | '4K' {
  if (!modelId) return '2K';
  return /nano[-_]?banana|gemini[-_]?3/i.test(modelId) ? '2K' : '1K';
}

/** 从历史媒体缓存或 URL 模板解析已鉴权的媒体访问地址 */
export function resolveEditMediaUrl(
  mediaId: string,
  preferred: 'thumb' | 'preview' | 'original',
  historyMediaById: Record<string, MediaAssetRef>,
  graphGetUrl: (id: string, variant: 'thumb' | 'preview' | 'original') => string | null,
): string {
  const cached = historyMediaById[mediaId];
  if (cached) {
    const raw =
      preferred === 'thumb'
        ? (cached.thumbUrl ?? cached.previewUrl ?? cached.originalUrl)
        : preferred === 'preview'
          ? (cached.previewUrl ?? cached.originalUrl)
          : cached.originalUrl;
    return withMediaAuthToken(raw);
  }
  return graphGetUrl(mediaId, preferred) ?? withMediaAuthToken(`/api/v1/media/${encodeURIComponent(mediaId)}/${preferred}`);
}
