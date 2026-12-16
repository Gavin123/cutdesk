import type { MediaTransportStrategy } from '@cutdesk/shared';
import { openaiFilesApiTransport } from './openai-files-api.js';
import type {
  LocalMediaDescriptor,
  MediaTransportAdapter,
  MediaTransportContext,
  ResolvedMediaTransport,
} from './ports.js';
import { presignedPutTransport } from './presigned-put.js';
import { s3StagingTransport } from './s3-staging.js';

type InlineDataUriStrategy = Extract<MediaTransportStrategy, { mode: 'inline-data-uri' }>;

const DEFAULT_MAX_IMAGE_BYTES = 512 * 1024;
const DEFAULT_MAX_IMAGE_PX = 1920;
const DEFAULT_IMAGE_QUALITY = 88;
const DEFAULT_MAX_VIDEO_BYTES = 15 * 1024 * 1024;

/** 策略 A：通过注入的 mediaProcessor 压缩优化后拼装标准 Data URI */
export const inlineDataUriTransport: MediaTransportAdapter<InlineDataUriStrategy> = {
  mode: 'inline-data-uri',
  async deliver(
    media: LocalMediaDescriptor,
    strategy: InlineDataUriStrategy,
    ctx: MediaTransportContext,
  ): Promise<ResolvedMediaTransport> {
    const maxImagePx = strategy.maxImagePx ?? DEFAULT_MAX_IMAGE_PX;
    const maxVideoBytes = strategy.maxVideoBytes ?? DEFAULT_MAX_VIDEO_BYTES;

    let payload;
    if (media.mediaKind === 'image' && media.byteSize > DEFAULT_MAX_IMAGE_BYTES) {
      payload = await ctx.mediaProcessor.optimizeImage(media, {
        maxDimensionPx: maxImagePx,
        maxBytes: DEFAULT_MAX_IMAGE_BYTES,
        quality: DEFAULT_IMAGE_QUALITY,
      });
    } else if (media.mediaKind === 'video' && media.byteSize > maxVideoBytes) {
      payload = await ctx.mediaProcessor.optimizeVideo(media, {
        maxBytes: maxVideoBytes,
      });
    } else {
      payload = await ctx.mediaProcessor.readBase64(media);
    }

    return {
      mediaFileId: media.mediaFileId,
      mediaKind: media.mediaKind,
      kind: 'data_uri',
      value: `data:${payload.mimeType};base64,${payload.base64}`,
      mimeType: payload.mimeType,
      byteSize: payload.byteSize,
    };
  },
};

/** L3 策略分发器：完整接通全部 4 种正交可插拔本地素材投递策略 */
export async function deliverMediaWithStrategy(
  media: LocalMediaDescriptor,
  strategy: MediaTransportStrategy,
  ctx: MediaTransportContext,
): Promise<ResolvedMediaTransport> {
  if (strategy.mode === 'inline-data-uri') {
    return inlineDataUriTransport.deliver(media, strategy, ctx);
  }
  if (strategy.mode === 'presigned-put') {
    return presignedPutTransport.deliver(media, strategy, ctx);
  }
  if (strategy.mode === 'openai-files-api') {
    return openaiFilesApiTransport.deliver(media, strategy, ctx);
  }
  return s3StagingTransport.deliver(media, strategy, ctx);
}
