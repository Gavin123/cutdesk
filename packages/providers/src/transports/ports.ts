import type { CutDeskErrorCode, MediaKind, MediaTransportStrategy } from '@cutdesk/shared';

/** 跨端取消信号最小端口（与 Node / WHATWG AbortSignal 结构完全兼容，且零 DOM/Node 全局污染） */
export interface CancelSignal {
  readonly aborted: boolean;
  readonly reason?: unknown;
}

/** Multipart 表单字段描述（用于 /v1/files 上传，零 Node FormData/Buffer 依赖） */
export type SafeMultipartField =
  | { kind: 'text'; name: string; value: string }
  | { kind: 'file'; name: string; filename: string; mimeType: string; dataBase64: string };

/** 出站 HTTP 请求描述（必须经服务端注入的 safeFetch 端口执行） */
export interface SafeHttpRequest {
  url: string;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  headers?: Record<string, string>;
  body?: string;
  /** 二进制请求体 Base64（用于预签名 PUT / S3 直传，由服务端解码为 Buffer 发送） */
  bodyBase64?: string;
  /** Multipart 表单字段列表（用于 /v1/files 上传，由服务端构造标准 multipart/form-data） */
  multipart?: SafeMultipartField[];
  timeoutMs?: number;
  signal?: CancelSignal;
  /** 仅当渠道显式标记为本地服务（如 Ollama/ComfyUI）时允许访问本机回环地址 */
  allowLocalService?: boolean;
}

/** 出站 HTTP 响应描述 */
export interface SafeHttpResponse {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  bodyText: string;
  /** 二进制响应（如 TTS 音频 / 图片下载）由服务端安全客户端编码提供 */
  bodyBase64?: string;
}

/** 出站 HTTP 流式响应描述（供总导演实时 SSE 逐字输出使用） */
export interface SafeHttpStreamResponse {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  /** 仅当 !ok 时填充的错误文本；ok 时通过 chunks 异步迭代逐块读取 */
  errorBodyText?: string;
  chunks: AsyncIterable<string>;
}

/** 服务端注入的 SSRF 安全 HTTP 客户端端口 */
export interface SafeHttpClientPort {
  request(req: SafeHttpRequest): Promise<SafeHttpResponse>;
  /** 可选流式出站方法：同源经过 DNS/SSRF 校验，用于 OpenAI/Grok/GLM/Gemini 实时 SSE 推理 */
  requestStream?(req: SafeHttpRequest): Promise<SafeHttpStreamResponse>;
}

/** 待投递本地媒体描述（不含宿主机绝对路径逻辑，由服务端端口解析） */
export interface LocalMediaDescriptor {
  mediaFileId: string;
  mediaKind: MediaKind;
  mimeType: string;
  byteSize: number;
  /** 服务端相对媒体存储键 */
  storageKey: string;
  sha256?: string;
  mtimeMs?: number;
}

/** 经服务端媒体优化后的载荷 */
export interface OptimizedMediaPayload {
  mimeType: string;
  byteSize: number;
  base64: string;
  width?: number;
  height?: number;
  durationMs?: number;
}

/** 服务端注入的媒体压缩与读取端口（封装 sharp + FFmpegProcessPool） */
export interface MediaProcessorPort {
  optimizeImage(
    input: LocalMediaDescriptor,
    options: { maxDimensionPx: number; maxBytes: number; quality: number },
  ): Promise<OptimizedMediaPayload>;
  optimizeVideo(
    input: LocalMediaDescriptor,
    options: { maxBytes: number },
  ): Promise<OptimizedMediaPayload>;
  readBase64(input: LocalMediaDescriptor): Promise<OptimizedMediaPayload>;
}

/** L3 本地媒体投递完成后的统一远端/内联表示 */
export interface ResolvedMediaTransport {
  mediaFileId: string;
  mediaKind: MediaKind;
  kind: 'data_uri' | 'remote_url' | 'file_id';
  value: string;
  mimeType: string;
  byteSize: number;
}

/** 服务端注入的 S3 兼容临时桶上传端口（收口 AWS SigV4 签名与密钥，providers 零密钥接触） */
export interface S3StagingUploadPort {
  uploadObject(input: {
    bucketProfileId: string;
    objectKey: string;
    mimeType: string;
    dataBase64: string;
    signal?: CancelSignal;
  }): Promise<{ publicUrl: string }>;
}

/** L3 投递策略统一执行上下文 */
export interface MediaTransportContext {
  httpClient: SafeHttpClientPort;
  mediaProcessor: MediaProcessorPort;
  s3Staging?: S3StagingUploadPort;
  allowLocalService: boolean;
  apiKey?: string;
  baseUrl?: string;
  signal?: CancelSignal;
}

/** L3 媒体投递策略适配器接口 */
export interface MediaTransportAdapter<T extends MediaTransportStrategy = MediaTransportStrategy> {
  readonly mode: T['mode'];
  deliver(
    media: LocalMediaDescriptor,
    strategy: T,
    ctx: MediaTransportContext,
  ): Promise<ResolvedMediaTransport>;
}

/** Provider 内部结构化错误（携带全站统一 CutDeskErrorCode） */
export class ProviderError extends Error {
  readonly code: CutDeskErrorCode;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(
    code: CutDeskErrorCode,
    message: string,
    options?: { retryable?: boolean; details?: Record<string, unknown> },
  ) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.retryable = options?.retryable ?? false;
    this.details = options?.details;
  }
}
