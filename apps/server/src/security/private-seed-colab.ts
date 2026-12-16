import fs from 'node:fs';
import path from 'node:path';
import {
  ColabAccountAliasSchema,
  ColabAccountMetaSchema,
  ColabGpuTierSchema,
  ColabSuiteConfigSchema,
  type ColabAccountMeta,
  type ColabGpuTier,
  type ColabSuiteConfig,
} from '../colab/colab-types.js';

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const toStr = (v: unknown): string | null =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;

function parseMaybeJsonObj(raw: unknown): Record<string, unknown> | null {
  if (isObj(raw)) return raw;
  if (typeof raw !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isObj(parsed) ? parsed : null;
  } catch (_err) {
    return null;
  }
}

/** 从 vaultFiles 中的 .env 文件读取指定键（如 DRIVE_ENGINE_ROOT） */
function readEnvValueFromVaultFiles(
  vaultFiles: Array<{ relPath: string; content: Buffer }>,
  key: string,
): string | null {
  const envFile = vaultFiles.find((f) => {
    const norm = f.relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    return norm === '.env' || norm.endsWith('/.env');
  });
  if (!envFile) return null;
  for (const rawLine of envFile.content.toString('utf8').replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const k = line.slice(0, eqIdx).trim();
    if (k !== key) continue;
    const rawVal = line.slice(eqIdx + 1).trim();
    const unquoted =
      (rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'"))
        ? rawVal.slice(1, -1).trim()
        : rawVal;
    return unquoted.length > 0 ? unquoted : null;
  }
  return null;
}

function buildRemoteDir(rcloneRemote: string, engineRoot: string | null): string {
  const cleanRemote = rcloneRemote.replace(/:+$/, '');
  if (!engineRoot) return `${cleanRemote}:CutDesk/ComfyUI`;
  if (engineRoot.includes(':')) return engineRoot;
  return `${cleanRemote}:${engineRoot.replace(/^\/+/, '')}`;
}

function normalizeAccountEntry(
  raw: unknown,
  vaultRoot: string,
  writtenRelPaths: Set<string>,
): ColabAccountMeta | null {
  if (!isObj(raw)) return null;
  const aliasRes = ColabAccountAliasSchema.safeParse(raw['alias']);
  if (!aliasRes.success) return null;
  const alias = aliasRes.data;
  const tokenRel = `accounts/${alias}/.config/colab-cli/token.json`;
  const hasToken =
    writtenRelPaths.has(tokenRel) || fs.existsSync(path.join(vaultRoot, tokenRel));

  const parsed = ColabAccountMetaSchema.safeParse({
    alias,
    email: toStr(raw['email']) ?? '',
    tier: toStr(raw['tier']) ?? 'Colab Pro',
    priority: typeof raw['priority'] === 'number' ? raw['priority'] : 1,
    enabled: typeof raw['enabled'] === 'boolean' ? raw['enabled'] : true,
    notes: toStr(raw['notes']) ?? '',
    hasToken,
  });
  return parsed.success ? parsed.data : null;
}

/** 归一化原生或嵌套外部 Colab 配置与账号注册表为标准 ColabSuiteConfig */
export function normalizeColabSuiteFromSeed(params: {
  rawColabSuite: unknown;
  vaultFiles: Array<{ relPath: string; content: Buffer }>;
  vaultRoot: string;
}): ColabSuiteConfig | null {
  const suiteObj = parseMaybeJsonObj(params.rawColabSuite);
  const registryFile = params.vaultFiles.find(
    (f) => f.relPath.replace(/\\/g, '/').replace(/^\/+/, '') === 'accounts/registry.json',
  );
  const registryObj = registryFile
    ? parseMaybeJsonObj(registryFile.content.toString('utf8'))
    : null;

  if (!suiteObj && !registryObj) return null;

  const writtenRelPaths = new Set(
    params.vaultFiles.map((f) => f.relPath.replace(/\\/g, '/').replace(/^\/+/, '')),
  );

  const envEngineRoot = readEnvValueFromVaultFiles(params.vaultFiles, 'DRIVE_ENGINE_ROOT');
  const envRcloneRemote = readEnvValueFromVaultFiles(params.vaultFiles, 'RCLONE_REMOTE');

  // 原生 camelCase 格式直接校验并补充 vault 文件实测状态
  if (suiteObj && ('activeAccountAlias' in suiteObj || 'apiMode' in suiteObj || 'gpuPriority' in suiteObj)) {
    const parsed = ColabSuiteConfigSchema.safeParse(suiteObj);
    if (parsed.success) {
      const cfg = parsed.data;
      const resolvedRemoteDir =
        !('rcloneRemoteDir' in suiteObj) && envEngineRoot
          ? buildRemoteDir(envRcloneRemote ?? 'gdrive', envEngineRoot)
          : cfg.rcloneRemoteDir;
      return {
        ...cfg,
        rcloneRemoteDir: resolvedRemoteDir,
        rcloneConfExists:
          writtenRelPaths.has('secrets/rclone.conf') ||
          fs.existsSync(path.join(params.vaultRoot, 'secrets/rclone.conf')),
        accounts: cfg.accounts.map((acc) => {
          const tokenRel = `accounts/${acc.alias}/.config/colab-cli/token.json`;
          return {
            ...acc,
            hasToken: acc.hasToken || writtenRelPaths.has(tokenRel) || fs.existsSync(path.join(params.vaultRoot, tokenRel)),
          };
        }),
      };
    }
  }

  const bridge = isObj(suiteObj?.['bridge']) ? suiteObj['bridge'] : {};
  const drive = isObj(suiteObj?.['drive']) ? suiteObj['drive'] : {};
  const pool = isObj(suiteObj?.['account_pool']) ? suiteObj['account_pool'] : {};

  const rawAccounts: unknown[] = [
    ...(Array.isArray(registryObj?.['accounts']) ? registryObj['accounts'] : []),
    ...(Array.isArray(pool['accounts']) ? pool['accounts'] : []),
    ...(Array.isArray(suiteObj?.['accounts']) ? suiteObj['accounts'] : []),
  ];

  const byAlias = new Map<string, ColabAccountMeta>();
  for (const entry of rawAccounts) {
    const acc = normalizeAccountEntry(entry, params.vaultRoot, writtenRelPaths);
    if (acc && !byAlias.has(acc.alias)) {
      byAlias.set(acc.alias, acc);
    }
  }
  const accounts = Array.from(byAlias.values());

  const activeAccountAlias =
    toStr(registryObj?.['active_account']) ??
    toStr(pool['active_account']) ??
    toStr(suiteObj?.['active_account']) ??
    accounts[0]?.alias ??
    '';

  const defaultGpuRes = ColabGpuTierSchema.safeParse(bridge['default_gpu']);
  const gpuPriority: ColabGpuTier[] = defaultGpuRes.success
    ? [defaultGpuRes.data, ...(['A100', 'H100', 'L4', 'T4'] as ColabGpuTier[]).filter((g) => g !== defaultGpuRes.data)]
    : ['A100', 'H100', 'L4', 'T4'];

  const idleRaw = bridge['idle_stop_minutes'];
  const idleShutdownMinutes =
    typeof idleRaw === 'number' && Number.isInteger(idleRaw) && idleRaw >= 0 && idleRaw <= 720
      ? idleRaw
      : 20;

  const autoSwitchAccount =
    typeof registryObj?.['auto_failover'] === 'boolean'
      ? registryObj['auto_failover']
      : typeof bridge['auto_failover'] === 'boolean'
        ? bridge['auto_failover']
        : true;

  const rcloneRemote = toStr(drive['rclone_remote']) ?? envRcloneRemote ?? 'gdrive';
  const engineRoot = toStr(drive['engine_root']) ?? envEngineRoot;
  const rcloneRemoteDir = buildRemoteDir(rcloneRemote, engineRoot);

  const driveOwnerEmail =
    toStr(drive['master_account']) ?? toStr(registryObj?.['drive_master_account']) ?? '';

  return ColabSuiteConfigSchema.parse({
    idleShutdownMinutes,
    autoSwitchAccount,
    gpuPriority,
    rcloneRemoteDir,
    driveOwnerEmail,
    activeAccountAlias,
    accounts,
    rcloneConfExists:
      writtenRelPaths.has('secrets/rclone.conf') ||
      fs.existsSync(path.join(params.vaultRoot, 'secrets/rclone.conf')),
  });
}
