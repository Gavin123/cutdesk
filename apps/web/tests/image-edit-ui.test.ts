import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  adoptImageEditTake,
  defaultEditSizeForModel,
  parseEditAspectRatio,
  submitImageEdit,
  uploadAssetLocalImage,
  uploadReferenceImage,
} from '../src/components/image-edit/image-edit-api.js';
import {
  MAX_LOCAL_IMAGE_BYTES,
  readLocalImageAsBase64,
} from '../src/components/image-edit/local-image-upload.js';

interface CapturedFetch {
  url: string;
  method: string;
  rawBody: string | undefined;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Node 测试环境轻量化 FileReader 替身，按标准 Blob 内容生成 Data URI */
class MockFileReader {
  result: string | ArrayBuffer | null = null;
  onload: ((ev: ProgressEvent<FileReader>) => unknown) | null = null;
  onerror: ((ev: ProgressEvent<FileReader>) => unknown) | null = null;

  readAsDataURL(blob: Blob): void {
    void blob
      .arrayBuffer()
      .then((buf) => {
        const b64 = bytesToBase64(new Uint8Array(buf));
        this.result = `data:${blob.type};base64,${b64}`;
        this.onload?.({} as ProgressEvent<FileReader>);
      })
      .catch(() => {
        this.onerror?.({} as ProgressEvent<FileReader>);
      });
  }
}

describe('方案 A · 全站 AI 图片精修前端工具与 HTTP 纯对象契约回归', () => {
  const originalFileReader = globalThis.FileReader;
  const originalFetch = globalThis.fetch;
  const captured: CapturedFetch[] = [];

  beforeEach(() => {
    captured.length = 0;
    globalThis.FileReader = MockFileReader as unknown as typeof FileReader;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const rawBody = typeof init?.body === 'string' ? init.body : undefined;
      captured.push({ url, method, rawBody });

      let data: unknown = {};
      if (url.includes('/api/v1/studio/images/edit')) {
        data = {
          job: {
            id: 'job_01EDIT',
            projectId: 'prj_01TEST',
            episodeId: null,
            batchId: null,
            jobType: 'image_edit',
            status: 'queued',
            initiator: 'user',
            targetEntityType: 'asset',
            targetEntityId: 'ast_01TEST',
            expectedEpoch: null,
            providerConfigId: 'cfg_01IMG',
            modelId: 'gemini-3-pro-image-preview',
            externalTaskId: null,
            progressPct: 0,
            progressMsg: '排队中',
            attempts: 0,
            maxAttempts: 3,
            payload: {},
            result: null,
            errorCode: null,
            errorMessage: null,
            createdAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:00:00Z',
          },
        };
      } else if (url.includes('/api/v1/studio/images/adopt-take')) {
        data = { adopted: true, takeId: 'tak_01NEW', mediaFileId: 'med_01NEW' };
      } else if (url.includes('/upload-image')) {
        data = {
          take: { id: 'tak_01UP', versionNo: 2 },
          media: { id: 'med_01UP', originalUrl: '/api/v1/media/med_01UP/original' },
        };
      } else if (url.includes('/api/v1/media/upload')) {
        data = {
          id: 'med_01REF',
          mediaKind: 'image',
          thumbUrl: '/api/v1/media/med_01REF/thumb',
          previewUrl: '/api/v1/media/med_01REF/preview',
          originalUrl: '/api/v1/media/med_01REF/original',
          mimeType: 'image/png',
          byteSize: 16,
          width: 64,
          height: 64,
          durationMs: null,
        };
      }

      return new Response(JSON.stringify({ ok: true, data }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.FileReader = originalFileReader;
    globalThis.fetch = originalFetch;
  });

  it('readLocalImageAsBase64 拒绝非 PNG/JPEG/WebP 类型与空文件或超大文件', async () => {
    const gifFile = new File([new Uint8Array([71, 73, 70, 56])], 'anim.gif', { type: 'image/gif' });
    await expect(readLocalImageAsBase64(gifFile)).rejects.toThrow(/仅支持上传 PNG、JPEG 或 WebP/);

    const emptyPng = new File([], 'empty.png', { type: 'image/png' });
    await expect(readLocalImageAsBase64(emptyPng)).rejects.toThrow(/内容为空/);

    const oversized = {
      name: 'huge.png',
      type: 'image/png',
      size: MAX_LOCAL_IMAGE_BYTES + 1,
    } as File;
    await expect(readLocalImageAsBase64(oversized)).rejects.toThrow(/超过 20MB 上限/);
  });

  it('readLocalImageAsBase64 正确读取合法 PNG/WebP 并剥离 Data URI 前缀', async () => {
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const pngFile = new File([bytes], 'hero.png', { type: 'image/png' });
    const res = await readLocalImageAsBase64(pngFile);

    expect(res.mimeType).toBe('image/png');
    expect(res.dataBase64).toBe(bytesToBase64(bytes));
    expect(res.dataBase64.startsWith('data:')).toBe(false);
  });

  it('submitImageEdit / adoptImageEditTake / upload 接口均传纯 JSON 对象，严禁双重 JSON.stringify', async () => {
    await submitImageEdit({
      projectId: 'prj_01TEST',
      slot: 'asset_portrait',
      targetEntityId: 'ast_01TEST',
      sourceMediaId: 'med_01SRC',
      prompt: '将风衣替换为深墨绿丝绒质感',
      maskDataBase64: 'data:image/png;base64,iVBORw0KGgo=',
      referenceMediaIds: ['med_01REF'],
      aspectRatio: '3:4',
      size: '2K',
      providerConfigId: 'cfg_01IMG',
      modelId: 'gemini-3-pro-image-preview',
      autoAdopt: false,
    });

    await adoptImageEditTake({
      projectId: 'prj_01TEST',
      slot: 'asset_portrait',
      targetEntityId: 'ast_01TEST',
      takeId: 'tak_01NEW',
    });

    await uploadAssetLocalImage('ast_01TEST', {
      slot: 'asset_portrait',
      mimeType: 'image/png',
      dataBase64: 'iVBORw0KGgo=',
    });

    await uploadReferenceImage({
      projectId: 'prj_01TEST',
      mimeType: 'image/webp',
      dataBase64: 'UklGRg==',
    });

    expect(captured).toHaveLength(4);
    expect(captured[0]!.url).toBe('/api/v1/studio/images/edit');
    expect(captured[1]!.url).toBe('/api/v1/studio/images/adopt-take');
    expect(captured[2]!.url).toBe('/api/v1/studio/assets/ast_01TEST/upload-image');
    expect(captured[3]!.url).toBe('/api/v1/media/upload');

    for (const call of captured) {
      expect(call.method).toBe('POST');
      expect(call.rawBody).toBeDefined();
      const parsed: unknown = JSON.parse(call.rawBody!);
      // 严禁双重 stringify（双重编码时 JSON.parse 结果为 string 而非 object）
      expect(typeof parsed).toBe('object');
      expect(parsed).not.toBeNull();
      expect(Array.isArray(parsed)).toBe(false);
    }

    const editBody = JSON.parse(captured[0]!.rawBody!) as Record<string, unknown>;
    expect(editBody['autoAdopt']).toBe(false);
    expect(editBody['slot']).toBe('asset_portrait');

    const adoptBody = JSON.parse(captured[1]!.rawBody!) as Record<string, unknown>;
    expect(adoptBody['takeId']).toBe('tak_01NEW');
  });

  it('parseEditAspectRatio 与 defaultEditSizeForModel 按模型族返回正确默认档位', () => {
    expect(parseEditAspectRatio('3:4 影棚定妆', '16:9')).toBe('3:4');
    expect(parseEditAspectRatio('未知', '9:16')).toBe('9:16');
    expect(defaultEditSizeForModel('nano-banana-pro')).toBe('2K');
    expect(defaultEditSizeForModel('gemini-3-pro-image-preview')).toBe('2K');
    expect(defaultEditSizeForModel('flux-schnell')).toBe('1K');
  });
});
