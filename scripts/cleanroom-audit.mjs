#!/usr/bin/env node
/**
 * CutDesk Clean-Room 合规、密钥安全、依赖许可证与架构门禁终检脚本（纯 Node ESM，零三方依赖）
 */
import console from 'node:console';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_LINES_LIMIT = 400;

const IGNORED_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'release', 'out',
  'coverage', '.stage', '.vitest', '.playwright-mcp', '.idea', '.vscode', 'data', '.local',
]);
const TEXT_EXTS = new Set([
  '.ts', '.mts', '.cts', '.js', '.mjs', '.cjs', '.vue', '.json',
  '.md', '.yml', '.yaml', '.css', '.html', '.svg', '.sql', '.sh', '.toml', '.txt',
]);
const LEGACY_EXCLUDED_FILES = new Set([
  'AGENTS.md', 'eslint.config.mjs', 'scripts/cleanroom-audit.mjs',
]);

// 片段拼接构造历史禁用词正则，防止审计脚本自身引入禁用字面量
const LEGACY_RULES = [
  { label: '历史项目名', regex: new RegExp(['huo', 'bao'].join(''), 'i') },
  { label: '历史代号', regex: new RegExp(['cine', 'loom'].join(''), 'i') },
  { label: '私有内置配置', regex: new RegExp(['builtin', '-config\\.json'].join(''), 'i') },
  { label: '已清退 Agent 框架', regex: new RegExp(['@mas', 'tra/'].join('')) },
  { label: '已清退 AI SDK', regex: new RegExp(['@ai', '-sdk/'].join('')) },
  { label: '已废弃上游 Pi 包', regex: new RegExp(['@mario', 'zechner/pi-'].join('')) },
  { label: '已废弃 FFmpeg 封装', regex: new RegExp(['fluent', '-ffmpeg'].join('')) },
];

const SECRET_RULES = [
  { label: 'API Key (sk-*)', regex: /\bsk-[A-Za-z0-9]{20,}\b/g },
  { label: 'Google API Key (AIza*)', regex: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  { label: 'GitHub PAT (ghp_*)', regex: /\bghp_[A-Za-z0-9]{30,}\b/g },
  { label: 'AWS Access Key (AKIA*)', regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { label: 'PEM 私钥头', regex: /-----BEGIN (?:RSA |EC )?PRIVATE KEY-----/g },
];

const PLACEHOLDER_HINT = /(?:test|mock|dummy|fake|example|placeholder|sample|invalid|redact|your[_-]?key|xxxx|0000|123456)/i;
// 锚定原子许可证开头，严防将 LGPL-* 误判为 GPL
const BLOCKED_LICENSE_TOKEN = /^(?:A?GPL|SSPL|CC-BY-NC|CC-NC|BUSL)(?:[-.\d].*)?$/i;
const ALLOWED_LICENSE_TOKEN = new RegExp(
  '^(?:' + [
    'MIT', 'Apache-2\\.0', 'BSD-2-Clause', 'BSD-3-Clause', 'BSD-3-Clause-Clear',
    'BSD-2-Clause-Views', 'BSD', 'ISC', 'MPL-2\\.0', 'LGPL-2\\.1(?:-only|-or-later)?',
    'LGPL-3\\.0(?:-only|-or-later)?', 'CC0-1\\.0', '0BSD', 'Unlicense',
    'BlueOak-1\\.0\\.0', 'Python-2\\.0', 'CC-BY-4\\.0', 'CC-BY-3\\.0',
    'WTFPL', 'Zlib', 'Artistic-2\\.0', 'BSL-1\\.0', 'NCSA', 'PostgreSQL', 'EPL-2\\.0',
  ].join('|') + ')$',
  'i',
);
const PI_IMPORT_REGEX = /(?:from\s+['"]@earendil-works\/pi-|import\s*\(\s*['"]@earendil-works\/pi-|require\s*\(\s*['"]@earendil-works\/pi-)/;

const toPosix = (p) => p.split(path.sep).join('/');

/** 递归收集工作区待检文本文件 */
function collectWorkspaceFiles(dir, relBase = '') {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name) || entry.isSymbolicLink()) continue;
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectWorkspaceFiles(full, rel));
    } else if (entry.isFile()) {
      if (entry.name === 'pnpm-lock.yaml' || entry.name === 'LICENSE' || entry.name === 'NOTICE') continue;
      if (TEXT_EXTS.has(path.extname(entry.name).toLowerCase())) results.push({ rel: toPosix(rel), full });
    }
  }
  return results;
}

/** 检查 1：历史命名与旧框架残留扫描 */
function auditLegacyResidues(files) {
  const findings = [];
  let scannedCount = 0;
  for (const file of files) {
    if (file.rel.startsWith('docs/') || LEGACY_EXCLUDED_FILES.has(file.rel)) continue;
    scannedCount += 1;
    const lines = fs.readFileSync(file.full, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].includes('cleanroom-audit-allow')) continue;
      for (const rule of LEGACY_RULES) {
        if (rule.regex.test(lines[i])) {
          findings.push({ file: file.rel, line: i + 1, reason: `命中禁用残留 [${rule.label}]` });
        }
      }
    }
  }
  return { scannedCount, findings };
}

/** 放行测试或文档中明显的低熵占位符密钥 */
function isSafePlaceholderSecret(fileRel, matched) {
  const isTestOrDoc = /\.(?:test|spec)\.[cm]?[jt]s$/.test(fileRel) || fileRel.includes('/tests/') || fileRel.endsWith('.md');
  if (!isTestOrDoc) return false;
  if (PLACEHOLDER_HINT.test(matched)) return true;
  const body = matched.replace(/^(?:sk-|AIza|ghp_|AKIA)/, '');
  return new Set(body.toLowerCase()).size <= 3;
}

/** 检查 2：硬编码密钥与私密凭证扫描 */
function auditSecrets(files) {
  const findings = [];
  let scannedCount = 0;
  for (const file of files) {
    if (file.rel === 'scripts/cleanroom-audit.mjs') continue;
    scannedCount += 1;
    const lines = fs.readFileSync(file.full, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      for (const rule of SECRET_RULES) {
        rule.regex.lastIndex = 0;
        let match = rule.regex.exec(lines[i]);
        while (match !== null) {
          if (!isSafePlaceholderSecret(file.rel, match[0])) {
            findings.push({ file: file.rel, line: i + 1, reason: `疑似硬编码私密凭证 [${rule.label}]` });
          }
          match = rule.regex.exec(lines[i]);
        }
      }
    }
  }
  return { scannedCount, findings };
}

function extractLicenseExpression(pkg) {
  if (typeof pkg.license === 'string' && pkg.license.trim()) return pkg.license.trim();
  if (pkg.license && typeof pkg.license === 'object' && typeof pkg.license.type === 'string') return pkg.license.type.trim();
  if (Array.isArray(pkg.licenses) && pkg.licenses.length > 0) {
    const types = pkg.licenses.map((x) => (typeof x === 'string' ? x : x?.type)).filter((v) => typeof v === 'string' && v.trim());
    if (types.length > 0) return types.join(' OR ');
  }
  return 'UNKNOWN';
}

function classifyLicense(expression) {
  if (!expression || expression === 'UNKNOWN') return 'unknown';
  const tokens = expression.replace(/[()]/g, ' ').trim().split(/\s+(?:OR|AND|WITH)\s+/i).map((t) => t.trim()).filter(Boolean);
  if (tokens.length === 0) return 'unknown';
  if (tokens.some((t) => BLOCKED_LICENSE_TOKEN.test(t))) return 'blocked';
  if (tokens.some((t) => !ALLOWED_LICENSE_TOKEN.test(t))) return 'unknown';
  return tokens.some((t) => /^(?:LGPL|MPL)-/i.test(t)) ? 'weak-copyleft' : 'allowed';
}

function registerPackageDir(pkgDir, registry) {
  const pkgJsonPath = path.join(pkgDir, 'package.json');
  if (!fs.existsSync(pkgJsonPath)) return;
  const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
  if (!pkg.name || pkg.name.startsWith('@cutdesk/')) return;
  const key = `${pkg.name}@${pkg.version ?? '0.0.0'}`;
  if (registry.has(key)) return;
  registry.set(key, {
    id: key,
    license: extractLicenseExpression(pkg),
    relPath: toPosix(path.relative(ROOT_DIR, pkgJsonPath)),
  });
}

function scanNodeModulesRoot(nmDir, registry) {
  if (!fs.existsSync(nmDir)) return;
  for (const entry of fs.readdirSync(nmDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const entryPath = path.join(nmDir, entry.name);
    if (entry.name.startsWith('@')) {
      if (!fs.existsSync(entryPath) || !fs.statSync(entryPath).isDirectory()) continue;
      for (const scoped of fs.readdirSync(entryPath, { withFileTypes: true })) {
        registerPackageDir(path.join(entryPath, scoped.name), registry);
      }
    } else {
      registerPackageDir(entryPath, registry);
    }
  }
}

/** 检查 3：全仓第三方依赖许可证合规审计 */
function auditLicenses() {
  const registry = new Map();
  const rootNm = path.join(ROOT_DIR, 'node_modules');
  scanNodeModulesRoot(rootNm, registry);
  const pnpmStore = path.join(rootNm, '.pnpm');
  if (fs.existsSync(pnpmStore)) {
    for (const item of fs.readdirSync(pnpmStore, { withFileTypes: true })) {
      if (item.isDirectory()) scanNodeModulesRoot(path.join(pnpmStore, item.name, 'node_modules'), registry);
    }
  }
  for (const group of ['packages', 'apps']) {
    const groupDir = path.join(ROOT_DIR, group);
    if (!fs.existsSync(groupDir)) continue;
    for (const sub of fs.readdirSync(groupDir, { withFileTypes: true })) {
      if (sub.isDirectory()) scanNodeModulesRoot(path.join(groupDir, sub.name, 'node_modules'), registry);
    }
  }

  const distribution = new Map();
  const blocked = [];
  const unknown = [];
  const weakCopyleft = [];
  for (const pkg of registry.values()) {
    distribution.set(pkg.license, (distribution.get(pkg.license) ?? 0) + 1);
    const status = classifyLicense(pkg.license);
    if (status === 'blocked') blocked.push(pkg);
    else if (status === 'unknown') unknown.push(pkg);
    else if (status === 'weak-copyleft') weakCopyleft.push(pkg);
  }
  return { totalPackages: registry.size, distribution, blocked, unknown, weakCopyleft };
}

/** 统计源码有效代码行（跳过空行与单/多行/HTML 注释，对齐 ESLint max-lines 口径） */
function countEffectiveLines(content) {
  let count = 0;
  let inBlock = false;
  let inHtml = false;
  for (const raw of content.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line) continue;
    if (inBlock) {
      const end = line.indexOf('*/');
      if (end === -1) continue;
      inBlock = false;
      line = line.slice(end + 2).trim();
    }
    if (inHtml) {
      const end = line.indexOf('-->');
      if (end === -1) continue;
      inHtml = false;
      line = line.slice(end + 3).trim();
    }
    if (!line || line.startsWith('//')) continue;
    if (line.startsWith('/*')) {
      const end = line.indexOf('*/', 2);
      if (end === -1) { inBlock = true; continue; }
      if (!line.slice(end + 2).trim()) continue;
    }
    if (line.startsWith('<!--')) {
      const end = line.indexOf('-->', 4);
      if (end === -1) { inHtml = true; continue; }
      if (!line.slice(end + 3).trim()) continue;
    }
    count += 1;
  }
  return count;
}

const isMaxLinesExempt = (rel) =>
  /\.(?:test|spec)\.ts$/.test(rel) ||
  rel.startsWith('apps/server/src/db/migrations/') ||
  rel === 'packages/providers/src/capabilities/family-catalog.ts' ||
  rel.startsWith('packages/providers/src/capabilities/catalogs/');

/** 检查 4：单文件 < 400 行与 Pi SDK 单点防腐二次核验 */
function auditArchitectureGates(files) {
  const overLimit = [];
  const piLeaks = [];
  let checkedCount = 0;
  for (const file of files) {
    if ((!file.rel.startsWith('apps/') && !file.rel.startsWith('packages/')) || !/\.(?:ts|mts|js|mjs|vue)$/.test(file.rel)) {
      continue;
    }
    checkedCount += 1;
    const content = fs.readFileSync(file.full, 'utf8');
    if (!isMaxLinesExempt(file.rel)) {
      const effectiveLines = countEffectiveLines(content);
      if (effectiveLines > MAX_LINES_LIMIT) overLimit.push({ file: file.rel, lines: effectiveLines });
    }
    if (!file.rel.startsWith('apps/server/src/agent/pi-adapter/')) {
      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        if (PI_IMPORT_REGEX.test(lines[i])) piLeaks.push({ file: file.rel, line: i + 1 });
      }
    }
  }
  return { checkedCount, overLimit, piLeaks };
}

function runAudit() {
  const files = collectWorkspaceFiles(ROOT_DIR);
  const legacy = auditLegacyResidues(files);
  const secrets = auditSecrets(files);
  const licenses = auditLicenses();
  const gates = auditArchitectureGates(files);

  console.log('=== CutDesk Clean-Room 与合规终检报告 ===');
  console.log(`[检查 1] 历史命名与旧框架残留扫描：扫描 ${legacy.scannedCount} 个文件，违规 ${legacy.findings.length} 处`);
  for (const item of legacy.findings) console.error(`  [FAIL] ${item.file}:${item.line} -> ${item.reason}`);

  console.log(`[检查 2] 硬编码密钥与私密凭证扫描：扫描 ${secrets.scannedCount} 个文件，违规 ${secrets.findings.length} 处`);
  for (const item of secrets.findings) console.error(`  [FAIL] ${item.file}:${item.line} -> ${item.reason}`);

  console.log(`[检查 3] 依赖许可证合规审计：共核验 ${licenses.totalPackages} 个已安装依赖包`);
  const sortedDist = Array.from(licenses.distribution.entries()).sort((a, b) => b[1] - a[1]);
  console.log('  许可证分布：' + sortedDist.map(([lic, n]) => `${lic}(${n})`).join(', '));
  if (licenses.weakCopyleft.length > 0) {
    console.log('  弱 Copyleft 商业合规提示：' + licenses.weakCopyleft.map((p) => `${p.id} [${p.license}]`).join(', '));
  }
  for (const pkg of licenses.blocked) console.error(`  [FAIL] 阻断许可证：${pkg.id} (${pkg.license}) -> ${pkg.relPath}`);
  for (const pkg of licenses.unknown) console.error(`  [FAIL] 未知/未白名单许可证：${pkg.id} (${pkg.license}) -> ${pkg.relPath}`);

  console.log(`[检查 4] 架构红线复核：扫描 ${gates.checkedCount} 个源码文件，超 400 行 ${gates.overLimit.length} 个，Pi 越权 ${gates.piLeaks.length} 处`);
  for (const item of gates.overLimit) console.error(`  [FAIL] 单文件超 400 行：${item.file}（有效代码 ${item.lines} 行）`);
  for (const item of gates.piLeaks) console.error(`  [FAIL] Pi SDK 越权导入：${item.file}:${item.line}`);

  const totalErrors =
    legacy.findings.length + secrets.findings.length +
    licenses.blocked.length + licenses.unknown.length +
    gates.overLimit.length + gates.piLeaks.length;

  if (totalErrors > 0) {
    console.error(`\n[结论] Clean-Room 终检未通过：共发现 ${totalErrors} 项阻断级问题，请修复后重试。`);
    process.exit(1);
  }
  console.log('\n[结论] 全部 4 项 Clean-Room 与开源合规门禁通过（退出码 0）。');
}

runAudit();
