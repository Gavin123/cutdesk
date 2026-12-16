import { z } from 'zod';
import { JsonObjectSchema } from '../schemas/primitives.js';

/** 全站结构化业务与引擎错误码 */
export const CutDeskErrorCodeSchema = z.enum([
  'VALIDATION_ERROR',
  'NOT_FOUND',
  'CONFLICT',
  'INTERNAL_ERROR',
  'CANCELLED',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'SSRF_BLOCKED',
  'PATH_TRAVERSAL_BLOCKED',
  'PROVIDER_NOT_FOUND',
  'PROVIDER_DISABLED',
  'PROVIDER_MODALITY_MISMATCH',
  'PROVIDER_AUTH_FAILED',
  'PROVIDER_RATE_LIMITED',
  'PROVIDER_UPSTREAM_ERROR',
  'PROVIDER_TIMEOUT',
  'UNSUPPORTED_MODEL_CAPABILITY',
  'EPOCH_STALE',
  'REVISION_CONFLICT',
  'DIRTY_DRAFT_CONFLICT',
  'CONTINUITY_VIOLATION',
  'INVALID_VIDEO_REF_SLOT',
  'MODEL_DURATION_EXCEEDED',
  'JOB_NOT_FOUND',
  'JOB_ALREADY_TERMINAL',
  'COST_CONFIRMATION_REQUIRED',
  'APPROVAL_TOKEN_INVALID',
  'AUTO_HEAL_LIMIT_REACHED',
  'SKILL_NOT_FOUND',
  'SKILL_FRONTMATTER_INVALID',
  'MCP_SERVER_UNAVAILABLE',
  'MCP_TIMEOUT',
]);
export type CutDeskErrorCode = z.infer<typeof CutDeskErrorCodeSchema>;

/** 标准错误详情载荷 */
export const ApiErrorDetailSchema = z.object({
  code: CutDeskErrorCodeSchema,
  message: z.string().min(1),
  details: JsonObjectSchema.optional(),
  retryable: z.boolean().optional(),
});
export type ApiErrorDetail = z.infer<typeof ApiErrorDetailSchema>;

/** 失败响应信封 */
export const ApiErrorResponseSchema = z.object({
  ok: z.literal(false),
  error: ApiErrorDetailSchema,
  requestId: z.string().min(1).optional(),
});
export type ApiErrorResponse = z.infer<typeof ApiErrorResponseSchema>;

/** 构造成功响应信封 Schema */
export function createApiSuccessSchema<T extends z.ZodType>(dataSchema: T) {
  return z.object({
    ok: z.literal(true),
    data: dataSchema,
    requestId: z.string().min(1).optional(),
  });
}

/** 构造全站统一 API 响应信封 Schema */
export function createApiResponseSchema<T extends z.ZodType>(dataSchema: T) {
  return z.discriminatedUnion('ok', [createApiSuccessSchema(dataSchema), ApiErrorResponseSchema]);
}

export type ApiSuccessResponse<T> = {
  ok: true;
  data: T;
  requestId?: string;
};

export type ApiResponse<T> = ApiSuccessResponse<T> | ApiErrorResponse;
