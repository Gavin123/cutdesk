import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import type { CutDeskDb } from '../db/client.js';
import { systemSettings } from '../db/schema/foundation.js';
import { resolveSafePath } from '../security/path-guard.js';
import {
  ColabAccountAliasSchema, ColabAccountMetaSchema, ColabApiModeSchema, ColabGpuTierSchema,
  ColabSuiteConfigPatchSchema, ColabSuiteConfigSchema, ColabTokenFileSchema,
  DEFAULT_COLAB_AUTO_ACQUIRE, DEFAULT_COLAB_H3_RECIPE,
  type ColabAccountMeta, type ColabGpuTier, type ColabSuiteConfig, type ColabSuiteConfigPatch, type ColabTokenFile,
} from './colab-types.js';

export const COLAB_SUITE_SETTING_KEY = 'colab_suite_config';
const VAULT_DIR_NAME = 'colab-vault';

export interface UpsertColabAccountInput {
  alias: string;
  email?: string;
  tier?: string;
  priority?: number;
  enabled?: boolean;
  notes?: string;
  tokenJson?: string | Record<string, unknown>;
}

export interface ColabBundlePreview {
  schemaVersion: string;
  exportedAt: string;
  config: ColabSuiteConfig;
  hasRcloneConf: boolean;
  accountsWithToken: number;
  accountAliases: string[];
}

export interface AppliedColabBundleResult {
  config: ColabSuiteConfig;
  importedAccounts: number;
  rcloneSaved: boolean;
}

function writeSecretFileAtomic(targetPath: string, content: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, targetPath);
}

/** 解析受控 colab-vault 根目录（防目录穿越） */
export function getColabVaultRoot(dataDir: string): string {
  const vaultRoot = resolveSafePath(dataDir, VAULT_DIR_NAME);
  fs.mkdirSync(vaultRoot, { recursive: true });
  return vaultRoot;
}

/** 解析指定账号的 token.json 受控路径 */
export function resolveAccountTokenPath(dataDir: string, rawAlias: string): string {
  const alias = ColabAccountAliasSchema.parse(rawAlias);
  return resolveSafePath(getColabVaultRoot(dataDir), path.posix.join('accounts', alias, '.config', 'colab-cli', 'token.json'));
}

/** 解析可选 rclone.conf 受控路径 */
export function resolveRcloneConfPath(dataDir: string): string {
  return resolveSafePath(getColabVaultRoot(dataDir), 'secrets/rclone.conf');
}

const hasNonEmptyFile = (filePath: string) => fs.existsSync(filePath) && fs.statSync(filePath).size > 0;

function syncDiskPresence(dataDir: string, config: ColabSuiteConfig): ColabSuiteConfig {
  return {
    ...config,
    rcloneConfExists: hasNonEmptyFile(resolveRcloneConfPath(dataDir)),
    accounts: config.accounts.map((acc) => ({ ...acc, hasToken: hasNonEmptyFile(resolveAccountTokenPath(dataDir, acc.alias)) })),
  };
}

function persistConfigRow(db: CutDeskDb, config: ColabSuiteConfig): void {
  const now = new Date().toISOString();
  const payload = JSON.stringify(config);
  db.insert(systemSettings)
    .values({ key: COLAB_SUITE_SETTING_KEY, valueJson: payload, updatedAt: now })
    .onConflictDoUpdate({ target: systemSettings.key, set: { valueJson: payload, updatedAt: now } })
    .run();
}

function parseTokenObject(raw: string | Record<string, unknown>): ColabTokenFile {
  const obj = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
  const parsed = ColabTokenFileSchema.parse(obj);
  if (!parsed.refresh_token && !parsed.token) {
    throw new Error('OAuth token.json 缺少有效的 refresh_token 或 token 字段。');
  }
  return parsed;
}

/** 读取当前 Colab 套件配置并同步本地保险箱凭据标记 */
export function getColabSuiteConfig(db: CutDeskDb, dataDir: string): ColabSuiteConfig {
  const row = db.select().from(systemSettings).where(eq(systemSettings.key, COLAB_SUITE_SETTING_KEY)).get();
  const config = row ? ColabSuiteConfigSchema.parse(JSON.parse(row.valueJson)) : ColabSuiteConfigSchema.parse({});
  return syncDiskPresence(dataDir, config);
}

/** 合并并持久化 Colab 非密文配置到 SQLite */
export function saveColabSuiteConfig(db: CutDeskDb, dataDir: string, patch: ColabSuiteConfigPatch): ColabSuiteConfig {
  const valid = ColabSuiteConfigPatchSchema.parse(patch);
  const cur = getColabSuiteConfig(db, dataDir);
  const merged = ColabSuiteConfigSchema.parse({
    ...cur,
    ...valid,
    h3Preset: valid.h3Preset ? { ...cur.h3Preset, ...valid.h3Preset } : cur.h3Preset,
    autoAcquire: valid.autoAcquire ? { ...cur.autoAcquire, ...valid.autoAcquire } : cur.autoAcquire,
    accounts: valid.accounts ?? cur.accounts,
  });
  const normalized = !merged.activeAccountAlias && merged.accounts.length > 0
    ? { ...merged, activeAccountAlias: merged.accounts[0]!.alias }
    : merged;
  const synced = syncDiskPresence(dataDir, normalized);
  persistConfigRow(db, synced);
  return synced;
}

/** 读取并校验指定账号的 0o600 OAuth token.json */
export function readAccountTokenFile(dataDir: string, alias: string): ColabTokenFile {
  const tokenPath = resolveAccountTokenPath(dataDir, alias);
  if (!fs.existsSync(tokenPath)) {
    throw new Error(`账号 "${alias}" 尚未导入 OAuth 凭据，请先完成登录或上传 token.json。`);
  }
  return parseTokenObject(fs.readFileSync(tokenPath, 'utf8'));
}

/** 新增或更新账号元数据及可选 OAuth token.json（0o600 落盘，严禁明文入库） */
export function upsertColabAccount(db: CutDeskDb, dataDir: string, input: UpsertColabAccountInput): ColabSuiteConfig {
  const alias = ColabAccountAliasSchema.parse(input.alias);
  const current = getColabSuiteConfig(db, dataDir);
  if (input.tokenJson !== undefined) {
    const tokenObj = parseTokenObject(input.tokenJson);
    writeSecretFileAtomic(resolveAccountTokenPath(dataDir, alias), `${JSON.stringify(tokenObj, null, 2)}\n`);
  }

  const now = new Date().toISOString();
  const nextAccounts = [...current.accounts];
  const idx = nextAccounts.findIndex((item) => item.alias === alias);
  const prev = idx >= 0 ? nextAccounts[idx]! : undefined;
  const entry = ColabAccountMetaSchema.parse({
    alias,
    email: input.email ?? prev?.email ?? '',
    tier: input.tier ?? prev?.tier ?? 'Colab Pro',
    priority: input.priority ?? prev?.priority ?? nextAccounts.length + 1,
    enabled: input.enabled ?? prev?.enabled ?? true,
    notes: input.notes ?? prev?.notes ?? '',
    hasToken: input.tokenJson !== undefined || Boolean(prev?.hasToken),
    updatedAt: now,
  });
  if (idx >= 0) nextAccounts[idx] = entry;
  else nextAccounts.push(entry);

  return saveColabSuiteConfig(db, dataDir, { activeAccountAlias: current.activeAccountAlias || alias, accounts: nextAccounts });
}

/** 切换当前激活 Colab 账号 */
export function switchColabAccount(db: CutDeskDb, dataDir: string, rawAlias: string): ColabSuiteConfig {
  const alias = ColabAccountAliasSchema.parse(rawAlias);
  const current = getColabSuiteConfig(db, dataDir);
  if (!current.accounts.some((item) => item.alias === alias)) {
    throw new Error(`账号 "${alias}" 不存在于 Colab 账号池中。`);
  }
  return saveColabSuiteConfig(db, dataDir, { activeAccountAlias: alias });
}

/** 删除账号并清理其受控本地凭据目录 */
export function deleteColabAccount(db: CutDeskDb, dataDir: string, rawAlias: string): ColabSuiteConfig {
  const alias = ColabAccountAliasSchema.parse(rawAlias);
  const current = getColabSuiteConfig(db, dataDir);
  const remaining = current.accounts.filter((item) => item.alias !== alias);
  if (remaining.length === current.accounts.length) throw new Error(`账号 "${alias}" 不存在，无法删除。`);

  const accountDir = resolveSafePath(getColabVaultRoot(dataDir), path.posix.join('accounts', alias));
  if (fs.existsSync(accountDir)) fs.rmSync(accountDir, { recursive: true, force: true });

  const nextActive = current.activeAccountAlias === alias
    ? (remaining.find((item) => item.enabled)?.alias ?? remaining[0]?.alias ?? '')
    : current.activeAccountAlias;
  return saveColabSuiteConfig(db, dataDir, { activeAccountAlias: nextActive, accounts: remaining });
}

/** 保存可选网盘 rclone.conf 到保险箱（权限 0o600） */
export function saveColabRcloneConf(dataDir: string, content: string): { path: string; exists: boolean } {
  const trimmed = content.trim();
  if (!trimmed.includes('[') || !trimmed.includes('type')) {
    throw new Error('rclone.conf 格式不合法，需包含形如 [gdrive] 与 type = drive 的配置段。');
  }
  const confPath = resolveRcloneConfPath(dataDir);
  writeSecretFileAtomic(confPath, `${trimmed.replace(/\r\n/g, '\n')}\n`);
  return { path: confPath, exists: true };
}

const asRec = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const strOf = (v: unknown, fb = ''): string => (typeof v === 'string' ? v.trim() : fb);

function normalizeGpuList(rawList: unknown, fallbackGpu?: unknown): ColabGpuTier[] {
  const codes = Array.isArray(rawList)
    ? rawList.filter((x): x is string => typeof x === 'string').map((x) => x.trim().toUpperCase())
    : [];
  if (typeof fallbackGpu === 'string' && fallbackGpu.trim()) codes.unshift(fallbackGpu.trim().toUpperCase());
  const valid: ColabGpuTier[] = [];
  for (const code of codes) {
    const check = ColabGpuTierSchema.safeParse(code);
    if (check.success && !valid.includes(check.data)) valid.push(check.data);
  }
  return valid.length > 0 ? valid : ['A100', 'H100', 'L4', 'T4'];
}

function extractBundleData(raw: string | Record<string, unknown>) {
  const parsed = asRec(typeof raw === 'string' ? JSON.parse(raw) : raw);
  if (!parsed) throw new Error('配置包 JSON 必须为对象结构。');

  const nativeCfg = asRec(parsed.config);
  const legacyBridge = asRec(parsed.bridge);
  const legacyDrive = asRec(parsed.drive);
  const legacyPool = asRec(parsed.account_pool);
  if (!nativeCfg && !legacyBridge && !legacyDrive && !legacyPool && !('accounts' in parsed) && !('gpuPriority' in parsed)) {
    throw new Error('无法识别的 Colab 配置包：缺少 config 或账户/桥接字段。');
  }

  const src = nativeCfg ?? parsed;
  const rawAccounts = Array.isArray(src.accounts) ? src.accounts : Array.isArray(legacyPool?.accounts) ? legacyPool.accounts : [];
  const accounts: ColabAccountMeta[] = [];
  const accountTokens: Array<{ alias: string; token: ColabTokenFile }> = [];

  for (let i = 0; i < rawAccounts.length; i += 1) {
    const item = asRec(rawAccounts[i]);
    if (!item) continue;
    const alias = ColabAccountAliasSchema.parse(strOf(item.alias, `account_${i + 1}`));
    const rawToken = asRec(item.tokenJson) ?? asRec(item.token) ?? asRec(item.colab_cli_token);
    if (rawToken) accountTokens.push({ alias, token: parseTokenObject(rawToken) });
    accounts.push(ColabAccountMetaSchema.parse({
      alias,
      email: strOf(item.email),
      tier: strOf(item.tier) || 'Colab Pro',
      priority: typeof item.priority === 'number' ? item.priority : i + 1,
      enabled: item.enabled !== false,
      notes: strOf(item.notes),
      hasToken: Boolean(rawToken) || item.hasToken === true || item.has_token === true,
    }));
  }

  const rawRclone = strOf(parsed.rcloneConf) || strOf(legacyDrive?.rclone_conf);
  const apiModeCheck = ColabApiModeSchema.safeParse(src.apiMode ?? legacyBridge?.api_mode ?? 'auto');
  const legacyStrategy = asRec(legacyBridge?.gpu_strategy);
  const legacyRemote = strOf(legacyDrive?.rclone_remote) || 'gdrive';
  const legacyRoot = strOf(legacyDrive?.engine_root) || 'CutDesk/ComfyUI';

  const config = ColabSuiteConfigSchema.parse({
    apiMode: apiModeCheck.success ? apiModeCheck.data : 'auto',
    quotaProject: strOf(src.quotaProject) || strOf(legacyBridge?.quota_project),
    idleShutdownMinutes:
      typeof src.idleShutdownMinutes === 'number'
        ? src.idleShutdownMinutes
        : typeof legacyBridge?.idle_stop_minutes === 'number' ? legacyBridge.idle_stop_minutes : 20,
    autoSwitchAccount: typeof src.autoSwitchAccount === 'boolean' ? src.autoSwitchAccount : legacyBridge?.auto_failover !== false,
    gpuPriority: normalizeGpuList(src.gpuPriority ?? legacyStrategy?.custom_order, legacyBridge?.default_gpu),
    selectedModes: Array.isArray(src.selectedModes) && src.selectedModes.length > 0 ? src.selectedModes : ['h3_easy_selflift'],
    h3Preset: asRec(src.h3Preset) ?? DEFAULT_COLAB_H3_RECIPE,
    rcloneRemoteDir: strOf(src.rcloneRemoteDir) || `${legacyRemote}:${legacyRoot}`,
    driveOwnerEmail: strOf(src.driveOwnerEmail) || strOf(legacyDrive?.master_account),
    activeAccountAlias: strOf(src.activeAccountAlias) || strOf(legacyPool?.active_account) || (accounts[0]?.alias ?? ''),
    accounts,
    autoAcquire: asRec(src.autoAcquire) ?? DEFAULT_COLAB_AUTO_ACQUIRE,
    keepAliveHold: typeof src.keepAliveHold === 'boolean' ? src.keepAliveHold : Boolean(legacyBridge?.keep_alive_hold),
    rcloneConfExists: rawRclone.length > 0,
  });

  return {
    preview: {
      schemaVersion: strOf(parsed.schemaVersion) || strOf(parsed.schema_version) || 'cutdesk-colab-bundle/v1',
      exportedAt: strOf(parsed.exportedAt) || strOf(parsed.exported_at),
      config,
      hasRcloneConf: rawRclone.length > 0,
      accountsWithToken: accountTokens.length,
      accountAliases: accounts.map((a) => a.alias),
    } satisfies ColabBundlePreview,
    secrets: { rcloneConf: rawRclone || null, accountTokens },
  };
}

/** 解析通用 cutdesk-colab-bundle 及兼容配置包，返回脱敏预览（不落盘） */
export function parseColabBundle(raw: string | Record<string, unknown>): ColabBundlePreview {
  return extractBundleData(raw).preview;
}

/** 应用配置包与界面覆盖项，将私密凭据以 0o600 落盘并保存非密文配置到 SQLite */
export function applyColabBundle(
  db: CutDeskDb,
  dataDir: string,
  raw: string | Record<string, unknown>,
  overrides?: ColabSuiteConfigPatch,
): AppliedColabBundleResult {
  const { preview, secrets } = extractBundleData(raw);
  const rcloneSaved = Boolean(secrets.rcloneConf);
  if (secrets.rcloneConf) saveColabRcloneConf(dataDir, secrets.rcloneConf);
  for (const item of secrets.accountTokens) {
    writeSecretFileAtomic(resolveAccountTokenPath(dataDir, item.alias), `${JSON.stringify(item.token, null, 2)}\n`);
  }
  const savedConfig = saveColabSuiteConfig(db, dataDir, {
    ...preview.config,
    ...(overrides ?? {}),
    h3Preset: overrides?.h3Preset ? { ...preview.config.h3Preset, ...overrides.h3Preset } : preview.config.h3Preset,
    autoAcquire: overrides?.autoAcquire ? { ...preview.config.autoAcquire, ...overrides.autoAcquire } : preview.config.autoAcquire,
    accounts: overrides?.accounts ?? preview.config.accounts,
  });
  return { config: savedConfig, importedAccounts: secrets.accountTokens.length, rcloneSaved };
}
