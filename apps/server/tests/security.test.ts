import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProviderError } from '@cutdesk/providers';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { ApprovalTokenStore } from '../src/agent/safety-gate.js';
import { resolveServerConfig } from '../src/config/env.js';
import { createAuthMiddleware } from '../src/security/auth-middleware.js';
import {
  decryptSecret,
  encryptSecret,
  loadOrCreateSecretKey,
  maskApiKey,
} from '../src/security/crypto.js';
import { PathTraversalError, resolveSafePath } from '../src/security/path-guard.js';
import { assertAllowedIpAddress, validateOutboundUrl } from '../src/security/ssrf.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-sec-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('首日安全基线（Fail-Fast 鉴权 / AES-256-GCM / PathGuard / SSRF）', () => {
  it('监听非 127.0.0.1 地址且缺失 CUTDESK_ACCESS_TOKEN 时启动直接 Fail-Fast 拒绝启动', () => {
    expect(() => resolveServerConfig({ host: '0.0.0.0' }, {})).toThrow('CUTDESK_ACCESS_TOKEN');
    expect(() => resolveServerConfig({ host: '192.168.1.10' }, {})).toThrow('CUTDESK_ACCESS_TOKEN');

    const okRemote = resolveServerConfig({ host: '0.0.0.0', accessToken: 'tok_remote_secret' }, {});
    expect(okRemote.host).toBe('0.0.0.0');
    expect(okRemote.accessToken).toBe('tok_remote_secret');

    const okLocal = resolveServerConfig({}, {});
    expect(okLocal.host).toBe('127.0.0.1');
  });

  it('AES-256-GCM 独立随机 IV 加密落库、密文篡改 Fail-Fast 且掩码不泄露完整明文', () => {
    const dir = createTempDir();
    const key = loadOrCreateSecretKey(dir);
    expect(fs.existsSync(path.join(dir, 'secret.key'))).toBe(true);

    const secret = 'sk-proj-cutdesk-secret-998877';
    const c1 = encryptSecret(secret, key);
    const c2 = encryptSecret(secret, key);
    expect(c1).not.toBe(c2); // 每次独立随机 IV
    expect(decryptSecret(c1, key)).toBe(secret);
    expect(maskApiKey(secret)).toBe('sk-p****8877');

    // 篡改密文认证标签必须抛出解密失败
    const tampered = `${c1.slice(0, -4)}AAAA`;
    expect(() => decryptSecret(tampered, key)).toThrow();

    // 已存在但损坏的 secret.key 必须 Fail-Fast 抛错且禁止覆写
    const corruptDir = createTempDir();
    const corruptFile = path.join(corruptDir, 'secret.key');
    fs.writeFileSync(corruptFile, 'short', 'utf8');
    expect(() => loadOrCreateSecretKey(corruptDir)).toThrow('已损坏');
    expect(fs.readFileSync(corruptFile, 'utf8')).toBe('short');
  });

  it('resolveSafePath 封死 ../、绝对路径与符号链接逃逸', () => {
    const rootDir = createTempDir();
    const outsideDir = createTempDir();
    const secretFile = path.join(outsideDir, 'host-secret.txt');
    fs.writeFileSync(secretFile, 'TOP_SECRET', 'utf8');

    const safeFile = resolveSafePath(rootDir, 'media/prj_1/ab/file.png');
    expect(safeFile.startsWith(fs.realpathSync(rootDir))).toBe(true);

    expect(() => resolveSafePath(rootDir, '../../etc/passwd')).toThrow(PathTraversalError);
    expect(() => resolveSafePath(rootDir, '/etc/passwd')).toThrow(PathTraversalError);

    const symlinkPath = path.join(rootDir, 'escape-link');
    fs.symlinkSync(outsideDir, symlinkPath);
    expect(() => resolveSafePath(rootDir, 'escape-link/host-secret.txt')).toThrow(PathTraversalError);

    // 悬空符号链接（指向外部尚未创建文件）必须被 lstat 拦截，防写入逃逸
    const danglingLink = path.join(rootDir, 'dangling-out.txt');
    fs.symlinkSync(path.join(outsideDir, 'never-created-yet.txt'), danglingLink);
    expect(() => resolveSafePath(rootDir, 'dangling-out.txt')).toThrow(PathTraversalError);
  });

  it('SSRF 拦截器默认封禁私网/环回/云元数据与 IPv4-mapped IPv6，仅 localService 放行回环', async () => {
    expect(() => assertAllowedIpAddress('169.254.169.254', false)).toThrow(ProviderError);
    expect(() => assertAllowedIpAddress('169.254.169.254', true)).toThrow(ProviderError);
    expect(() => assertAllowedIpAddress('10.0.0.5', false)).toThrow(ProviderError);
    expect(() => assertAllowedIpAddress('192.168.1.1', false)).toThrow(ProviderError);
    expect(() => assertAllowedIpAddress('127.0.0.1', false)).toThrow(ProviderError);
    expect(() => assertAllowedIpAddress('::ffff:127.0.0.1', false)).toThrow(ProviderError);
    expect(() => assertAllowedIpAddress('::ffff:169.254.169.254', true)).toThrow(ProviderError);
    expect(() => assertAllowedIpAddress('fd00::1', false)).toThrow(ProviderError);

    // 显式本地推理渠道放行回环，公网 IP 正常放行
    expect(() => assertAllowedIpAddress('127.0.0.1', true)).not.toThrow();
    expect(() => assertAllowedIpAddress('::1', true)).not.toThrow();
    expect(() => assertAllowedIpAddress('8.8.8.8', false)).not.toThrow();

    // 覆盖 Node new URL() 规范化后的十六进制 IPv4-mapped IPv6（::ffff:a9fe:a9fe / ::ffff:7f00:1）与 NAT64
    await expect(
      validateOutboundUrl('http://[::ffff:169.254.169.254]/latest/meta-data', true),
    ).rejects.toThrow(ProviderError);
    await expect(validateOutboundUrl('http://[::ffff:127.0.0.1]/v1/models', false)).rejects.toThrow(
      ProviderError,
    );
    await expect(
      validateOutboundUrl('http://[64:ff9b::169.254.169.254]/meta', true),
    ).rejects.toThrow(ProviderError);

    // DNS 解析后指向内网 IP 的域名也必须被拦截
    await expect(
      validateOutboundUrl('https://evil.rebind.example/v1/models', false, async () => [
        { address: '169.254.169.254', family: 4 },
      ]),
    ).rejects.toThrow(ProviderError);

    await expect(validateOutboundUrl('file:///etc/passwd', false)).rejects.toThrow(ProviderError);
  });

  it('鉴权中间件对配置令牌的环境放行健康检查并强制拦截未携带有效 Bearer 的接口', async () => {
    const app = new Hono();
    app.use('/api/*', createAuthMiddleware({ localHandshakeToken: 'handshake_tok_123' }));
    app.get('/api/v1/health', (c) => c.json({ ok: true }));
    app.get('/api/v1/projects', (c) => c.json({ ok: true }));
    app.get('/api/v1/events', (c) => c.json({ ok: true }));
    app.get('/api/v1/media/med_1/thumb', (c) => c.json({ ok: true }));
    app.delete('/api/v1/media/med_1', (c) => c.json({ ok: true }));

    expect((await app.request('/api/v1/health')).status).toBe(200);
    expect((await app.request('/api/v1/projects')).status).toBe(401);
    expect(
      (
        await app.request('/api/v1/projects', {
          headers: { Authorization: 'bearer handshake_tok_123' },
        })
      ).status,
    ).toBe(200);
    expect((await app.request('/api/v1/events?token=handshake_tok_123')).status).toBe(200);
    // 只读媒体下载支持 ?token= 供 <img>/<video> 使用，但写/删操作仍禁止仅靠 ?token=
    expect((await app.request('/api/v1/media/med_1/thumb?token=handshake_tok_123')).status).toBe(200);
    expect(
      (await app.request('/api/v1/media/med_1?token=handshake_tok_123', { method: 'DELETE' })).status,
    ).toBe(401);

    // 绑定 sessionId 的 B 类审批令牌在调用方未传 sessionId 时绝不可绕过
    const approvalStore = new ApprovalTokenStore();
    const sessionBoundToken = approvalStore.issueApprovalToken('dir_01BOUND', 'batch_generate_video');
    expect(approvalStore.verifyAndConsume(undefined, sessionBoundToken, 'batch_generate_video')).toBe(
      false,
    );
    expect(
      approvalStore.verifyAndConsume('dir_01BOUND', sessionBoundToken, 'batch_generate_video'),
    ).toBe(true);
  });
});
