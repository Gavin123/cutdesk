import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const KEY_BYTES = 32;
const CIPHER_PREFIX = 'enc:v1:';

/** 将任意长度主密钥派生为固定 32 字节 AES-256 密钥 */
function deriveKey(rawSecret: string): Buffer {
  return crypto.createHash('sha256').update(rawSecret, 'utf8').digest().subarray(0, KEY_BYTES);
}

/** 加载或自动生成本地主密钥文件（${CUTDESK_DATA_DIR}/secret.key，权限 0o600） */
export function loadOrCreateSecretKey(dataDir: string, explicitSecret?: string): Buffer {
  if (explicitSecret && explicitSecret.trim().length > 0) {
    return deriveKey(explicitSecret.trim());
  }

  fs.mkdirSync(dataDir, { recursive: true });
  const keyFile = path.join(dataDir, 'secret.key');
  if (fs.existsSync(keyFile)) {
    const stored = fs.readFileSync(keyFile, 'utf8').trim();
    if (stored.length < 32) {
      throw new Error(
        '本地主密钥文件 secret.key 已损坏或长度不足（< 32 字符），拒绝静默覆写以防历史加密凭据永久不可解密。',
      );
    }
    return deriveKey(stored);
  }

  const generated = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(keyFile, `${generated}\n`, { encoding: 'utf8', mode: 0o600 });
  return deriveKey(generated);
}

/** AES-256-GCM 凭据加密（每条记录独立随机 96-bit IV + AuthTag） */
export function encryptSecret(plaintext: string, masterKey: Buffer): string {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGORITHM, masterKey, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${CIPHER_PREFIX}${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

/** AES-256-GCM 凭据解密（格式异常或密钥不匹配直接 Fail-Fast 抛错） */
export function decryptSecret(ciphertext: string, masterKey: Buffer): string {
  if (!ciphertext.startsWith(CIPHER_PREFIX)) {
    throw new Error('凭据密文格式非法：缺少 enc:v1: 前缀。');
  }

  const parts = ciphertext.slice(CIPHER_PREFIX.length).split(':');
  if (parts.length !== 3 || !parts[0] || !parts[1] || parts[2] === undefined) {
    throw new Error('凭据密文结构损坏，无法解密。');
  }

  const iv = Buffer.from(parts[0], 'base64');
  const authTag = Buffer.from(parts[1], 'base64');
  const data = Buffer.from(parts[2], 'base64');

  const decipher = crypto.createDecipheriv(ALGORITHM, masterKey, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
  return decrypted.toString('utf8');
}

/** 生成用于前端展示的脱敏密钥掩码（绝不暴露完整明文） */
export function maskApiKey(plaintext: string | null | undefined): string | null {
  if (!plaintext) return null;
  const trimmed = plaintext.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 8) return '****';
  return `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}`;
}
