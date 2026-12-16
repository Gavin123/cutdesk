import { McpServerTransportConfigSchema, type McpServerTransportConfig } from '@cutdesk/shared';
import { decryptSecret, encryptSecret, maskApiKey } from '../security/crypto.js';

const ENC_PREFIX = 'enc:v1:';

function encryptSecretMap(
  input: Record<string, string>,
  masterKey: Buffer,
  previousEncrypted?: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, rawVal] of Object.entries(input)) {
    const val = rawVal.trim();
    if (!val) {
      out[k] = '';
      continue;
    }
    const prevCipher = previousEncrypted?.[k];
    // 仅当回传值与库中原密文完全一致或等于旧密钥脱敏掩码时才透传原密文，防止外部伪造 enc:v1: 前缀跳过加密引发解密 500
    if (prevCipher && prevCipher.startsWith(ENC_PREFIX)) {
      if (val === prevCipher) {
        out[k] = prevCipher;
        continue;
      }
      const prevPlain = decryptSecret(prevCipher, masterKey);
      if (maskApiKey(prevPlain) === val) {
        out[k] = prevCipher;
        continue;
      }
    }
    out[k] = encryptSecret(rawVal, masterKey);
  }
  return out;
}

function decryptSecretMap(
  stored: Record<string, string>,
  masterKey: Buffer,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(stored)) {
    out[k] = val.startsWith(ENC_PREFIX) ? decryptSecret(val, masterKey) : val;
  }
  return out;
}

function maskSecretMap(
  stored: Record<string, string>,
  masterKey: Buffer,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(stored)) {
    if (!val.trim()) {
      out[k] = '';
      continue;
    }
    const plain = val.startsWith(ENC_PREFIX) ? decryptSecret(val, masterKey) : val;
    out[k] = maskApiKey(plain) ?? '****';
  }
  return out;
}

/** 落库前将外部 MCP 配置中的 env 与 headers 全量使用 AES-256-GCM 加密 */
export function encryptMcpConfigForStorage(
  config: McpServerTransportConfig,
  masterKey: Buffer,
  previousConfigJson?: string,
): string {
  let prevCfg: McpServerTransportConfig | undefined;
  if (previousConfigJson) {
    prevCfg = McpServerTransportConfigSchema.parse(JSON.parse(previousConfigJson));
  }
  const encrypted: McpServerTransportConfig = {
    ...config,
    env: encryptSecretMap(config.env, masterKey, prevCfg?.env),
    headers: encryptSecretMap(config.headers, masterKey, prevCfg?.headers),
  };
  return JSON.stringify(encrypted);
}

/** 执行探测或调用外部 MCP 前在内存中解密 env 与 headers */
export function decryptMcpConfigForRuntime(
  configJson: string,
  masterKey: Buffer,
): McpServerTransportConfig {
  const parsed = McpServerTransportConfigSchema.parse(JSON.parse(configJson));
  return {
    ...parsed,
    env: decryptSecretMap(parsed.env, masterKey),
    headers: decryptSecretMap(parsed.headers, masterKey),
  };
}

/** 构造返回给前端展示的脱敏配置（绝不暴露明文 API Key / Authorization Header） */
export function maskMcpConfigForPublic(
  configJson: string,
  masterKey: Buffer,
): McpServerTransportConfig {
  const parsed = McpServerTransportConfigSchema.parse(JSON.parse(configJson));
  return {
    ...parsed,
    env: maskSecretMap(parsed.env, masterKey),
    headers: maskSecretMap(parsed.headers, masterKey),
  };
}
