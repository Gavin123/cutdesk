import { z } from 'zod';

/** 全站语义前缀有序 ID 映射（ULID 前缀规范） */
export const ID_PREFIXES = {
  project: 'prj',
  episode: 'ep',
  scene: 'scn',
  shot: 'sht',
  take: 'tak',
  asset: 'ast',
  wardrobe: 'wdb',
  assetRelation: 'rel',
  shotAssetRef: 'ref',
  media: 'med',
  providerConfig: 'cfg',
  job: 'job',
  batch: 'bat',
  usage: 'usg',
  taskRun: 'run',
  command: 'cmd',
  proposedDiff: 'dif',
  directorSession: 'dir',
  directorMemory: 'mem',
  checklist: 'chk',
  mcpServer: 'mcp',
  canvasNode: 'cnd',
  canvasEdge: 'ced',
} as const;

export type IdPrefixKey = keyof typeof ID_PREFIXES;
export type IdPrefix = (typeof ID_PREFIXES)[IdPrefixKey];

/** 构造带语义前缀的 ID Schema（兼容 ULID 与紧凑字母数字后缀） */
export function prefixedIdSchema(prefix: IdPrefix) {
  return z.string().regex(new RegExp(`^${prefix}_[0-9A-Za-z_-]{6,64}$`), `ID 必须以 "${prefix}_" 开头`);
}

/** 严格限定 http/https 协议的 URL 契约（拒绝 javascript: 等危险 Scheme，兼容 z.toJSONSchema） */
export const HttpUrlSchema = z.url({ protocol: /^https?$/ });
export type HttpUrl = z.infer<typeof HttpUrlSchema>;

/** ISO-8601 日期时间字符串（允许 Z 或 ±HH:MM 偏移，纯 JSON 可序列化） */
export const IsoDateTimeSchema = z.iso.datetime({ offset: true });
export type IsoDateTime = z.infer<typeof IsoDateTimeSchema>;

/** 通用 JSON 对象键值对字典（用于扩展元数据与快照载荷） */
export const JsonObjectSchema = z.record(z.string(), z.unknown());
export type JsonObject = z.infer<typeof JsonObjectSchema>;

/** 通用非空短文本 */
export const NonEmptyStringSchema = z.string().trim().min(1);

/** 乐观锁与代次非负递增整数 */
export const RevisionSchema = z.number().int().nonnegative();
export const EpochSchema = z.number().int().nonnegative();
