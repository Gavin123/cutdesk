export type AllowedLocalImageMime = 'image/png' | 'image/jpeg' | 'image/webp';

export const MAX_LOCAL_IMAGE_BYTES = 20 * 1024 * 1024;

const ALLOWED_MIME_SET = new Set<string>(['image/png', 'image/jpeg', 'image/webp']);

export interface LocalImageBase64Result {
  mimeType: AllowedLocalImageMime;
  dataBase64: string;
}

/** 校验并读取本地 PNG/JPEG/WebP 图片为纯 Base64（剥离 Data URI 前缀，上限 20MB） */
export function readLocalImageAsBase64(file: File): Promise<LocalImageBase64Result> {
  const normalizedMime = file.type.toLowerCase();
  if (!ALLOWED_MIME_SET.has(normalizedMime)) {
    return Promise.reject(new Error('仅支持上传 PNG、JPEG 或 WebP 格式的图片文件。'));
  }
  if (file.size <= 0) {
    return Promise.reject(new Error('所选图片文件内容为空，请重新选择。'));
  }
  if (file.size > MAX_LOCAL_IMAGE_BYTES) {
    return Promise.reject(new Error('图片体积超过 20MB 上限，请压缩后再上传。'));
  }

  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => {
      reject(new Error('读取本地图片失败，请检查文件权限或重新选择。'));
    };
    reader.onload = () => {
      const raw = reader.result;
      if (typeof raw !== 'string') {
        reject(new Error('无法解析本地图片编码数据。'));
        return;
      }
      const commaIdx = raw.indexOf(',');
      if (!raw.startsWith('data:') || commaIdx < 0) {
        reject(new Error('读取到的图片 Data URI 格式非法。'));
        return;
      }
      const dataBase64 = raw.slice(commaIdx + 1).trim();
      if (!dataBase64) {
        reject(new Error('读取到的图片 Base64 数据为空。'));
        return;
      }
      resolve({
        mimeType: normalizedMime as AllowedLocalImageMime,
        dataBase64,
      });
    };
    reader.readAsDataURL(file);
  });
}
